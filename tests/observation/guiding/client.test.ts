import { beforeEach, describe, expect, test } from 'bun:test'
import { pixelScale } from '../../../src/astronomy/formulas'
import { Timescale, time, toJulianDay, type Time } from '../../../src/astronomy/time/time'
import { DAYSEC, DEG2RAD, PI, PIOVERTWO, TAU } from '../../../src/core/constants'
import { type GuidePulseQuiescenceWindow, guidePulseWindow } from '../../../src/devices/commanders/guideoutput'
import { type Camera, DEFAULT_CAMERA, DEFAULT_GUIDE_OUTPUT, type GuideDirection, type GuideOutput } from '../../../src/devices/indi/device'
import type { CameraManager } from '../../../src/devices/indi/manager/camera'
import type { DeviceHandler } from '../../../src/devices/indi/manager/device'
import type { GuideOutputManager } from '../../../src/devices/indi/manager/guideoutput'
import { readImageFromBuffer, writeImageToFits } from '../../../src/imaging/model/image'
import type { Image } from '../../../src/imaging/model/types'
import { bufferSink } from '../../../src/io/io'
import { mulberry32 } from '../../../src/math/numerical/random'
import type { GuidingCalibrationResult } from '../../../src/observation/guiding/calibrator'
import { GuiderClient, type GuideFrameImage, type GuiderClientConnectOptions, type GuiderClientHandler, type GuiderClientOptions } from '../../../src/observation/guiding/client'
import { DitherGenerator } from '../../../src/observation/guiding/dither'
import { ditherPulsePlanFromCalibration } from '../../../src/observation/guiding/dither.pulse'
import type { GuidingEvent } from '../../../src/observation/guiding/events'
import { DEFAULT_GUIDER_CONFIG, type GuideDirectionDEC, type GuideDirectionRA } from '../../../src/observation/guiding/guider'
import { phd2EventsOf } from '../../../src/observation/guiding/phd2/events'
import type { PHD2Events } from '../../../src/observation/guiding/phd2/types'
import { type GuideTargetEnvelope, type GuideTracker, type GuideTrackerContext, type GuideTrackerResult, trackingResultFromStars } from '../../../src/observation/guiding/tracker'
import { NonSiderealTracker, nonSiderealTrackingOf } from '../../../src/observation/guiding/tracker.nonsidereal'
import { SolarSystemTracker, solarSystemTrackingOf } from '../../../src/observation/guiding/tracker.solarsystem'
import { starTrackingOf } from '../../../src/observation/guiding/tracker.star'
import { isTimeConsumingTestSkipped, waitUntil } from '../../util'
import { type FixtureStar, fixtureGuideBlob, fixtureGuideImage, fixtureImageDecoder, fixtureStarTracker } from '../../util/guiding'
import { renderScene, textureScene } from '../../util/scene'

// One recorded pulse issued through the fake guide-output manager.
interface PulseRecord {
	readonly direction: GuideDirection
	readonly duration: number
}

// Records the camera-manager calls the GuiderClient makes and captures the blob handler so tests can feed frames.
class FakeCameraManager {
	handler?: DeviceHandler<Camera>
	blobEnabled = false
	readonly startExposureCalls: number[] = []
	stopExposureCount = 0
	enableBlobCount = 0
	disableBlobCount = 0
	removeHandlerCount = 0

	addHandler(handler: DeviceHandler<Camera>) {
		this.handler = handler
	}

	removeHandler() {
		this.removeHandlerCount++
		this.handler = undefined
	}

	enableBlob() {
		this.enableBlobCount++
		this.blobEnabled = true
	}

	disableBlob() {
		this.disableBlobCount++
		this.blobEnabled = false
	}

	startExposure(_camera: Camera, exposure: number) {
		this.startExposureCalls.push(exposure)
	}

	stopExposure() {
		this.stopExposureCount++
	}
}

// Records every pulse the GuiderClient routes through the guide output.
class FakeGuideOutputManager {
	readonly pulses: PulseRecord[] = []
	// `performance.now()` at which each recorded pulse reached the manager, parallel to `pulses`.
	readonly dispatchedAt: number[] = []
	// Extra milliseconds the fake guide output stays Busy after the commanded pulse duration, to
	// model INDI driver latency after Busy has already been reported.
	pulseBusyOverhangMs = 0
	// Fraction of the commanded duration that `device.pulsing` actually stays true. Recorded pulse
	// durations are never scaled, so MountSimulator still applies the full commanded travel.
	// Closed-loop tests leave this at 0 and only raise it when the assertion is the wait itself.
	pulseHoldScale = 0
	// Milliseconds after the nominal pulse duration before `pulsing` becomes true, to model a
	// delayed INDI Busy acknowledgement. Zero reports Busy immediately.
	pulseBusyAckLagMs = 0
	lastBusyAt = 0
	lastIdleAt = 0
	// Wall-clock time until which overlapping pulses keep `device.pulsing` true, so a shorter
	// second-axis pulse cannot drop Busy while the longer axis is still moving.
	#busyUntil = 0
	#idleToken = 0

	pulse(device: GuideOutput, direction: GuideDirection, duration: number) {
		this.pulses.push({ direction, duration })
		this.dispatchedAt.push(performance.now())
		const ackLag = this.pulseBusyAckLagMs
		const scaledDuration = duration * this.pulseHoldScale
		const hold = scaledDuration + this.pulseBusyOverhangMs
		const now = performance.now()
		const busyDelay = ackLag <= 0 ? 0 : scaledDuration + ackLag
		const idleDelay = ackLag <= 0 ? Math.max(hold, 1) : scaledDuration + ackLag + Math.max(this.pulseBusyOverhangMs, 10)
		this.#busyUntil = Math.max(this.#busyUntil, now + idleDelay)
		const idleToken = ++this.#idleToken
		const wait = Math.max(this.#busyUntil - now, 1)

		if (busyDelay <= 0) {
			device.pulsing = true
			this.lastBusyAt = now
		} else {
			setTimeout(() => {
				device.pulsing = true
				this.lastBusyAt = performance.now()
			}, busyDelay)
		}

		setTimeout(() => {
			if (idleToken !== this.#idleToken) return
			device.pulsing = false
			this.lastIdleAt = performance.now()
		}, wait)
	}
}

// Star centers (image pixels) plotted into the synthetic guide frame at zero mount offset.
const STAR_A = [70, 70] as const
const STAR_B = [165, 150] as const
const STAR_C = [200, 70] as const
const FRAME_WIDTH = 240
const FRAME_HEIGHT = 240

// Integrated flux of the primary fixture star, in normalized full-scale units: a plotted star of
// this flux measures SNR ~3 with a peak near 0.95, above the guide-star filter thresholds while
// staying clear of the saturation ceiling.
const STAR_FLUX = 10
// Flux of the secondary star as a fraction of the primary, keeping the two stars distinguishable.
const SECONDARY_STAR_FLUX_RATIO = 0.6

// Builds a fixture BLOB with two well-separated stars, both shifted by the same image-space offset
// (pixels) so a whole-frame mount motion can be simulated. Passing no stars builds an empty frame,
// which the tracker reports as a lost star.
function buildFrameBuffer(offsetX = 0, offsetY = 0, stars = true): Buffer {
	const field: FixtureStar[] = []

	if (stars) {
		field.push([STAR_A[0] + offsetX, STAR_A[1] + offsetY, STAR_FLUX])
		field.push([STAR_B[0] + offsetX, STAR_B[1] + offsetY, STAR_FLUX * SECONDARY_STAR_FLUX_RATIO])
	}

	return fixtureGuideBlob(fixtureGuideImage(FRAME_WIDTH, FRAME_HEIGHT, field))
}

// Builds a fixture BLOB with stars at explicit image-pixel centers, used when a test needs a
// geometry that the default two-star field cannot produce. An optional third value is the
// integrated flux; omitted positions use STAR_FLUX.
function buildFrameBufferAt(positions: readonly FixtureStar[]) {
	return fixtureGuideBlob(fixtureGuideImage(FRAME_WIDTH, FRAME_HEIGHT, positions))
}

// Builds a fixture BLOB of a frame clipped to full scale, where no usable guide star is detected.
function buildSaturatedFrameBuffer() {
	return fixtureGuideBlob(fixtureGuideImage(FRAME_WIDTH, FRAME_HEIGHT))
}

// Frame with both stars at their nominal positions, reused by tests that never move the mount.
const FRAME_BUFFER = buildFrameBuffer()

// Image-space star displacement produced by one millisecond of guide pulse on either axis, in
// pixels/ms. The calibrator's default 650 ms pulses then move the star ~7.5 px per step: below its
// 12 px maximum accepted frame jump, yet large enough that two steps already exceed the minimum net
// travel each axis requires, which keeps the wall-clock cost of a calibration run low.
const MOUNT_RATE_PX_PER_MS = 0.0115
// Camera rotation relative to the mount axes, in radians. A non-zero angle keeps the solved
// calibration matrix off-diagonal, so an axis mix-up cannot pass unnoticed.
const MOUNT_ANGLE = 20 * DEG2RAD
// Unit vector, in image space, along which a west pulse moves the star.
const RA_AXIS = [Math.cos(MOUNT_ANGLE), Math.sin(MOUNT_ANGLE)] as const
// Unit vector, in image space, along which a north pulse moves the star; orthogonal to RA_AXIS so
// the two calibration legs are always well separated.
const DEC_AXIS = [-Math.sin(MOUNT_ANGLE), Math.cos(MOUNT_ANGLE)] as const

// Turns the pulses recorded by the fake guide output into image-space star motion, so calibration
// and guiding run against frames that actually respond to the commands the client issues.
// West and north move the star along the positive axis unit vectors; east and south reverse it.
class MountSimulator {
	// Accumulated star displacement, in pixels.
	offsetX = 0
	offsetY = 0
	// Constant open-loop drift added once per rendered frame, in pixels; models a mount the guider
	// has to correct for.
	driftX = 0
	driftY = 0
	// Multiplier applied to RA pulses. -1 models a mount whose west/east sense is inverted relative
	// to the conventional image-axis pairing used by the simulator.
	raPolarity = 1
	// Multiplier applied to DEC pulses, matching raPolarity for the north/south sense.
	decPolarity = 1
	// Image-space unit vector for north/south pulses. Defaults to DEC_AXIS; a test can point it
	// along RA_AXIS to model a mount whose axes are degenerate.
	decAxis: readonly [number, number] = DEC_AXIS
	// Multiplier of the RA travel of a pulse; cos(declination) of a pointing away from the equator.
	raScale = 1
	// Rotation of the guide image, in radians from +X toward +Y, applied to every pulse's travel; a guide camera turned
	// by a camera rotator.
	rotation = 0

	// Number of recorded pulses already converted into motion.
	#consumed = 0

	// Applies every pulse recorded since the previous frame, then the per-frame drift.
	advance(pulses: readonly PulseRecord[]) {
		for (let i = this.#consumed; i < pulses.length; i++) {
			const { direction, duration } = pulses[i]
			const ra = direction === 'WEST' || direction === 'EAST'
			const travel = duration * MOUNT_RATE_PX_PER_MS * (ra ? this.raScale : 1)
			const axis = ra ? RA_AXIS : this.decAxis
			const polarity = ra ? this.raPolarity : this.decPolarity
			const sign = (direction === 'WEST' || direction === 'NORTH' ? 1 : -1) * polarity

			const cos = Math.cos(this.rotation)
			const sin = Math.sin(this.rotation)
			this.offsetX += sign * travel * (cos * axis[0] - sin * axis[1])
			this.offsetY += sign * travel * (sin * axis[0] + cos * axis[1])
		}

		this.#consumed = pulses.length
		this.offsetX += this.driftX
		this.offsetY += this.driftY
	}
}

// Builds a connected-capable camera with sensible defaults overridable per test.
function makeCamera(overrides: Partial<Camera> = {}): Camera {
	const camera = structuredClone(DEFAULT_CAMERA)
	camera.id = 'camera-1'
	camera.name = 'Guide Camera'
	camera.connected = true
	camera.canPulseGuide = true
	camera.frame.width.value = FRAME_WIDTH
	camera.frame.height.value = FRAME_HEIGHT
	camera.bin.x.value = 1
	camera.bin.y.value = 1
	return Object.assign(camera, overrides)
}

// Builds a connected guide-output device.
function makeGuideOutput(overrides: Partial<GuideOutput> = {}): GuideOutput {
	const output = structuredClone(DEFAULT_GUIDE_OUTPUT)
	output.id = 'guide-1'
	output.name = 'Mount'
	output.connected = true
	output.canPulseGuide = true
	return Object.assign(output, overrides)
}

interface Harness {
	readonly client: GuiderClient
	readonly cameraManager: FakeCameraManager
	readonly guideOutputManager: FakeGuideOutputManager
	// PHD2 translation of every native event, in emission order.
	readonly events: PHD2Events[]
	// Every native event, in emission order.
	readonly native: GuidingEvent[]
	readonly camera: Camera
	readonly guideOutput: GuideOutput
	readonly mount: MountSimulator
	frameCount: number
}

// Client options plus an observer registered before the event recorder.
interface HarnessOptions extends Partial<GuiderClientOptions> {
	readonly handler?: GuiderClientHandler
}

// Creates a fresh client wired to fake managers and an event recorder.
function makeHarness({ handler, ...options }: HarnessOptions = {}, tracker: GuideTracker = fixtureStarTracker()): Harness {
	const cameraManager = new FakeCameraManager()
	const guideOutputManager = new FakeGuideOutputManager()
	const events: PHD2Events[] = []
	const native: GuidingEvent[] = []
	const client = new GuiderClient(cameraManager as unknown as CameraManager, guideOutputManager as unknown as GuideOutputManager, tracker, { decodeImage: fixtureImageDecoder, ...options })
	if (handler !== undefined) client.addHandler(handler)
	client.addHandler({
		event: (_client, event) => {
			native.push(event)
			events.push(...phd2EventsOf(event))
		},
	})

	return { client, cameraManager, guideOutputManager, events, native, camera: makeCamera(), guideOutput: makeGuideOutput(), mount: new MountSimulator(), frameCount: 0 }
}

// Connects the harness client to its camera/guide output.
function connect(harness: Harness, options?: GuiderClientConnectOptions) {
	return harness.client.connect(harness.camera, harness.guideOutput, options)
}

// Feeds one already-built BLOB through the captured blob handler and waits until the client has
// fully processed it. Completion is detected by the request for the next exposure, which the client
// only issues after the frame has been processed and any commanded pulse has elapsed; feeding the
// next BLOB earlier would simply be dropped as a concurrent frame. States that stop the exposure
// loop never request another exposure, so a processed frame that produced events also completes.
async function feedBuffer(harness: Harness, buffer: Buffer) {
	const handler = harness.cameraManager.handler
	expect(handler?.blobReceived).toBeDefined()

	const expected = ++harness.frameCount

	for (let attempt = 0; attempt < 100; attempt++) {
		const eventsBefore = harness.native.length
		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		handler!.blobReceived!(harness.camera, buffer, 'raw')

		// Every processed frame emits at least one event while it is being handled, so a short silence
		// means the BLOB arrived while the previous frame was still processing and was dropped: retry.
		let accepted = false

		for (let i = 0; i < 100 && !accepted; i++) {
			accepted = harness.native.length > eventsBefore
			if (!accepted) await Bun.sleep(1)
		}

		if (!accepted) continue

		// The frame is only fully processed once the client asks for the next exposure, which happens
		// after any commanded pulse has elapsed.
		for (let i = 0; i < 10000; i++) {
			if (harness.cameraManager.startExposureCalls.length > exposuresBefore) break
			await Bun.sleep(1)
		}

		const image = harness.client.getStarImage()
		return image !== undefined && image.frame >= expected ? image : undefined
	}

	throw new Error('frame was not processed in time')
}

// Advances the simulated mount with the pulses issued so far, renders the resulting frame and feeds
// it to the client. This closes the loop: the corrections the client commands move the next frame.
async function feedFrame(harness: Harness) {
	harness.mount.advance(harness.guideOutputManager.pulses)
	return await feedBuffer(harness, buildFrameBuffer(harness.mount.offsetX, harness.mount.offsetY))
}

// Feeds a star-free frame, which the client must report as a lost star.
async function feedEmptyFrame(harness: Harness) {
	harness.mount.advance(harness.guideOutputManager.pulses)
	return await feedBuffer(harness, buildFrameBuffer(0, 0, false))
}

// Feeds a frame with explicit star centers, shifted by the current mount offset so closed-loop
// tests can use a three-star field without changing the default two-star geometry.
async function feedStars(harness: Harness, stars: readonly (readonly [number, number] | readonly [number, number, number])[]) {
	harness.mount.advance(harness.guideOutputManager.pulses)
	const shifted = stars.map((star) => {
		const [x, y, flux = STAR_FLUX] = star
		return [x + harness.mount.offsetX, y + harness.mount.offsetY, flux] as const
	})
	return await feedBuffer(harness, buildFrameBufferAt(shifted))
}

// Returns all recorded native events of one type.
function nativeOf<T extends GuidingEvent['type']>(events: readonly GuidingEvent[], type: T) {
	return events.filter((event) => event.type === type) as Extract<GuidingEvent, { type: T }>[]
}

// Returns all recorded PHD2 events of one type.
function eventsOf<T extends PHD2Events['Event']>(events: readonly PHD2Events[], type: T) {
	return events.filter((event) => event.Event === type) as Extract<PHD2Events, { Event: T }>[]
}

let harness: Harness

beforeEach(() => {
	harness = makeHarness()
})

describe('construction', () => {
	test('clamps the search region into the supported pixel range', () => {
		expect(makeHarness({ searchRegion: 4 }).client.getSearchRegion()).toBe(16)
		expect(makeHarness({ searchRegion: 1000 }).client.getSearchRegion()).toBe(128)
		expect(makeHarness({ searchRegion: 80 }).client.getSearchRegion()).toBe(80)
	})

	test('defaults the search region when none or zero is provided', () => {
		expect(makeHarness().client.getSearchRegion()).toBe(64)
		expect(makeHarness({ searchRegion: 0 }).client.getSearchRegion()).toBe(64)
	})

	test('accepts an explicitly configured tracker', () => {
		const tracker = fixtureStarTracker({ filter: { minStarSnr: 8 } })
		expect(makeHarness({}, tracker).client.getAppState()).toBe('Stopped')
	})

	test('applies sticky lock and dither-mode options', () => {
		const sticky = makeHarness({ stickyLockPosition: true, ditherMode: 'spiral' })
		expect(sticky.client.getStickyLockPositionEnabled()).toBeTrue()
		expect(sticky.client.getDitherMode()).toBe('spiral')

		const defaults = makeHarness()
		expect(defaults.client.getStickyLockPositionEnabled()).toBeFalse()
		expect(defaults.client.getDitherMode()).toBe('random')
	})

	test('rejects a calibrator configuration the calibrator itself would reject', () => {
		// The overrides are merged over the calibrator defaults and validated at construction, so an
		// impossible combination fails immediately instead of on the first calibration frame.
		expect(() => makeHarness({ calibrator: { raPulse: 0 } })).toThrowError(/invalid guiding calibrator config/)
		expect(() => makeHarness({ calibrator: { maxRatePxPerMs: 1e-6 } })).toThrowError(/invalid guiding calibrator config/)
		expect(() => makeHarness({ calibrator: { raPulse: 250, decPulse: 250 } })).not.toThrow()
	})

	test('rejects guider tuning the guider itself would reject', () => {
		expect(() => makeHarness({ guider: { correctionSampleCapacity: 0 } })).toThrowError(/invalid guider config/)
		expect(() => makeHarness({ guider: { correctionIntervalMs: -1 } })).toThrowError(/invalid guider config/)
		expect(() => makeHarness({ guider: { correctionIntervalMs: 2000, correctionSampleCapacity: 16, correctionAggregation: 'robust', minMoveRA: 0.3 } })).not.toThrow()
	})

	test('starts stopped, uncalibrated, unpaused and without a lock', () => {
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getPaused()).toBeFalse()
		expect(harness.client.getSettling()).toBeFalse()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getStarImage()).toBeUndefined()
		expect(harness.client.getConnected()).toBeFalse()
	})
})

test('the caller coordinates non-sidereal tracking and lock shift explicitly', () => {
	const tracker = new NonSiderealTracker(fixtureStarTracker())
	const harness = makeHarness({}, tracker)
	const ephemeris = {
		position: (_time: unknown, out: { rightAscension: number; declination: number }) => out,
	}

	expect(harness.client.setLockShiftParams({ rate: [1, 0], axes: 'X/Y' })).toBeTrue()
	expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
	// The integration disables drift and clears its configured rate before arming its tracker.
	harness.client.setLockShiftEnabled(false)
	harness.client.setLockShiftParams({ rate: [0, 0], axes: 'X/Y' })
	tracker.arm(ephemeris, { offsetToImage: () => [0, 0] })
	expect(tracker.state).toBe('armed')
	expect(harness.client.getLockShiftEnabled()).toBeFalse()
	expect(harness.client.getLockShiftParams().rate).toEqual([0, 0])
	// Generic offsets and explicit lock shift may coexist when the caller requests both.
	expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
	expect(harness.client.setLockShiftParams({ rate: [1, 0], axes: 'X/Y' })).toBeTrue()
	tracker.clear()
	expect(tracker.state).toBe('disabled')
})

// Star tracker whose preparation stage stays pending until the test settles it, recording the
// context of every synchronous tracking pass.
function deferredTracker() {
	const base = fixtureStarTracker()
	const contexts: GuideTrackerContext[] = []
	let settle: { resolve: () => void; reject: (error: Error) => void } | undefined
	const tracker: GuideTracker = {
		reset: () => base.reset(),
		select: (result, position) => base.select(result, position),
		commit: () => base.commit(),
		get lastResult() {
			return base.lastResult
		},
		prepare: (frame) => {
			const { promise, resolve, reject } = Promise.withResolvers<void>()
			settle = { resolve, reject }
			return promise.then(() => base.prepare(frame))
		},
		track: (frame, context) => {
			contexts.push(context)
			return base.track(frame, context)
		},
	}

	return {
		tracker,
		contexts,
		get pending() {
			return settle !== undefined
		},
		resolve: () => settle!.resolve(),
		reject: (error: Error) => settle!.reject(error),
	}
}

describe('frame pipeline', () => {
	test('decodes every BLOB with the injected decoder and its transfer encoding', async () => {
		const calls: [Buffer, string][] = []
		const harness = makeHarness({ decodeImage: (data, encoding) => (calls.push([data, encoding]), fixtureImageDecoder(data, encoding)) })
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'base64')
		await waitUntil(() => eventsOf(harness.events, 'LoopingExposures').length === 1, 1000, 1)

		expect(calls).toEqual([[FRAME_BUFFER, 'base64']])
		expect(harness.client.getStarImage()?.frame).toBe(1)
	})

	test('tracks a prepared frame with the guide state read after preparation settles', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		expect(deferred.contexts).toBeEmpty()

		// The lock changes while the frame is being prepared; tracking must see the new search box.
		harness.client.setLockPosition(STAR_A[0], STAR_A[1], true)
		deferred.resolve()
		await waitUntil(() => eventsOf(harness.events, 'LoopingExposures').length === 1, 1000, 1)

		expect(deferred.contexts).toHaveLength(1)
		expect(deferred.contexts[0].searchPosition).toEqual(STAR_A)
		expect(deferred.contexts[0].phase).toBe('selected')
		expect(harness.cameraManager.startExposureCalls).toHaveLength(2)
	})

	test('drops a frame whose camera disconnected while it was being prepared', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		harness.client.disconnect()
		deferred.resolve()
		await Bun.sleep(10)

		expect(deferred.contexts).toBeEmpty()
		expect(eventsOf(harness.events, 'LoopingExposures')).toBeEmpty()
		expect(harness.cameraManager.startExposureCalls).toHaveLength(1)
	})

	test('drops a frame prepared across a stop and restart, and the restarted loop keeps one exposure chain', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		harness.client.stopCapture()
		harness.client.loop()
		// The frame still being prepared owns the chain, so the restart does not expose on its own.
		expect(harness.cameraManager.startExposureCalls).toHaveLength(1)

		deferred.resolve()
		await waitUntil(() => harness.cameraManager.startExposureCalls.length === 2, 1000, 1)

		expect(deferred.contexts).toBeEmpty()
		expect(eventsOf(harness.events, 'LoopingExposures')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Looping')
		harness.client.stopCapture()
	})

	test('drops a frame prepared across a full pause and resume', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		harness.client.setPaused(true, true)
		harness.client.setPaused(false)
		deferred.resolve()
		await waitUntil(() => harness.cameraManager.startExposureCalls.length === 2, 1000, 1)

		expect(deferred.contexts).toBeEmpty()
		expect(eventsOf(harness.events, 'LoopingExposures')).toBeEmpty()
		harness.client.stopCapture()
	})

	test('a frame prepared across a partial pause is still tracked', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		harness.client.setPaused(true, false)
		deferred.resolve()
		await waitUntil(() => eventsOf(harness.events, 'LoopingExposures').length === 1, 1000, 1)

		expect(deferred.contexts).toHaveLength(1)
		harness.client.stopCapture()
	})

	test('a stray BLOB during preparation neither aborts the camera nor makes the next frame stale', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()
		const handler = harness.cameraManager.handler!

		// A missed frame reserves one stale-BLOB drop; the late original consumes it, and the retry's BLOB is
		// accepted and arms another drop for whatever its abort may deliver late.
		await waitUntil(() => eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out')), 10000, 50)
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)

		// The first BLOB during preparation is that late delivery; the second must be dropped without
		// side effects instead of arming a drop for the next exposure's own BLOB.
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		const stops = harness.cameraManager.stopExposureCount
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		expect(harness.cameraManager.stopExposureCount).toBe(stops)

		const starts = harness.cameraManager.startExposureCalls.length
		deferred.resolve()
		await waitUntil(() => harness.cameraManager.startExposureCalls.length === starts + 1, 1000, 1)
		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(1)

		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.contexts.length === 1 && deferred.pending, 1000, 1)
		deferred.resolve()
		await waitUntil(() => eventsOf(harness.events, 'LoopingExposures').length === 2, 1000, 1)
		harness.client.stopCapture()
	})

	test('a rejected preparation raises an Alert and keeps the exposure loop running', async () => {
		const deferred = deferredTracker()
		const harness = makeHarness({}, deferred.tracker)
		connect(harness)
		harness.client.loop()

		harness.cameraManager.handler!.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitUntil(() => deferred.pending, 1000, 1)
		deferred.reject(new Error('detector worker crashed'))
		await waitUntil(() => harness.cameraManager.startExposureCalls.length === 2, 1000, 1)

		expect(deferred.contexts).toBeEmpty()
		expect(eventsOf(harness.events, 'Alert').map((event) => event.Msg)).toContain('guide frame processing failed: detector worker crashed')
		expect(harness.client.getAppState()).toBe('Looping')
	})
})

