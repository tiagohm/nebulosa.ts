import { expect, test } from 'bun:test'
import { DEG2RAD } from '../../../src/core/constants'
import { calibrationRaPulse, flipGuidingCalibration, type GuidingCalibrationConfig, type GuidingCalibrationPhase, GuidingCalibrator } from '../../../src/observation/guiding/calibrator'
import type { CalibrationMatrix } from '../../../src/observation/guiding/guider'
import { trackingResultFromStars, type GuideFrame } from '../../../src/observation/guiding/tracker'
import type { GuideStar } from '../../../src/observation/guiding/tracker.star'

const WIDTH = 800
const HEIGHT = 600

// Builds one deterministic synthetic guide star.
function star(index: number, patch: Partial<GuideStar> = {}) {
	return { x: 140 + index * 95, y: 120 + index * 60, snr: 20 + index, flux: 2000 + index * 200, hfd: 2.8, ellipticity: 0.15, fwhm: 4, ...patch }
}

// Builds a deterministic list of guide stars.
function starList(count: number, patch?: (star: GuideStar, index: number) => GuideStar) {
	const stars = new Array<GuideStar>(count)

	for (let i = 0; i < count; i++) {
		const current = star(i)
		stars[i] = patch ? patch(current, i) : current
	}

	return stars
}

// Wraps a star list into a guide frame fixture.
function guideFrame(stars: readonly GuideStar[], timestamp = 0, frameId?: number): GuideFrame {
	return { tracking: trackingResultFromStars(stars), width: WIDTH, height: HEIGHT, timestamp, frameId }
}

// Applies a global translation to all stars in one frame.
function shiftStars(stars: readonly GuideStar[], dx: number, dy: number) {
	return stars.map((star) => ({ ...star, x: star.x + dx, y: star.y + dy }))
}

interface CalibrationSimulation {
	readonly raVector: readonly [number, number]
	readonly decVector: readonly [number, number]
	readonly decBacklashSteps?: number
	readonly reverseRaScale?: number
	readonly reverseRaVector?: readonly [number, number]
	readonly reverseRaBacklashSteps?: number
	readonly reverseDecScale?: number
	readonly maxFrames?: number
}

const BASE_STARS = starList(5)

const BASE_CONFIG: Partial<GuidingCalibrationConfig> = {
	raPulse: 100,
	decPulse: 100,
	maxRaSteps: 10,
	maxDecSteps: 10,
	maxRaNoMotionSteps: 3,
	maxDecNoMotionSteps: 4,
	minMovePerStepPx: 0.05,
	minNetRaTravelPx: 2.4,
	minNetDecTravelPx: 2.4,
	maxFrameJumpPx: 4,
	maxBadFrames: 1,
	clearingMoveFraction: 1,
	maxClearingSteps: 10,
	maxClearingOffsetPx: 0.8,
	// The clearing tests script one reverse motion per raPulse step and the solve tests budget their frames for the
	// forward legs; the fast pulses and the DEC return have tests of their own.
	fastClearing: false,
	decReturnEnabled: false,
	edgeMarginPx: 10,
	minRatePxPerMs: 1e-4,
	maxRatePxPerMs: 1,
}

// Merges the test defaults into a fully-specified calibrator config.
function calibrationConfig(config: Partial<GuidingCalibrationConfig> = {}) {
	return {
		...BASE_CONFIG,
		...config,
	}
}

// Runs the calibrator against a deterministic pulse-to-motion simulator.
function runCalibration(config: Partial<GuidingCalibrationConfig>, simulation: CalibrationSimulation, declination?: number) {
	const calibrator = new GuidingCalibrator(calibrationConfig(config))
	calibrator.setDeclination(declination)
	let offsetX = 0
	let offsetY = 0
	let timestamp = 0
	let frameId = 0
	let decBacklashRemaining = simulation.decBacklashSteps ?? 0
	let reverseRaBacklashRemaining = simulation.reverseRaBacklashSteps ?? 0
	let step = calibrator.processFrame(guideFrame(BASE_STARS, timestamp, frameId++))
	const phases: GuidingCalibrationPhase[] = [step.phase]

	while (step.completed === undefined && step.failure === undefined && frameId <= (simulation.maxFrames ?? 40)) {
		const pulse = step.pulse

		if (pulse?.ra.duration !== undefined && pulse.ra.duration > 0) {
			const sign = pulse.ra.direction === calibrator.config.raDirection ? 1 : -1
			const scale = sign < 0 ? (simulation.reverseRaScale ?? 1) : 1
			const vector = sign < 0 ? (simulation.reverseRaVector ?? simulation.raVector) : simulation.raVector

			if (sign < 0 && reverseRaBacklashRemaining > 0) {
				reverseRaBacklashRemaining--
			} else {
				offsetX += vector[0] * sign * scale * (pulse.ra.duration / calibrator.config.raPulse)
				offsetY += vector[1] * sign * scale * (pulse.ra.duration / calibrator.config.raPulse)
			}
		}

		if (pulse?.dec.duration !== undefined && pulse.dec.duration > 0) {
			const sign = pulse.dec.direction === calibrator.config.decDirection ? 1 : -1

			if (sign > 0 && decBacklashRemaining > 0) {
				decBacklashRemaining--
			} else {
				const scale = sign < 0 ? (simulation.reverseDecScale ?? 1) : 1
				offsetX += simulation.decVector[0] * sign * scale * (pulse.dec.duration / calibrator.config.decPulse)
				offsetY += simulation.decVector[1] * sign * scale * (pulse.dec.duration / calibrator.config.decPulse)
			}
		}

		timestamp += 1000
		step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, offsetX, offsetY), timestamp, frameId++))
		phases.push(step.phase)
	}

	return { calibrator, step, phases }
}

// Multiplies two 2x2 matrices stored in row-major order.
function multiply2x2(a: CalibrationMatrix, b: CalibrationMatrix): CalibrationMatrix {
	return [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3]]
}

test('completes RA clear and DEC backlash calibration with invertible matrix', () => {
	const simulation = runCalibration({}, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], decBacklashSteps: 2 })
	expect(simulation.step.failure).toBeUndefined()
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.phases).toContain('raClearPulse')
	expect(simulation.phases).toContain('decBacklashClearing')
	expect(simulation.step.diagnostics.phaseHistory).toContain('precheck')
	expect(simulation.step.diagnostics.phaseHistory).toContain('acquireLock')
	expect(simulation.step.diagnostics.phaseHistory).toContain('completed')

	const completed = simulation.step.completed!
	const raLength = Math.hypot(0.8, 0.2)
	const decLength = Math.hypot(-0.15, 0.75)
	expect(completed.ra.unitX).toBeCloseTo(0.8 / raLength, 6)
	expect(completed.ra.unitY).toBeCloseTo(0.2 / raLength, 6)
	expect(completed.dec.unitX).toBeCloseTo(-0.15 / decLength, 6)
	expect(completed.dec.unitY).toBeCloseTo(0.75 / decLength, 6)
	expect(completed.ra.ratePxPerMs).toBeCloseTo(raLength / 100, 6)
	expect(completed.dec.ratePxPerMs).toBeCloseTo(decLength / 100, 6)
	expect(completed.backlash).toBe(200)
	expect(completed.warnings).toEqual([])

	const product = multiply2x2(completed.imageMotion, completed.imageToAxis)
	expect(product[0]).toBeCloseTo(1, 6)
	expect(product[1]).toBeCloseTo(0, 6)
	expect(product[2]).toBeCloseTo(0, 6)
	expect(product[3]).toBeCloseTo(1, 6)
})

test('flips calibration matrices and reverses DEC output direction', () => {
	const simulation = runCalibration({}, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], decBacklashSteps: 2 })
	const completed = simulation.step.completed!
	const flipped = flipGuidingCalibration(completed, true)

	expect(flipped.ra.direction).toBe(completed.ra.direction)
	expect(flipped.dec.direction).toBe('SOUTH')
	expect(flipped.ra.unitX).toBeCloseTo(-completed.ra.unitX, 8)
	expect(flipped.ra.unitY).toBeCloseTo(-completed.ra.unitY, 8)
	expect(flipped.dec.unitX).toBeCloseTo(completed.dec.unitX, 8)
	expect(flipped.dec.unitY).toBeCloseTo(completed.dec.unitY, 8)

	const product = multiply2x2(flipped.imageMotion, flipped.imageToAxis)
	expect(product[0]).toBeCloseTo(1, 6)
	expect(product[1]).toBeCloseTo(0, 6)
	expect(product[2]).toBeCloseTo(0, 6)
	expect(product[3]).toBeCloseTo(1, 6)
})

test('reset clears the previous completed result before a new calibration run', () => {
	const first = runCalibration({}, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], decBacklashSteps: 2 })
	expect(first.step.completed).toBeDefined()

	const calibrator = first.calibrator
	calibrator.reset()

	// The first frame of the new run only acquires the lock and queues the first RA pulse, so it must not
	// surface the previous run's completed result or failure.
	const step = calibrator.processFrame(guideFrame(BASE_STARS, 99999, 500))
	expect(step.phase).toBe('raForwardPulse')
	expect(step.completed).toBeUndefined()
	expect(step.failure).toBeUndefined()
})