describe('connect / disconnect', () => {
	test('binds devices, enables blobs and registers a handler', () => {
		expect(connect(harness)).toBeTrue()
		expect(harness.client.id).toBeDefined()
		expect(harness.cameraManager.blobEnabled).toBeTrue()
		expect(harness.cameraManager.handler).toBeDefined()
		expect(harness.client.getConnected()).toBeTrue()
		expect(eventsOf(harness.events, 'ConfigurationChange')).toHaveLength(1)
	})

	test('greets a connecting client with Version and the current AppState', () => {
		connect(harness)

		// PHD2 sends Version as the first message, immediately followed by AppState.
		expect(harness.events[0]).toMatchObject({ Event: 'Version', PHDVersion: '2.6.13', MsgVersion: 1, OverlapSupport: false })
		expect(harness.events[1]).toMatchObject({ Event: 'AppState', State: 'Stopped' })
	})

	test('AppState is not re-emitted on later state transitions', () => {
		connect(harness)
		harness.client.loop()
		harness.client.setPaused(true)
		harness.client.setPaused(false)
		harness.client.stopCapture()

		// Clients track state through the individual lifecycle events after the initial handshake.
		expect(eventsOf(harness.events, 'AppState')).toHaveLength(1)
	})

	test('rejects a second connect while already connected', () => {
		expect(connect(harness)).toBeTrue()
		expect(connect(harness)).toBeFalse()
		expect(harness.cameraManager.enableBlobCount).toBe(1)
	})

	test('getConnected requires both devices to report a live connection', () => {
		connect(harness)
		expect(harness.client.getConnected()).toBeTrue()

		harness.camera.connected = false
		expect(harness.client.getConnected()).toBeFalse()

		harness.camera.connected = true
		harness.guideOutput.connected = false
		expect(harness.client.getConnected()).toBeFalse()
	})

	test('disconnect tears down the session and stops the camera', () => {
		connect(harness)
		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.cameraManager.removeHandlerCount).toBe(1)
		expect(harness.cameraManager.stopExposureCount).toBe(1)
		expect(harness.cameraManager.disableBlobCount).toBe(1)
		expect(harness.client.getConnected()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Stopped')
	})

	test('disconnect on an idle client is a no-op', () => {
		expect(harness.client.disconnect()).toBeFalse()
		expect(harness.cameraManager.stopExposureCount).toBe(0)
	})

	test('a second disconnect after a session is a no-op', () => {
		connect(harness)
		expect(harness.client.loop()).toBeTrue()
		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getConnected()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Stopped')

		const removeHandlerCount = harness.cameraManager.removeHandlerCount
		const stopExposureCount = harness.cameraManager.stopExposureCount
		const disableBlobCount = harness.cameraManager.disableBlobCount
		const eventCount = harness.events.length

		expect(harness.client.disconnect()).toBeFalse()
		expect(harness.cameraManager.removeHandlerCount).toBe(removeHandlerCount)
		expect(harness.cameraManager.stopExposureCount).toBe(stopExposureCount)
		expect(harness.cameraManager.disableBlobCount).toBe(disableBlobCount)
		expect(harness.events.length).toBe(eventCount)
		expect(harness.client.getConnected()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Stopped')
	})

	test('disconnect during an in-flight exposure ignores a late BLOB', async () => {
		connect(harness)
		expect(harness.client.loop()).toBeTrue()

		const handler = harness.cameraManager.handler
		const camera = harness.camera
		const exposuresBefore = harness.cameraManager.startExposureCalls.length

		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.cameraManager.stopExposureCount).toBeGreaterThanOrEqual(1)

		// The cancelled exposure may still deliver its BLOB. The handler reference is the client's,
		// so this is the same callback disconnect unregistered — it must not process the frame or
		// start another capture after the session is gone.
		handler!.blobReceived!(camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)

		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(0)
		expect(harness.guideOutputManager.pulses).toHaveLength(0)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
	})
})

describe('capture control', () => {
	test('startExposureLoop requires a bound camera', () => {
		expect(harness.client.startExposureLoop(2000)).toBeFalse()
		connect(harness)
		expect(harness.client.startExposureLoop(2000)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.at(-1)).toBe(2)
	})

	test('startExposureLoop does not start on a disconnected camera', () => {
		connect(harness)
		harness.camera.connected = false
		expect(harness.client.startExposureLoop(1000)).toBeFalse()
		expect(harness.cameraManager.startExposureCalls).toHaveLength(0)
	})

	test('startExposureLoop keeps the previous cadence for non-positive or non-finite exposures', () => {
		connect(harness)
		harness.client.startExposureLoop(3000)
		harness.client.startExposureLoop(0)
		harness.client.startExposureLoop(Number.NaN)
		expect(harness.cameraManager.startExposureCalls).toEqual([3])
		expect(harness.client.getExposure()).toBe(3000)
	})

	test('startExposureLoop does not start a second exposure while one is in flight', () => {
		connect(harness)
		expect(harness.client.startExposureLoop(1000)).toBeTrue()
		expect(harness.client.startExposureLoop(2000)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls).toEqual([1])
		expect(harness.client.getExposure()).toBe(2000)
	})

	test('startExposureLoop can retry after the camera manager throws', () => {
		connect(harness)
		let attempts = 0
		const startExposure = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			attempts++
			if (attempts === 1) throw new Error('camera start failed')
			startExposure(camera, exposure)
		}

		expect(() => harness.client.startExposureLoop(1000)).toThrowError('camera start failed')
		expect(harness.cameraManager.startExposureCalls).toBeEmpty()
		expect(harness.client.startExposureLoop(1000)).toBeTrue()
		expect(attempts).toBe(2)
		expect(harness.cameraManager.startExposureCalls).toEqual([1])
		harness.client.disconnect()
	})

	test('startExposureLoop from Stopped starts one capture without arming the watchdog', async () => {
		connect(harness)
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.startExposureLoop(1000)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls).toEqual([1])
		expect(harness.client.getAppState()).toBe('Stopped')

		await Bun.sleep(Math.max(3 * harness.client.getExposure(), 5000) + 200)

		expect(harness.cameraManager.startExposureCalls).toEqual([1])
		expect(eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeFalse()
		expect(harness.client.getAppState()).toBe('Stopped')
	})

	test('stopCapture releases an outstanding one-shot exposure from Stopped', () => {
		connect(harness)
		expect(harness.client.startExposureLoop(1000)).toBeTrue()
		const stopsBefore = harness.cameraManager.stopExposureCount

		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.cameraManager.stopExposureCount).toBe(stopsBefore + 1)
		expect(eventsOf(harness.events, 'GuidingStopped')).toBeEmpty()
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toBeEmpty()

		expect(harness.client.startExposureLoop(2000)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls).toEqual([1, 2])
		harness.client.disconnect()
	})

	test('stopCapture stops exposures, returns to Stopped and emits the looping stop', () => {
		connect(harness)
		harness.client.loop()
		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.cameraManager.stopExposureCount).toBeGreaterThanOrEqual(1)
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toHaveLength(1)
		expect(eventsOf(harness.events, 'GuidingStopped')).toHaveLength(0)
	})

	test('stopCapture during a guiding session reports both guiding and looping stops', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getAppState()).toBe('Calibrating')

		expect(harness.client.stopCapture()).toBeTrue()
		// Guiding implies looping in PHD2, so both stop notifications are sent, guiding first.
		expect(eventsOf(harness.events, 'GuidingStopped')).toHaveLength(1)
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toHaveLength(1)

		const stops = harness.events.filter((event) => event.Event === 'GuidingStopped' || event.Event === 'LoopingExposuresStopped')
		expect(stops.map((event) => event.Event)).toEqual(['GuidingStopped', 'LoopingExposuresStopped'])
	})

	test('stopCapture on an already stopped client emits no stop events', () => {
		connect(harness)
		expect(harness.client.stopCapture()).toBeTrue()
		expect(eventsOf(harness.events, 'GuidingStopped')).toHaveLength(0)
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toHaveLength(0)
	})

	test('a repeated stopCapture during guiding emits each stop event only once', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.stopCapture()).toBeTrue()

		expect(harness.client.getAppState()).toBe('Stopped')
		expect(eventsOf(harness.events, 'GuidingStopped')).toHaveLength(1)
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toHaveLength(1)
	})

	test('a late BLOB after stopCapture issues no pulse and starts no exposure', async () => {
		connect(harness)
		harness.client.guide()
		const handler = harness.cameraManager.handler!
		const exposuresBefore = harness.cameraManager.startExposureCalls.length

		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')

		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)

		expect(harness.guideOutputManager.pulses).toHaveLength(0)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
		expect(eventsOf(harness.events, 'GuideStep')).toHaveLength(0)
		expect(eventsOf(harness.events, 'Calibrating')).toHaveLength(0)
	})

	test('stopCapture during settle emits SettleDone with an error', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getSettling()).toBeTrue()

		harness.client.stopCapture()

		const done = eventsOf(harness.events, 'SettleDone')
		expect(done).toHaveLength(1)
		expect(done[0].Status).not.toBe(0)
		expect(done[0].Error).toBe('capture stopped')
		expect(harness.client.getSettling()).toBeFalse()
	})
})

describe('exposure', () => {
	test('setExposure rejects invalid values and keeps the last cadence', () => {
		expect(harness.client.setExposure(0)).toBeFalse()
		expect(harness.client.setExposure(-1)).toBeFalse()
		expect(harness.client.setExposure(Number.POSITIVE_INFINITY)).toBeFalse()
		expect(harness.client.getExposure()).toBe(1000)
	})

	test('setExposure stores the cadence and emits parameter-change events', () => {
		expect(harness.client.setExposure(2.5)).toBeTrue()
		expect(harness.client.getExposure()).toBe(2.5)
		const changes = eventsOf(harness.events, 'GuideParamChange')
		expect(changes.at(-1)).toMatchObject({ Name: 'Exposure', Value: 2.5 })
	})

	test('getExposure returns the requested cadence, not the INDI countdown', () => {
		connect(harness)
		harness.client.setExposure(4000)
		harness.camera.exposure.value = 7
		expect(harness.client.getExposure()).toBe(4000)
		harness.camera.exposure.value = 0
		expect(harness.client.getExposure()).toBe(4000)
	})
})

describe('guide output enable', () => {
	test('toggles output and emits parameter-change events', () => {
		expect(harness.client.getGuideOutputEnabled()).toBeTrue()
		harness.client.setGuideOutputEnabled(false)
		expect(harness.client.getGuideOutputEnabled()).toBeFalse()
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'GuideOutputEnabled', Value: false })
	})
})

describe('guidePulse', () => {
	test('requires a connected guide output, output enabled and a positive finite amount', () => {
		expect(harness.client.guidePulse(100, 'North')).toBeFalse() // not connected

		connect(harness)
		expect(harness.client.guidePulse(0, 'North')).toBeFalse()
		expect(harness.client.guidePulse(Number.NaN, 'North')).toBeFalse()

		harness.client.setGuideOutputEnabled(false)
		expect(harness.client.guidePulse(100, 'North')).toBeFalse()
		expect(harness.guideOutputManager.pulses).toHaveLength(0)
	})

	test('routes a rounded, uppercased pulse to the guide output', () => {
		connect(harness)
		expect(harness.client.guidePulse(149.4, 'East')).toBeTrue()
		expect(harness.guideOutputManager.pulses).toEqual([{ direction: 'EAST', duration: 149 }])
	})

	test('clamps tiny pulse durations up to one millisecond', () => {
		connect(harness)
		expect(harness.client.guidePulse(0.2, 'West')).toBeTrue()
		expect(harness.guideOutputManager.pulses.at(-1)).toEqual({ direction: 'WEST', duration: 1 })
	})
})

describe('handlers', () => {
	test('every handler receives every event and frame in registration order', async () => {
		const calls: string[] = []
		const local = makeHarness()
		local.client.addHandler({ event: (_client, event) => calls.push(`a:${event.type}`), frame: () => calls.push('a:frame') })
		local.client.addHandler({ event: (_client, event) => calls.push(`b:${event.type}`), frame: () => calls.push('b:frame') })
		connect(local)
		local.client.loop()
		await feedFrame(local)
		local.client.stopCapture()

		expect(calls).toContain('a:frame')
		expect(calls.length % 2).toBe(0)
		for (let i = 0; i < calls.length; i += 2) {
			expect(calls[i].startsWith('a:')).toBeTrue()
			expect(calls[i + 1]).toBe(`b:${calls[i].slice(2)}`)
		}
		expect(calls.filter((call) => call !== 'a:frame' && call.startsWith('a:'))).toHaveLength(local.native.length)
	})

	test('a throwing handler neither stops the others nor the exposure loop', async () => {
		const frames: GuideFrameImage[] = []
		const local = makeHarness()
		const fail = () => {
			throw new Error('handler boom')
		}
		local.client.addHandler({ event: fail, frame: fail })
		local.client.addHandler({ frame: (_client, frame) => frames.push(frame) })
		connect(local)
		local.client.loop()
		await feedFrame(local)
		await feedFrame(local)
		local.client.stopCapture()

		expect(frames).toHaveLength(2)
		expect(local.events.length).toBeGreaterThan(0)
	})

	test('a handler is registered once, and removing it is idempotent and safe while it is being called', () => {
		const calls: string[] = []
		const self: GuiderClientHandler = {
			event: (client, event) => {
				calls.push(`self:${event.type}`)
				client.removeHandler(self)
			},
		}
		const twice: GuiderClientHandler = { event: (_client, event) => calls.push(`twice:${event.type}`) }
		harness.client.addHandler(self)
		harness.client.addHandler(twice)
		harness.client.addHandler(twice)

		harness.client.setDeclinationGuideMode('North')
		harness.client.removeHandler(self)
		harness.client.setDeclinationGuideMode('South')
		harness.client.removeHandler(twice)
		harness.client.removeHandler(twice)
		harness.client.setDeclinationGuideMode('Auto')

		expect(calls).toEqual(['self:settingChanged', 'twice:settingChanged', 'twice:settingChanged'])
		expect(eventsOf(harness.events, 'GuideParamChange')).toHaveLength(3)
	})

	test('frames are processed without a frame handler and published once one is added', async () => {
		const frames: GuideFrameImage[] = []
		const local = makeHarness()
		connect(local)
		local.client.loop()

		expect(await feedFrame(local)).toBeDefined()
		const frameHandler: GuiderClientHandler = { frame: (_client, frame) => frames.push(frame) }
		local.client.addHandler(frameHandler)
		expect(await feedFrame(local)).toBeDefined()
		local.client.removeHandler(frameHandler)
		expect(await feedFrame(local)).toBeDefined()
		local.client.stopCapture()

		expect(frames).toHaveLength(1)
		expect(frames[0].frameId).toBe(2)
	})
})

// Quiescence window of every pulse the fake manager recorded, each from its own record instant.
function recordedPulseWindow(manager: FakeGuideOutputManager): GuidePulseQuiescenceWindow | undefined {
	let window: GuidePulseQuiescenceWindow | undefined

	for (let i = 0; i < manager.pulses.length; i++) {
		const next = guidePulseWindow(manager.dispatchedAt[i], manager.pulses[i].duration)
		window = window === undefined ? next : { busyAckDeadline: Math.max(window.busyAckDeadline, next.busyAckDeadline), endsBy: Math.max(window.endsBy, next.endsBy) }
	}

	return window
}

// The client reads its dispatch instant just before calling the manager, which records its own right after,
// so both windows agree within a fraction of a millisecond.
function expectPulseWindow(harness: Harness) {
	const actual = harness.client.pulseQuiescenceWindow()
	const expected = recordedPulseWindow(harness.guideOutputManager)
	expect(actual === undefined).toBe(expected === undefined)
	if (actual === undefined || expected === undefined) return
	expect(Math.abs(actual.busyAckDeadline - expected.busyAckDeadline)).toBeLessThan(1)
	expect(Math.abs(actual.endsBy - expected.endsBy)).toBeLessThan(1)
}

describe('pulse admission', () => {
	test('maxPulseDuration is the rounded largest guider limit, calibration pulse or backlash pulse', () => {
		expect(harness.client.maxPulseDuration()).toBe(Math.max(DEFAULT_GUIDER_CONFIG.maxPulseMsRA, DEFAULT_GUIDER_CONFIG.maxPulseMsDEC))

		const guider = { maxPulseMsRA: 300, maxPulseMsDEC: 400 }
		const local = makeHarness({ guider })
		expect(local.client.maxPulseDuration()).toBe(1300) // calibration pulses, RA lengthened for 60° of declination
		guider.maxPulseMsDEC = 1800.4
		expect(local.client.maxPulseDuration()).toBe(1800)
		guider.maxPulseMsRA = 3000.6
		expect(local.client.maxPulseDuration()).toBe(3001)

		expect(makeHarness({ guider: { maxPulseMsRA: 40, maxPulseMsDEC: 40 }, calibrator: { raPulse: 50, decPulse: 70 } }).client.maxPulseDuration()).toBe(100) // backlash pulse
		expect(makeHarness({ guider: { maxPulseMsRA: 40, maxPulseMsDEC: 40 }, calibrator: { raPulse: 50, decPulse: 700.5 } }).client.maxPulseDuration()).toBe(701)
	})

	test('admitPulses hands out one closed admission at a time with a rounded fixed ceiling', () => {
		expect(harness.client.maxPulseDuration()).toBe(2500)
		expect(harness.client.admitPulses(1000)).toBeUndefined()
		expect(harness.client.admitPulses(2499.4)).toBeUndefined()

		const admission = harness.client.admitPulses(2500.4)!
		expect(admission.maximumDuration).toBe(2500)
		expect(admission.isOpen).toBeFalse()
		expect(harness.client.admitPulses(2500)).toBeUndefined()
		expect(harness.client.admitPulses(5000)).toBeUndefined()

		admission[Symbol.dispose]()
		admission[Symbol.dispose]()
		admission.open()
		expect(admission.isOpen).toBeFalse()

		using next = harness.client.admitPulses(2500)!
		expect(next.maximumDuration).toBe(2500)
		admission[Symbol.dispose]()
		expect(harness.client.admitPulses(2500)).toBeUndefined()
	})

	test('admitPulses throws for a ceiling no pulse could fit, without changing any state', () => {
		for (const ceiling of [Number.NaN, Number.POSITIVE_INFINITY, 0, 0.5, -1]) {
			expect(() => harness.client.admitPulses(ceiling)).toThrow(/invalid pulse ceiling/)
		}

		using admission = harness.client.admitPulses(2500)!
		expect(admission.isOpen).toBeFalse()
	})

	test('guidePulse is refused while the admission is closed or above its ceiling', () => {
		connect(harness)
		using admission = harness.client.admitPulses(2500)!

		expect(harness.client.guidePulse(100, 'North')).toBeFalse()
		admission.open()
		expect(harness.client.guidePulse(2501, 'North')).toBeFalse()
		expect(harness.client.guidePulse(60000, 'East')).toBeFalse()
		expect(harness.client.guidePulse(2500.6, 'East')).toBeFalse()
		expect(harness.guideOutputManager.pulses).toHaveLength(0)
		expect(harness.client.pulseQuiescenceWindow()).toBeUndefined()

		expect(harness.client.guidePulse(2500, 'North')).toBeTrue()
		expect(harness.client.guidePulse(2500.4, 'South')).toBeTrue()
		admission.close()
		expect(harness.client.guidePulse(100, 'West')).toBeFalse()
		expect(harness.guideOutputManager.pulses).toEqual([
			{ direction: 'NORTH', duration: 2500 },
			{ direction: 'SOUTH', duration: 2500 },
		])
	})

	test('the dispatcher of an admission sends every pulse it lets through, and a refused dispatch delivers nothing', () => {
		connect(harness)
		const dispatched: [string, string, number][] = []
		let accept = true
		const admission = harness.client.admitPulses(2500, {
			dispatch: (guideOutput, direction, duration) => {
				dispatched.push([guideOutput.name, direction, duration])
				return accept
			},
		})!

		admission.open()
		expect(harness.client.guidePulse(100.4, 'North')).toBeTrue()
		expect(harness.client.guidePulse(2600, 'East')).toBeFalse()
		expect(dispatched).toEqual([[harness.guideOutput.name, 'NORTH', 100]])
		const window = harness.client.pulseQuiescenceWindow()
		expect(window).toBeDefined()

		accept = false
		expect(harness.client.guidePulse(200, 'West')).toBeFalse()
		expect(dispatched).toHaveLength(2)
		expect(harness.client.pulseQuiescenceWindow()).toEqual(window)
		expect(harness.guideOutputManager.pulses).toHaveLength(0)

		// Once the admission is gone the client sends through the guide output manager again.
		admission[Symbol.dispose]()
		expect(harness.client.guidePulse(300, 'South')).toBeTrue()
		expect(dispatched).toHaveLength(2)
		expect(harness.guideOutputManager.pulses).toEqual([{ direction: 'SOUTH', duration: 300 }])
	})

	test('guidePulse is unbounded without an admission and after it is disposed', () => {
		connect(harness)
		expect(harness.client.guidePulse(60000, 'West')).toBeTrue()

		const admission = harness.client.admitPulses(2500)!
		expect(harness.client.guidePulse(60000, 'West')).toBeFalse()
		admission[Symbol.dispose]()
		expect(harness.client.guidePulse(60000, 'East')).toBeTrue()
		expect(harness.guideOutputManager.pulses.map((pulse) => pulse.duration)).toEqual([60000, 60000])
	})

	test('guidePulse is refused while paused, with and without an admission', () => {
		connect(harness)

		for (const full of [true, false]) {
			harness.client.setPaused(true, full)
			expect(harness.client.guidePulse(100, 'North')).toBeFalse()

			using admission = harness.client.admitPulses(2500)!
			admission.open()
			expect(harness.client.guidePulse(100, 'North')).toBeFalse()

			harness.client.setPaused(false)
			expect(harness.client.guidePulse(100, 'North')).toBeTrue()
		}

		expect(harness.guideOutputManager.pulses).toHaveLength(2)
	})

	test('no guidePulse ever exceeds the ceiling or leaves while paused or closed', () => {
		connect(harness)
		const random = mulberry32(29)
		const ceiling = 2500
		const admission = harness.client.admitPulses(ceiling)!
		const delivered: { readonly duration: number; readonly paused: boolean; readonly open: boolean }[] = []
		const pulse = harness.guideOutputManager.pulse.bind(harness.guideOutputManager)
		harness.guideOutputManager.pulse = (device, direction, duration) => {
			delivered.push({ duration, paused: harness.client.getPaused(), open: admission.isOpen })
			pulse(device, direction, duration)
		}

		for (let i = 0; i < 200; i++) {
			const action = random()

			if (action < 0.05) harness.client.setPaused(true, random() < 0.5)
			else if (action < 0.2) harness.client.setPaused(false)
			else if (action < 0.25) admission.close()
			else if (action < 0.4) admission.open()
			else {
				const amount = (1 - random()) * 3 * ceiling
				const window = harness.client.pulseQuiescenceWindow()
				const accepted = !harness.client.getPaused() && admission.isOpen && Math.max(1, Math.round(amount)) <= ceiling
				expect(harness.client.guidePulse(amount, random() < 0.5 ? 'North' : 'West')).toBe(accepted)
				if (!accepted) expect(harness.client.pulseQuiescenceWindow()).toBe(window)
			}
		}

		admission[Symbol.dispose]()
		expect(delivered.length).toBeGreaterThan(10)
		expect(delivered.every((pulse) => pulse.duration <= ceiling && !pulse.paused && pulse.open)).toBeTrue()
		expectPulseWindow(harness)
	})

	test('pulseQuiescenceWindow keeps the latest deadlines of every delivered pulse', async () => {
		connect(harness)
		expect(harness.client.pulseQuiescenceWindow()).toBeUndefined()

		expect(harness.client.guidePulse(2000, 'North')).toBeTrue()
		expectPulseWindow(harness)
		const long = harness.client.pulseQuiescenceWindow()!

		await Bun.sleep(5)
		expect(harness.client.guidePulse(10, 'West')).toBeTrue()
		expect(harness.client.pulseQuiescenceWindow()).toEqual(long)
		expectPulseWindow(harness)

		harness.client.setPaused(true)
		expect(harness.client.guidePulse(3000, 'North')).toBeFalse()
		expect(harness.client.pulseQuiescenceWindow()).toEqual(long)
	})

	test('every pulse goes through one dispatcher sharing the window arithmetic of the guide output commander', async () => {
		const root = Bun.fileURLToPath(new URL('../../../', import.meta.url))
		const source = await Bun.file(`${root}/src/observation/guiding/client.ts`).text()
		const calls = [...source.matchAll(/guideOutputManager\.pulse\(/g)]
		expect(calls).toHaveLength(1)
		const dispatcher = source.indexOf('\t#dispatchPulse(direction: GuideDirection, duration: number) {')
		expect(dispatcher).toBeGreaterThan(0)
		expect(calls[0].index).toBeGreaterThan(dispatcher)
		expect(calls[0].index).toBeLessThan(source.indexOf('\n\t}\n', dispatcher))
		expect(source).not.toMatch(/\b250\b/)
		expect(source).not.toContain('PULSE_IDLE_MARGIN_MS')

		let scanned = 0

		for await (const path of new Bun.Glob('src/**/*.ts').scan({ cwd: root })) {
			if (path.replaceAll('\\', '/') === 'src/devices/commanders/guideoutput.ts') continue
			expect(await Bun.file(`${root}/${path}`).text()).not.toMatch(/2\s*[*×]\s*GUIDE_PULSE_ACK_MARGIN|GUIDE_PULSE_ACK_MARGIN\s*[*×]\s*2/)
			scanned++
		}

		expect(scanned).toBeGreaterThan(100)
	})
})

describe('declination guide mode', () => {
	test('stores the requested mode and emits parameter-change events', () => {
		expect(harness.client.getDeclinationGuideMode()).toBe('Auto')
		harness.client.setDeclinationGuideMode('North')
		expect(harness.client.getDeclinationGuideMode()).toBe('North')
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'DecGuideMode', Value: 'North' })
	})
})

describe('dither mode', () => {
	test('stores the selected pattern and emits parameter-change events', () => {
		harness.client.setDitherMode('spiral')
		expect(harness.client.getDitherMode()).toBe('spiral')
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'DitherMode', Value: 'spiral' })
	})

	test('dither is rejected without a calibration or active guiding', () => {
		connect(harness)
		expect(harness.client.dither(5)).toBeFalse()
		harness.client.loop()
		expect(harness.client.dither(5)).toBeFalse()
		expect(harness.client.dither(0)).toBeFalse()
	})
})

describe('sticky lock position', () => {
	test('toggles the flag and emits parameter-change events', () => {
		expect(harness.client.setStickyLockPositionEnabled(true)).toBeTrue()
		expect(harness.client.getStickyLockPositionEnabled()).toBeTrue()
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'StickyLockPosition', Value: true })
	})
})

describe('pixel scale', () => {
	test('returns zero without a camera or focal length', () => {
		expect(harness.client.getPixelScale()).toBe(0)
		connect(harness)
		expect(harness.client.getPixelScale()).toBe(0)
	})

	test('derives the scale from focal length and configured pixel size', () => {
		connect(harness, { focalLength: 1000, pixelSize: 5 })
		expect(harness.client.getPixelScale()).toBeCloseTo(pixelScale(5, 1000), 10)
	})

	test('derives focal length from aperture and focal ratio when no focal length is given', () => {
		connect(harness, { aperture: 200, focalRatio: 5, pixelSize: 4 })
		expect(harness.client.getPixelScale()).toBeCloseTo(pixelScale(4, 1000), 10)
	})

	test('prefers camera pixel metadata and scales by binning', () => {
		harness.camera.pixelSize.x = 3.8
		harness.camera.pixelSize.y = 3.8
		harness.camera.bin.x.value = 2
		harness.camera.bin.y.value = 2
		connect(harness, { focalLength: 1000, pixelSize: 5 })
		expect(harness.client.getPixelScale()).toBeCloseTo(pixelScale(3.8 * 2, 1000), 10)
	})

	test('averages asymmetric binned camera pixel metadata', () => {
		harness.camera.pixelSize.x = 3
		harness.camera.pixelSize.y = 5
		harness.camera.bin.x.value = 2
		harness.camera.bin.y.value = 3
		connect(harness, { focalLength: 1000, pixelSize: 4 })
		expect(harness.client.getPixelScale()).toBeCloseTo(pixelScale((3 * 2 + 5 * 3) / 2, 1000), 10)
	})
})