test('fails when RA travel never reaches the configured threshold', () => {
	const simulation = runCalibration({ maxRaSteps: 3, maxRaNoMotionSteps: 8, minNetRaTravelPx: 2 }, { raVector: [0.2, 0.02], decVector: [-0.1, 0.6] })
	expect(simulation.step.completed).toBeUndefined()
	expect(simulation.step.failure).toBeDefined()
	expect(simulation.step.failure!.code).toBe('insufficient_ra_movement')
})

test('the RA calibration pulse is lengthened by 1/cos(declination), up to 60°', () => {
	expect(calibrationRaPulse(650)).toBe(650)
	expect(calibrationRaPulse(650, 0)).toBe(650)
	expect(calibrationRaPulse(650, 45 * DEG2RAD)).toBe(919)
	expect(calibrationRaPulse(650, -60 * DEG2RAD)).toBe(1300)
	expect(calibrationRaPulse(650, -70.4 * DEG2RAD)).toBe(1300)
})

test('RA steps lengthened for the declination reach the travel that equatorial steps fall short of', () => {
	// At 60° of declination a 100 ms pulse moves the star 0.25 px, half of what it would at the equator.
	const simulation = { raVector: [0.25, 0], decVector: [0, 0.5] } as const
	const config = { minNetRaTravelPx: 4 }
	expect(runCalibration(config, simulation).step.failure?.code).toBe('insufficient_ra_movement')

	const lengthened = runCalibration(config, simulation, -60 * DEG2RAD)
	expect(lengthened.calibrator.raPulse).toBe(200)
	expect(lengthened.step.failure).toBeUndefined()
	expect(lengthened.step.completed).toBeDefined()
	// The solved rate is per millisecond, so it is the RA response at that declination whatever the pulse.
	expect(lengthened.step.completed!.ra.ratePxPerMs).toBeCloseTo(0.0025, 6)

	// An unknown declination gives the configured pulse back.
	lengthened.calibrator.setDeclination(undefined)
	expect(lengthened.calibrator.raPulse).toBe(100)
})

test('counts only consecutive RA steps without motion', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ maxRaNoMotionSteps: 2, minMovePerStepPx: 0.3, minNetRaTravelPx: 12, clearingMoveEnabled: false }))
	let x = 140
	let y = 120
	let frameId = 0
	let step = calibrator.processFrame(guideFrame(BASE_STARS, 0, frameId++))

	for (const delta of [1, 0, 1, 0, 1]) {
		x += delta
		y += delta * 0.1
		step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, x - 140, y - 120), frameId * 1000, frameId++))
		expect(step.failure).toBeUndefined()
	}

	expect(calibrator.currentState.raNoMotionSteps).toBe(0)
	expect(calibrator.currentState.raSteps).toBe(5)
	expect(step.diagnostics.raSamples).toHaveLength(3)
})

test('fails after too many consecutive RA steps without motion', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ maxRaNoMotionSteps: 2, minMovePerStepPx: 0.3, clearingMoveEnabled: false }))
	expect(calibrator.processFrame(guideFrame(BASE_STARS, 0, 0)).pulse?.ra.duration).toBe(100)

	let step = calibrator.processFrame(guideFrame(BASE_STARS, 1000, 1))
	expect(step.failure).toBeUndefined()
	step = calibrator.processFrame(guideFrame(BASE_STARS, 2000, 2))
	expect(step.failure).toBeUndefined()
	step = calibrator.processFrame(guideFrame(BASE_STARS, 3000, 3))
	expect(step.failure).toBeDefined()
	expect(step.failure!.code).toBe('too_many_ra_no_motion_steps')
})

test('excludes RA no-motion pulses from the solved axis rate', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ minNetRaTravelPx: 4, minMovePerStepPx: 0.15, clearingMoveEnabled: false }))
	let x = 140
	let frameId = 0
	let step = calibrator.processFrame(guideFrame(BASE_STARS, 0, frameId++))

	for (const delta of [0, 0, 0, 1.2, 1.2, 1.2, 1.2]) {
		x += delta
		step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, x - 140, 0), frameId * 1000, frameId++))
		expect(step.failure).toBeUndefined()
		if (calibrator.state.raSolution !== undefined) break
	}

	expect(calibrator.state.raSolution).toBeDefined()
	expect(calibrator.state.raSolution!.totalPulse).toBe(400)
	expect(calibrator.state.raSolution!.ratePxPerMs).toBeCloseTo(4.8 / 400, 8)
	expect(step.diagnostics.raSamples).toHaveLength(4)
})

test('fails when the RA clearing move cannot return close enough to the origin', () => {
	const simulation = runCalibration({ maxClearingOffsetPx: 0.5, maxClearingSteps: 4 }, { raVector: [0.9, 0.25], decVector: [-0.2, 0.8], reverseRaScale: 0.2 })
	expect(simulation.step.completed).toBeUndefined()
	expect(simulation.step.failure).toBeDefined()
	expect(simulation.step.failure!.code).toBe('ra_clearing_failed')
})

test('continues RA clearing through reverse backlash until the origin is recovered', () => {
	const simulation = runCalibration({ maxClearingOffsetPx: 0.8, maxClearingSteps: 10 }, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], reverseRaBacklashSteps: 2 })
	expect(simulation.step.failure).toBeUndefined()
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.step.diagnostics.clearingSteps).toBeGreaterThan(2)
	expect(Math.hypot(simulation.step.completed!.decStartX - simulation.step.completed!.startX, simulation.step.completed!.decStartY - simulation.step.completed!.startY)).toBeLessThanOrEqual(0.8)
})

test('accepts an RA clearing step that overshoots the origin', () => {
	const simulation = runCalibration({ maxClearingOffsetPx: 0.3, maxClearingSteps: 10 }, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], reverseRaScale: 4 })
	expect(simulation.step.failure).toBeUndefined()
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.phases).toContain('decForwardPulse')
})

test('accepts an RA clearing step that passes the closest approach with perpendicular drift', () => {
	const simulation = runCalibration(
		{ maxClearingOffsetPx: 0.8, maxClearingSteps: 10, maxFrameJumpPx: 4 },
		{
			raVector: [0.8, 1.5],
			decVector: [-0.15, 0.75],
			reverseRaScale: 5,
			reverseRaVector: [0.8, 0],
		},
	)

	expect(simulation.step.failure).toBeUndefined()
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.phases).toContain('decForwardPulse')
	expect(simulation.step.diagnostics.clearingSteps).toBe(1)
})

// RA motion of 0.8, 0.2 px per 100 ms pulse: 0.8246 px, a rate of 0.008246 px/ms, so a fast clearing pulse sized for 0.8
// of the 4 px jump limit is floor(3.2 / 0.008246) = 388 ms.
const FAST_RA_VECTOR = [0.8, 0.2] as const

test('fast clearing sends the forward pulse time back in one pulse when it fits', () => {
	// 3 forward steps reach the 2.4 px travel: 300 ms, shorter than a 388 ms fast pulse, returns to the origin at once.
	const simulation = runCalibration({ fastClearing: true }, { raVector: FAST_RA_VECTOR, decVector: [-0.15, 0.75] })
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.step.diagnostics.clearingSamples.map((sample) => sample.pulse)).toEqual([300])
	expect(simulation.step.diagnostics.clearingSamples[0].netDistance).toBeCloseTo(0, 6)
})

test('fast clearing splits the forward pulse time into pulses sized to the jump limit, then steps by raPulse', () => {
	// 8 forward steps reach 6 px: 800 ms back as 388, 388 and 24 ms. The reverse motion is half as fast (RA backlash or
	// a slower reverse), so the target is still 3.3 px out and raPulse steps finish the return.
	const simulation = runCalibration({ fastClearing: true, minNetRaTravelPx: 6, maxClearingSteps: 20 }, { raVector: FAST_RA_VECTOR, decVector: [-0.15, 0.75], reverseRaScale: 0.5 })
	const pulses = simulation.step.diagnostics.clearingSamples.map((sample) => sample.pulse)
	expect(simulation.step.completed).toBeDefined()
	expect(pulses.slice(0, 3)).toEqual([388, 388, 24])
	expect(pulses.length).toBeGreaterThan(3)
	expect(pulses.slice(3).every((pulse) => pulse === 100)).toBeTrue()
	expect(simulation.calibrator.currentState.plannedClearingSteps).toBe(3)
})

test('fast clearing pulses stop at maxClearingPulse and never go below raPulse', () => {
	const capped = runCalibration({ fastClearing: true, maxClearingPulse: 150 }, { raVector: FAST_RA_VECTOR, decVector: [-0.15, 0.75] })
	expect(capped.step.diagnostics.clearingSamples.map((sample) => sample.pulse)).toEqual([150, 150])

	const floored = runCalibration({ fastClearing: true, maxClearingPulse: 50 }, { raVector: FAST_RA_VECTOR, decVector: [-0.15, 0.75] })
	expect(floored.step.diagnostics.clearingSamples.map((sample) => sample.pulse)).toEqual([100, 100, 100])
})