describe('camera metadata', () => {
	test('reports binning and frame size from the active camera', () => {
		harness.camera.bin.x.value = 2
		harness.camera.frame.width.value = 1920
		harness.camera.frame.height.value = 1080
		connect(harness)
		expect(harness.client.getCameraBinning()).toBe(2)
		expect(harness.client.getCameraFrameSize()).toEqual([1920, 1080])
	})

	test('reports zeros without a bound camera', () => {
		expect(harness.client.getCameraBinning()).toBe(0)
		expect(harness.client.getCameraFrameSize()).toEqual([0, 0])
	})
})

describe('calibration data', () => {
	test('returns an empty, uncalibrated snapshot before any solution', () => {
		const data = harness.client.getCalibrationData()
		expect(data.calibrated).toBeFalse()
		expect(data).toMatchObject({ xAngle: 0, xRate: 0, xParity: '+', yAngle: 0, yRate: 0, yParity: '+' })
	})

	test('flipCalibration is rejected without a calibration', () => {
		connect(harness)
		expect(harness.client.flipCalibration()).toBeFalse()
	})

	test('flipCalibration is rejected while calibrating', () => {
		connect(harness)
		expect(harness.client.guide()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.client.getCalibrated()).toBeFalse()

		expect(harness.client.flipCalibration()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(eventsOf(harness.events, 'CalibrationDataFlipped')).toHaveLength(0)
	})
})

describe('lock-shift parameters', () => {
	test('maps the shift axis to the matching rate unit', () => {
		harness.client.setLockShiftParams({ rate: [1, 2], axes: 'X/Y' })
		expect(harness.client.getLockShiftParams().units).toBe('pixels/hr')

		harness.client.setLockShiftParams({ rate: [1, 2], axes: 'RA/Dec' })
		expect(harness.client.getLockShiftParams().units).toBe('arcsec/hr')
	})

	test('stores rate and axis and emits parameter-change events', () => {
		expect(harness.client.setLockShiftParams({ rate: [3, -4], axes: 'X/Y' })).toBeTrue()
		const params = harness.client.getLockShiftParams()
		expect(params.rate).toEqual([3, -4])
		expect(params.axes).toBe('X/Y')
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'LockShiftParams' })
	})

	test('rejects non-finite drift rates and leaves the previous rate untouched', () => {
		harness.client.setLockShiftParams({ rate: [3, -4], axes: 'X/Y' })
		expect(harness.client.setLockShiftParams({ rate: [Number.NaN, 0], axes: 'X/Y' })).toBeFalse()
		expect(harness.client.setLockShiftParams({ rate: [0, Number.POSITIVE_INFINITY], axes: 'X/Y' })).toBeFalse()
		expect(harness.client.getLockShiftParams().rate).toEqual([3, -4])
	})

	test('pixels-per-hour shifting can be enabled without a known pixel scale', () => {
		expect(harness.client.setLockShiftParams({ rate: [1, 1], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		expect(harness.client.getLockShiftEnabled()).toBeTrue()
	})

	test('arcsec-per-hour shifting is rejected when the pixel scale is unknown', () => {
		harness.client.setLockShiftParams({ rate: [10, 10], axes: 'RA/Dec' })
		expect(harness.client.setLockShiftEnabled(true)).toBeFalse()
		expect(harness.client.getLockShiftEnabled()).toBeFalse()
	})

	test('arcsec-per-hour shifting is rejected when changing rates while enabled without a scale', () => {
		harness.client.setLockShiftParams({ rate: [1, 1], axes: 'X/Y' })
		harness.client.setLockShiftEnabled(true)
		expect(harness.client.setLockShiftParams({ rate: [5, 5], axes: 'RA/Dec' })).toBeFalse()
	})

	test('arcsec-per-hour shifting is allowed once a pixel scale is available', () => {
		connect(harness, { focalLength: 1000, pixelSize: 5 })
		harness.client.setLockShiftParams({ rate: [10, 10], axes: 'RA/Dec' })
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
	})
})

describe('mode transitions', () => {
	test('loop requires a connected camera and enters Looping', () => {
		expect(harness.client.loop()).toBeFalse()
		connect(harness)
		harness.camera.connected = false
		expect(harness.client.loop()).toBeFalse()
		harness.camera.connected = true
		expect(harness.client.loop()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Looping')
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThanOrEqual(1)
	})

	test('loop during settle emits SettleDone with an error', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getSettling()).toBeTrue()

		harness.client.loop()

		const done = eventsOf(harness.events, 'SettleDone')
		expect(done).toHaveLength(1)
		expect(done[0].Status).not.toBe(0)
		expect(done[0].Error).toBe('looping started')
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('clearCalibration during settle emits SettleDone with an error', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getSettling()).toBeTrue()

		harness.client.clearCalibration()

		const done = eventsOf(harness.events, 'SettleDone')
		expect(done).toHaveLength(1)
		expect(done[0].Status).not.toBe(0)
		expect(done[0].Error).toBe('calibration cleared')
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('deselectStar during settle emits SettleDone with an error', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getSettling()).toBeTrue()

		harness.client.deselectStar()

		const done = eventsOf(harness.events, 'SettleDone')
		expect(done).toHaveLength(1)
		expect(done[0].Status).not.toBe(0)
		expect(done[0].Error).toBe('guide star deselected')
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('disconnect during settle emits SettleDone with an error', () => {
		connect(harness)
		harness.client.guide()
		expect(harness.client.getSettling()).toBeTrue()

		harness.client.disconnect()

		const done = eventsOf(harness.events, 'SettleDone')
		expect(done).toHaveLength(1)
		expect(done[0].Status).not.toBe(0)
		expect(done[0].Error).toBe('device disconnected')
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('disconnect during calibration discards the incomplete solution', () => {
		connect(harness)
		expect(harness.client.guide()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.client.getCalibrated()).toBeFalse()

		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Stopped')

		expect(connect(harness)).toBeTrue()
		expect(harness.client.guide()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(eventsOf(harness.events, 'StartCalibration')).toHaveLength(2)
	})

	test('guide requires a full connection and starts calibration without a solution', () => {
		expect(harness.client.guide()).toBeFalse()
		connect(harness)
		harness.guideOutput.canPulseGuide = false
		expect(harness.client.guide()).toBeFalse()
		harness.guideOutput.canPulseGuide = true
		harness.camera.connected = false
		expect(harness.client.guide()).toBeFalse()
		harness.camera.connected = true
		expect(harness.client.guide()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(eventsOf(harness.events, 'StartCalibration')).toHaveLength(1)
		expect(eventsOf(harness.events, 'SettleBegin')).toHaveLength(1)
	})

	test('guide without a decoded frame cannot select a star and still starts', () => {
		connect(harness)

		expect(harness.client.guide()).toBeTrue()
		// The auto-selection attempt is a no-op until frames arrive; guiding still starts.
		expect(eventsOf(harness.events, 'StarSelected')).toHaveLength(0)
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getAppState()).toBe('Calibrating')
	})

	test('guide keeps an already selected star instead of reselecting', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		harness.client.setLockPosition(STAR_B[0], STAR_B[1], true)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(harness.client.guide()).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
		expect(eventsOf(harness.events, 'StarSelected')).toHaveLength(0)
		expect(harness.client.getLockPosition()).toEqual([STAR_B[0], STAR_B[1]])
	})

	test('a repeated guide request while still calibrating restarts calibration', () => {
		connect(harness)
		harness.client.guide()
		harness.client.guide()

		// The re-settle shortcut only applies to an established guiding session, never while the
		// calibration is still being solved.
		expect(eventsOf(harness.events, 'StartCalibration')).toHaveLength(2)
		expect(eventsOf(harness.events, 'SettleBegin')).toHaveLength(2)
	})

	test('guiding assistant requires the internal guider to be locked', () => {
		connect(harness)
		expect(harness.client.guide(false)).toBeTrue()
		expect(harness.client.startGuidingAssistant()).toBeFalse()
		expect(nativeOf(harness.native, 'assistantStarted')).toHaveLength(0)
	})

	test('clearCalibration leaves an uncalibrated client and emits configuration changes', () => {
		connect(harness)
		harness.client.clearCalibration()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(eventsOf(harness.events, 'ConfigurationChange').length).toBeGreaterThanOrEqual(1)
	})

	test('setPaused stops exposures on a full pause and resumes capture afterwards', () => {
		connect(harness)
		harness.client.loop()
		const stopsBeforePause = harness.cameraManager.stopExposureCount

		expect(harness.client.setPaused(true)).toBeTrue()
		expect(harness.client.getPaused()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Paused')
		expect(harness.cameraManager.stopExposureCount).toBe(stopsBeforePause + 1)
		expect(eventsOf(harness.events, 'Paused')).toHaveLength(1)

		expect(harness.client.setPaused(false)).toBeTrue()
		expect(harness.client.getPaused()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Looping')
		expect(eventsOf(harness.events, 'Resumed')).toHaveLength(1)
	})

	test('redundant pause and resume requests emit no extra events', () => {
		connect(harness)
		harness.client.loop()

		harness.client.setPaused(true)
		harness.client.setPaused(true)
		expect(eventsOf(harness.events, 'Paused')).toHaveLength(1)

		harness.client.setPaused(false)
		harness.client.setPaused(false)
		expect(eventsOf(harness.events, 'Resumed')).toHaveLength(1)
	})

	test('a partial pause keeps exposures running', () => {
		connect(harness)
		harness.client.loop()
		const stopsBeforePause = harness.cameraManager.stopExposureCount
		harness.client.setPaused(true, false)
		expect(harness.cameraManager.stopExposureCount).toBe(stopsBeforePause)
	})
})

describe('event envelope', () => {
	test('every emitted event carries the local PHD2 envelope fields', () => {
		harness.client.setExposure(2)
		const event = harness.events.at(-1)!
		expect(event.Host).toBe('')
		expect(event.Inst).toBe(1)
		expect(typeof event.Timestamp).toBe('number')
		expect(Number.isFinite(event.Timestamp)).toBeTrue()
	})

	test('a setting change is one native event carrying the local value', () => {
		const before = Date.now()
		harness.client.setDeclinationGuideMode('North')

		const change = nativeOf(harness.native, 'settingChanged').at(-1)!
		expect(change).toMatchObject({ setting: 'decGuideMode', value: 'north-only' })
		expect(change.timestamp).toBeGreaterThanOrEqual(before)
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'DecGuideMode', Value: 'North', Timestamp: change.timestamp / 1000 })
	})

	test('the fast clearing pulse counts toward the longest pulse only while fast recenter is on', () => {
		const local = makeHarness({ calibrator: { maxClearingPulse: 3000 } })
		expect(local.client.maxPulseDuration()).toBe(3000)
		local.client.setFastRecenterEnabled(false)
		expect(local.client.maxPulseDuration()).toBe(DEFAULT_GUIDER_CONFIG.maxPulseMsDEC)
		expect(makeHarness({ fastRecenter: false, calibrator: { maxClearingPulse: 3000 } }).client.maxPulseDuration()).toBe(DEFAULT_GUIDER_CONFIG.maxPulseMsDEC)
		// By default the fast clearing pulse is the guider's RA maximum, so it never raises the longest pulse.
		expect(makeHarness({ guider: { maxPulseMsRA: 1500, maxPulseMsDEC: 1500 } }).client.maxPulseDuration()).toBe(1500)
		expect(makeHarness({ calibrator: { maxDecReturnPulse: 4000 } }).client.maxPulseDuration()).toBe(4000)
		expect(makeHarness({ calibrator: { maxDecReturnPulse: 4000, decReturnEnabled: false } }).client.maxPulseDuration()).toBe(DEFAULT_GUIDER_CONFIG.maxPulseMsDEC)
	})

	test('fast recenter is on by default and toggles with a setting change', () => {
		expect(harness.client.getFastRecenterEnabled()).toBeTrue()
		expect(makeHarness({ fastRecenter: false }).client.getFastRecenterEnabled()).toBeFalse()

		expect(harness.client.setFastRecenterEnabled(false)).toBeTrue()
		expect(harness.client.getFastRecenterEnabled()).toBeFalse()
		expect(nativeOf(harness.native, 'settingChanged').at(-1)).toMatchObject({ setting: 'fastRecenter', value: false })
		expect(eventsOf(harness.events, 'GuideParamChange').at(-1)).toMatchObject({ Name: 'FastRecenter', Value: false })
	})
})

describe('lock position without frames', () => {
	test('findStar returns undefined while no frame has been decoded', () => {
		connect(harness)
		expect(harness.client.findStar()).toBeUndefined()
	})

	test('getStarImage returns undefined while no frame has been decoded', () => {
		connect(harness)
		expect(harness.client.getStarImage()).toBeUndefined()
	})

	test('setLockPosition rejects non-finite coordinates', () => {
		connect(harness)
		expect(harness.client.setLockPosition(Number.NaN, 10)).toBeFalse()
		expect(harness.client.setLockPosition(10, Number.POSITIVE_INFINITY)).toBeFalse()
	})

	test('setLockPosition stores the requested target and emits LockPositionSet without a frame', () => {
		connect(harness)
		expect(harness.client.setLockPosition(123, 45)).toBeTrue()
		expect(harness.client.getLockPosition()).toEqual([123, 45])
		expect(eventsOf(harness.events, 'LockPositionSet').at(-1)).toMatchObject({ X: 123, Y: 45 })
	})
})

describe('frame-driven behavior', () => {
	test('the primary star is the nearest detection inside the search box', async () => {
		const frames: GuideFrameImage[] = []
		const local = makeHarness({
			searchRegion: 64,
			handler: { frame: (_client, frame) => frames.push(frame) },
		})
		connect(local)
		local.client.loop()
		expect(local.client.setLockPosition(70, 70, true)).toBeTrue()

		const half = local.client.getSearchRegion() / 2
		const inside = [70 + half - 1, 70 + half - 1] as const
		const outside = [70 + half + 1, 70] as const
		expect(Math.hypot(outside[0] - 70, outside[1] - 70)).toBeLessThan(Math.hypot(inside[0] - 70, inside[1] - 70))

		await feedBuffer(local, buildFrameBufferAt([inside, outside]))

		const frame = frames.at(-1)!
		expect(starTrackingOf(frame.tracking)?.primary).toBeDefined()
		expect(starTrackingOf(frame.tracking)?.primary!.x).toBeCloseTo(inside[0], 1)
		expect(starTrackingOf(frame.tracking)?.primary!.y).toBeCloseTo(inside[1], 1)
		expect(starTrackingOf(frame.tracking)!.detections).toHaveLength(2)
		local.client.stopCapture()
	})

	test('findTarget and getTargetImage are the generic names of findStar and getStarImage', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)

		const image = harness.client.getTargetImage()
		expect(image).toBeDefined()
		expect(harness.client.getStarImage()).toEqual(image)

		const position = harness.client.findTarget()
		expect(position).toBeDefined()
		expect(harness.client.getLockPosition()).toEqual(position)
		expect(harness.client.findStar()).toEqual(position)
		harness.client.stopCapture()
	})

	test('looping frames emit star metadata with the current frame number', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)

		const looping = eventsOf(harness.events, 'LoopingExposures').at(-1)!
		expect(looping.Frame).toBe(1)
		expect(looping.StarMass).toBeGreaterThan(0)
		expect(Number.isFinite(looping.SNR)).toBeTrue()
		expect(looping.SNR).toBeGreaterThanOrEqual(0)
	})

	test('an injected generic tracker is called once per frame and feeds the overlay without stars', async () => {
		const frames: GuideFrameImage[] = []
		let calls = 0
		let resets = 0
		let lastResult: GuideTrackerResult | undefined
		const tracker: GuideTracker = {
			reset() {
				resets++
				lastResult = undefined
			},
			track(frame) {
				calls++
				lastResult = {
					measurement: { x: 120 + calls, y: 120, confidence: 1 },
					candidateCount: 1,
					acceptedCount: 1,
					qualityScore: 1,
					rejectedReasons: {},
					notes: [`frame_${frame.frameId}`],
				}
				return lastResult
			},
		}
		const local = makeHarness({ handler: { frame: (_client, frame) => frames.push(frame) } }, tracker)
		connect(local)
		local.client.loop()
		const resetsAfterConnect = resets

		await feedBuffer(local, FRAME_BUFFER)
		expect(calls).toBe(1)
		expect(frames.at(-1)?.tracking).toBe(lastResult)
		expect(starTrackingOf(frames.at(-1)?.tracking)).toBeUndefined()

		local.client.findStar()
		expect(calls).toBe(1)
		expect(resets).toBe(resetsAfterConnect + 1)
		local.client.deselectStar()
		expect(resets).toBe(resetsAfterConnect + 2)
		local.client.stopCapture()
	})

	test.each([false, true])('selection uses the injected tracker policy without another tracking pass (decorated=%s)', async (decorated) => {
		let calls = 0
		let resets = 0
		let declined = false
		const result = trackingResultFromStars([{ x: 121, y: 122, snr: 10, flux: 100, hfd: 2 }])
		const frames: GuideFrameImage[] = []
		const base: GuideTracker = {
			reset: () => {
				resets++
			},
			track: () => {
				calls++
				return result
			},
			select: (current, position) => {
				expect(current).toBe(result)
				return declined ? undefined : position === undefined ? [130, 140] : [position[0] + 1, position[1] + 2]
			},
		}
		const tracker = decorated ? new NonSiderealTracker(base) : base
		const local = makeHarness({ handler: { frame: (_client, frame) => frames.push(frame) } }, tracker)
		connect(local)
		local.client.loop()
		try {
			await feedBuffer(local, FRAME_BUFFER)
			const resetsBefore = resets
			declined = true
			// A declined selection must not promote the otherwise valid measurement.
			expect(local.client.findStar()).toBeUndefined()
			expect(resets).toBe(resetsBefore)
			declined = false
			expect(local.client.findStar()).toEqual([130, 140])
			expect(resets).toBe(resetsBefore + 1)
			expect(local.client.setLockPosition(100, 110)).toBeTrue()
			expect(local.client.getLockPosition()).toEqual([101, 112])
			expect(local.client.setLockPosition(100, 110, true)).toBeTrue()
			expect(local.client.getLockPosition()).toEqual([100, 110])
			expect(calls).toBe(1)
			await feedBuffer(local, FRAME_BUFFER)
			expect(frames.at(-1)?.searchPosition).toEqual([101, 112])
			declined = true
			expect(local.client.setLockPosition(90, 95)).toBeTrue()
			expect(local.client.getLockPosition()).toEqual([90, 95])
			expect(calls).toBe(2)
		} finally {
			local.client.stopCapture()
		}
	})

	test.each([false, true])('a tracker without selection uses measurement for findStar and preserves requested coordinates (decorated=%s)', async (decorated) => {
		const result = trackingResultFromStars([{ x: 121, y: 122, snr: 10, flux: 100, hfd: 2 }])
		const base: GuideTracker = { reset: () => {}, track: () => result }
		const local = makeHarness({}, decorated ? new NonSiderealTracker(base) : base)
		connect(local)
		local.client.loop()
		try {
			await feedBuffer(local, FRAME_BUFFER)
			expect(local.client.findStar()).toEqual([121, 122])
			expect(local.client.setLockPosition(90, 95)).toBeTrue()
			expect(local.client.getLockPosition()).toEqual([90, 95])
		} finally {
			local.client.stopCapture()
		}
	})

	test('stellar selection and overlays survive explicit non-sidereal decoration', async () => {
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const frames: GuideFrameImage[] = []
		const local = makeHarness({ handler: { frame: (_client, frame) => frames.push(frame) } }, tracker)
		connect(local)
		local.client.loop()
		try {
			await feedBuffer(local, FRAME_BUFFER)
			const tracking = starTrackingOf(frames.at(-1)?.tracking)!
			expect(local.client.findStar()).toEqual([tracking.selectionPrimary!.x, tracking.selectionPrimary!.y])
			expect(local.client.setLockPosition(STAR_B[0] + 3, STAR_B[1] - 2)).toBeTrue()
			expect(local.client.getLockPosition()![0]).toBeCloseTo(STAR_B[0], 0)
			expect(local.client.getLockPosition()![1]).toBeCloseTo(STAR_B[1], 0)
			expect(tracking.detections.length).toBeGreaterThanOrEqual(2)
		} finally {
			local.client.stopCapture()
		}
	})

	test('accepted looping frames use a strictly increasing frame id', async () => {
		connect(harness)
		harness.client.loop()

		const images: number[] = []
		for (let i = 0; i < 5; i++) {
			const image = (await feedFrame(harness))!
			images.push(image.frame)
			expect(image.frame).toBe(eventsOf(harness.events, 'LoopingExposures').at(-1)!.Frame)
		}

		expect(images).toEqual([1, 2, 3, 4, 5])
		for (let i = 1; i < images.length; i++) expect(images[i]).toBeGreaterThan(images[i - 1])
		harness.client.stopCapture()
	})

	test('a star-free looping frame issues no pulse and keeps exposing', async () => {
		connect(harness)
		harness.client.loop()
		const exposuresBefore = harness.cameraManager.startExposureCalls.length

		await feedEmptyFrame(harness)

		const looping = eventsOf(harness.events, 'LoopingExposures').at(-1)!
		expect(looping.StarMass).toBe(0)
		expect(looping.SNR).toBe(0)
		expect(looping.HFD).toBe(0)
		expect(harness.guideOutputManager.pulses).toHaveLength(0)
		expect(harness.client.getAppState()).toBe('Looping')
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThan(exposuresBefore)
		harness.client.stopCapture()
	})

	test('findStar selects the only valid star and locks onto it', async () => {
		connect(harness)
		harness.client.loop()
		await feedBuffer(harness, buildFrameBufferAt([[120, 120]]))

		const lock = harness.client.findStar()
		expect(lock).toBeDefined()
		expect(lock![0]).toBeCloseTo(120, 0)
		expect(lock![1]).toBeCloseTo(120, 0)
		expect(harness.client.getLockPosition()).toEqual(lock)
		expect(harness.client.getAppState()).toBe('Selected')
		expect(eventsOf(harness.events, 'StarSelected').at(-1)).toMatchObject({ X: lock![0], Y: lock![1] })
		expect(eventsOf(harness.events, 'LockPositionSet').at(-1)).toMatchObject({ X: lock![0], Y: lock![1] })
		harness.client.stopCapture()
	})

	test('findStar prefers an isolated interior star over a brighter edge star', async () => {
		connect(harness)
		harness.client.loop()
		// The edge star is brighter, but still inside the 10 px border margin so the filter keeps it.
		// Selection score weights centrality and isolation above a modest flux advantage.
		await feedBuffer(
			harness,
			buildFrameBufferAt([
				[18, 18, STAR_FLUX * 1.4],
				[120, 120, STAR_FLUX],
			]),
		)

		const lock = harness.client.findStar()
		expect(lock).toBeDefined()
		expect(lock![0]).toBeCloseTo(120, 0)
		expect(lock![1]).toBeCloseTo(120, 0)
		expect(harness.client.getAppState()).toBe('Selected')
		harness.client.stopCapture()
	})

	test('findStar ignores a rejected nearest detection inside the search box', async () => {
		connect(harness)
		harness.client.loop()
		expect(harness.client.setLockPosition(70, 70, true)).toBeTrue()
		await feedBuffer(
			harness,
			buildFrameBufferAt([
				[70, 70, 0.5],
				[100, 100, STAR_FLUX],
			]),
		)

		const lock = harness.client.findStar()
		expect(lock).toBeDefined()
		expect(lock![0]).toBeCloseTo(100, 0)
		expect(lock![1]).toBeCloseTo(100, 0)
		harness.client.stopCapture()
	})

	test('findStar rejects a double star instead of promoting either component', async () => {
		connect(harness)
		harness.client.loop()
		// 8 px is below the 12 px neighbor-distance floor, so both detections are double_star.
		await feedBuffer(
			harness,
			buildFrameBufferAt([
				[120, 120],
				[128, 120],
			]),
		)

		expect(harness.client.findStar()).toBeUndefined()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getAppState()).toBe('Looping')
		expect(eventsOf(harness.events, 'StarSelected')).toBeEmpty()
		expect(eventsOf(harness.events, 'LockPositionSet')).toBeEmpty()
		harness.client.stopCapture()
	})

	test('getStarImage crops a square ROI sized by the search region', async () => {
		connect(harness)
		harness.client.loop()
		const image = (await feedFrame(harness))!

		expect(image.width).toBe(64)
		expect(image.height).toBe(64)
		expect(image.frame).toBe(1)
		expect(image.pixels.length).toBe(64 * 64)
		expect(image.star_pos.x).toBeGreaterThanOrEqual(0)
		expect(image.star_pos.x).toBeLessThan(64)
		expect(image.star_pos.y).toBeGreaterThanOrEqual(0)
		expect(image.star_pos.y).toBeLessThan(64)
	})

	test('non-exact setLockPosition snaps to the nearest detected star', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)

		expect(harness.client.setLockPosition(STAR_B[0] + 3, STAR_B[1] - 2)).toBeTrue()
		const lock = harness.client.getLockPosition()!
		expect(lock[0]).toBeCloseTo(STAR_B[0], 0)
		expect(lock[1]).toBeCloseTo(STAR_B[1], 0)
	})

	test('exact setLockPosition keeps the requested coordinates even with a detected frame', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)

		expect(harness.client.setLockPosition(40, 200, true)).toBeTrue()
		expect(harness.client.getLockPosition()).toEqual([40, 200])
	})

	test('deselectStar drops the lock and returns to plain looping', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		harness.client.setLockPosition(STAR_B[0], STAR_B[1], true)
		expect(harness.client.getLockPosition()).toBeDefined()

		harness.client.deselectStar()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getAppState()).toBe('Looping')
	})
})