// DEC motion of -0.15, 0.75 px per 100 ms pulse: 0.765 px, a rate of 0.00765 px/ms, so a return pulse sized for 0.8 of
// the 4 px jump limit is floor(3.2 / 0.00765) = 418 ms.
const RETURN_DEC_VECTOR = [-0.15, 0.75] as const

test('the DEC return sends the DEC pulse time back south before completing', () => {
	// 4 DEC steps reach the 2.4 px travel: 400 ms, shorter than a 418 ms return pulse, back to the DEC start at once.
	const simulation = runCalibration({ decReturnEnabled: true, fastClearing: true }, { raVector: FAST_RA_VECTOR, decVector: RETURN_DEC_VECTOR })
	const completed = simulation.step.completed!
	const samples = simulation.step.diagnostics.decReturnSamples
	expect(simulation.phases).toContain('decReturnPulse')
	expect(simulation.phases.indexOf('validating')).toBeLessThan(simulation.phases.indexOf('decReturnPulse'))
	expect(samples.map((sample) => [sample.pulse, sample.pulseDirection])).toEqual([[400, 'SOUTH']])
	expect(completed.decReturnSteps).toBe(1)
	expect(Math.hypot(completed.decStartX - completed.startX, completed.decStartY - completed.startY)).toBeLessThan(0.8)
	expect(samples[0].netDistance).toBeLessThan(0.8)
	expect(completed.warnings).not.toContain('dec_return_short')
	// The return does not change the solution.
	expect(completed.dec.ratePxPerMs).toBeCloseTo(0.765 / 100, 3)
})

test('the DEC return nudges toward the origin when the return pulses fall short', () => {
	// 8 DEC steps reach 6 px: 800 ms back as 418 and 382 ms, but south moves at half the rate (backlash or a slower
	// reverse), so the target is still 3 px north and three nudges of at most decPulse follow.
	const simulation = runCalibration({ decReturnEnabled: true, fastClearing: true, minNetDecTravelPx: 6 }, { raVector: FAST_RA_VECTOR, decVector: RETURN_DEC_VECTOR, reverseDecScale: 0.5 })
	const completed = simulation.step.completed!
	const pulses = simulation.step.diagnostics.decReturnSamples.map((sample) => sample.pulse)
	expect(pulses).toEqual([418, 382, 100, 100, 100])
	expect(completed.decReturnSteps).toBe(5)
	expect(completed.warnings).toContain('dec_return_short')
	expect(simulation.calibrator.currentState.decReturnSteps).toBe(5)
})

test('the DEC return stops nudging within the tolerance and steps by decPulse without fast clearing', () => {
	const slow = runCalibration({ decReturnEnabled: true, fastClearing: false }, { raVector: FAST_RA_VECTOR, decVector: RETURN_DEC_VECTOR })
	expect(slow.step.diagnostics.decReturnSamples.map((sample) => sample.pulse)).toEqual([100, 100, 100, 100])

	// A tolerance wider than the 1.5 px left after the slow return leaves it there.
	const tolerant = runCalibration({ decReturnEnabled: true, fastClearing: true, decNudgeTolerancePx: 2 }, { raVector: FAST_RA_VECTOR, decVector: RETURN_DEC_VECTOR, reverseDecScale: 0.5 })
	expect(tolerant.step.diagnostics.decReturnSamples.map((sample) => sample.pulse)).toEqual([400])
	const none = runCalibration({ decReturnEnabled: true, fastClearing: true, maxDecNudges: 0, minNetDecTravelPx: 6 }, { raVector: FAST_RA_VECTOR, decVector: RETURN_DEC_VECTOR, reverseDecScale: 0.5 })
	expect(none.step.diagnostics.decReturnSamples.map((sample) => sample.pulse)).toEqual([418, 382])
	expect(() => new GuidingCalibrator(calibrationConfig({ maxDecReturnPulse: 0 }))).toThrow('maxDecReturnPulse')
})

test('setFastClearing applies to the next clearing move', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ fastClearing: true }))
	calibrator.setFastClearing(false)
	expect(calibrator.config.fastClearing).toBeFalse()
	expect(() => new GuidingCalibrator(calibrationConfig({ maxClearingMovePx: 0 }))).toThrow('maxClearingMovePx')
})

test('warns when RA clearing stops near the residual offset', () => {
	const simulation = runCalibration({ maxClearingOffsetPx: 0.8 }, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], reverseRaScale: 2.2 })
	expect(simulation.step.completed).toBeDefined()
	expect(simulation.step.completed!.warnings).toContain('ra_clearing_finished_near_threshold')
})

test('fails when DEC backlash consumes too many no-motion steps', () => {
	const simulation = runCalibration({ maxDecNoMotionSteps: 2, maxDecSteps: 6 }, { raVector: [0.8, 0.15], decVector: [-0.2, 0.8], decBacklashSteps: 3 })
	expect(simulation.step.completed).toBeUndefined()
	expect(simulation.step.failure).toBeDefined()
	expect(simulation.step.failure!.code).toBe('too_many_dec_no_motion_steps')
})

test('does not treat accumulated DEC creep as backlash clearance', () => {
	const simulation = runCalibration({ clearingMoveEnabled: false, maxDecNoMotionSteps: 4, maxDecSteps: 10, minMovePerStepPx: 0.05 }, { raVector: [0.8, 0.2], decVector: [0, 0.02] })
	expect(simulation.step.completed).toBeUndefined()
	expect(simulation.step.failure).toBeDefined()
	expect(simulation.step.failure!.code).toBe('too_many_dec_no_motion_steps')
})

test('excludes post-backlash DEC stalls from the solved axis rate', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ clearingMoveEnabled: false, minMovePerStepPx: 0.05, maxDecNoMotionSteps: 4 }))
	let offsetX = 0
	let offsetY = 0
	let frameId = 0
	let step = calibrator.processFrame(guideFrame(BASE_STARS, 0, frameId++))
	const ra = [0.8, 0.2] as const
	const dec = [0, 0.9] as const

	while (step.pulse?.ra.duration !== undefined && step.pulse.ra.duration > 0 && step.failure === undefined && step.completed === undefined) {
		offsetX += ra[0]
		offsetY += ra[1]
		step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, offsetX, offsetY), frameId * 1000, frameId++))
	}

	expect(step.pulse?.dec.duration).toBe(100)

	for (const scale of [0, 0, 1, 0, 0, 1, 1]) {
		offsetX += dec[0] * scale
		offsetY += dec[1] * scale
		step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, offsetX, offsetY), frameId * 1000, frameId++))
		if (step.completed !== undefined || step.failure !== undefined) break
	}

	expect(step.failure).toBeUndefined()
	expect(step.completed).toBeDefined()
	expect(step.completed!.backlash).toBe(200)
	expect(step.completed!.dec.totalPulse).toBe(300)
	expect(step.completed!.dec.ratePxPerMs).toBeCloseTo(2.7 / 300, 8)
	expect(step.diagnostics.decSamples).toHaveLength(3)
})

test('fails validation when RA and DEC are nearly parallel', () => {
	// 15° apart is enough per-step DEC projection to leave backlash, but still under the 20° floor.
	const simulation = runCalibration({ minAxisSeparation: 20 * DEG2RAD }, { raVector: [0.8, 0.2], decVector: [0.717, 0.398] })
	expect(simulation.step.completed).toBeUndefined()
	expect(simulation.step.failure).toBeDefined()
	expect(simulation.step.failure!.code).toBe('axes_too_parallel')
})

test('accepts well-conditioned orthogonal calibration at low image rates', () => {
	const simulation = runCalibration(
		{
			clearingMoveEnabled: false,
			raPulse: 650,
			decPulse: 650,
			maxRaSteps: 20,
			maxDecSteps: 20,
			minNetRaTravelPx: 12,
			minNetDecTravelPx: 10,
		},
		{ raVector: [0.6, 0], decVector: [0, 0.5], maxFrames: 45 },
	)

	expect(simulation.step.failure).toBeUndefined()
	expect(simulation.step.completed).toBeDefined()

	const completed = simulation.step.completed!
	expect(completed.ra.ratePxPerMs).toBeCloseTo(0.6 / 650, 12)
	expect(completed.dec.ratePxPerMs).toBeCloseTo(0.5 / 650, 12)
	expect(completed.determinant).toBeCloseTo((0.6 * 0.5) / (650 * 650), 12)
	expect(() => flipGuidingCalibration(completed)).not.toThrow()

	const product = multiply2x2(completed.imageMotion, completed.imageToAxis)
	expect(product[0]).toBeCloseTo(1, 6)
	expect(product[1]).toBeCloseTo(0, 6)
	expect(product[2]).toBeCloseTo(0, 6)
	expect(product[3]).toBeCloseTo(1, 6)
})