describe.skipIf(isTimeConsumingTestSkipped())('frame processing robustness', () => {
	// Waits until the recorded LoopingExposures count grows past a baseline.
	async function waitForLoopingExposures(target: number) {
		for (let i = 0; i < 1000; i++) {
			if (eventsOf(harness.events, 'LoopingExposures').length >= target) return
			await Bun.sleep(1)
		}
		throw new Error('expected looping exposures were not emitted in time')
	}

	test('ignores a BLOB from a camera that is not the bound device', async () => {
		connect(harness)
		harness.client.loop()
		const handler = harness.cameraManager.handler!
		const other = makeCamera({ id: 'camera-other', name: 'Other Camera' })

		handler.blobReceived!(other, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)

		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(0)
		expect(harness.client.getStarImage()).toBeUndefined()
		expect(harness.guideOutputManager.pulses).toHaveLength(0)
		harness.client.stopCapture()
	})

	test('drops a concurrent BLOB while a previous frame is still being processed', async () => {
		connect(harness)
		harness.client.loop()
		const handler = harness.cameraManager.handler!

		// Two BLOBs delivered back-to-back: the second must be dropped because the first is still
		// decoding, so only one frame is processed and the stateful guider is not mutated twice.
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')

		await waitForLoopingExposures(1)
		// Give any erroneously-spawned second processing a chance to surface before asserting.
		await Bun.sleep(20)

		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(1)
		expect(harness.client.getStarImage()!.frame).toBe(1)
	})

	test('a failed decode clears the cached star image instead of reusing stale pixels', async () => {
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.getStarImage()).toBeDefined()

		const before = eventsOf(harness.events, 'LoopingExposures').length
		const handler = harness.cameraManager.handler!
		// An undecodable BLOB still advances the looping frame, but must not leave a stale image behind.
		handler.blobReceived!(harness.camera, Buffer.from('not a valid fits or xisf payload'), 'raw')

		await waitForLoopingExposures(before + 1)
		expect(harness.client.getStarImage()).toBeUndefined()
	})

	test('an event handler throw does not stop the exposure loop', async () => {
		const cameraManager = new FakeCameraManager()
		const guideOutputManager = new FakeGuideOutputManager()
		const events: PHD2Events[] = []
		const native: GuidingEvent[] = []
		const client = new GuiderClient(cameraManager as unknown as CameraManager, guideOutputManager as unknown as GuideOutputManager, fixtureStarTracker(), { decodeImage: fixtureImageDecoder })
		client.addHandler({
			event: (_client, event) => {
				native.push(event)
				events.push(...phd2EventsOf(event))
				throw new Error('handler boom')
			},
		})
		const local: Harness = { client, cameraManager, guideOutputManager, events, native, camera: makeCamera(), guideOutput: makeGuideOutput(), mount: new MountSimulator(), frameCount: 0 }

		connect(local)
		expect(local.client.loop()).toBeTrue()
		await feedFrame(local)
		const eventsAfterFirst = events.length
		expect(eventsAfterFirst).toBeGreaterThan(0)

		await feedFrame(local)
		expect(events.length).toBeGreaterThan(eventsAfterFirst)
		expect(local.client.getAppState()).toBe('Looping')
		expect(local.client.getStarImage()?.frame).toBe(2)
		local.client.stopCapture()
	})

	test('a disconnected camera does not receive watchdog retries', async () => {
		connect(harness)
		harness.client.loop()
		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(exposuresBefore).toBeGreaterThan(0)

		harness.camera.connected = false
		await Bun.sleep(Math.max(3 * harness.client.getExposure(), 5000) + 200)

		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
		expect(eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeFalse()
		harness.client.stopCapture()
	})

	test('a missing guide frame retries the exposure after the watchdog', async () => {
		connect(harness)
		harness.client.loop()
		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(exposuresBefore).toBeGreaterThan(0)

		for (let i = 0; i < 200 && eventsOf(harness.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		const alerts = eventsOf(harness.events, 'Alert')
		expect(alerts.some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThan(exposuresBefore)
		harness.client.stopCapture()
	})

	test('a late BLOB after the exposure watchdog does not start a second capture chain', async () => {
		connect(harness)
		harness.client.loop()
		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(exposuresBefore).toBeGreaterThan(0)

		for (let i = 0; i < 200 && eventsOf(harness.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		expect(eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeTrue()
		const exposuresAfterRetry = harness.cameraManager.startExposureCalls.length
		expect(exposuresAfterRetry).toBeGreaterThan(exposuresBefore)

		const loopingBefore = eventsOf(harness.events, 'LoopingExposures').length
		const handler = harness.cameraManager.handler!
		// Past the previous one-cadence quarantine: a delayed original transfer still must not
		// become the retry's BLOB and start a second capture chain.
		await Bun.sleep(harness.client.getExposure() + 50)
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(50)

		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(loopingBefore)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresAfterRetry)
		expect(harness.client.getStarImage()).toBeUndefined()

		await feedBuffer(harness, FRAME_BUFFER)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresAfterRetry + 1)
		expect(harness.client.getStarImage()?.frame).toBe(1)

		await feedBuffer(harness, FRAME_BUFFER)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresAfterRetry + 2)
		expect(harness.client.getStarImage()?.frame).toBe(2)
		harness.client.stopCapture()
	})

	test('repeated watchdog misses keep out-of-order BLOBs on one capture chain', async () => {
		connect(harness)
		harness.client.loop()
		const startsBefore = harness.cameraManager.startExposureCalls.length
		const stopsBefore = harness.cameraManager.stopExposureCount

		for (let i = 0; i < 300 && eventsOf(harness.events, 'Alert').length < 2; i++) {
			await Bun.sleep(50)
		}

		expect(eventsOf(harness.events, 'Alert').filter((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toHaveLength(2)
		expect(harness.cameraManager.startExposureCalls.length).toBe(startsBefore + 2)
		expect(harness.cameraManager.stopExposureCount).toBe(stopsBefore + 2)

		const handler = harness.cameraManager.handler!
		const startsAfterRetries = harness.cameraManager.startExposureCalls.length
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)
		expect(eventsOf(harness.events, 'LoopingExposures')).toBeEmpty()
		expect(harness.cameraManager.startExposureCalls.length).toBe(startsAfterRetries)

		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitForLoopingExposures(1)
		for (let i = 0; i < 100 && harness.cameraManager.startExposureCalls.length === startsAfterRetries; i++) {
			await Bun.sleep(1)
		}

		expect(harness.cameraManager.stopExposureCount).toBe(stopsBefore + 3)
		expect(harness.cameraManager.startExposureCalls.length).toBe(startsAfterRetries + 1)

		const loopingAfterRecovery = eventsOf(harness.events, 'LoopingExposures').length
		const startsAfterRecovery = harness.cameraManager.startExposureCalls.length
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)
		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(loopingAfterRecovery)
		expect(harness.cameraManager.startExposureCalls.length).toBe(startsAfterRecovery)

		await feedBuffer(harness, FRAME_BUFFER)
		expect(eventsOf(harness.events, 'LoopingExposures')).toHaveLength(loopingAfterRecovery + 1)
		expect(harness.cameraManager.startExposureCalls.length).toBe(startsAfterRecovery + 1)
		harness.client.stopCapture()
	})

	test('after a watchdog miss recovers, each later exposure keeps the BLOB it delivers after its exposure time', async () => {
		connect(harness)
		harness.client.loop()

		for (let i = 0; i < 200 && eventsOf(harness.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		const handler = harness.cameraManager.handler!
		// The timed-out original, dropped; then the retry's BLOB, accepted, which aborts nothing outstanding.
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)
		handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
		await waitForLoopingExposures(1)

		// Each next exposure's BLOB arrives once its exposure time has passed: kept the first time, with no watchdog retry,
		// as a mount whose guide frames come late after one miss would otherwise lose every other frame.
		for (let frame = 2; frame <= 4; frame++) {
			const starts = harness.cameraManager.startExposureCalls.length
			await Bun.sleep(harness.client.getExposure() + 50)
			handler.blobReceived!(harness.camera, FRAME_BUFFER, 'raw')
			await waitForLoopingExposures(frame)
			for (let i = 0; i < 100 && harness.cameraManager.startExposureCalls.length === starts; i++) await Bun.sleep(1)
			expect(harness.cameraManager.startExposureCalls.length).toBe(starts + 1)
		}

		expect(eventsOf(harness.events, 'Alert').filter((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toHaveLength(1)
		harness.client.stopCapture()
	})

	test('a timeout Alert that stops capture does not start a replacement exposure', async () => {
		const local = makeHarness({
			handler: {
				event: (client, event) => {
					if (event.type === 'alert' && event.severity === 'warning' && event.message.includes('timed out')) client.stopCapture()
				},
			},
		})
		connect(local)
		local.client.loop()
		const exposuresBefore = local.cameraManager.startExposureCalls.length

		for (let i = 0; i < 200 && eventsOf(local.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		expect(eventsOf(local.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeTrue()
		expect(local.client.getAppState()).toBe('Stopped')
		expect(local.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
	})

	test('a timeout Alert that restarts capture owns the only replacement exposure', async () => {
		let restarted = false
		const local = makeHarness({
			handler: {
				event: (client, event) => {
					if (!restarted && event.type === 'alert' && event.severity === 'warning' && event.message.includes('timed out')) {
						restarted = true
						client.stopCapture()
						client.loop()
					}
				},
			},
		})
		connect(local)
		local.client.loop()
		const exposuresBefore = local.cameraManager.startExposureCalls.length

		for (let i = 0; i < 200 && eventsOf(local.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		expect(restarted).toBeTrue()
		expect(local.client.getAppState()).toBe('Looping')
		expect(local.cameraManager.startExposureCalls.length).toBe(exposuresBefore + 1)
		local.client.stopCapture()
	})

	test('a timeout Alert that disconnects does not start a replacement exposure', async () => {
		const local = makeHarness({
			handler: {
				event: (client, event) => {
					if (event.type === 'alert' && event.severity === 'warning' && event.message.includes('timed out')) client.disconnect()
				},
			},
		})
		connect(local)
		local.client.loop()
		const exposuresBefore = local.cameraManager.startExposureCalls.length

		for (let i = 0; i < 200 && eventsOf(local.events, 'Alert').length === 0; i++) {
			await Bun.sleep(50)
		}

		expect(eventsOf(local.events, 'Alert').some((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))).toBeTrue()
		expect(local.client.getConnected()).toBeFalse()
		expect(local.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
	})
})

describe.skipIf(isTimeConsumingTestSkipped())('closed-loop calibration and guiding', () => {
	// Upper bound on the frames a calibration run may consume before the test gives up. The simulated
	// mount converges in about 14, so this only guards against a run that never completes.
	const MAX_CALIBRATION_FRAMES = 40
	// Frames fed after calibration so the guider finishes averaging its lock reference (the guider
	// default is 6) before a test asserts on measured errors.
	const LOCK_AVERAGING_FRAMES = 8
	// Settle parameters that complete as soon as the frame is inside tolerance, so tests do not wait
	// out the ten-second PHD2 default.
	const IMMEDIATE_SETTLE = { pixels: 5, time: 0, timeout: 5 } as const
	// Per-test timeout, in milliseconds. A closed-loop run feeds tens of frames, each waiting for the
	// commanded pulse to elapse before the next exposure is requested.
	const CLOSED_LOOP_TIMEOUT = 30000
	// Exponential smoothing factor the guider applies to the reported average distance, matching
	// PHD2's Guider::UpdateCurrentDistance.
	const AVG_DIST_ALPHA = 0.3
	// Calibrator overrides that cut the pulses a session has to command. Almost all of its wall time is
	// the client sleeping out those pulses, and their total is the required travel divided by the mount
	// rate. The clearing move only exists to undo the right ascension leg on a real mount, so dropping
	// it removes a third of the pulses without affecting the solve. The travel thresholds keep their
	// defaults: shortening them to a single sample per leg leaves the solved camera angle at the mercy
	// of the centroid error over a seven-pixel baseline.
	const FAST_CALIBRATION = { clearingMoveEnabled: false } as const
	// Synthetic TT epoch used by the local non-sidereal providers below. Each test's time factory
	// anchors its first capture at this epoch, so the short linear trajectories remain deterministic
	// without depending on the wall-clock date.
	const NON_SIDEREAL_JD0 = 2460000

	// Builds a time factory and an ephemeris clocked to the client's Unix-millisecond timestamps.
	function nonSiderealClock() {
		let epochMillis: number | undefined
		const timestamps: number[] = []

		return {
			timestamps,
			timeFactory: (timestampMillis: number) => {
				timestamps.push(timestampMillis)
				epochMillis ??= timestampMillis
				return time(NON_SIDEREAL_JD0, (timestampMillis - epochMillis) / 1000 / DAYSEC, Timescale.TT)
			},
			secondsAt: (captureTime: Time) => (toJulianDay(captureTime) - NON_SIDEREAL_JD0) * DAYSEC,
		}
	}

	// Builds a synchronous linear RA/DEC source. Rates are radians per second and the source writes
	// into the output object supplied by the tracker, matching the production ephemeris contract.
	function linearNonSiderealEphemeris(clock: ReturnType<typeof nonSiderealClock>, eastRate: number = 1e-6, northRate: number = -0.5e-6) {
		return {
			position: (captureTime: Time, out: { rightAscension: number; declination: number }) => {
				const seconds = clock.secondsAt(captureTime)
				out.rightAscension = seconds * eastRate
				out.declination = seconds * northRate
				return out
			},
		}
	}

	// Maps local east/north radians into image pixels with a known one-million-pixel-per-radian
	// scale, making the expected target offset directly readable in integration diagnostics.
	const linearNonSiderealTransform = {
		offsetToImage: ([east, north]: readonly [number, number]) => [east * 1e6, north * 1e6] as const,
	}

	// Creates a dedicated harness, runs a full calibration against its simulated mount and returns it
	// while the client is guiding. Every test owns its harness so the sessions, which spend nearly all
	// of their wall time asleep waiting for commanded pulses, can run concurrently without sharing
	// state through the module-level harness.
	async function calibrateAndGuide(options: HarnessOptions = {}, connectOptions?: GuiderClientConnectOptions, tracker: GuideTracker = fixtureStarTracker()) {
		const harness = makeHarness({ ...options, calibrator: FAST_CALIBRATION }, tracker)
		await calibrate(harness, connectOptions)
		return harness
	}

	// Connects the harness, starts looping and calibrates against its simulated mount until it guides.
	async function calibrate(harness: Harness, connectOptions?: GuiderClientConnectOptions) {
		connect(harness, connectOptions)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) return
		}

		throw new Error('calibration did not converge against the simulated mount')
	}

	// Feeds enough frames for the guider to finish averaging its lock reference.
	async function establishLockReference(harness: Harness) {
		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) await feedFrame(harness)
	}

	function statefulTracker() {
		const calibrationPositions = [
			[100, 100],
			[108, 100],
			[116, 100],
			[116, 108],
			[116, 116],
		] as const
		let calibrationFrame = 0
		let committedPosition: readonly [number, number] | undefined
		let pendingPosition: readonly [number, number] | undefined
		let targetOffset: readonly [number, number] | undefined
		let lastResult: GuideTrackerResult | undefined
		let commitCount = 0

		const tracker: GuideTracker = {
			reset() {
				calibrationFrame = 0
				committedPosition = undefined
				pendingPosition = undefined
				lastResult = undefined
			},
			get lastResult() {
				return lastResult
			},
			track(_frame, context) {
				const position = context.phase === 'calibrating' ? calibrationPositions[Math.min(calibrationFrame++, calibrationPositions.length - 1)] : (committedPosition ?? [116, 116])
				const result: GuideTrackerResult = {
					measurement: { x: position[0], y: position[1], confidence: 1 },
					candidateCount: 1,
					acceptedCount: 1,
					qualityScore: 1,
					rejectedReasons: {},
					notes: [],
					targetOffset: context.phase === 'guiding' ? targetOffset : undefined,
				}
				pendingPosition = position
				lastResult = result
				return result
			},
			commit() {
				if (pendingPosition === undefined) return
				committedPosition = pendingPosition
				pendingPosition = undefined
				commitCount++
			},
		}

		return {
			tracker,
			commitCount: () => commitCount,
			setTargetOffset: (offset: readonly [number, number] | undefined) => {
				targetOffset = offset
			},
		}
	}

	// Dither size, in pixels. Large enough that the resulting pulses dwarf the sub-pixel corrections
	// the guider keeps issuing, and small enough to stay well inside the maximum frame jump.
	const DITHER_AMOUNT_PX = 3
	// Frames fed after a dither: the walk is spread by aggressiveness and hysteresis, and callers
	// that assert on the next frames need the star inside the deadband, not on the 5 px settle edge.
	const DITHER_SETTLE_FRAMES = 28
	// Band the accumulated pulse time on the driven axis must fall into, as a fraction of the duration
	// the standalone conversion computes. The guider approaches the shifted target asymptotically and
	// stops inside its minimum-move deadband, so it always commands slightly less than the closed form;
	// the band is still tight enough to catch a wrong rate, a wrong unit or a missing axis projection.
	const DITHER_PULSE_BAND = [0.6, 1.3] as const
	// Largest share of the driven axis' total pulse time the orthogonal axis may accumulate. The
	// residual corrections there are sub-pixel while the dither itself is DITHER_AMOUNT_PX.
	const CROSS_AXIS_PULSE_RATIO = 0.25
	// Pulse ceiling handed to the standalone conversion, matching the guider's own axis maximum.
	const MAX_DITHER_PULSE_MS = 2000

	// Rebuilds the calibration fields the standalone conversion reads from the solution the client
	// itself published, so the comparison uses the very calibration the guider is guiding with.
	function solvedCalibration(harness: Harness) {
		const { xRate, yRate, xParity, yParity } = harness.client.getCalibrationData()

		return {
			ra: { ratePxPerMs: xRate, direction: xParity === '+' ? 'WEST' : 'EAST' },
			dec: { ratePxPerMs: yRate, direction: yParity === '+' ? 'NORTH' : 'SOUTH' },
		} as unknown as GuidingCalibrationResult
	}

	// Collapses recorded pulses into signed milliseconds per axis, positive towards west and north.
	function axisPulseTotals(pulses: readonly PulseRecord[]) {
		let ra = 0
		let dec = 0

		for (const { direction, duration } of pulses) {
			if (direction === 'WEST') ra += duration
			else if (direction === 'EAST') ra -= duration
			else if (direction === 'NORTH') dec += duration
			else dec -= duration
		}

		return [ra, dec] as const
	}

	// Names the direction a signed axis total corresponds to, so it can be compared with a plan.
	function pulseDirection(total: number, positive: GuideDirectionRA | GuideDirectionDEC, negative: GuideDirectionRA | GuideDirectionDEC) {
		return total > 0 ? positive : negative
	}

	// Commands one dither, feeds the frames the guider needs to reach the shifted target and returns
	// the reported image-space offset together with the pulses the correction consumed.
	async function ditherAndSettle(harness: Harness, amount: number) {
		const from = harness.guideOutputManager.pulses.length
		expect(harness.client.dither(amount, false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < DITHER_SETTLE_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getSettling()) continue
			const step = eventsOf(harness.events, 'GuideStep').at(-1)
			if (step !== undefined && Math.hypot(step.dx, step.dy) < 1) break
		}

		const { dx, dy } = eventsOf(harness.events, 'GuidingDithered').at(-1)!
		return { dx, dy, totals: axisPulseTotals(harness.guideOutputManager.pulses.slice(from)) }
	}

	// Lock-target displacement, in pixels, large enough that the right ascension share of it asks for
	// a pulse longer than the guider's 2000 ms maximum on the very first guided frame, even after the
	// hysteresis filter has damped it. At the simulated mount rate that takes a target well outside
	// the frame, which is fine: the star itself never moves, so nothing else about the frame changes.
	const LARGE_LOCK_OFFSET_PX = 250

	// Returns a displacement of `distance` pixels pointing from the star currently locked towards the
	// far side of it, that is, directly away from the other synthetic star. Moving the lock along it
	// keeps the locked star the one nearest to the new target, so the guider does not switch stars.
	function offsetAwayFromOtherStar(harness: Harness, lockX: number, lockY: number, distance: number) {
		const ax = STAR_A[0] + harness.mount.offsetX
		const ay = STAR_A[1] + harness.mount.offsetY
		const bx = STAR_B[0] + harness.mount.offsetX
		const by = STAR_B[1] + harness.mount.offsetY
		const lockedOnA = Math.hypot(lockX - ax, lockY - ay) <= Math.hypot(lockX - bx, lockY - by)
		const dx = lockedOnA ? ax - bx : bx - ax
		const dy = lockedOnA ? ay - by : by - ay
		const length = Math.hypot(dx, dy)
		return [(distance * dx) / length, (distance * dy) / length] as const
	}

	test('calibration fails when guide pulses do not move the star', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		harness.mount.advance = () => {}

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toBeEmpty()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		expect(harness.client.getAppState()).not.toBe('Calibrating')
		harness.client.stopCapture()
	})

	test('calibration fails when the guide star is too close to the frame edge', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		// Inside the 10 px quality border, inside the 12 px calibration edge margin.
		const nearEdge = buildFrameBufferAt([[11, 120]])
		await feedBuffer(harness, nearEdge)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedBuffer(harness, nearEdge)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationFailed').at(-1)!.Reason).toMatch(/edge/i)
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		harness.client.stopCapture()
	})

	test('calibration fails if the guide star is lost mid-run', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		await feedFrame(harness)

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedEmptyFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toBeEmpty()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		expect(harness.client.getAppState()).not.toBe('Calibrating')
		harness.client.stopCapture()
	})

	test('calibration fails when the star does not travel far enough', async () => {
		const harness = makeHarness({
			calibrator: { ...FAST_CALIBRATION, minNetRaTravelPx: 100, maxRaSteps: 3 },
		})
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedFrame(harness)
		}

		const failed = eventsOf(harness.events, 'CalibrationFailed')
		expect(failed.length).toBeGreaterThan(0)
		expect(failed.at(-1)!.Reason).toMatch(/travel/i)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toBeEmpty()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		harness.client.stopCapture()
	})

	test('calibration fails after too many consecutive bad frames', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		await feedFrame(harness)

		for (let i = 0; i < 2; i++) await feedEmptyFrame(harness)
		expect(eventsOf(harness.events, 'CalibrationFailed')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Calibrating')

		await feedFrame(harness)
		expect(eventsOf(harness.events, 'CalibrationFailed')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Calibrating')

		for (let i = 0; i < 8 && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedEmptyFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationFailed').at(-1)!.Reason).toMatch(/unusable|bad/i)
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		harness.client.stopCapture()
	})

	test('calibration fails when a frame jumps farther than the allowed step', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		await feedFrame(harness)
		await feedFrame(harness)

		// 12 px plus the pending calibration pulse is outside maxFrameJumpPx (12). The star is
		// still in the frame, so the calibrator classifies this as a rejected jump rather than
		// a lost star even when the match radius equals the jump threshold.
		harness.mount.offsetX += 12
		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationFailed').at(-1)!.Reason).toMatch(/jump/i)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toBeEmpty()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		harness.client.stopCapture()
	})

	test('calibration fails when RA and DEC move the star along the same image axis', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.mount.decAxis = RA_AXIS
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'CalibrationFailed').at(-1)!.Reason).toMatch(/parallel|singular|motion|edge/i)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toBeEmpty()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		harness.client.stopCapture()
	})

	test('calibration clearing returns the star near the origin before the DEC leg', async () => {
		const harness = makeHarness()
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		let clearingDistance: number | undefined
		for (let i = 0; i < 80; i++) {
			await feedFrame(harness)
			const startedDec = eventsOf(harness.events, 'Calibrating').find((event) => event.State === 'decForwardPulse' || event.State === 'decForwardMeasure')
			if (startedDec !== undefined) {
				clearingDistance = Math.hypot(startedDec.dx, startedDec.dy)
				break
			}
			if (harness.client.getCalibrated() || eventsOf(harness.events, 'CalibrationFailed').length > 0) break
		}

		expect(clearingDistance).toBeDefined()
		expect(clearingDistance!).toBeLessThan(6)
		harness.client.stopCapture()
	})

	test('calibration recovers the simulated mount rate and camera angle on both axes', async () => {
		const harness = await calibrateAndGuide()

		const calibration = harness.client.getCalibrationData()
		expect(calibration.calibrated).toBeTrue()
		expect(calibration.xRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 3)
		expect(calibration.yRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 3)
		// Both axes are recovered with the camera rotation baked in, and stay orthogonal.
		expect(calibration.xAngle).toBeCloseTo(MOUNT_ANGLE, 1)
		expect(Math.abs(calibration.yAngle - calibration.xAngle)).toBeCloseTo(PIOVERTWO, 1)

		expect(eventsOf(harness.events, 'StartCalibration')).toHaveLength(1)
		expect(eventsOf(harness.events, 'CalibrationFailed')).toBeEmpty()
		expect(eventsOf(harness.events, 'Calibrating').length).toBeGreaterThan(1)
		expect(eventsOf(harness.events, 'CalibrationComplete')).toHaveLength(1)
		expect(eventsOf(harness.events, 'StartGuiding')).toHaveLength(1)
		expect(harness.client.getAppState()).toBe('Guiding')
		// The default calibration pulse moves the star farther than StarTracker's normal 6 px
		// association radius, so at least one progress frame proves calibration used its jump budget.
		expect(eventsOf(harness.events, 'Calibrating').some((event) => Math.hypot(event.dx, event.dy) > 6)).toBeTrue()
	})

	test('commits every accepted lock initialization sample for a stateful tracker', async () => {
		const state = statefulTracker()
		const harness = await calibrateAndGuide({}, undefined, state.tracker)
		const commitsBeforeInitialization = state.commitCount()

		await establishLockReference(harness)

		expect(state.commitCount() - commitsBeforeInitialization).toBe(LOCK_AVERAGING_FRAMES)
	})

	test('does not commit a frame rejected by the target envelope', async () => {
		const state = statefulTracker()
		const harness = await calibrateAndGuide({}, undefined, state.tracker)
		await establishLockReference(harness)
		const commitsBeforeRejectedFrame = state.commitCount()

		state.setTargetOffset([1000, 0])
		await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(state.commitCount()).toBe(commitsBeforeRejectedFrame)
	})

	test('a tracker-supplied target envelope stops guiding before any pulse leaves it', async () => {
		const base = fixtureStarTracker()
		const override: { envelope?: GuideTargetEnvelope } = {}
		const tracker: GuideTracker = {
			reset: () => base.reset(),
			get lastResult() {
				return base.lastResult
			},
			track: (frame, context) => {
				const result = base.track(frame, context)
				return override.envelope === undefined ? result : { ...result, targetEnvelope: override.envelope }
			},
			select: (result, position) => base.select(result, position),
			commit: () => base.commit(),
		}
		const harness = await calibrateAndGuide({}, undefined, tracker)
		await establishLockReference(harness)
		expect(harness.client.getAppState()).toBe('Guiding')

		// An extended-object tracker would publish this when the lock target nears the detector edge.
		override.envelope = { minX: 0, maxX: 4, minY: 0, maxY: 4, marginPx: 4 }
		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		harness.client.stopCapture()
	})

	test('calibration with mild measurement jitter still recovers rate and angle', async () => {
		const harness = makeHarness({ calibrator: { ...FAST_CALIBRATION, maxFrameJumpPx: 12 } })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			harness.mount.advance(harness.guideOutputManager.pulses)
			const jitterX = i % 2
			const jitterY = (i + 1) % 2
			await feedBuffer(harness, buildFrameBuffer(harness.mount.offsetX + jitterX, harness.mount.offsetY + jitterY))
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		const calibration = harness.client.getCalibrationData()
		expect(calibration.xRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 2)
		expect(calibration.yRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 2)
		expect(Math.abs(calibration.xAngle - MOUNT_ANGLE)).toBeLessThan(0.2)
		expect(eventsOf(harness.events, 'CalibrationFailed')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('calibration learns an inverted RA axis and later corrections reduce the error', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.mount.raPolarity = -1
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		const calibration = harness.client.getCalibrationData()
		expect(calibration.xRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 3)
		expect(Math.cos(calibration.xAngle - MOUNT_ANGLE)).toBeCloseTo(-1, 1)
		expect(harness.client.getAppState()).toBe('Guiding')

		await establishLockReference(harness)
		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(distances[0]).toBeGreaterThan(1.5)
		expect(distances[1]).toBeLessThan(distances[0])
		expect(distances.at(-1)!).toBeLessThan(distances[0])
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a flux change at a fixed centroid is not treated as motion', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const brighter = buildFrameBufferAt([
			[STAR_A[0] + harness.mount.offsetX, STAR_A[1] + harness.mount.offsetY, STAR_FLUX * 2],
			[STAR_B[0] + harness.mount.offsetX, STAR_B[1] + harness.mount.offsetY, STAR_FLUX * 2 * SECONDARY_STAR_FLUX_RATIO],
		])
		await feedBuffer(harness, brighter)

		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(1)
		expect(step.RADuration).toBe(0)
		expect(step.DECDuration).toBe(0)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a settled lock with a stationary mount issues no useful pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(-4)
		expect(steps).toHaveLength(4)
		for (const step of steps) {
			expect(step.RADuration).toBe(0)
			expect(step.DECDuration).toBe(0)
			expect(Math.hypot(step.dx, step.dy)).toBeLessThan(1)
		}
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a small RA shift reports image error with matching magnitude and sign', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		expect(Number.isFinite(lock[0])).toBeTrue()
		expect(Number.isFinite(lock[1])).toBeTrue()

		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		const shift = 3
		harness.mount.offsetX += RA_AXIS[0] * shift
		harness.mount.offsetY += RA_AXIS[1] * shift
		await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep')
		expect(steps.length).toBe(stepsBefore + 1)
		const step = steps.at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeGreaterThan(shift - 1.5)
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(shift + 1.5)
		expect(step.dx * RA_AXIS[0] + step.dy * RA_AXIS[1]).toBeGreaterThan(shift - 1.5)
	})

	test('a half-pixel RA shift is visible in the reported image error', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		const shift = 0.5
		harness.mount.offsetX += RA_AXIS[0] * shift
		harness.mount.offsetY += RA_AXIS[1] * shift
		await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep')
		expect(steps.length).toBe(stepsBefore + 1)
		const step = steps.at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeGreaterThan(0.2)
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(1)
		expect(step.dx * RA_AXIS[0] + step.dy * RA_AXIS[1]).toBeGreaterThan(0.2)
	})

	test('a correction pulse reduces the error on the next frame', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(distances[0]).toBeGreaterThan(1.5)
		expect(distances[1]).toBeLessThan(distances[0])
		expect(distances.at(-1)!).toBeLessThan(distances[0])
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('constant RA drift remains trackable across cumulative displacement', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const from = harness.guideOutputManager.pulses.length
		harness.mount.driftX = RA_AXIS[0] * 1.5
		harness.mount.driftY = RA_AXIS[1] * 1.5

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		const pulses = harness.guideOutputManager.pulses.slice(from)
		let ra = 0
		let dec = 0
		for (const { direction, duration } of pulses) {
			if (direction === 'WEST' || direction === 'EAST') ra += duration
			else dec += duration
		}

		expect(ra).toBeGreaterThan(0)
		expect(dec).toBeLessThan(ra * 0.4)
		expect(distances.at(-1)!).toBeLessThan(8)
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('constant DEC drift is corrected without a matching RA pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const from = harness.guideOutputManager.pulses.length
		harness.mount.driftX = DEC_AXIS[0] * 1.5
		harness.mount.driftY = DEC_AXIS[1] * 1.5

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		const pulses = harness.guideOutputManager.pulses.slice(from)
		let ra = 0
		let dec = 0
		for (const { direction, duration } of pulses) {
			if (direction === 'WEST' || direction === 'EAST') ra += duration
			else dec += duration
		}

		expect(dec).toBeGreaterThan(0)
		expect(ra).toBeLessThan(dec * 0.4)
		expect(distances.at(-1)!).toBeLessThan(8)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('diagonal drift is corrected on both axes without running away', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const from = harness.guideOutputManager.pulses.length
		harness.mount.driftX = RA_AXIS[0] * 1.2 + DEC_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2 + DEC_AXIS[1] * 1.2

		const distances: number[] = []
		const raDurations: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
			raDurations.push(step.RADuration)
		}

		const pulses = harness.guideOutputManager.pulses.slice(from)
		expect(pulses.some((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')).toBeTrue()
		expect(pulses.some((pulse) => pulse.direction === 'NORTH' || pulse.direction === 'SOUTH')).toBeTrue()
		expect(distances.at(-1)!).toBeLessThan(8)
		expect(Math.max(...distances)).toBeLessThan(12)
		expect(raDurations.at(-1)!).toBeLessThanOrEqual(Math.max(...raDurations.slice(0, 3)) + 200)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('equal and opposite RA errors produce opposite pulses', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const originX = harness.mount.offsetX
		const originY = harness.mount.offsetY

		harness.mount.offsetX = originX + RA_AXIS[0] * 3
		harness.mount.offsetY = originY + RA_AXIS[1] * 3
		const fromPos = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		const posRA = harness.guideOutputManager.pulses.slice(fromPos).filter((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')
		expect(posRA.length).toBeGreaterThan(0)
		expect(posRA[0].duration).toBeGreaterThan(0)

		harness.mount.offsetX = originX - RA_AXIS[0] * 3
		harness.mount.offsetY = originY - RA_AXIS[1] * 3
		const fromNeg = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		const negRA = harness.guideOutputManager.pulses.slice(fromNeg).filter((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')
		expect(negRA.length).toBeGreaterThan(0)
		expect(negRA[0].duration).toBeGreaterThan(0)
		expect(negRA[0].direction).not.toBe(posRA[0].direction)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('recalibrating clears the previous solution before the new run', async () => {
		const harness = await calibrateAndGuide()
		expect(harness.client.getCalibrated()).toBeTrue()
		const previous = harness.client.getCalibrationData()

		expect(harness.client.guide(true, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(eventsOf(harness.events, 'StartCalibration').length).toBeGreaterThan(1)

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		const next = harness.client.getCalibrationData()
		expect(next.calibrated).toBeTrue()
		expect(next.xRate).toBeCloseTo(previous.xRate, 2)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a failed recalibration leaves the client uncalibrated', async () => {
		const harness = await calibrateAndGuide()
		expect(harness.client.getCalibrated()).toBeTrue()

		expect(harness.client.guide(true, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Calibrating')

		harness.mount.advance = () => {}

		for (let i = 0; i < MAX_CALIBRATION_FRAMES && eventsOf(harness.events, 'CalibrationFailed').length === 0; i++) {
			await feedFrame(harness)
		}

		expect(eventsOf(harness.events, 'CalibrationFailed').length).toBeGreaterThan(0)
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).not.toBe('Guiding')
		expect(harness.client.getAppState()).not.toBe('Calibrating')
		harness.client.stopCapture()
	})

	test('lock averaging issues no correction pulses', async () => {
		const harness = await calibrateAndGuide()
		const pulsesAtGuideStart = harness.guideOutputManager.pulses.length
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length

		// Default lockAveragingFrames is 6; stay strictly inside that window so the first
		// guiding frames cannot yet close the loop.
		for (let i = 0; i < 5; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(stepsBefore)
		expect(steps.length).toBe(5)
		for (const step of steps) {
			expect(step.RADuration).toBe(0)
			expect(step.DECDuration).toBe(0)
		}
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesAtGuideStart)
	})

	test('disabling guide output keeps frames but sends no INDI pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setGuideOutputEnabled(false)
		expect(harness.client.getGuideOutputEnabled()).toBeFalse()

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(stepsBefore)
		expect(steps.length).toBe(4)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(steps.some((step) => Math.hypot(step.dx, step.dy) > 0.5)).toBeTrue()
		for (const step of steps) {
			expect(step.RADuration).toBe(0)
			expect(step.DECDuration).toBe(0)
		}
	})

	test('re-enabling guide output resumes pulses from the new measurement', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setGuideOutputEnabled(false)
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		harness.client.setGuideOutputEnabled(true)
		harness.mount.driftX = 0
		harness.mount.driftY = 0
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('declination mode Off issues no DEC pulse while RA still guides', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setDeclinationGuideMode('Off')
		expect(harness.client.getDeclinationGuideMode()).toBe('Off')
		expect(harness.client.getLockPosition()).toBeDefined()

		const from = harness.guideOutputManager.pulses.length
		harness.mount.driftX = RA_AXIS[0] * 0.8 + DEC_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8 + DEC_AXIS[1] * 0.8
		for (let i = 0; i < 6; i++) await feedFrame(harness)

		const pulses = harness.guideOutputManager.pulses.slice(from)
		expect(pulses.some((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')).toBeTrue()
		expect(pulses.some((pulse) => pulse.direction === 'NORTH' || pulse.direction === 'SOUTH')).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getLockPosition()).toBeDefined()
	})

	test('re-enabling Auto declination after Off does not dump a stale DEC pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const originX = harness.mount.offsetX
		const originY = harness.mount.offsetY

		// A measured DEC error fills the DEC filter while Auto is still active.
		harness.mount.offsetX = originX + DEC_AXIS[0] * 6
		harness.mount.offsetY = originY + DEC_AXIS[1] * 6
		const fromError = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		const errorDEC = harness.guideOutputManager.pulses.slice(fromError).filter((pulse) => pulse.direction === 'NORTH' || pulse.direction === 'SOUTH')
		expect(errorDEC.length).toBeGreaterThan(0)
		expect(errorDEC[0].duration).toBeGreaterThan(100)

		harness.client.setDeclinationGuideMode('Off')
		for (let i = 0; i < 3; i++) {
			harness.mount.advance(harness.guideOutputManager.pulses)
			harness.mount.offsetX = originX
			harness.mount.offsetY = originY
			await feedBuffer(harness, buildFrameBuffer(originX, originY))
		}

		harness.client.setDeclinationGuideMode('Auto')
		const from = harness.guideOutputManager.pulses.length
		harness.mount.advance(harness.guideOutputManager.pulses)
		harness.mount.offsetX = originX
		harness.mount.offsetY = originY
		await feedBuffer(harness, buildFrameBuffer(originX, originY))

		const dumped = harness.guideOutputManager.pulses.slice(from).filter((pulse) => pulse.direction === 'NORTH' || pulse.direction === 'SOUTH')
		expect(dumped.reduce((sum, pulse) => sum + pulse.duration, 0)).toBeLessThan(errorDEC[0].duration * 0.3)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('declination mode North issues only NORTH pulses', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setDeclinationGuideMode('North')
		expect(harness.client.getDeclinationGuideMode()).toBe('North')

		const from = harness.guideOutputManager.pulses.length
		// Star drifting opposite the north-pulse axis asks for a NORTH correction.
		harness.mount.driftX = -DEC_AXIS[0] * 1.5
		harness.mount.driftY = -DEC_AXIS[1] * 1.5
		for (let i = 0; i < 6; i++) await feedFrame(harness)

		const northBound = harness.guideOutputManager.pulses.slice(from)
		expect(northBound.some((pulse) => pulse.direction === 'NORTH')).toBeTrue()
		expect(northBound.some((pulse) => pulse.direction === 'SOUTH')).toBeFalse()

		const after = harness.guideOutputManager.pulses.length
		harness.mount.driftX = DEC_AXIS[0] * 1.5
		harness.mount.driftY = DEC_AXIS[1] * 1.5
		for (let i = 0; i < 6; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.slice(after).some((pulse) => pulse.direction === 'SOUTH')).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('declination mode South issues only SOUTH pulses', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setDeclinationGuideMode('South')
		expect(harness.client.getDeclinationGuideMode()).toBe('South')

		const from = harness.guideOutputManager.pulses.length
		// Star drifting along the north-pulse axis asks for a SOUTH correction.
		harness.mount.driftX = DEC_AXIS[0] * 1.5
		harness.mount.driftY = DEC_AXIS[1] * 1.5
		for (let i = 0; i < 6; i++) await feedFrame(harness)

		const southBound = harness.guideOutputManager.pulses.slice(from)
		expect(southBound.some((pulse) => pulse.direction === 'SOUTH')).toBeTrue()
		expect(southBound.some((pulse) => pulse.direction === 'NORTH')).toBeFalse()

		const after = harness.guideOutputManager.pulses.length
		harness.mount.driftX = -DEC_AXIS[0] * 1.5
		harness.mount.driftY = -DEC_AXIS[1] * 1.5
		for (let i = 0; i < 6; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.slice(after).some((pulse) => pulse.direction === 'NORTH')).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('changing the declination mode does not drop the lock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const lock = harness.client.getLockPosition()!

		harness.client.setDeclinationGuideMode('Off')
		expect(harness.client.getDeclinationGuideMode()).toBe('Off')
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)

		harness.client.setDeclinationGuideMode('North')
		harness.client.setDeclinationGuideMode('Auto')
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)
		expect(harness.client.getAppState()).toBe('Guiding')

		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
	})

	test('a modest DEC reversal is held back by the converted backlash threshold', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		// Drive DEC far enough that the guider commits to north and records lastDecDirection.
		harness.mount.driftX = DEC_AXIS[0] * 0.5
		harness.mount.driftY = DEC_AXIS[1] * 0.5
		for (let i = 0; i < 8; i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.some((pulse) => pulse.direction === 'NORTH')).toBeTrue()

		// Let the hysteresis filter decay so the reverse is measured against a near-zero filtered DEC.
		harness.mount.driftX = 0
		harness.mount.driftY = 0
		for (let i = 0; i < 8; i++) await feedFrame(harness)

		// 0.25 px is above the 0.14 px DEC deadband but below the 0.32 px backlash accumulation
		// threshold. After converting those pixel defaults into milliseconds, the first reverse
		// frames must not pulse south; without the conversion a 0.32 ms accum threshold would let
		// them through immediately and excite DEC backlash.
		const from = harness.guideOutputManager.pulses.length
		harness.mount.driftX = -DEC_AXIS[0] * 0.25
		harness.mount.driftY = -DEC_AXIS[1] * 0.25
		for (let i = 0; i < 2; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.slice(from).some((pulse) => pulse.direction === 'SOUTH')).toBeFalse()
	})

	test('flipping the calibration rotates the solved axes by half a turn', async () => {
		const harness = await calibrateAndGuide()

		const before = harness.client.getCalibrationData()
		expect(harness.client.flipCalibration()).toBeTrue()
		const after = harness.client.getCalibrationData()

		expect(after.xRate).toBeCloseTo(before.xRate, 6)
		expect(Math.cos(after.xAngle - before.xAngle)).toBeCloseTo(-1, 6)
		expect(eventsOf(harness.events, 'CalibrationDataFlipped')).toHaveLength(1)
	})

	test('guiding after a calibration flip still reduces error on a matching mount', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.flipCalibration()).toBeTrue()
		harness.mount.raPolarity = -1
		harness.mount.decPolarity = -1

		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(distances[0]).toBeGreaterThan(1.5)
		expect(distances[1]).toBeLessThan(distances[0])
		expect(distances.at(-1)!).toBeLessThan(distances[0])
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a calibration exported from one client guides another one without calibrating', async () => {
		const context = { declination: 0, pierSide: 'EAST' } as const
		const first = makeHarness({ calibrator: FAST_CALIBRATION })
		first.client.setCalibrationContext(context)
		await calibrate(first)

		const record = first.client.exportCalibration()!
		expect(record.context).toEqual(context)
		expect(record.calibration).toEqual(nativeOf(first.native, 'calibrationCompleted')[0].calibration)
		expect(first.client.restoreCalibration(record, context).status).toBe('busy')

		const second = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(second)
		second.client.loop()
		await feedFrame(second)
		expect(second.client.restoreCalibration(record, context).status).toBe('direct')
		expect(nativeOf(second.native, 'calibrationRestored')).toHaveLength(1)
		expect(second.client.exportCalibration()).toBe(record)
		expect(second.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(second.client.getAppState()).toBe('Guiding')
		expect(nativeOf(second.native, 'calibrationStarted')).toHaveLength(0)

		await establishLockReference(second)
		second.mount.offsetX += RA_AXIS[0] * 3
		second.mount.offsetY += RA_AXIS[1] * 3
		const distances: number[] = []

		for (let i = 0; i < 8; i++) {
			await feedFrame(second)
			const step = nativeOf(second.native, 'guideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(distances[0]).toBeGreaterThan(1.5)
		expect(distances.at(-1)!).toBeLessThan(distances[0] / 2)
	})

	test('a calibration lengthens its RA steps for the declination of the mount, unless its guide rate follows it', async () => {
		const compensated = makeHarness({ calibrator: FAST_CALIBRATION })
		compensated.client.setCalibrationContext({ declination: 60 * DEG2RAD, pierSide: 'WEST' })
		compensated.mount.raScale = 0.5
		await calibrate(compensated)
		expect(compensated.guideOutputManager.pulses.find((pulse) => pulse.direction === 'WEST')?.duration).toBe(1300)

		const following = makeHarness({ calibrator: FAST_CALIBRATION, declinationCompensation: false })
		following.client.setCalibrationContext({ declination: 60 * DEG2RAD, pierSide: 'WEST' })
		await calibrate(following)
		expect(following.guideOutputManager.pulses.find((pulse) => pulse.direction === 'WEST')?.duration).toBe(650)
	})

	test('reassessing for another declination scales the RA response the guider corrects with', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.client.setCalibrationContext({ declination: 0, pierSide: 'WEST' })
		await calibrate(harness)
		await establishLockReference(harness)

		const before = harness.client.getCalibrationData()
		const generation = harness.client.getCalibrationGeneration()
		const reassessed = harness.client.reassessCalibration({ declination: 60 * DEG2RAD, pierSide: 'WEST' })
		expect(reassessed.status).toBe('transformed')
		expect(harness.client.getCalibrationData().xRate).toBeCloseTo(before.xRate * 0.5, 9)
		expect(harness.client.getCalibrationData().yRate).toBeCloseTo(before.yRate, 12)
		expect(harness.client.getCalibrationGeneration()).toBe(generation + 1)
		expect(harness.client.getAppState()).toBe('Guiding')
		// The source stays as measured.
		expect(harness.client.exportCalibration()!.calibration.ra.ratePxPerMs).toBeCloseTo(before.xRate, 12)

		harness.mount.raScale = 0.5
		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3
		const distances: number[] = []

		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = nativeOf(harness.native, 'guideStep').at(-1)!
			expect(step.calibrationGeneration).toBe(generation + 1)
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(distances.at(-1)!).toBeLessThan(distances[0] / 2)
	})

	test('reassessing for a context that cannot be trusted drops the calibration but keeps its source', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.client.setCalibrationContext({ declination: 0, pierSide: 'EAST' })
		await calibrate(harness)
		const source = harness.client.exportCalibration()

		expect(harness.client.reassessCalibration({ declination: 0 })).toEqual({ status: 'insufficientEvidence', reasons: ['pierSideUnknown'] })
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Selected')
		expect(harness.client.exportCalibration()).toBe(source)

		// Back in a known context the source applies again.
		expect(harness.client.reassessCalibration({ declination: 0, pierSide: 'WEST' }).status).toBe('transformed')
		expect(harness.client.getCalibrated()).toBeTrue()

		harness.client.clearCalibration()
		expect(harness.client.exportCalibration()).toBeUndefined()
	})

	test('a rotation of the guide image is checked by one pulse and its return, then guided with the sense found', async () => {
		for (const sense of [1, -1] as const) {
			const harness = makeHarness({ calibrator: FAST_CALIBRATION })
			harness.client.setCalibrationContext({ declination: 0, pierSide: 'WEST', rotatorAngle: 100 })
			await calibrate(harness)
			await establishLockReference(harness)
			const before = harness.client.getCalibrationData()

			// The rotator turned 40°; the guide image turned with the sense the test chose, which the client does not know.
			harness.mount.rotation = sense * 40 * DEG2RAD
			harness.client.setCalibrationRotation({ kind: 'turning' })
			const reassessed = harness.client.reassessCalibration({ declination: 0, pierSide: 'WEST', rotatorAngle: 140 })
			expect(reassessed).toMatchObject({ status: 'transformed', transformations: ['rotation'], rotatorChange: 40 })
			expect(harness.client.getDirectionCheckPending()).toBeTrue()
			const pulses = harness.guideOutputManager.pulses.length

			for (let i = 0; i < 3; i++) await feedFrame(harness)

			const [checked] = nativeOf(harness.native, 'calibrationDirectionChecked')
			expect(checked).toMatchObject({ sense, expected: sense === 1 })
			expect(checked.angleError).toBeLessThan(5)
			expect(checked.rateRatio).toBeCloseTo(1, 1)
			// One RA pulse out and one back, nothing else, during the check.
			expect(harness.guideOutputManager.pulses.slice(pulses).map(({ direction }) => direction)).toEqual([before.xParity === '+' ? 'WEST' : 'EAST', before.xParity === '+' ? 'EAST' : 'WEST'])
			expect(harness.client.getDirectionCheckPending()).toBeFalse()
			expect(Math.cos(harness.client.getCalibrationData().xAngle - before.xAngle - sense * 40 * DEG2RAD)).toBeCloseTo(1, 3)
			expect(harness.client.getAppState()).toBe('Guiding')

			await establishLockReference(harness)
			harness.mount.offsetX += 3
			harness.mount.offsetY -= 2
			const distances: number[] = []

			for (let i = 0; i < 8; i++) {
				await feedFrame(harness)
				const step = nativeOf(harness.native, 'guideStep').at(-1)!
				distances.push(Math.hypot(step.dx, step.dy))
			}

			expect(distances.at(-1)!).toBeLessThan(distances[0] / 2)
		}
	}, 60000)

	test('a guide image that did not turn as either sense fails the check and calibrates again', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.client.setCalibrationContext({ declination: 0, pierSide: 'WEST', rotatorAngle: 100 })
		await calibrate(harness)
		await establishLockReference(harness)

		// The rotator reports 40° but the guide image turned 90°: a sync the caller could not see.
		harness.mount.rotation = 90 * DEG2RAD
		harness.client.setCalibrationRotation({ kind: 'turning', sense: 1 })
		harness.client.reassessCalibration({ declination: 0, pierSide: 'WEST', rotatorAngle: 140 })

		for (let i = 0; i < 3; i++) await feedFrame(harness)

		expect(nativeOf(harness.native, 'calibrationDirectionCheckFailed')).toHaveLength(1)
		expect(nativeOf(harness.native, 'calibrationDirectionChecked')).toHaveLength(0)
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.exportCalibration()).toBeUndefined()
	}, 30000)

	test('a guide image that does not turn with the rotator is never rotated nor checked', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.client.setCalibrationContext({ declination: 0, pierSide: 'WEST', rotatorAngle: 100 })
		await calibrate(harness)

		harness.client.setCalibrationRotation({ kind: 'fixed' })
		expect(harness.client.reassessCalibration({ declination: 0, pierSide: 'WEST', rotatorAngle: 140 }).status).toBe('direct')
		expect(harness.client.getDirectionCheckPending()).toBeFalse()
	})

	test('a hand flip flips the source with its pier side, so a reassessment does not undo it', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		harness.client.setCalibrationContext({ declination: 0, pierSide: 'EAST' })
		await calibrate(harness)
		const measured = harness.client.getCalibrationData()

		expect(harness.client.flipCalibration()).toBeTrue()
		expect(harness.client.exportCalibration()!.context.pierSide).toBe('WEST')
		expect(harness.client.reassessCalibration({ declination: 0, pierSide: 'WEST' }).status).toBe('direct')
		expect(Math.cos(harness.client.getCalibrationData().xAngle - measured.xAngle)).toBeCloseTo(-1, 9)
	})

	test('flip and DEC mode keep the dithered lock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		const dithered = harness.client.getLockPosition()!

		expect(harness.client.flipCalibration()).toBeTrue()
		harness.client.setDeclinationGuideMode('North')

		for (let i = 0; i < 3; i++) await feedFrame(harness)

		const lock = harness.client.getLockPosition()!
		expect(lock[0]).toBeCloseTo(dithered[0], 1)
		expect(lock[1]).toBeCloseTo(dithered[1], 1)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('caller invalidates a non-sidereal transform on calibration flip before further correction', async () => {
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = await calibrateAndGuide(
			{
				handler: {
					event: (_client, event) => {
						if (event.type === 'calibrationFlipped') tracker.onCalibrationChanged()
					},
				},
			},
			undefined,
			tracker,
		)
		await establishLockReference(harness)
		let providerCalls = 0
		const ephemeris = {
			position: (_time: unknown, out: { rightAscension: number; declination: number }) => {
				providerCalls++
				out.rightAscension = providerCalls * 1e-6
				out.declination = 0
				return out
			},
		}

		tracker.arm(ephemeris, { offsetToImage: ([east, north]) => [east * 1e6, north * 1e6] })
		expect(tracker.state).toBe('armed')
		await feedFrame(harness)
		expect(providerCalls).toBeGreaterThan(0)
		expect(tracker.state).toBe('active')

		expect(harness.client.flipCalibration()).toBeTrue()
		expect(tracker.state).toBe('faulted')
		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		expect(harness.guideOutputManager.pulses).toHaveLength(pulsesBefore)
		expect(tracker.lastResult?.measurement).toBeUndefined()

		tracker.onCalibrationChanged({ offsetToImage: ([east, north]) => [-east * 1e6, north * 1e6] })
		await feedFrame(harness)
		expect(tracker.state).toBe('active')
		expect(tracker.lastResult?.measurement).toBeDefined()

		harness.client.stopCapture()
		tracker.clear()
		expect(tracker.state).toBe('disabled')
	})

	test('the caller clears non-sidereal sources after stopping or returning to looping', async () => {
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = await calibrateAndGuide({}, undefined, tracker)
		await establishLockReference(harness)
		const ephemeris = {
			position: (_time: unknown, out: { rightAscension: number; declination: number }) => out,
		}
		const transform = { offsetToImage: () => [0, 0] as const }

		tracker.arm(ephemeris, transform)
		await feedFrame(harness)
		expect(tracker.state).toBe('active')
		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		tracker.clear()
		expect(tracker.state).toBe('disabled')

		tracker.arm(ephemeris, transform)
		expect(harness.client.loop()).toBeTrue()
		tracker.clear()
		expect(tracker.state).toBe('disabled')
		harness.client.stopCapture()
	})

	test('non-sidereal state is observed on the injected tracker and generic frames across session restart', async () => {
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const frames: GuideFrameImage[] = []
		const harness = await calibrateAndGuide(
			{
				handler: { frame: (_client, frame) => frames.push(frame) },
			},
			undefined,
			tracker,
		)
		await establishLockReference(harness)
		const ephemeris = {
			position: (_time: unknown, out: { rightAscension: number; declination: number }) => out,
		}

		tracker.arm(ephemeris, { offsetToImage: () => [0, 0] })
		expect(tracker.state).toBe('armed')
		await feedFrame(harness)
		expect(nonSiderealTrackingOf(frames.at(-1)?.tracking)?.state).toBe('active')
		expect(frames.at(-1)?.tracking).toBe(tracker.lastResult)

		expect(harness.client.loop()).toBeTrue()
		expect(tracker.state).toBe('armed')
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		await establishLockReference(harness)
		await feedFrame(harness)
		expect(tracker.state).toBe('active')
		expect(nonSiderealTrackingOf(frames.at(-1)?.tracking)?.state).toBe('active')
		harness.client.stopCapture()
	})

	test('uses the exposure midpoint and custom time factory before evaluating a non-sidereal source', async () => {
		const clock = nonSiderealClock()
		const frames: GuideFrameImage[] = []
		let providerCalls = 0
		const source = linearNonSiderealEphemeris(clock)
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = makeHarness(
			{
				timeFactory: clock.timeFactory,
				handler: { frame: (_client, frame) => frames.push(frame) },
			},
			tracker,
		)
		const exposureStarts: number[] = []
		const originalStartExposure = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureStarts.push(Date.now())
			originalStartExposure(camera, exposure)
		}

		connect(harness)
		tracker.arm(
			{
				position: (captureTime, out) => {
					providerCalls++
					return source.position(captureTime, out)
				},
			},
			linearNonSiderealTransform,
		)
		expect(harness.client.setExposure(2000)).toBeTrue()
		expect(harness.client.loop()).toBeTrue()
		await feedBuffer(harness, FRAME_BUFFER)

		const frame = frames.at(-1)!
		expect(frame.timestamp).toBeGreaterThanOrEqual(exposureStarts[0] + 950)
		expect(frame.timestamp).toBeLessThanOrEqual(exposureStarts[0] + 1050)
		expect(clock.timestamps[0]).toBe(frame.timestamp)
		expect(frame.captureTime).toBeDefined()
		expect(providerCalls).toBe(0)
		expect(tracker.state).toBe('armed')
		expect(nonSiderealTrackingOf(frame.tracking)).toBeUndefined()

		harness.client.stopCapture()
		tracker.clear()
	})

	test('delays non-sidereal evaluation until lock establishment and publishes capture diagnostics', async () => {
		const clock = nonSiderealClock()
		const frames: GuideFrameImage[] = []
		const providerTimes: Time[] = []
		let providerCalls = 0
		const source = linearNonSiderealEphemeris(clock)
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = makeHarness(
			{
				timeFactory: clock.timeFactory,
				handler: { frame: (_client, frame) => frames.push(frame) },
			},
			tracker,
		)
		tracker.arm(
			{
				position: (captureTime, out) => {
					providerCalls++
					providerTimes.push(captureTime)
					return source.position(captureTime, out)
				},
			},
			linearNonSiderealTransform,
		)

		connect(harness)
		harness.client.loop()
		await feedBuffer(harness, FRAME_BUFFER)
		expect(providerCalls).toBe(0)
		expect(tracker.state).toBe('armed')

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		for (let i = 0; i < MAX_CALIBRATION_FRAMES && !harness.client.getCalibrated(); i++) await feedFrame(harness)
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(providerCalls).toBe(0)

		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) {
			await feedFrame(harness)
			if (providerCalls > 0) break
		}
		expect(providerCalls).toBeGreaterThan(0)
		const frame = frames.at(-1)!
		const diagnostic = nonSiderealTrackingOf(frame.tracking)!
		expect(diagnostic.state).toBe('active')
		const captureTime = frame.captureTime
		expect(captureTime).toBeDefined()
		expect(diagnostic.captureTime).toBe(captureTime)
		expect(diagnostic.frameId).toBe(frame.frameId)
		expect(providerTimes).toContain(captureTime!)
		const lastResult = tracker.lastResult
		expect(lastResult).toBeDefined()
		if (lastResult === undefined) throw new Error('non-sidereal tracker did not publish its active result')
		expect(Object.is(lastResult, frame.tracking)).toBeTrue()

		harness.client.stopCapture()
	})

	test('adds non-sidereal, dither and lock-shift offsets exactly once to the guide target', async () => {
		const clock = nonSiderealClock()
		const frames: GuideFrameImage[] = []
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = await calibrateAndGuide(
			{
				timeFactory: clock.timeFactory,
				handler: { frame: (_client, frame) => frames.push(frame) },
			},
			undefined,
			tracker,
		)
		await establishLockReference(harness)

		tracker.arm(linearNonSiderealEphemeris(clock), linearNonSiderealTransform)
		await feedFrame(harness)
		await feedFrame(harness)
		const beforeDither = frames.at(-1)!
		const beforeDitherTracking = nonSiderealTrackingOf(beforeDither.tracking)!
		expect(beforeDither.lockPosition).toBeDefined()

		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		const ditherTarget = harness.client.getLockPosition()!
		await feedFrame(harness)
		const afterDither = frames.at(-1)!
		const afterDitherTracking = nonSiderealTrackingOf(afterDither.tracking)!
		expect(afterDitherTracking.targetOffset).toBeDefined()
		expect(afterDither.lockPosition![0] - ditherTarget[0]).toBeCloseTo(afterDitherTracking.targetOffset![0], 1)
		expect(afterDither.lockPosition![1] - ditherTarget[1]).toBeCloseTo(afterDitherTracking.targetOffset![1], 1)

		expect(harness.client.setLockShiftParams({ rate: [36000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await feedFrame(harness)
		const afterLockShift = frames.at(-1)!
		const afterLockShiftTracking = nonSiderealTrackingOf(afterLockShift.tracking)!
		const elapsed = afterLockShift.captureMonotonic! - afterDither.captureMonotonic!
		const expectedLockShift = (36000 * elapsed) / 3600000
		expect(afterLockShift.lockPosition![0] - afterDither.lockPosition![0]).toBeCloseTo(afterLockShiftTracking.targetOffset![0] - afterDitherTracking.targetOffset![0] + expectedLockShift, 1)
		expect(afterLockShift.lockPosition![1] - afterDither.lockPosition![1]).toBeCloseTo(afterLockShiftTracking.targetOffset![1] - afterDitherTracking.targetOffset![1], 1)
		expect(beforeDitherTracking.targetOffset).toBeDefined()

		harness.client.stopCapture()
	})

	test.each(['provider', 'transform', 'angular', 'rate'] as const)('blocks pulses and exposes a recoverable non-sidereal failure (%s)', async (failure) => {
		const clock = nonSiderealClock()
		const frames: GuideFrameImage[] = []
		const source = linearNonSiderealEphemeris(clock)
		let failing = false
		const tracker = new NonSiderealTracker(fixtureStarTracker(), failure === 'rate' ? { maxRate: 1e-12 } : failure === 'angular' ? { geometry: { maxAngularSeparation: 1e-9 } } : {})
		const harness = await calibrateAndGuide(
			{
				timeFactory: clock.timeFactory,
				handler: { frame: (_client, frame) => frames.push(frame) },
			},
			undefined,
			tracker,
		)
		await establishLockReference(harness)

		tracker.arm(
			{
				position: (captureTime, out) => {
					if (failure === 'provider' && failing) throw new Error('ephemeris unavailable')
					if (failure === 'angular' && failing) {
						out.rightAscension = PI
						out.declination = 0
						return out
					}
					return source.position(captureTime, out)
				},
			},
			{
				offsetToImage: (eastNorth) => (failure === 'transform' && failing ? undefined : linearNonSiderealTransform.offsetToImage(eastNorth)),
			},
		)
		await feedFrame(harness)
		const pulsesBeforeFailure = harness.guideOutputManager.pulses.length
		failing = true
		await feedFrame(harness)

		const frame = frames.at(-1)!
		const diagnostic = nonSiderealTrackingOf(frame.tracking)!
		const reasonByFailure = { provider: 'providerError', transform: 'invalidTransform', angular: 'angularLimit', rate: 'rateLimit' } as const
		const reason = reasonByFailure[failure]
		expect(diagnostic.reason).toBe(reason)
		expect(diagnostic.state).not.toBe('active')
		expect(frame.tracking.measurement).toBeUndefined()
		expect(frame.tracking.targetOffset).toBeUndefined()
		expect(harness.guideOutputManager.pulses).toHaveLength(pulsesBeforeFailure)

		tracker.arm(source, linearNonSiderealTransform)
		await feedFrame(harness)
		expect(tracker.state).toBe('active')
		harness.client.stopCapture()
	})

	test('resets the non-sidereal anchor on client transitions but preserves it during a partial pause', async () => {
		const clock = nonSiderealClock()
		let providerCalls = 0
		const source = linearNonSiderealEphemeris(clock)
		const tracker = new NonSiderealTracker(fixtureStarTracker())
		const harness = await calibrateAndGuide({ timeFactory: clock.timeFactory }, undefined, tracker)
		await establishLockReference(harness)

		tracker.arm(
			{
				position: (captureTime, out) => {
					providerCalls++
					return source.position(captureTime, out)
				},
			},
			linearNonSiderealTransform,
		)
		await feedFrame(harness)
		expect(tracker.state).toBe('active')

		const callsBeforePause = providerCalls
		expect(harness.client.setPaused(true, false)).toBeTrue()
		await feedFrame(harness)
		expect(providerCalls).toBeGreaterThan(callsBeforePause)
		expect(tracker.state).toBe('active')
		expect(harness.client.setPaused(false, false)).toBeTrue()

		harness.client.clearCalibration()
		expect(tracker.state).toBe('armed')
		expect(tracker.lastResult).toBeUndefined()

		harness.client.deselectStar()
		expect(tracker.state).toBe('armed')
		tracker.arm(source, linearNonSiderealTransform)
		expect(harness.client.loop()).toBeTrue()
		expect(tracker.state).toBe('armed')

		expect(harness.client.disconnect()).toBeTrue()
		expect(tracker.state).toBe('armed')
		expect(connect(harness)).toBeTrue()
		expect(tracker.state).toBe('armed')

		harness.client.disconnect()
		tracker.clear()
	})

	test('an admission bounds calibration, guiding and backlash pulses and records their quiescence window', async () => {
		// Guider limits below the calibration pulses make the 650 ms calibration pulse the configured maximum, the RA one
		// not lengthened for the declination of a mount whose guide rate follows it.
		const guider = { maxPulseMsRA: 300, maxPulseMsDEC: 300, hysteresisRA: 0, aggressivenessRA: 1 }
		const harness = makeHarness({ calibrator: FAST_CALIBRATION, guider, declinationCompensation: false })
		const ceiling = harness.client.maxPulseDuration()
		expect(ceiling).toBe(650)
		const admission = harness.client.admitPulses(ceiling)!
		admission.open()

		// Raised after the admission: the guider rebuilt by the calibration may ask for more, but never sends it.
		guider.maxPulseMsRA = 2000
		expect(harness.client.maxPulseDuration()).toBe(2000)
		await calibrate(harness)
		await establishLockReference(harness)
		expect(harness.guideOutputManager.pulses.some((pulse) => pulse.duration === ceiling)).toBeTrue()
		expectPulseWindow(harness)

		// About 870 ms of RA correction: refused, never shortened to the ceiling.
		const before = harness.guideOutputManager.pulses.length
		harness.mount.offsetX += RA_AXIS[0] * 10
		harness.mount.offsetY += RA_AXIS[1] * 10
		await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.slice(before).filter((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')).toBeEmpty()

		expect(harness.client.startGuidingAssistant({ backlashPulse: ceiling + 1 })).toBeFalse()
		expect(nativeOf(harness.native, 'assistantStarted')).toBeEmpty()
		expect(harness.client.startGuidingAssistant({ measureBacklash: true, backlashPulse: 300 })).toBeTrue()
		await feedFrame(harness)
		expect(harness.client.stopGuidingAssistant()?.status).toBe('backlash')
		const backlash = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.slice(backlash)).toEqual([{ direction: 'NORTH', duration: 300 }])
		expectPulseWindow(harness)
		harness.client.stopGuidingAssistant()

		expect(harness.guideOutputManager.pulses.every((pulse) => pulse.duration <= ceiling)).toBeTrue()

		// The refused correction was real: without the admission it leaves at full length.
		admission[Symbol.dispose]()
		const after = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 3 && !harness.guideOutputManager.pulses.slice(after).some((pulse) => pulse.duration > ceiling); i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.slice(after).some((pulse) => pulse.duration > ceiling)).toBeTrue()
		expectPulseWindow(harness)
		harness.client.stopCapture()
	})

	test('a closed admission keeps calibration from pulsing', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		using admission = harness.client.admitPulses(harness.client.maxPulseDuration())!
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(admission.isOpen).toBeFalse()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.guideOutputManager.pulses).toBeEmpty()
		expect(harness.client.pulseQuiescenceWindow()).toBeUndefined()
		harness.client.stopCapture()
	})

	test('startGuidingAssistant is allowed after a settled dither', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeFalse()

		for (let i = 0; i < 2; i++) await feedFrame(harness)

		expect(eventsOf(harness.events, 'SettleDone').length).toBeGreaterThan(0)
		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		harness.client.stopGuidingAssistant()
	})

	test('startGuidingAssistant reports exposure in seconds', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		expect(nativeOf(harness.native, 'assistantStarted').at(-1)!.result.exposure).toBe(1)
		harness.client.stopGuidingAssistant()

		expect(harness.client.setExposure(2500)).toBeTrue()
		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		expect(nativeOf(harness.native, 'assistantStarted').at(-1)!.result.exposure).toBe(2.5)
		harness.client.stopGuidingAssistant()

		expect(harness.client.startGuidingAssistant({ exposure: 3, measureBacklash: false })).toBeTrue()
		expect(nativeOf(harness.native, 'assistantStarted').at(-1)!.result.exposure).toBe(3)
		harness.client.stopGuidingAssistant()
	})

	test('startGuidingAssistant is allowed while lock-shift holds a non-zero offset', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.setLockShiftParams({ rate: [3600000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await feedFrame(harness)
		await feedFrame(harness)

		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		harness.client.stopGuidingAssistant()
	})

	test('finishing the guiding assistant keeps the lock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		expect(harness.client.stopGuidingAssistant()).toBeDefined()

		const from = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 2; i++) await feedFrame(harness)

		const after = harness.client.getLockPosition()!
		expect(after[0]).toBeCloseTo(lock[0], 1)
		expect(after[1]).toBeCloseTo(lock[1], 1)
		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(from)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('guide steps timestamp their frames from the start of guiding', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const steps = eventsOf(harness.events, 'GuideStep')
		expect(steps.length).toBeGreaterThan(1)

		// PHD2 reports the elapsed guiding time in seconds, so the first step is near zero rather
		// than an absolute epoch, and the sequence never goes backwards.
		expect(steps[0].Time).toBeGreaterThanOrEqual(0)
		expect(steps[0].Time).toBeLessThan(5)

		for (let i = 1; i < steps.length; i++) {
			expect(steps[i].Time).toBeGreaterThanOrEqual(steps[i - 1].Time)
			expect(steps[i].Frame).toBeGreaterThan(steps[i - 1].Frame)
		}

		expect(steps.at(-1)!.Time).toBeGreaterThan(0)
	})

	test('the reported average distance is a low-pass filter over the per-frame distance', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		// A steady drift larger than the residual the guider can remove in one frame keeps the
		// measured error non-zero, so the smoothing is observable.
		harness.mount.driftX = 3
		harness.mount.driftY = 2

		for (let i = 0; i < 8; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(-6)
		expect(steps.length).toBe(6)

		expect(steps.at(-1)!.AvgDist).toBeGreaterThan(0)

		for (let i = 1; i < steps.length; i++) {
			const distance = Math.hypot(steps[i].dx, steps[i].dy)
			const expected = steps[i - 1].AvgDist + AVG_DIST_ALPHA * (distance - steps[i - 1].AvgDist)
			expect(steps[i].AvgDist).toBeCloseTo(expected, 6)
		}
	})

	test('a pulse throw still queues the next exposure', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2
		const originalPulse = harness.guideOutputManager.pulse.bind(harness.guideOutputManager)
		harness.guideOutputManager.pulse = () => {
			throw new Error('pulse failed')
		}

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		await feedFrame(harness)

		expect(eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'error' && alert.Msg.includes('pulse failed'))).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThan(exposuresBefore)

		harness.guideOutputManager.pulse = originalPulse
		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a later-axis pulse throw still waits for the issued pulse to finish', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 4 + DEC_AXIS[0] * 4
		harness.mount.driftY = RA_AXIS[1] * 4 + DEC_AXIS[1] * 4
		harness.guideOutputManager.pulseHoldScale = 1

		const originalPulse = harness.guideOutputManager.pulse.bind(harness.guideOutputManager)
		let firstDuration = 0
		let pulseAt = 0
		let pulseCalls = 0
		harness.guideOutputManager.pulse = (device, direction, duration) => {
			pulseCalls++
			if (pulseCalls > 1) throw new Error('second axis failed')
			firstDuration = duration
			pulseAt = performance.now()
			originalPulse(device, direction, duration)
		}

		let exposureAt = 0
		const originalStart = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureAt = performance.now()
			originalStart(camera, exposure)
		}

		await feedFrame(harness)

		expect(firstDuration).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'Alert').some((alert) => alert.Type === 'error' && alert.Msg.includes('second axis failed'))).toBeTrue()
		expect(exposureAt - pulseAt).toBeGreaterThanOrEqual(firstDuration)
		expect(harness.guideOutput.pulsing).toBeFalse()
	})

	test('the next exposure waits until the guide output reports idle after a pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.guideOutputManager.pulseHoldScale = 1
		harness.guideOutputManager.pulseBusyOverhangMs = 80
		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const started = performance.now()
		await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.guideOutput.pulsing).toBeFalse()
		expect(performance.now() - started).toBeGreaterThanOrEqual(80)
	})

	test('a dual-axis correction waits for the longer pulse, not the sum', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.offsetX += RA_AXIS[0] * 8 + DEC_AXIS[0] * 8
		harness.mount.offsetY += RA_AXIS[1] * 8 + DEC_AXIS[1] * 8

		let pulseAt = 0
		// Record both axis commands without reporting Busy. The Idle wait would finish at
		// max(RA, DEC) either way; without Busy the client waits the commanded delay plus the
		// 250 ms acknowledgement margin, which is max versus sum.
		harness.guideOutputManager.pulse = (_device, direction, duration) => {
			if (pulseAt === 0) pulseAt = performance.now()
			harness.guideOutputManager.pulses.push({ direction, duration })
		}

		let exposureAt = 0
		const originalStart = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureAt = performance.now()
			originalStart(camera, exposure)
		}

		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)

		const issued = harness.guideOutputManager.pulses.slice(pulsesBefore)
		const ra = issued.filter((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')
		const dec = issued.filter((pulse) => pulse.direction === 'NORTH' || pulse.direction === 'SOUTH')
		expect(ra.length).toBeGreaterThan(0)
		expect(dec.length).toBeGreaterThan(0)

		const raDuration = Math.max(...ra.map((pulse) => pulse.duration))
		const decDuration = Math.max(...dec.map((pulse) => pulse.duration))
		const maxDuration = Math.max(raDuration, decDuration)
		const sumDuration = raDuration + decDuration
		expect(maxDuration).toBeGreaterThan(0)
		expect(sumDuration).toBeGreaterThan(maxDuration)

		expect(pulseAt).toBeGreaterThan(0)
		expect(exposureAt).toBeGreaterThan(pulseAt)
		const wait = exposureAt - pulseAt
		const ackMargin = 250
		// Under a loaded event loop the 10 ms poll can overshoot, so require the wait to stay on
		// the max+margin side of the midpoint rather than matching the sum.
		expect(wait).toBeLessThan((maxDuration + sumDuration) / 2 + ackMargin)
		expect(harness.guideOutput.pulsing).toBeFalse()
	})

	test('calibration pulses wait until the guide output reports idle', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')

		harness.guideOutputManager.pulseHoldScale = 1
		harness.guideOutputManager.pulseBusyOverhangMs = 80

		let exposureAt = 0
		const originalStart = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureAt = performance.now()
			originalStart(camera, exposure)
		}

		let sawPulse = false
		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			const pulsesBefore = harness.guideOutputManager.pulses.length
			await feedFrame(harness)
			if (harness.guideOutputManager.pulses.length === pulsesBefore) continue

			sawPulse = true
			expect(harness.client.getAppState()).toBe('Calibrating')
			expect(harness.guideOutput.pulsing).toBeFalse()
			expect(harness.guideOutputManager.lastBusyAt).toBeGreaterThan(0)
			expect(harness.guideOutputManager.lastIdleAt).toBeGreaterThan(harness.guideOutputManager.lastBusyAt)
			expect(exposureAt).toBeGreaterThanOrEqual(harness.guideOutputManager.lastIdleAt)
			break
		}

		expect(sawPulse).toBeTrue()
	})

	test('an arriving guide frame cancels the exposure watchdog', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		const timeoutAlertsBefore = eventsOf(harness.events, 'Alert').filter((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out')).length

		harness.guideOutputManager.pulseBusyOverhangMs = 400
		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2

		const pulsesBefore = harness.guideOutputManager.pulses.length
		harness.mount.advance(harness.guideOutputManager.pulses)
		const buffer = buildFrameBuffer(harness.mount.offsetX, harness.mount.offsetY)
		await Bun.sleep(4700)
		await feedBuffer(harness, buffer)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		const timeoutAlerts = eventsOf(harness.events, 'Alert').filter((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))
		expect(timeoutAlerts.length).toBe(timeoutAlertsBefore)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore + 1)
	})

	test('the next exposure waits for a delayed Busy acknowledgement before starting', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.guideOutputManager.pulseHoldScale = 1
		harness.guideOutputManager.pulseBusyAckLagMs = 40
		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2

		let exposureAt = 0
		const originalStart = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureAt = performance.now()
			originalStart(camera, exposure)
		}

		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.guideOutputManager.lastBusyAt).toBeGreaterThan(0)
		expect(harness.guideOutputManager.lastIdleAt).toBeGreaterThan(harness.guideOutputManager.lastBusyAt)
		expect(harness.guideOutput.pulsing).toBeFalse()
		expect(exposureAt).toBeGreaterThanOrEqual(harness.guideOutputManager.lastIdleAt)
	})

	test('the next exposure waits for Idle when Busy arrives near the latency margin', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.guideOutputManager.pulseHoldScale = 1
		harness.guideOutputManager.pulseBusyAckLagMs = 240
		harness.guideOutputManager.pulseBusyOverhangMs = 80
		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2

		let exposureAt = 0
		const originalStart = harness.cameraManager.startExposure.bind(harness.cameraManager)
		harness.cameraManager.startExposure = (camera, exposure) => {
			exposureAt = performance.now()
			originalStart(camera, exposure)
		}

		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.guideOutputManager.lastBusyAt).toBeGreaterThan(0)
		expect(harness.guideOutputManager.lastIdleAt).toBeGreaterThan(harness.guideOutputManager.lastBusyAt)
		expect(harness.guideOutput.pulsing).toBeFalse()
		expect(exposureAt).toBeGreaterThanOrEqual(harness.guideOutputManager.lastIdleAt)
	})

	test('changing the exposure cadence does not double the guide pulse for the same error', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		const atOneSecond = eventsOf(harness.events, 'GuideStep').at(-1)!.RADuration

		harness.client.setExposure(2000)
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		const atTwoSeconds = eventsOf(harness.events, 'GuideStep').at(-1)!.RADuration

		// cadence tracks the requested exposure, so a 2 s cadence must not apply the old
		// lastCadence/1000 scale cap of 2x. The two pulses chase the same per-frame drift.
		expect(atTwoSeconds).toBeGreaterThan(0)
		expect(atTwoSeconds).toBeLessThan(atOneSecond * 1.6 + 1)
	})

	test('an in-flight frame keeps the exposure duration that produced it', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		const atIssuedCadence = eventsOf(harness.events, 'GuideStep').at(-1)!.RADuration
		expect(atIssuedCadence).toBeGreaterThan(0)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(harness.client.setExposure(2000)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)

		await feedFrame(harness)
		const inFlight = eventsOf(harness.events, 'GuideStep').at(-1)!.RADuration
		expect(inFlight).toBeGreaterThan(0)
		expect(inFlight).toBeLessThan(atIssuedCadence * 0.75)
	})

	test('changing the exposure cadence during guiding keeps the lock and calibration', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		const calibration = harness.client.getCalibrationData()
		expect(harness.client.getAppState()).toBe('Guiding')

		expect(harness.client.setExposure(2000)).toBeTrue()
		expect(harness.client.getExposure()).toBe(2000)
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)
		expect(harness.client.getCalibrationData()).toMatchObject({
			calibrated: true,
			xAngle: calibration.xAngle,
			xRate: calibration.xRate,
			xParity: calibration.xParity,
			yAngle: calibration.yAngle,
			yRate: calibration.yRate,
			yParity: calibration.yParity,
		})

		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3
		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)
	})

	test('guide-step RA and DEC distances are pixel projections of the image offset', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = 2
		harness.mount.driftY = 1
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(-4)
		expect(steps.length).toBe(4)

		for (const step of steps) {
			const imageDistance = Math.hypot(step.dx, step.dy)
			const axisDistance = Math.hypot(step.RADistanceRaw, step.DECDistanceRaw)
			// PHD2 reports axis distances in pixels, matching the image offset length on an
			// orthogonal calibration. Millisecond axis errors would be ~1/rate (~87x) larger.
			expect(axisDistance).toBeCloseTo(imageDistance, 3)
		}
	})

	test('axis limit flags are omitted while the pulses stay inside the maximum duration', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const steps = eventsOf(harness.events, 'GuideStep')
		expect(steps.length).toBeGreaterThan(0)

		// PHD2 only serializes RALimited/DecLimited when the pulse was actually clipped.
		for (const step of steps) {
			expect(step).not.toHaveProperty('RALimited')
			expect(step).not.toHaveProperty('DecLimited')
		}
	})

	test('an out-of-envelope lock target is rejected before any correction pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const pulsesBefore = harness.guideOutputManager.pulses.length

		// Moving the lock target instead of the star creates an arbitrarily large guide error without
		// tripping the frame-jump rejection, and a sticky lock keeps the guider from re-averaging its
		// reference back onto the star. The offset points away from the other star so the guider keeps
		// tracking the same one, and its right ascension component alone exceeds the axis maximum.
		harness.client.setStickyLockPositionEnabled(true)
		const [lockX, lockY] = harness.client.getLockPosition()!
		const [awayX, awayY] = offsetAwayFromOtherStar(harness, lockX, lockY, LARGE_LOCK_OFFSET_PX)
		expect(harness.client.setLockPosition(lockX + awayX, lockY + awayY, true)).toBeTrue()

		let steps = eventsOf(harness.events, 'GuideStep')

		// The moved lock target restarts the reference averaging, so the first frames report no error.
		for (let i = 0; i < 14 && harness.client.getAppState() !== 'LostLock'; i++) {
			await feedFrame(harness)
			steps = eventsOf(harness.events, 'GuideStep')
		}

		expect(steps.find((step) => step.RALimited === true)).toBeUndefined()
		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
	})

	test('an out-of-envelope target recovers only after explicit relock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.setStickyLockPositionEnabled(true)
		const [lockX, lockY] = harness.client.getLockPosition()!
		const [awayX, awayY] = offsetAwayFromOtherStar(harness, lockX, lockY, LARGE_LOCK_OFFSET_PX)
		expect(harness.client.setLockPosition(lockX + awayX, lockY + awayY, true)).toBeTrue()

		for (let i = 0; i < 14 && harness.client.getAppState() !== 'LostLock'; i++) {
			await feedFrame(harness)
		}

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.client.setLockPosition(STAR_A[0], STAR_A[1], true)).toBeTrue()
		for (let i = 0; i < 8; i++) await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a star outside the search region is reported lost', async () => {
		const harness = await calibrateAndGuide({ searchRegion: 32 })
		await establishLockReference(harness)
		expect(harness.client.getAppState()).toBe('Guiding')

		// Half of the 32 px box is 16 px. A 24 px jump leaves the locked star outside the box
		// while still on the frame, so tracking must stop instead of following it or switching
		// to the neighbor.
		harness.mount.offsetX += 24

		for (let i = 0; i < 10; i++) await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(eventsOf(harness.events, 'StarLost').length).toBeGreaterThan(0)
	})

	test('a star that stays inside the search region keeps the lock', async () => {
		const harness = await calibrateAndGuide({ searchRegion: 64 })
		await establishLockReference(harness)

		harness.mount.offsetX += 10
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
	})

	test('an impossible measurement jump is rejected without a pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const lock = harness.client.getLockPosition()!
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length

		// 15 px exceeds maxFrameJumpPx (12) while remaining inside the default 64 px search box.
		harness.mount.offsetX += 15
		await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
		const jumped = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(eventsOf(harness.events, 'GuideStep').length).toBe(stepsBefore + 1)
		expect(jumped.RADuration).toBe(0)
		expect(jumped.DECDuration).toBe(0)
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)

		harness.mount.offsetX -= 15
		await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
		expect(harness.client.getLockPosition()![0]).toBeCloseTo(lock[0], 6)
		expect(harness.client.getLockPosition()![1]).toBeCloseTo(lock[1], 6)
	})

	test('a sticky lock keeps the reference while the search center follows the star', async () => {
		const frames: GuideFrameImage[] = []
		const harness = await calibrateAndGuide({
			stickyLockPosition: true,
			handler: { frame: (_client, frame) => frames.push(frame) },
		})
		// The sticky lock stays where the star was selected, which the calibration left far from the star, so the output is
		// off before guiding corrects toward it: only the 10 px motion below moves the star.
		harness.client.setGuideOutputEnabled(false)
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		harness.mount.offsetX += 10
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const after = harness.client.getLockPosition()!
		expect(after[0]).toBeCloseTo(lock[0], 1)
		expect(after[1]).toBeCloseTo(lock[1], 1)

		const frame = frames.at(-1)!
		expect(frame.lockPosition).toBeDefined()
		expect(frame.searchPosition).toBeDefined()
		expect(frame.searchPosition![0]).toBeGreaterThan(lock[0] + 5)
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
	})

	test('setLockPosition during guiding re-averages the lock without a reference-change pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		const pulsesBefore = harness.guideOutputManager.pulses.length
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		expect(harness.client.setLockPosition(lock[0] + 3, lock[1], true)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)

		for (let i = 0; i < 5; i++) await feedFrame(harness)

		const steps = eventsOf(harness.events, 'GuideStep').slice(stepsBefore)
		expect(steps.length).toBe(5)
		for (const step of steps) {
			expect(step.RADuration).toBe(0)
			expect(step.DECDuration).toBe(0)
		}
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
	})

	test('findStar while guiding reinitializes the controller on the selected star', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		harness.client.setGuideOutputEnabled(false)

		await feedStars(harness, [[STAR_B[0], STAR_B[1]]])
		const selected = harness.client.findStar()!
		expect(selected[0]).toBeCloseTo(STAR_B[0] + harness.mount.offsetX, 0)
		expect(selected[1]).toBeCloseTo(STAR_B[1] + harness.mount.offsetY, 0)
		expect(harness.client.getAppState()).toBe('Guiding')

		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) await feedFrame(harness)

		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		const lock = harness.client.getLockPosition()!
		expect(lock[0]).toBeCloseTo(selected[0], 0)
		expect(lock[1]).toBeCloseTo(selected[1], 0)
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(1)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('findStar while lost reinitializes the controller and recovers the new star', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		await feedStars(harness, [[STAR_B[0], STAR_B[1]]])
		const selected = harness.client.findStar()!
		expect(selected[0]).toBeCloseTo(STAR_B[0] + harness.mount.offsetX, 0)
		expect(selected[1]).toBeCloseTo(STAR_B[1] + harness.mount.offsetY, 0)
		expect(harness.client.getAppState()).toBe('Guiding')
		const lostEventsBeforeRecovery = eventsOf(harness.events, 'StarLost').length

		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) await feedStars(harness, [[STAR_B[0], STAR_B[1]]])

		const lock = harness.client.getLockPosition()!
		expect(lock[0]).toBeCloseTo(selected[0], 0)
		expect(lock[1]).toBeCloseTo(selected[1], 0)
		expect(eventsOf(harness.events, 'StarLost')).toHaveLength(lostEventsBeforeRecovery)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('stars outside the search box remain available for multi-star measurement', async () => {
		const frames: GuideFrameImage[] = []
		const harness = await calibrateAndGuide({
			handler: { frame: (_client, frame) => frames.push(frame) },
		})
		await establishLockReference(harness)
		await feedFrame(harness)

		const frame = frames.at(-1)!
		expect(starTrackingOf(frame.tracking)!.detections.length).toBeGreaterThanOrEqual(2)
		expect(starTrackingOf(frame.tracking)?.accepted?.length).toBeGreaterThanOrEqual(2)
		expect(starTrackingOf(frame.tracking)?.primary).toBeDefined()

		const primary = starTrackingOf(frame.tracking)!.primary!
		const secondary = starTrackingOf(frame.tracking)!.detections.find((star) => Math.hypot(star.x - primary.x, star.y - primary.y) > harness.client.getSearchRegion() / 2)
		expect(secondary).toBeDefined()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
	})

	test('an empty search box is not rescued by field stars outside it', async () => {
		const frames: GuideFrameImage[] = []
		const harness = await calibrateAndGuide({
			searchRegion: 32,
			handler: { frame: (_client, frame) => frames.push(frame) },
		})
		await establishLockReference(harness)

		const lock = harness.client.getLockPosition()!
		const pulsesBefore = harness.guideOutputManager.pulses.length
		const field = [STAR_C, [200, 200] as const] as const

		for (let i = 0; i < 8; i++) await feedStars(harness, field)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'StarLost').length).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)

		const frame = frames.at(-1)!
		expect(starTrackingOf(frame.tracking)?.primary).toBeUndefined()
		expect(starTrackingOf(frame.tracking)!.detections.length).toBeGreaterThanOrEqual(2)
		expect(starTrackingOf(frame.tracking)?.accepted ?? []).toHaveLength(0)
		for (const star of starTrackingOf(frame.tracking)!.detections) {
			expect(Math.hypot(star.x - lock[0], star.y - lock[1])).toBeGreaterThan(harness.client.getSearchRegion() / 2)
		}
	})

	test('a common field translation is followed instead of a single star', async () => {
		const frames: GuideFrameImage[] = []
		const harness = await calibrateAndGuide({
			handler: { frame: (_client, frame) => frames.push(frame) },
		})
		await establishLockReference(harness)
		harness.client.setGuideOutputEnabled(false)

		const shift = 3
		harness.mount.offsetX += shift
		await feedFrame(harness)

		const frame = frames.at(-1)!
		expect(starTrackingOf(frame.tracking)?.accepted?.length).toBeGreaterThanOrEqual(2)
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeGreaterThan(shift - 1.5)
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(shift + 1.5)
		expect(step.dx).toBeGreaterThan(shift - 1.5)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a multi-star outlier does not dominate the translation', async () => {
		const threeStars = [STAR_A, STAR_B, STAR_C] as const
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		connect(harness)
		harness.client.loop()
		await feedStars(harness, threeStars)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedStars(harness, threeStars)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) await feedStars(harness, threeStars)

		harness.client.setGuideOutputEnabled(false)
		// 8 px exceeds maxMatchDistancePx, so the jumper is dropped from the match set
		// instead of pulling the common translation.
		const outlier = [
			[STAR_A[0], STAR_A[1]],
			[STAR_B[0] + 8, STAR_B[1]],
			[STAR_C[0], STAR_C[1]],
		] as const
		await feedStars(harness, outlier)

		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(2)
		expect(step.RADuration).toBe(0)
		expect(step.DECDuration).toBe(0)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a saturated field is treated as a lost star with finite public state', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const saturated = buildSaturatedFrameBuffer()
		for (let i = 0; i < 8; i++) {
			harness.mount.advance(harness.guideOutputManager.pulses)
			await feedBuffer(harness, saturated)
		}

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)

		const lost = eventsOf(harness.events, 'StarLost')
		expect(lost.length).toBeGreaterThan(0)
		for (const event of lost) {
			expect(Number.isFinite(event.Frame)).toBeTrue()
			expect(Number.isFinite(event.Time)).toBeTrue()
			expect(Number.isFinite(event.StarMass)).toBeTrue()
			expect(Number.isFinite(event.SNR)).toBeTrue()
			expect(Number.isFinite(event.AvgDist)).toBeTrue()
		}

		const lock = harness.client.getLockPosition()
		if (lock !== undefined) {
			expect(Number.isFinite(lock[0])).toBeTrue()
			expect(Number.isFinite(lock[1])).toBeTrue()
		}
	})

	test('a single star-free frame suppresses the pulse without losing the lock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')

		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedEmptyFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
		expect(eventsOf(harness.events, 'LockPositionLost')).toBeEmpty()
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)

		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('lost-lock frames issue no correction pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		const pulsesBefore = harness.guideOutputManager.pulses.length
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		for (let i = 0; i < 3; i++) await feedEmptyFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'GuideStep')).toHaveLength(stepsBefore)
	})

	test('dither is rejected while the guide lock is lost', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		const lock = harness.client.getLockPosition()
		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeFalse()
		expect(eventsOf(harness.events, 'GuidingDithered')).toBeEmpty()
		expect(harness.client.getLockPosition()).toEqual(lock)
		expect(harness.client.getAppState()).toBe('LostLock')
	})

	test('star-free frames report a lost star every frame but a lost lock position only once', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		// The guider tolerates a few missing frames before declaring the star lost, so the first
		// star-free frames produce no StarLost at all.
		for (let i = 0; i < 10; i++) await feedEmptyFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		// PHD2 emits StarLost for every frame the star is missing, but LockPositionLost only on the
		// transition into the lost-lock state.
		expect(eventsOf(harness.events, 'StarLost').length).toBeGreaterThanOrEqual(6)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)

		const lost = eventsOf(harness.events, 'StarLost')

		for (let i = 1; i < lost.length; i++) expect(lost[i].Frame).toBeGreaterThan(lost[i - 1].Frame)
	})

	test('a star that reappears far from the lock is not treated as the same guide star', async () => {
		const harness = await calibrateAndGuide({ searchRegion: 32 })
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		const pulsesBefore = harness.guideOutputManager.pulses.length
		// 24 px is outside the 16 px half-box, so the original star is no longer the primary.
		harness.mount.offsetX += 24
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)
	})

	test('guiding recovers the star after a run of star-free frames', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		const stepsWhileLost = eventsOf(harness.events, 'GuideStep').length

		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'GuideStep').length).toBeGreaterThan(stepsWhileLost)
		// The recovery does not report a second lost lock position.
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)
	})

	test('recovery with a stationary mount does not issue a compensation pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		const pulsesBefore = harness.guideOutputManager.pulses.length
		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')

		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(1.5)
		expect(step.RADuration).toBe(0)
		expect(step.DECDuration).toBe(0)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)
	})

	test('recovery after modest drift converges without a single extreme pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 0.5
		harness.mount.driftY = RA_AXIS[1] * 0.5
		for (let i = 0; i < 8; i++) await feedEmptyFrame(harness)
		expect(harness.client.getAppState()).toBe('LostLock')

		harness.mount.driftX = 0
		harness.mount.driftY = 0
		const from = harness.guideOutputManager.pulses.length
		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(distances[0]).toBeGreaterThan(1)
		expect(distances.at(-1)!).toBeLessThan(distances[0])
		for (const pulse of harness.guideOutputManager.pulses.slice(from)) {
			expect(pulse.duration).toBeGreaterThan(0)
			expect(pulse.duration).toBeLessThanOrEqual(2000)
		}
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)
	})

	test('a repeated guide request while already guiding starts settle without a second exposure', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		expect(harness.client.getAppState()).toBe('Guiding')

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		const startGuiding = eventsOf(harness.events, 'StartGuiding').length
		const settleBegin = eventsOf(harness.events, 'SettleBegin').length

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getSettling()).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
		expect(eventsOf(harness.events, 'StartGuiding')).toHaveLength(startGuiding)
		expect(eventsOf(harness.events, 'SettleBegin').length).toBe(settleBegin + 1)
	})

	test('guide during a partial pause does not start a second exposure', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(harness.client.setPaused(true, false)).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getPaused()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)

		await feedFrame(harness)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore + 1)
	})

	test('resuming after a pause does not replay a previous pulse', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		expect(harness.client.setPaused(true)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Paused')

		await Bun.sleep(50)

		expect(harness.client.setPaused(false)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')

		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('resuming after a pause corrects the drift that accumulated while paused', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.setPaused(true)).toBeTrue()
		harness.mount.offsetX += RA_AXIS[0] * 3
		harness.mount.offsetY += RA_AXIS[1] * 3

		const from = harness.guideOutputManager.pulses.length
		expect(harness.client.setPaused(false)).toBeTrue()

		const distances: number[] = []
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(from)
		expect(distances[0]).toBeGreaterThan(1.5)
		expect(distances.at(-1)!).toBeLessThan(distances[0])
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('guide while paused resumes without dropping the dither', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		const dithered = harness.client.getLockPosition()!
		const startGuiding = eventsOf(harness.events, 'StartGuiding').length
		const settleBegin = eventsOf(harness.events, 'SettleBegin').length

		expect(harness.client.setPaused(true)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Paused')
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()

		expect(harness.client.getPaused()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'Resumed')).toHaveLength(1)
		expect(eventsOf(harness.events, 'StartGuiding')).toHaveLength(startGuiding)
		expect(eventsOf(harness.events, 'SettleBegin').length).toBe(settleBegin + 1)

		for (let i = 0; i < 3; i++) await feedFrame(harness)

		const lock = harness.client.getLockPosition()!
		expect(lock[0]).toBeCloseTo(dithered[0], 1)
		expect(lock[1]).toBeCloseTo(dithered[1], 1)
	})

	test('dithering offsets the lock position and starts a new settle cycle', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()
		expect(before).toBeDefined()

		const settleEvents = eventsOf(harness.events, 'SettleBegin').length
		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()

		const dithered = eventsOf(harness.events, 'GuidingDithered')
		expect(dithered).toHaveLength(1)
		expect(Math.hypot(dithered[0].dx, dithered[0].dy)).toBeGreaterThan(0)
		expect(eventsOf(harness.events, 'SettleBegin').length).toBe(settleEvents + 1)

		const after = harness.client.getLockPosition()!
		expect(after[0]).toBeCloseTo(before![0] + dithered[0].dx, 6)
		expect(after[1]).toBeCloseTo(before![1] + dithered[0].dy, 6)

		// The dither moves the lock target, so the guider re-averages its reference before reporting
		// usable errors again; the settle cycle only completes after those frames.
		for (let i = 0; i < 10; i++) await feedFrame(harness)

		expect(eventsOf(harness.events, 'SettleDone')).not.toBeEmpty()
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('an RA-only dither offsets the lock along right ascension', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		expect(harness.client.dither(3, true, IMMEDIATE_SETTLE)).toBeTrue()
		const { dx, dy } = eventsOf(harness.events, 'GuidingDithered').at(-1)!
		const calibration = harness.client.getCalibrationData()
		const alongRA = dx * Math.cos(calibration.xAngle) + dy * Math.sin(calibration.xAngle)
		const alongDEC = -dx * Math.sin(calibration.xAngle) + dy * Math.cos(calibration.xAngle)

		expect(Math.abs(alongDEC)).toBeCloseTo(0, 5)
		expect(Math.abs(alongRA)).toBeCloseTo(3, 5)
		expect(harness.client.getSettling()).toBeTrue()
	})

	test('guiding after a dither walks the star onto the new lock', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeCloseTo(DITHER_AMOUNT_PX, 5)

		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(IMMEDIATE_SETTLE.pixels)
		expect(harness.client.getSettling()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a successful settle keeps the dithered lock offset', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		expect(harness.client.dither(DITHER_AMOUNT_PX, false, IMMEDIATE_SETTLE)).toBeTrue()
		const dithered = eventsOf(harness.events, 'GuidingDithered').at(-1)!
		const target = harness.client.getLockPosition()!
		expect(target[0]).toBeCloseTo(before[0] + dithered.dx, 6)
		expect(target[1]).toBeCloseTo(before[1] + dithered.dy, 6)

		for (let i = 0; i < 8 && harness.client.getSettling(); i++) await feedFrame(harness)

		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).toBe(0)
		expect(harness.client.getSettling()).toBeFalse()
		const after = harness.client.getLockPosition()!
		expect(after[0]).toBeCloseTo(target[0], 6)
		expect(after[1]).toBeCloseTo(target[1], 6)
		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		harness.client.stopGuidingAssistant()
	})

	test('a brief in-tolerance crossing does not complete settle', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const originX = harness.mount.offsetX
		const originY = harness.mount.offsetY
		const successesBefore = eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0).length

		expect(harness.client.guide(false, { pixels: 5, time: 1, timeout: 8 })).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()

		await feedFrame(harness)

		harness.mount.offsetX = originX + RA_AXIS[0] * 8
		harness.mount.offsetY = originY + RA_AXIS[1] * 8
		await feedFrame(harness)
		expect(harness.client.getSettling()).toBeTrue()

		harness.mount.advance(harness.guideOutputManager.pulses)
		harness.mount.offsetX = originX
		harness.mount.offsetY = originY
		await feedBuffer(harness, buildFrameBuffer(originX, originY))

		expect(harness.client.getSettling()).toBeTrue()
		expect(eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0)).toHaveLength(successesBefore)
	})

	test('a zero-duration settle completes on the first in-tolerance frame', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.guide(false, { pixels: 5, time: 0, timeout: 8 })).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()

		await feedFrame(harness)

		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).toBe(0)
		expect(harness.client.getSettling()).toBeFalse()
	})

	test('a bad frame during settle resets the stability clock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const successesBefore = eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0).length
		expect(harness.client.guide(false, { pixels: 5, time: 1, timeout: 8 })).toBeTrue()
		await feedFrame(harness)

		await feedEmptyFrame(harness)
		const settling = eventsOf(harness.events, 'Settling').at(-1)!
		expect(settling.StarLocked).toBeFalse()
		expect(settling.Time).toBe(0)
		expect(harness.client.getSettling()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')

		await feedFrame(harness)
		expect(harness.client.getSettling()).toBeTrue()
		expect(eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0)).toHaveLength(successesBefore)
	})

	test('settle times out when the error stays outside the pixel limit', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		expect(harness.client.dither(DITHER_AMOUNT_PX, false, { pixels: 0.5, time: 5, timeout: 1 })).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()

		await feedFrame(harness)
		await Bun.sleep(1100)
		await feedFrame(harness)

		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).not.toBe(0)
		expect(done.Error).toMatch(/timeout/i)
		expect(harness.client.getSettling()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('a lost star during settle does not report success', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const successesBefore = eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0).length
		expect(harness.client.guide(false, { pixels: 5, time: 2, timeout: 10 })).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()

		const pulsesBefore = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 6; i++) await feedEmptyFrame(harness)

		expect(harness.client.getAppState()).toBe('LostLock')
		expect(harness.client.getSettling()).toBeTrue()
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'SettleDone').filter((event) => event.Status === 0)).toHaveLength(successesBefore)
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(1)
	})

	test('a dither larger than the search box walks the star onto the new lock', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral', searchRegion: 32 })
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		expect(harness.client.dither(40, false, { pixels: 5, time: 0, timeout: 20 })).toBeTrue()

		for (let i = 0; i < DITHER_SETTLE_FRAMES && harness.client.getSettling(); i++) {
			await feedFrame(harness)
		}

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getSettling()).toBeFalse()
		expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(0)
		expect(eventsOf(harness.events, 'SettleDone').at(-1)!.Status).toBe(0)
		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeCloseTo(40, 5)
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(5)
	})

	test('the first frames after a settled dither do not add a transient pulse', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)
		await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		expect(harness.client.getSettling()).toBeFalse()
		const from = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		const extra = harness.guideOutputManager.pulses.slice(from)
		expect(extra.every((pulse) => pulse.duration < 80)).toBeTrue()
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(IMMEDIATE_SETTLE.pixels)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('dither during a partial pause moves the lock without pulsing', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		expect(harness.client.setPaused(true, false)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Paused')

		const before = harness.client.getLockPosition()!
		const pulsesBefore = harness.guideOutputManager.pulses.length
		expect(harness.client.dither(DITHER_AMOUNT_PX, false, IMMEDIATE_SETTLE)).toBeTrue()

		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeCloseTo(DITHER_AMOUNT_PX, 5)
		expect(harness.client.getSettling()).toBeTrue()

		await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.client.getSettling()).toBeTrue()

		expect(harness.client.setPaused(false)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('lock-shift walks the target at the configured pixel rate', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.setLockShiftParams({ rate: [36000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		const lock0 = harness.client.getLockPosition()!

		await Bun.sleep(400)
		await feedFrame(harness)

		const lock1 = harness.client.getLockPosition()!
		expect(lock1[0] - lock0[0]).toBeGreaterThan(3)
		expect(lock1[0] - lock0[0]).toBeLessThan(15)
		expect(lock1[1]).toBeCloseTo(lock0[1], 1)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('lock-shift on RA/Dec follows the calibrated axis unit vectors', async () => {
		const harness = await calibrateAndGuide({}, { focalLength: 1000, pixelSize: 5 })
		await establishLockReference(harness)

		const scale = harness.client.getPixelScale()
		expect(scale).toBeGreaterThan(0)
		expect(harness.client.setLockShiftParams({ rate: [scale * 36000, 0], axes: 'RA/Dec' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		const lock0 = harness.client.getLockPosition()!

		await Bun.sleep(400)
		await feedFrame(harness)

		const lock1 = harness.client.getLockPosition()!
		const dx = lock1[0] - lock0[0]
		const dy = lock1[1] - lock0[1]
		const { xAngle } = harness.client.getCalibrationData()
		const alongRA = dx * Math.cos(xAngle) + dy * Math.sin(xAngle)
		const alongDEC = -dx * Math.sin(xAngle) + dy * Math.cos(xAngle)

		expect(alongRA).toBeGreaterThan(3)
		expect(Math.abs(alongDEC)).toBeLessThan(1.5)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('lock-shift does not accumulate elapsed time while paused', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.setLockShiftParams({ rate: [36000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await feedFrame(harness)
		const lock0 = harness.client.getLockPosition()!

		expect(harness.client.setPaused(true, false)).toBeTrue()
		await Bun.sleep(500)
		expect(harness.client.setPaused(false)).toBeTrue()
		await feedFrame(harness)

		const lock1 = harness.client.getLockPosition()!
		expect(Math.hypot(lock1[0] - lock0[0], lock1[1] - lock0[1])).toBeLessThan(1.5)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('lock-shift does not accumulate while the guiding assistant is active', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(harness.client.setLockShiftParams({ rate: [36000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await feedFrame(harness)
		expect(harness.client.startGuidingAssistant({ measureBacklash: false })).toBeTrue()
		const lock0 = harness.client.getLockPosition()!

		await Bun.sleep(400)
		await feedFrame(harness)

		const lock1 = harness.client.getLockPosition()!
		expect(Math.hypot(lock1[0] - lock0[0], lock1[1] - lock0[1])).toBeLessThan(1.5)
		harness.client.stopGuidingAssistant()
	})

	test('lock-shift reports an envelope failure without silently clamping the target', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		const lockBefore = harness.client.getLockPosition()!

		expect(harness.client.setLockShiftParams({ rate: [1e7, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await Bun.sleep(200)
		await feedFrame(harness)

		const lock = harness.client.getLockPosition()!
		expect(lock).toEqual(lockBefore)
		expect(harness.client.getAppState()).toBe('LostLock')
		expect(eventsOf(harness.events, 'LockPositionShiftLimitReached')).toHaveLength(1)
	})

	test('a second dither before settle accumulates onto the same lock', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		const first = eventsOf(harness.events, 'GuidingDithered').at(-1)!
		const afterFirst = harness.client.getLockPosition()!

		expect(harness.client.getSettling()).toBeTrue()
		expect(harness.client.dither(2, false, IMMEDIATE_SETTLE)).toBeTrue()

		const second = eventsOf(harness.events, 'GuidingDithered').at(-1)!
		const afterSecond = harness.client.getLockPosition()!
		expect(eventsOf(harness.events, 'GuidingDithered')).toHaveLength(2)
		expect(eventsOf(harness.events, 'SettleBegin').length).toBeGreaterThanOrEqual(2)

		expect(afterFirst[0]).toBeCloseTo(before[0] + first.dx, 6)
		expect(afterFirst[1]).toBeCloseTo(before[1] + first.dy, 6)
		expect(afterSecond[0]).toBeCloseTo(before[0] + first.dx + second.dx, 6)
		expect(afterSecond[1]).toBeCloseTo(before[1] + first.dy + second.dy, 6)
		expect(harness.client.getSettling()).toBeTrue()
	})

	test('a spiral dither walks the lattice and pulses the axes the standalone plan computes', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		const calibration = solvedCalibration(harness)
		const first = await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		// The spiral opens with a declination-only step, so the guider must drive declination alone,
		// in the direction and for the duration the standalone conversion computes from the same
		// calibration. This is the end-to-end guard on the sign convention: an inverted rule would
		// keep the magnitudes and flip the direction.
		const decPlan = ditherPulsePlanFromCalibration({ rightAscension: 0, declination: DITHER_AMOUNT_PX }, calibration, MAX_DITHER_PULSE_MS)!
		expect(decPlan.rightAscension).toBeUndefined()
		expect(pulseDirection(first.totals[1], 'NORTH', 'SOUTH')).toBe(decPlan.declination!.direction)
		expect(Math.abs(first.totals[1])).toBeGreaterThan(DITHER_PULSE_BAND[0] * decPlan.declination!.duration)
		expect(Math.abs(first.totals[1])).toBeLessThan(DITHER_PULSE_BAND[1] * decPlan.declination!.duration)
		expect(Math.abs(first.totals[0])).toBeLessThan(CROSS_AXIS_PULSE_RATIO * Math.abs(first.totals[1]))
		expect(Math.hypot(first.dx, first.dy)).toBeCloseTo(DITHER_AMOUNT_PX, 6)

		const second = await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		// The second lattice step is right ascension only and orthogonal to the first.
		const raPlan = ditherPulsePlanFromCalibration({ rightAscension: DITHER_AMOUNT_PX, declination: 0 }, calibration, MAX_DITHER_PULSE_MS)!
		expect(raPlan.declination).toBeUndefined()
		expect(pulseDirection(second.totals[0], 'WEST', 'EAST')).toBe(raPlan.rightAscension!.direction)
		expect(Math.abs(second.totals[0])).toBeGreaterThan(DITHER_PULSE_BAND[0] * raPlan.rightAscension!.duration)
		expect(Math.abs(second.totals[0])).toBeLessThan(DITHER_PULSE_BAND[1] * raPlan.rightAscension!.duration)
		expect(Math.abs(second.totals[1])).toBeLessThan(CROSS_AXIS_PULSE_RATIO * Math.abs(second.totals[0]))
		// Closed-loop corrections leave a small sub-pixel residual on the orthogonal axis; the dot
		// product remains negligible compared with the 3 px dither vectors.
		expect(first.dx * second.dx + first.dy * second.dy).toBeCloseTo(0, 2)

		// Re-selecting the same mode restarts the lattice, so the next dither repeats the first step.
		harness.client.setDitherMode('spiral')
		const third = await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		expect(third.dx).toBeCloseTo(first.dx, 6)
		expect(third.dy).toBeCloseTo(first.dy, 6)
	})

	// Returns the native guide steps recorded from index `from` of the native event list on.
	function guideStepsFrom(harness: Harness, from: number) {
		return nativeOf(harness.native.slice(from), 'guideStep')
	}

	test(
		'the calibration clearing move returns the forward pulse time in fast pulses',
		async () => {
			const fast = makeHarness()
			await calibrate(fast)
			const slow = makeHarness({ fastRecenter: false })
			await calibrate(slow)

			// The simulated mount moves 7.5 px per 650 ms pulse, so two WEST steps pass the 12 px travel: 1300 ms to send
			// back. A fast pulse moves 0.8 of the 12 px jump limit, about 834 ms at the solved rate, then the rest follows.
			const east = (harness: Harness) => harness.guideOutputManager.pulses.filter((pulse) => pulse.direction === 'EAST').map((pulse) => pulse.duration)
			const west = fast.guideOutputManager.pulses.filter((pulse) => pulse.direction === 'WEST').reduce((sum, pulse) => sum + pulse.duration, 0)
			expect(fast.client.getCalibrated()).toBeTrue()
			expect(east(fast)).toHaveLength(2)
			expect(east(fast)[0]).toBeGreaterThan(800)
			expect(east(fast)[0]).toBeLessThan(870)
			expect(east(fast)[0] + east(fast)[1]).toBe(west)
			expect(slow.client.getCalibrated()).toBeTrue()
			expect(east(slow).every((duration) => duration === 650)).toBeTrue()

			// The DEC return sends the NORTH pulse time back SOUTH, the first pulse sized like the RA one, about 834 ms.
			const total = (harness: Harness, direction: string) => harness.guideOutputManager.pulses.filter((pulse) => pulse.direction === direction).reduce((sum, pulse) => sum + pulse.duration, 0)
			const south = fast.guideOutputManager.pulses.filter((pulse) => pulse.direction === 'SOUTH').map((pulse) => pulse.duration)
			expect(south[0]).toBeGreaterThan(800)
			expect(south[0]).toBeLessThan(870)
			expect(total(fast, 'SOUTH')).toBe(total(fast, 'NORTH'))
			expect(total(slow, 'SOUTH')).toBe(total(slow, 'NORTH'))
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test(
		'a dither clears the controller history before the next correction',
		async () => {
			const harness = await calibrateAndGuide({ fastRecenter: false })
			await establishLockReference(harness)
			harness.mount.driftX = RA_AXIS[0]
			harness.mount.driftY = RA_AXIS[1]
			for (let i = 0; i < 3; i++) await feedFrame(harness)
			harness.mount.driftX = 0
			harness.mount.driftY = 0
			expect(nativeOf(harness.native, 'guideStep').at(-1)!.diagnostics.filteredRA).not.toBe(0)

			const from = harness.native.length
			expect(harness.client.dither(4, true, IMMEDIATE_SETTLE)).toBeTrue()
			for (let i = 0; i < 3; i++) await feedFrame(harness)

			// PHD2's hysteresis forgets its last move when the lock moves, so the first correction after the dither is the
			// fresh error alone: aggressiveness x (1 - hysteresis) x error.
			const { hysteresisRA, aggressivenessRA } = DEFAULT_GUIDER_CONFIG
			const step = guideStepsFrom(harness, from).find((step) => step.diagnostics.filteredRA !== 0)!
			expect(step.recentering).toBeUndefined()
			expect(step.diagnostics.filteredRA).toBeCloseTo(aggressivenessRA * (1 - hysteresisRA) * step.diagnostics.axisErrorRA!, 6)
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test(
		'fast recenter moves the star onto the dithered lock with one full-gain pulse',
		async () => {
			const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
			await establishLockReference(harness)

			const from = harness.native.length
			const pulsesFrom = harness.guideOutputManager.pulses.length
			expect(harness.client.dither(5, true, IMMEDIATE_SETTLE)).toBeTrue()
			await feedFrame(harness)

			// A 5 px dither is shorter than 0.7 of the 32 px search half-side, so the first frame recenters it whole, at the
			// solved rate and without the controller's aggressiveness.
			const [recenter] = guideStepsFrom(harness, from)
			const { xRate } = harness.client.getCalibrationData()
			expect(recenter.recentering).toBeTrue()
			expect(recenter.ra.duration).toBeCloseTo(5 / xRate, -1)
			expect(recenter.ra.limited).toBeFalse()
			expect(recenter.dec.duration).toBeLessThan(0.1 * recenter.ra.duration)
			expect(harness.guideOutputManager.pulses.slice(pulsesFrom).map((pulse) => pulse.direction)).toContain(recenter.ra.direction!)

			await feedFrame(harness)
			const [, next] = guideStepsFrom(harness, from)
			expect(next.recentering).toBeUndefined()
			expect(Math.hypot(next.dx, next.dy)).toBeLessThan(0.5)
			expect(harness.client.getSettling()).toBeFalse()
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test(
		'fast recenter splits a dither longer than the step into moves of 0.7 of the search half-side',
		async () => {
			const harness = await calibrateAndGuide({ ditherMode: 'spiral', searchRegion: 16 })
			await establishLockReference(harness)

			const from = harness.native.length
			expect(harness.client.dither(12, true, { pixels: 1, time: 0, timeout: 20 })).toBeTrue()
			for (let i = 0; i < 4; i++) await feedFrame(harness)

			// 12 px in steps of 0.7 x 8 = 5.6 px: 5.6, 5.6 and the 0.8 px left, then the controller takes over.
			const { xRate } = harness.client.getCalibrationData()
			const steps = guideStepsFrom(harness, from)
			const recentering = steps.filter((step) => step.recentering)
			expect(recentering.map((step) => Math.round(step.ra.duration * xRate * 10) / 10)).toEqual([5.6, 5.6, 0.8])
			expect(steps[recentering.length].recentering).toBeUndefined()
			expect(Math.hypot(steps.at(-1)!.dx, steps.at(-1)!.dy)).toBeLessThan(1)
			expect(eventsOf(harness.events, 'SettleDone').at(-1)!.Status).toBe(0)
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test(
		'without fast recenter the controller walks the star onto the dithered lock',
		async () => {
			const harness = await calibrateAndGuide({ ditherMode: 'spiral', fastRecenter: false })
			await establishLockReference(harness)

			const from = harness.native.length
			expect(harness.client.dither(5, true, IMMEDIATE_SETTLE)).toBeTrue()
			await feedFrame(harness)

			const [first] = guideStepsFrom(harness, from)
			const { xRate } = harness.client.getCalibrationData()
			expect(first.recentering).toBeUndefined()
			expect(first.ra.duration).toBeLessThan(0.8 * (5 / xRate))
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test(
		'a dither whose lock would leave the frame is reflected inside it',
		async () => {
			const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
			await establishLockReference(harness)

			// The lock sits near the right edge, so the spiral's first RA step would put it out of the 64 px search margin.
			const before = harness.client.getLockPosition()!
			const { xAngle } = harness.client.getCalibrationData()
			const requested = new DitherGenerator({ mode: 'spiral' }).next(60, true).rightAscension
			const margin = 1 + 64 / 2
			expect(before[0] + requested * Math.cos(xAngle) + margin).toBeGreaterThanOrEqual(FRAME_WIDTH)

			expect(harness.client.dither(60, true, { pixels: 1, time: 0, timeout: 20 })).toBeTrue()
			const { dx, dy } = eventsOf(harness.events, 'GuidingDithered').at(-1)!
			expect(dx).toBeCloseTo(-requested * Math.cos(xAngle), 6)
			expect(dy).toBeCloseTo(-requested * Math.sin(xAngle), 6)

			const [x, y] = harness.client.getLockPosition()!
			expect(x).toBeGreaterThanOrEqual(margin)
			expect(x + margin).toBeLessThan(FRAME_WIDTH)
			expect(y).toBeGreaterThanOrEqual(margin)
			expect(y + margin).toBeLessThan(FRAME_HEIGHT)

			// The recenter steps keep the star inside the search box all the way to the reflected lock.
			for (let i = 0; i < 8 && harness.client.getSettling(); i++) await feedFrame(harness)
			expect(eventsOf(harness.events, 'LockPositionLost')).toHaveLength(0)
			expect(eventsOf(harness.events, 'SettleDone').at(-1)!.Status).toBe(0)
		},
		CLOSED_LOOP_TIMEOUT,
	)

	test('stopping a guiding session reports both stop events and keeps the calibration', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.client.stopCapture()

		expect(harness.client.getAppState()).toBe('Stopped')
		expect(eventsOf(harness.events, 'GuidingStopped')).toHaveLength(1)
		expect(eventsOf(harness.events, 'LoopingExposuresStopped')).toHaveLength(1)
		// A stop does not invalidate the solved calibration, so guiding can resume without one.
		expect(harness.client.getCalibrated()).toBeTrue()
	})

	test('stopCapture during a pulse wait starts no replacement exposure', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		harness.mount.driftX = RA_AXIS[0] * 2
		harness.mount.driftY = RA_AXIS[1] * 2
		for (let i = 0; i < 3; i++) await feedFrame(harness)

		const handler = harness.cameraManager.handler!
		harness.mount.advance(harness.guideOutputManager.pulses)
		const buffer = buildFrameBuffer(harness.mount.offsetX, harness.mount.offsetY)
		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		const pulsesBefore = harness.guideOutputManager.pulses.length

		// The assertion is that stopCapture during an in-flight pulse wait starts no replacement
		// exposure, so this pulse must occupy real wall-clock time.
		harness.guideOutputManager.pulseHoldScale = 1
		handler.blobReceived!(harness.camera, buffer, 'raw')
		for (let i = 0; i < 200 && harness.guideOutputManager.pulses.length === pulsesBefore; i++) {
			await Bun.sleep(1)
		}

		expect(harness.client.stopCapture()).toBeTrue()
		await Bun.sleep(400)

		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
	})

	test('guide after stop reuses the calibration and resumes corrections', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		harness.client.stopCapture()
		expect(harness.client.getCalibrated()).toBeTrue()

		const startCalibration = eventsOf(harness.events, 'StartCalibration').length
		const startGuiding = eventsOf(harness.events, 'StartGuiding').length

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(eventsOf(harness.events, 'StartCalibration')).toHaveLength(startCalibration)
		expect(eventsOf(harness.events, 'StartGuiding').length).toBe(startGuiding + 1)

		await establishLockReference(harness)
		const pulsesBefore = harness.guideOutputManager.pulses.length
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('disconnect during guiding issues no further pulses', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 3; i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(0)

		const handler = harness.cameraManager.handler
		const camera = harness.camera
		const pulsesBefore = harness.guideOutputManager.pulses.length
		const exposuresBefore = harness.cameraManager.startExposureCalls.length

		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeFalse()

		handler!.blobReceived!(camera, FRAME_BUFFER, 'raw')
		await Bun.sleep(30)

		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)
	})

	test('a second session after disconnect starts without the previous lock or calibration', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		expect(harness.client.dither(3, false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getLockPosition()).toBeDefined()
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()

		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getSettling()).toBeFalse()

		harness.frameCount = 0
		harness.mount.offsetX += 8
		harness.mount.offsetY -= 6
		expect(connect(harness)).toBeTrue()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getLockPosition()).toBeUndefined()

		harness.client.loop()
		await feedFrame(harness)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')
		expect(harness.client.getCalibrated()).toBeFalse()

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('loop during guiding stops pulses and keeps the exposure loop', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		const pulsesWhileGuiding = harness.guideOutputManager.pulses.length
		expect(pulsesWhileGuiding).toBeGreaterThan(0)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		expect(harness.client.loop()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Selected')
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.cameraManager.startExposureCalls.length).toBe(exposuresBefore)

		const pulsesAfterLoop = harness.guideOutputManager.pulses.length
		const stepsAfterLoop = eventsOf(harness.events, 'GuideStep').length
		for (let i = 0; i < 4; i++) await feedFrame(harness)

		expect(harness.guideOutputManager.pulses.length).toBe(pulsesAfterLoop)
		expect(eventsOf(harness.events, 'GuideStep')).toHaveLength(stepsAfterLoop)
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThan(exposuresBefore)
		expect(eventsOf(harness.events, 'LoopingExposures').length).toBeGreaterThan(0)
	})

	test('loop during guiding fails settle and drops dither and lock-shift offsets', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)
		const before = harness.client.getLockPosition()!

		expect(harness.client.setLockShiftParams({ rate: [36000, 0], axes: 'X/Y' })).toBeTrue()
		expect(harness.client.setLockShiftEnabled(true)).toBeTrue()
		await Bun.sleep(400)
		await feedFrame(harness)
		const shifted = harness.client.getLockPosition()!

		expect(harness.client.dither(DITHER_AMOUNT_PX, false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getSettling()).toBeTrue()
		const dithered = harness.client.getLockPosition()!
		expect(Math.hypot(dithered[0] - shifted[0], dithered[1] - shifted[1])).toBeCloseTo(DITHER_AMOUNT_PX, 5)

		expect(harness.client.loop()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Selected')
		const afterLoop = harness.client.getLockPosition()!
		expect(Math.hypot(afterLoop[0] - dithered[0], afterLoop[1] - dithered[1])).toBeGreaterThan(1)
		expect(Math.hypot(afterLoop[0] - before[0], afterLoop[1] - before[1])).toBeLessThan(1)
		expect(harness.client.getSettling()).toBeFalse()
		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).not.toBe(0)
		expect(done.Error).toBe('looping started')

		const pulsesAfterLoop = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 3; i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesAfterLoop)

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.client.getCalibrated()).toBeTrue()
		await establishLockReference(harness)

		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - dithered[0], after[1] - dithered[1])).toBeGreaterThan(1)
		const pulsesBefore = harness.guideOutputManager.pulses.length
		const stepsBefore = eventsOf(harness.events, 'GuideStep').length
		await feedFrame(harness)
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(eventsOf(harness.events, 'GuideStep').length).toBe(stepsBefore + 1)
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(2)
		expect(harness.guideOutputManager.pulses.slice(pulsesBefore).every((pulse) => pulse.duration < 80)).toBeTrue()
	})

	test('stop and disconnect leave no pending capture or pulse work', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)
		harness.mount.driftX = RA_AXIS[0] * 0.8
		harness.mount.driftY = RA_AXIS[1] * 0.8
		for (let i = 0; i < 3; i++) await feedFrame(harness)

		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.disconnect()).toBeTrue()

		const exposures = harness.cameraManager.startExposureCalls.length
		const pulses = harness.guideOutputManager.pulses.length
		const eventCount = harness.events.length

		await Bun.sleep(5500)

		expect(harness.cameraManager.startExposureCalls.length).toBe(exposures)
		expect(harness.guideOutputManager.pulses.length).toBe(pulses)
		expect(harness.events.length).toBe(eventCount)
		expect(harness.client.getAppState()).toBe('Stopped')
	})

	test('end-to-end first light calibrates, guides a drift, then releases the session', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION })
		expect(connect(harness)).toBeTrue()
		expect(harness.client.loop()).toBeTrue()
		await feedFrame(harness)
		expect(harness.client.findStar()).toBeDefined()
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		await establishLockReference(harness)

		const distances: number[] = []
		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2
		for (let i = 0; i < 8; i++) {
			await feedFrame(harness)
			const step = eventsOf(harness.events, 'GuideStep').at(-1)!
			distances.push(Math.hypot(step.dx, step.dy))
		}

		expect(Math.max(...distances)).toBeLessThan(8)
		expect(harness.guideOutputManager.pulses.some((pulse) => pulse.direction === 'WEST' || pulse.direction === 'EAST')).toBeTrue()
		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getAppState()).toBe('Stopped')
	})

	test('a full session connects, loops, calibrates, dithers, stops and disconnects', async () => {
		const harness = makeHarness({ calibrator: FAST_CALIBRATION, ditherMode: 'spiral' })
		expect(connect(harness)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeFalse()

		expect(harness.client.loop()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Looping')
		await feedFrame(harness)
		expect(harness.client.findStar()).toBeDefined()
		expect(harness.client.getAppState()).toBe('Selected')

		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		expect(harness.client.getAppState()).toBe('Calibrating')

		for (let i = 0; i < MAX_CALIBRATION_FRAMES; i++) {
			await feedFrame(harness)
			if (harness.client.getCalibrated()) break
		}

		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Guiding')
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		await ditherAndSettle(harness, DITHER_AMOUNT_PX)
		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).toBe(0)
		expect(harness.client.getSettling()).toBeFalse()
		expect(harness.client.getAppState()).toBe('Guiding')
		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeCloseTo(DITHER_AMOUNT_PX, 5)

		expect(harness.client.stopCapture()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeTrue()
		expect(harness.client.getLockPosition()).toBeDefined()

		expect(harness.client.disconnect()).toBeTrue()
		expect(harness.client.getAppState()).toBe('Stopped')
		expect(harness.client.getCalibrated()).toBeFalse()
		expect(harness.client.getLockPosition()).toBeUndefined()
		expect(harness.client.getConnected()).toBeFalse()
	})

	test('end-to-end dither settles on the new lock then resumes guiding', async () => {
		const harness = await calibrateAndGuide({ ditherMode: 'spiral' })
		await establishLockReference(harness)

		const before = harness.client.getLockPosition()!
		await ditherAndSettle(harness, DITHER_AMOUNT_PX)

		const done = eventsOf(harness.events, 'SettleDone').at(-1)!
		expect(done.Status).toBe(0)
		expect(harness.client.getSettling()).toBeFalse()

		const after = harness.client.getLockPosition()!
		expect(Math.hypot(after[0] - before[0], after[1] - before[1])).toBeCloseTo(DITHER_AMOUNT_PX, 5)
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(IMMEDIATE_SETTLE.pixels)

		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2
		const pulsesBefore = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
		expect(harness.client.getAppState()).toBe('Guiding')
	})

	test('end-to-end a short cloud run suppresses pulses and resumes without a jump', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const pulsesBefore = harness.guideOutputManager.pulses.length
		for (let i = 0; i < 3; i++) await feedEmptyFrame(harness)

		expect(harness.client.getAppState()).toBe('Guiding')
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)
		expect(eventsOf(harness.events, 'LockPositionLost')).toBeEmpty()

		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')
		const extra = harness.guideOutputManager.pulses.slice(pulsesBefore)
		expect(extra.every((pulse) => pulse.duration < 80)).toBeTrue()
		const step = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(Math.hypot(step.dx, step.dy)).toBeLessThan(3)
	})

	test('end-to-end a missing exposure retries and the session continues', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		const exposuresBefore = harness.cameraManager.startExposureCalls.length
		const pulsesBefore = harness.guideOutputManager.pulses.length
		const timedOut = (events: readonly PHD2Events[]) => eventsOf(events, 'Alert').filter((alert) => alert.Type === 'warning' && alert.Msg.includes('timed out'))
		const timeoutBefore = timedOut(harness.events).length

		for (let i = 0; i < 200 && timedOut(harness.events).length === timeoutBefore; i++) {
			await Bun.sleep(50)
		}

		expect(timedOut(harness.events).length).toBeGreaterThan(timeoutBefore)
		expect(harness.cameraManager.startExposureCalls.length).toBeGreaterThan(exposuresBefore)
		expect(harness.guideOutputManager.pulses.length).toBe(pulsesBefore)

		harness.mount.driftX = RA_AXIS[0] * 1.2
		harness.mount.driftY = RA_AXIS[1] * 1.2
		await feedFrame(harness)
		expect(harness.client.getAppState()).toBe('Guiding')
		for (let i = 0; i < 4; i++) await feedFrame(harness)
		expect(harness.guideOutputManager.pulses.length).toBeGreaterThan(pulsesBefore)
	})

	// Lunar surface wider than the frame by LUNAR_MARGIN on every side, so calibration travel and drift never
	// expose a texture edge.
	const LUNAR_MARGIN = 80
	const LUNAR_SURFACE = textureScene(41, FRAME_WIDTH + 2 * LUNAR_MARGIN, FRAME_HEIGHT + 2 * LUNAR_MARGIN, 1100)
	// Gaussian seeing tip/tilt added to each rendered frame only, in image pixels per axis (1 sigma).
	const SEEING_JITTER_PX = 0.5
	// Wall-clock spacing of guided frame deliveries, in ms. The client stamps captureMonotonic on arrival, so pacing
	// keeps the number of frames per correction interval independent of rendering and tracking speed.
	const LUNAR_FRAME_PERIOD_MS = 150
	// Mount drift per guided frame along RA and DEC, in pixels: 7.2 px of RA travel plus 4.8 px of DEC travel, about
	// 8.7 px of image displacement, over the 60-frame run.
	const LUNAR_DRIFT_RA_PX = 0.12
	const LUNAR_DRIFT_DEC_PX = 0.08
	const LUNAR_GUIDED_FRAMES = 60

	// Renders the Lunar surface displaced by the mount offset plus this frame's seeing jitter as a FITS buffer.
	async function buildLunarFrameBuffer(offsetX: number, offsetY: number, seed: number) {
		const scene = (x: number, y: number) => LUNAR_SURFACE(x - offsetX + LUNAR_MARGIN, y - offsetY + LUNAR_MARGIN)
		const { raw, metadata } = renderScene(FRAME_WIDTH, FRAME_HEIGHT, scene, { gain: 0.15, offset: 0.4, noise: 0.003, seed })
		const image: Image = { header: { SIMPLE: true, BITPIX: -32, NAXIS: 2, NAXIS1: FRAME_WIDTH, NAXIS2: FRAME_HEIGHT }, metadata, raw }
		const buffer = Buffer.alloc(FRAME_WIDTH * FRAME_HEIGHT * 4 + 100000)
		await writeImageToFits(image, bufferSink(buffer))
		return buffer
	}

	// Calibrates on the Lunar surface, guides a drifting mount through seeing jitter and returns the true pointing
	// error (mount offset minus lock offset) after every guided frame plus the commanded pulse travel in pixels.
	async function lunarClosedLoop(guider: GuiderClientOptions['guider']) {
		const random = mulberry32(17)
		const gaussian = () => Math.sqrt(-2 * Math.log(Math.max(1e-12, random()))) * Math.cos(TAU * random())
		const tracker = new SolarSystemTracker({ mode: 'lunar', plane: 'mono' })
		const harness = makeHarness({ calibrator: FAST_CALIBRATION, guider, decodeImage: (data) => readImageFromBuffer(data) }, tracker)
		let seed = 0
		let due = 0
		const lunarFrame = async (jitter: boolean) => {
			harness.mount.advance(harness.guideOutputManager.pulses)
			const jx = jitter ? SEEING_JITTER_PX * gaussian() : 0
			const jy = jitter ? SEEING_JITTER_PX * gaussian() : 0
			const buffer = await buildLunarFrameBuffer(harness.mount.offsetX + jx, harness.mount.offsetY + jy, ++seed)
			if (jitter) await Bun.sleep(Math.max(0, due - performance.now()))
			due = performance.now() + LUNAR_FRAME_PERIOD_MS
			return await feedBuffer(harness, buffer)
		}

		connect(harness)
		harness.client.loop()
		await lunarFrame(false)
		expect(harness.client.guide(false, IMMEDIATE_SETTLE)).toBeTrue()
		for (let i = 0; i < MAX_CALIBRATION_FRAMES && !harness.client.getCalibrated(); i++) await lunarFrame(false)
		expect(harness.client.getCalibrated()).toBeTrue()

		// The calibration resolves the 20° camera rotation from surface registration alone.
		const calibration = harness.client.getCalibrationData()
		expect(calibration.xRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 2)
		expect(calibration.yRate).toBeCloseTo(MOUNT_RATE_PX_PER_MS, 2)
		expect(Math.abs(Math.sin(calibration.xAngle - MOUNT_ANGLE))).toBeLessThan(0.05)
		expect(solarSystemTrackingOf(tracker.lastResult)?.targetMode).toBe('surfacePoint')

		for (let i = 0; i < LOCK_AVERAGING_FRAMES; i++) await lunarFrame(true)
		const lockX = harness.mount.offsetX
		const lockY = harness.mount.offsetY
		harness.mount.driftX = RA_AXIS[0] * LUNAR_DRIFT_RA_PX + DEC_AXIS[0] * LUNAR_DRIFT_DEC_PX
		harness.mount.driftY = RA_AXIS[1] * LUNAR_DRIFT_RA_PX + DEC_AXIS[1] * LUNAR_DRIFT_DEC_PX
		const errors: (readonly [number, number])[] = []
		const from = harness.guideOutputManager.pulses.length

		for (let i = 0; i < LUNAR_GUIDED_FRAMES; i++) {
			await lunarFrame(true)
			errors.push([harness.mount.offsetX - lockX, harness.mount.offsetY - lockY])
		}

		expect(eventsOf(harness.events, 'StarLost')).toBeEmpty()
		expect(harness.client.getAppState()).toBe('Guiding')

		const travel = harness.guideOutputManager.pulses.slice(from).reduce((sum, { duration }) => sum + duration * MOUNT_RATE_PX_PER_MS, 0)
		return { errors, travel } as const
	}

	test('the native stream reports state changes, the solved calibration and guide steps in pixels', async () => {
		const harness = await calibrateAndGuide()
		await establishLockReference(harness)

		expect(nativeOf(harness.native, 'connected')).toEqual([expect.objectContaining({ state: 'stopped' })])
		const states = nativeOf(harness.native, 'stateChanged').map(({ previous, state }) => `${previous}>${state}`)
		expect(states).toContain('stopped>looping')
		expect(states).toContain('calibrating>guiding')
		expect(harness.client.state).toBe('guiding')

		const completed = nativeOf(harness.native, 'calibrationCompleted')
		expect(completed).toHaveLength(1)
		expect(completed[0].guideOutput).toBe(harness.guideOutput.name)
		const { ra, dec } = completed[0].calibration
		expect(ra.ratePxPerMs).toBeGreaterThan(0)

		// Axis errors leave the controller in pulse-equivalent milliseconds and are reported in pixels.
		const step = nativeOf(harness.native, 'guideStep').at(-1)!
		expect(step.raDistance).toBeCloseTo((step.diagnostics.axisErrorRA ?? 0) * ra.ratePxPerMs, 9)
		expect(step.decDistance).toBeCloseTo((step.diagnostics.axisErrorDEC ?? 0) * dec.ratePxPerMs, 9)
		expect(step.ra.duration).toBe(Math.round(step.ra.requested))
		expect(step.dec.duration).toBe(Math.round(step.dec.requested))

		const phd2 = eventsOf(harness.events, 'GuideStep').at(-1)!
		expect(phd2).toMatchObject({ Frame: step.frameId, RADistanceRaw: step.raDistance, DECDistanceRaw: step.decDistance, RADuration: step.ra.duration, DECDuration: step.dec.duration })
	})
	test('SolarSystemTracker calibrates and guides a drifting Lunar surface without chasing seeing', async () => {
		// Each correction tick aggregates the three frames delivered within 375 ms with a robust mean.
		const { errors, travel } = await lunarClosedLoop({ correctionIntervalMs: 375, correctionSampleCapacity: 32, correctionAggregation: 'robust' })
		const tail = errors.slice(-LUNAR_GUIDED_FRAMES / 2)
		const meanX = tail.reduce((sum, [x]) => sum + x, 0) / tail.length
		const meanY = tail.reduce((sum, [, y]) => sum + y, 0) / tail.length
		const rms = Math.sqrt(tail.reduce((sum, [x, y]) => sum + (x - meanX) ** 2 + (y - meanY) ** 2, 0) / tail.length)

		// The drift is removed: the true pointing stays near the lock instead of walking 8.7 px away.
		expect(Math.hypot(meanX, meanY)).toBeLessThan(1)
		expect(Math.max(...errors.map(([x, y]) => Math.hypot(x, y)))).toBeLessThan(2.5)
		expect(rms).toBeLessThan(SEEING_JITTER_PX)
		// Seeing is not chased: the commanded travel stays close to the 12 px RA plus DEC drift budget, whereas
		// correcting every jittered frame commands about 50% more.
		expect(travel).toBeLessThan(1.25 * LUNAR_GUIDED_FRAMES * (LUNAR_DRIFT_RA_PX + LUNAR_DRIFT_DEC_PX))
	})
})