test('tolerates one bad frame and resumes with the same pending pulse', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig())
	let step = calibrator.processFrame(guideFrame(BASE_STARS, 0, 0))
	expect(step.pulse?.ra.duration).toBe(100)

	step = calibrator.processFrame(guideFrame([], 1000, 1))
	expect(step.failure).toBeUndefined()
	expect(step.pulse).toBeUndefined()
	expect(step.diagnostics.badFrames).toBe(1)
	expect(step.phase).toBe('raForwardPulse')

	step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, 0.8, 0.2), 2000, 2))
	expect(step.failure).toBeUndefined()
	expect(step.phase).toBe('raForwardPulse')
	expect(step.diagnostics.raSteps).toBe(1)
})

test('classifies a jump beyond maxFrameJumpPx as impossible_jump rather than star_lost', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ maxFrameJumpPx: 4, maxBadFrames: 0 }))
	expect(calibrator.processFrame(guideFrame(BASE_STARS, 0, 0)).pulse?.ra.duration).toBe(100)

	// 6 px is beyond both the jump (4) and match (5) radii; the star is still in the frame, so this
	// is an impossible jump, not a lost lock.
	const step = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, 6, 0), 1000, 1))
	expect(step.failure).toBeDefined()
	expect(step.failure!.code).toBe('impossible_jump')
})

test('tolerates a transient jump within the bad-frame budget', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ maxFrameJumpPx: 4, maxBadFrames: 1 }))
	expect(calibrator.processFrame(guideFrame(BASE_STARS, 0, 0)).pulse?.ra.duration).toBe(100)

	const jumped = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, 6, 0), 1000, 1))
	expect(jumped.failure).toBeUndefined()
	expect(jumped.diagnostics.badFrames).toBe(1)
	expect(jumped.diagnostics.raSteps).toBe(0)

	const recovered = calibrator.processFrame(guideFrame(shiftStars(BASE_STARS, 0.8, 0.2), 2000, 2))
	expect(recovered.failure).toBeUndefined()
	expect(recovered.diagnostics.raSteps).toBe(1)
})

test('accepts a sidereal-scale RA step under the default jump limit', () => {
	const calibrator = new GuidingCalibrator()
	const stars = [{ x: 200, y: 200, snr: 20, flux: 2000, hfd: 2.8, ellipticity: 0.15, fwhm: 4 }]
	expect(calibrator.processFrame(guideFrame(stars, 0, 0)).failure).toBeUndefined()

	const step = calibrator.processFrame(guideFrame(shiftStars(stars, 9.75, 0), 1000, 1))
	expect(step.failure).toBeUndefined()
	expect(step.diagnostics.raSteps).toBe(1)
})

test('fails after exceeding the bad-frame limit', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig({ maxBadFrames: 1 }))
	expect(calibrator.processFrame(guideFrame(BASE_STARS, 0, 0)).pulse?.ra.duration).toBe(100)

	// First unusable frame is tolerated; the second exceeds maxBadFrames and fails.
	expect(calibrator.processFrame(guideFrame([], 1000, 1)).failure).toBeUndefined()
	const step = calibrator.processFrame(guideFrame([], 2000, 2))

	expect(step.failure).toBeDefined()
	expect(step.failure!.code).toBe('bad_frame')
})

test('search-box quality acquires the in-box star among field noise', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig())
	const lock = star(0, { x: 140, y: 120, snr: 20, flux: 2000 })
	const noise: GuideStar[] = []
	for (let i = 0; i < 20; i++) {
		noise.push(star(i + 1, { x: 500 + (i % 5) * 20, y: 400 + Math.floor(i / 5) * 20, snr: 0.5, flux: 0.1 }))
	}

	const frame: GuideFrame = {
		tracking: {
			measurement: { x: lock.x, y: lock.y, confidence: 1 },
			candidateCount: 21,
			acceptedCount: 1,
			qualityScore: 1,
			rejectedReasons: { low_snr: noise.length },
			notes: [],
			measurementMode: 'singleStar',
		},
		width: WIDTH,
		height: HEIGHT,
		timestamp: 0,
		frameId: 0,
	}

	const step = calibrator.processFrame(frame)
	expect(step.failure).toBeUndefined()
	expect(step.diagnostics.startX).toBeCloseTo(140, 8)
	expect(step.diagnostics.startY).toBeCloseTo(120, 8)
	expect(step.pulse?.ra.duration).toBe(100)
})

test('fails at startup when the selected guide star is too close to the edge', () => {
	const calibrator = new GuidingCalibrator(calibrationConfig())
	const edgeStars = starList(5, (value, index) => (index === 0 ? { ...value, x: 9, y: 9 } : value))
	const step = calibrator.processFrame(guideFrame(edgeStars, 0, 0))
	expect(step.completed).toBeUndefined()
	expect(step.failure).toBeDefined()
	expect(step.failure!.code).toBe('star_near_edge')
})

test('records every forward step with its leg, the excluded ones apart, and a detached review on completion', () => {
	const simulation = runCalibration({}, { raVector: [0.8, 0.2], decVector: [-0.15, 0.75], decBacklashSteps: 2 })
	const completed = simulation.step.completed!
	const { review } = completed

	expect(review.raSamples.every((sample) => sample.leg === 'raForward' && sample.excluded === undefined)).toBeTrue()
	expect(review.clearingSamples.every((sample) => sample.leg === 'raClearing')).toBeTrue()
	expect(review.decSamples.every((sample) => sample.leg === 'decForward' && sample.excluded === undefined)).toBeTrue()
	expect(review.excludedSamples.map((sample) => [sample.leg, sample.excluded, sample.step])).toEqual([
		['decForward', 'backlash', 1],
		['decForward', 'backlash', 2],
	])
	expect(review.raSamples[0].frameId).toBe(1)
	expect(review.raSamples[0].timestamp).toBe(1000)
	expect(review.phaseHistory.at(-1)).toBe('completed')
	expect(review.measuredDec.unitX).toBeCloseTo(completed.dec.unitX, 12)
	expect(completed.orthogonalAssumed).toBeFalse()

	const separation = Math.acos(Math.abs(completed.ra.unitX * completed.dec.unitX + completed.ra.unitY * completed.dec.unitY))
	expect(review.orthogonalityError).toBeCloseTo(Math.abs(Math.PI / 2 - separation), 9)

	// The review is a copy: the calibrator resetting for another run leaves it as it was.
	const steps = review.raSamples.length
	simulation.calibrator.reset()
	expect(review.raSamples).toHaveLength(steps)
})

test('assumes DEC perpendicular to RA toward the measured DEC motion and keeps the measured axis', () => {
	// DEC axes away from perpendicular to RA, either way round and in both image parities.
	for (const [raVector, decVector] of [
		[
			[0.8, 0],
			[0.25, 0.7],
		],
		[
			[0.8, 0],
			[-0.25, -0.7],
		],
		[
			[0, 0.8],
			[0.7, -0.25],
		],
		[
			[-0.6, 0.5],
			[-0.5, -0.65],
		],
	] as const) {
		const measured = runCalibration({}, { raVector, decVector }).step.completed!
		const assumed = runCalibration({ assumeDecOrthogonalToRa: true }, { raVector, decVector }).step.completed!

		expect(assumed.orthogonalAssumed).toBeTrue()
		expect(assumed.ra.unitX * assumed.dec.unitX + assumed.ra.unitY * assumed.dec.unitY).toBeCloseTo(0, 12)
		// Same side of the RA axis as the measured DEC motion.
		expect(assumed.dec.unitX * measured.dec.unitX + assumed.dec.unitY * measured.dec.unitY).toBeGreaterThan(0)
		// The rate is the DEC motion projected on the assumed axis.
		const decLength = Math.hypot(decVector[0], decVector[1])
		const cosine = assumed.dec.unitX * (decVector[0] / decLength) + assumed.dec.unitY * (decVector[1] / decLength)
		expect(assumed.dec.ratePxPerMs).toBeCloseTo((decLength * cosine) / 100, 6)
		expect(assumed.review.measuredDec.unitX).toBeCloseTo(measured.dec.unitX, 9)
		expect(assumed.review.measuredDec.unitY).toBeCloseTo(measured.dec.unitY, 9)
		const separation = Math.acos(Math.abs(raVector[0] * decVector[0] + raVector[1] * decVector[1]) / (Math.hypot(raVector[0], raVector[1]) * decLength))
		expect(assumed.review.orthogonalityError).toBeCloseTo(Math.PI / 2 - separation, 9)

		const product = multiply2x2(assumed.imageMotion, assumed.imageToAxis)
		expect(product[0]).toBeCloseTo(1, 9)
		expect(product[1]).toBeCloseTo(0, 9)
		expect(product[2]).toBeCloseTo(0, 9)
		expect(product[3]).toBeCloseTo(1, 9)
	}
})

test('still refuses nearly parallel axes when assuming DEC orthogonal', () => {
	const simulation = runCalibration({ assumeDecOrthogonalToRa: true }, { raVector: [0.8, 0.2], decVector: [0.78, 0.25] })
	expect(simulation.step.failure?.code).toBe('axes_too_parallel')
})
