import { describe, expect, test } from 'bun:test'
import { time, Timescale } from '../../../../src/astronomy/time/time'
import { PI } from '../../../../src/core/constants'
import { celestialStreakTrack } from '../../../../src/imaging/analysis/streak/celestial'
import type { StreakClassificationStar } from '../../../../src/imaging/analysis/streak/classification.types'
import { evaluateStreakCues } from '../../../../src/imaging/analysis/streak/cues'
import { normalizeStreakAngle } from '../../../../src/imaging/analysis/streak/geometry'
import type { Streak } from '../../../../src/imaging/analysis/streak/types'
import type { Image } from '../../../../src/imaging/model/types'
import { renderSyntheticStreak, type SyntheticStreakProfile } from '../../../../src/imaging/synthetic/streak'
import type { FitsHeader } from '../../../../src/io/formats/fits/fits'
import { sphericalDestination } from '../../../../src/math/numerical/geometry'
import { mulberry32, normal } from '../../../../src/math/numerical/random'
import { deg, normalizeAngle } from '../../../../src/math/units/angle'

function image(width: number, height: number, fill = 0): Image {
	const raw = new Float32Array(width * height).fill(fill)
	return { raw, header: {}, metadata: { width, height, channels: 1, stride: width, pixelCount: width * height, strideInBytes: width * 4, pixelSizeInBytes: 4, bitpix: -32, bayer: undefined } }
}

function noisy(width: number, height: number, sigma: number, seed = 7): Image {
	const frame = image(width, height, 0.1)
	const noise = normal(mulberry32(seed), 0, sigma)
	for (let index = 0; index < frame.raw.length; index++) frame.raw[index] += noise()
	return frame
}

function colorImage(width: number, height: number): Image {
	const stride = width * 3
	return { raw: new Float32Array(stride * height), header: {}, metadata: { width, height, channels: 3, stride, pixelCount: width * height, strideInBytes: stride * 4, pixelSizeInBytes: 4, bitpix: -32, bayer: undefined } }
}

function measured(overrides: Partial<Streak> & Pick<Streak, 'start' | 'end'>): Streak {
	const { start, end } = overrides
	const length = Math.hypot(end.x - start.x, end.y - start.y)
	const base: Streak = {
		start,
		end,
		center: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
		length,
		width: 2.5,
		angle: normalizeStreakAngle(Math.atan2(end.y - start.y, end.x - start.x)),
		linearity: 0.99,
		rmsResidual: 0.2,
		coverage: 0.97,
		clippedAtBorder: false,
		flux: 20,
		meanSignal: 0.3,
		peakSignal: 0.9,
		snr: 25,
		confidence: 0.9,
	}
	return { ...base, ...overrides, start, end, center: overrides.center ?? base.center, length: overrides.length ?? base.length, angle: overrides.angle ?? base.angle }
}

function tanWcs(overrides: Partial<FitsHeader> = {}): FitsHeader {
	return { CTYPE1: 'RA---TAN', CTYPE2: 'DEC--TAN', CRPIX1: 50.5, CRPIX2: 50.5, CRVAL1: 0, CRVAL2: 0, CD1_1: -0.05, CD1_2: 0, CD2_1: 0, CD2_2: 0.05, ...overrides }
}

function star(x: number, y: number, overrides: Partial<StreakClassificationStar> = {}): StreakClassificationStar {
	return { x, y, hfd: 3, fwhm: 3, snr: 30, flux: 80, elongation: 1.05, ...overrides }
}

function skyStreak(): Streak {
	return measured({ start: { x: 29.5, y: 49.5 }, end: { x: 69.5, y: 49.5 } })
}

// A 200 px horizontal trail of a 240 x 64 frame with the given longitudinal profile.
function profiled(profile: SyntheticStreakProfile | undefined, intensity = 0.9, frame = image(240, 64), width = 2.5) {
	const segment = { start: { x: 20, y: 32 }, end: { x: 220, y: 32 } }
	renderSyntheticStreak(frame, { ...segment, width, intensity, profile })
	return evaluateStreakCues(measured({ ...segment, width }), { image: frame })
}

describe('shape', () => {
	test('measures width against the stars, or in pixels without them', () => {
		const streak = measured({ start: { x: 10, y: 40 }, end: { x: 190, y: 40 }, width: 3 })
		const stars = [0, 1, 2, 3, 4].map((index) => star(10 + index * 8, 12))
		expect(evaluateStreakCues(streak, { stars }).strengths).toMatchObject({ thin: 1, broad: 0, straight: 1, continuous: 1, short: 0 })
		expect(evaluateStreakCues(streak).strengths).toMatchObject({ thin: 1, broad: 0 })
		const wide = measured({ start: { x: 10, y: 40 }, end: { x: 190, y: 40 }, width: 12 })
		expect(evaluateStreakCues(wide, { stars }).strengths).toMatchObject({ thin: 0, broad: 1 })
		expect(evaluateStreakCues(wide).strengths.broad).toBeCloseTo(4 / 6, 6)
		const hfdStars = [0, 1, 2, 3, 4].map((index) => star(10 + index * 8, 12, { fwhm: undefined, hfd: 8 }))
		expect(evaluateStreakCues(wide, { stars: hfdStars }).strengths.thin).toBe(1)
		expect(evaluateStreakCues(wide, { stars: stars.slice(0, 4) }).strengths.thin).toBe(0)
	})

	test('rates coverage from the detector minimum and short trails by their length', () => {
		expect(evaluateStreakCues(measured({ start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, coverage: 0.5 })).strengths.continuous).toBe(0)
		expect(evaluateStreakCues(measured({ start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, coverage: 0.76 })).strengths.continuous).toBeCloseTo(26 / 35, 6)
		expect(evaluateStreakCues(measured({ start: { x: 0, y: 0 }, end: { x: 22, y: 0 } })).strengths.short).toBe(1)
		expect(evaluateStreakCues(measured({ start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, rmsResidual: 2.5 })).strengths.straight).toBe(0)
	})

	test('finds a parallel twin at a short offset, not a collinear or distant trail', () => {
		const first = measured({ start: { x: 10, y: 40 }, end: { x: 210, y: 40 } })
		const twin = measured({ start: { x: 12, y: 52 }, end: { x: 205, y: 52 } })
		expect(evaluateStreakCues(first, {}, [first, twin]).strengths.parallelTrails).toBe(1)
		expect(evaluateStreakCues(first, {}, [first, measured({ start: { x: 250, y: 40 }, end: { x: 450, y: 40 } })]).strengths.parallelTrails).toBe(0)
		expect(evaluateStreakCues(first, {}, [first, measured({ start: { x: 10, y: 41 }, end: { x: 210, y: 41 } })]).strengths.parallelTrails).toBe(0)
		expect(evaluateStreakCues(first, {}, [first, measured({ start: { x: 10, y: 80 }, end: { x: 210, y: 80 } })]).strengths.parallelTrails).toBe(0)
		expect(evaluateStreakCues(first, {}, [first, measured({ start: { x: 10, y: 52 }, end: { x: 210, y: 62 } })]).strengths.parallelTrails).toBe(0)
	})
})

describe('profile', () => {
	test('is measured only on a usable frame with a significant trail', () => {
		const streak = measured({ start: { x: 20, y: 32 }, end: { x: 180, y: 32 } })
		expect(evaluateStreakCues(streak).profiled).toBeFalse()
		expect(evaluateStreakCues(streak, { image: { ...image(32, 32), raw: new Float32Array(4) } }).profiled).toBeFalse()
		expect(evaluateStreakCues(streak, { image: noisy(220, 64, 0.01) }).profiled).toBeFalse()
		expect(evaluateStreakCues(measured({ start: { x: 8, y: 8 }, end: { x: 18, y: 8 } }), { image: image(32, 32) }).profiled).toBeFalse()
		expect(evaluateStreakCues(measured({ start: { x: -30, y: 10 }, end: { x: 10, y: 10 } }), { image: image(40, 30) }).strengths.steady).toBeUndefined()
	})

	test('reads the green channel of a color frame', () => {
		const streak = measured({ start: { x: 10, y: 20 }, end: { x: 90, y: 20 }, width: 2 })
		const green = colorImage(120, 50)
		const red = colorImage(120, 50)
		for (let x = 10; x <= 90; x++) {
			green.raw[20 * green.metadata.stride + x * 3 + 1] = 0.8
			red.raw[20 * red.metadata.stride + x * 3] = 0.8
		}
		expect(evaluateStreakCues(streak, { image: green }).strengths).toMatchObject({ steady: 1, glint: 0, flare: 0, taper: 0, strobes: 0 })
		expect(evaluateStreakCues(streak, { image: red }).profiled).toBeFalse()
	})

	test('judges a faint trail against the noise beside it', () => {
		const faint = profiled(undefined, 0.006, noisy(240, 64, 0.002))
		expect(faint.profiled).toBeTrue()
		expect(faint.strengths.steady).toBeGreaterThan(0.8)
		expect(faint.strengths.strobes).toBe(0)
		expect(faint.strengths.flare).toBe(0)
		expect(profiled(undefined, 0.0005, noisy(240, 64, 0.002)).profiled).toBeFalse()
	})

	test('separates a broad glint, a narrow flare, a taper, and strobes', () => {
		const glint = profiled({ type: 'gaussian', center: 0.5, sigma: 0.15 }).strengths
		expect(glint.glint).toBe(1)
		expect(glint.flare).toBe(0)
		expect(glint.steady).toBe(0)

		const burst = image(240, 64)
		renderSyntheticStreak(burst, { start: { x: 20, y: 32 }, end: { x: 220, y: 32 }, width: 2.5, intensity: 0.2 })
		const flare = profiled({ type: 'gaussian', center: 0.45, sigma: 0.025 }, 0.9, burst).strengths
		expect(flare.flare).toBe(1)
		expect(flare.glint).toBe(0)

		const taper = profiled({ type: 'linear', start: 1, end: 0.1 }).strengths
		expect(taper.taper).toBeGreaterThan(0.8)
		expect(taper.glint).toBe(0)
		expect(taper.flare).toBe(0)

		const intervals = []
		for (let start = 0; start < 1; start += 16 / 200) intervals.push({ start, end: Math.min(1, start + 8 / 200) })
		const strobes = profiled({ type: 'segments', intervals }).strengths
		expect(strobes.strobes).toBeGreaterThan(0.8)
	})
})

describe('bright stars', () => {
	const bright = star(100, 60, { snr: 80, flux: 500 })
	const field = [bright, ...Array.from({ length: 30 }, (_, index) => star(10 + index * 5, 110, { flux: 50 }))]

	test('anchors a trail at its middle or end, not one that merely crosses a star', () => {
		const centered = measured({ start: { x: 60, y: 60 }, end: { x: 140, y: 60 } })
		expect(evaluateStreakCues(centered, { stars: field }).strengths.brightStar).toBe(1)
		expect(evaluateStreakCues(measured({ start: { x: 100, y: 60 }, end: { x: 180, y: 60 } }), { stars: field }).strengths.brightStar).toBe(1)
		expect(evaluateStreakCues(measured({ start: { x: 10, y: 60 }, end: { x: 300, y: 60 } }), { stars: field }).strengths.brightStar).toBe(0)
		expect(evaluateStreakCues(centered, { stars: [star(100, 60, { snr: 24, flux: 500 }), ...field.slice(1)] }).strengths.brightStar).toBe(0)
		expect(evaluateStreakCues(centered, { stars: [star(100, 60, { snr: 80, flux: 10 }), ...field.slice(1)] }).strengths.brightStar).toBe(0)
	})

	test('never anchors a trail that crosses the whole frame', () => {
		const crossing = measured({ start: { x: 0, y: 60 }, end: { x: 199, y: 60 }, clippedAtBorder: true })
		expect(evaluateStreakCues(crossing, { stars: field }).strengths.brightStar).toBe(1)
		expect(evaluateStreakCues(crossing, { stars: field, image: image(200, 120) }).strengths.brightStar).toBe(0)
	})

	test('finds a spike family only on a second axis through the same star', () => {
		const horizontal = measured({ start: { x: 70, y: 60 }, end: { x: 130, y: 60 } })
		const through = (angle: number) => measured({ start: { x: 100 - Math.cos(angle) * 30, y: 60 - Math.sin(angle) * 30 }, end: { x: 100 + Math.cos(angle) * 30, y: 60 + Math.sin(angle) * 30 } })
		expect(evaluateStreakCues(horizontal, { stars: field }, [horizontal]).strengths.spikeFamily).toBe(0)
		expect(evaluateStreakCues(horizontal, { stars: field }, [horizontal, through(deg(10))]).strengths.spikeFamily).toBe(0)
		expect(evaluateStreakCues(horizontal, { stars: field }, [horizontal, through(deg(25))]).strengths.spikeFamily).toBe(1)
		expect(evaluateStreakCues(horizontal, { stars: field }, [horizontal, measured({ start: { x: 160, y: 30 }, end: { x: 160, y: 90 } })]).strengths.spikeFamily).toBe(0)
	})
})

describe('context', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!

	test('matches the best caller-supplied track in either direction and within the exposure', () => {
		expect(evaluateStreakCues(streak, { wcs: header }).strengths.predictedTrack).toBeUndefined()
		const matched = evaluateStreakCues(streak, {
			wcs: header,
			satelliteTracks: [
				{ id: 'BAD', start: [track.start[0], track.start[1] + deg(10)], end: [track.end[0], track.end[1] + deg(10)] },
				{ id: 'ISS', start: track.end, end: track.start },
			],
		})
		expect(matched.satelliteTrack?.id).toBe('ISS')
		expect(matched.satelliteTrack?.score).toBeGreaterThan(0.9)
		expect(matched.strengths.predictedTrack).toBe(matched.satelliteTrack!.score)

		const startTime = time(2460000, 0, Timescale.UTC)
		const prediction = { start: track.start, end: track.end }
		expect(evaluateStreakCues(streak, { wcs: header, exposure: 30, startTime, movingObjectTracks: [{ id: 'NEO', ...prediction, startTime, endTime: time(2460000, 30 / 86400, Timescale.UTC) }] }).movingObjectTrack?.id).toBe('NEO')
		expect(evaluateStreakCues(streak, { wcs: header, exposure: 30, startTime, satelliteTracks: [{ ...prediction, startTime: time(2460000, 0.4, Timescale.UTC), endTime: time(2460000, 0.5, Timescale.UTC) }] }).satelliteTrack).toBeUndefined()
		expect(evaluateStreakCues(streak, { wcs: header, exposure: 30, startTime, satelliteTracks: [{ id: 'TDB', ...prediction, startTime: time(2460000, 0.4, Timescale.TDB), endTime: time(2460000, 0.5, Timescale.TDB) }] }).satelliteTrack?.id).toBe('TDB')
	})

	test('associates a radiant on either extension of the great circle and ignores one off it', () => {
		const outward = sphericalDestination(track.start[0], track.start[1], normalizeAngle(track.positionAngle + PI), deg(5))
		const inward = sphericalDestination(track.end[0], track.end[1], track.positionAngle, deg(5))
		const radiants = [
			{ id: 'FAR', rightAscension: track.start[0], declination: track.start[1] + deg(30) },
			{ id: 'PER', rightAscension: outward[0], declination: outward[1] },
		]
		expect(evaluateStreakCues(streak, { wcs: header, meteorRadiants: radiants }).radiant).toMatchObject({ id: 'PER' })
		expect(evaluateStreakCues(streak, { wcs: header, meteorRadiants: [{ id: 'OPP', rightAscension: inward[0], declination: inward[1] }] }).radiant?.score).toBeGreaterThan(0.95)
		expect(evaluateStreakCues(streak, { wcs: header, meteorRadiants: radiants.slice(0, 1) }).radiant).toBeUndefined()
		expect(evaluateStreakCues(streak, { meteorRadiants: radiants }).radiant).toBeUndefined()
	})

	test('identifies a trailed field only when its axis and scale agree', () => {
		const aligned = measured({ start: { x: 15, y: 50 }, end: { x: 85, y: 50 } })
		const snapshot = { starCount: 40, usableStarCount: 30, elongatedFraction: 0.85, directionCoherence: 0.93, angle: 0, medianTrail: 70, score: 0.9 }
		expect(evaluateStreakCues(aligned, { tracking: snapshot })).toMatchObject({ strengths: { fieldElongation: 0.9 }, fieldIdentifies: true })
		expect(evaluateStreakCues(aligned, { tracking: { ...snapshot, medianTrail: undefined } })).toMatchObject({ strengths: { fieldElongation: 0.9 }, fieldIdentifies: false })
		expect(evaluateStreakCues(aligned, { tracking: { ...snapshot, angle: deg(13) } }).strengths.fieldElongation).toBeUndefined()
		expect(evaluateStreakCues(aligned, { tracking: { ...snapshot, usableStarCount: 7 } }).strengths.fieldElongation).toBeUndefined()

		const stars: StreakClassificationStar[] = []
		for (const [x, y] of [
			[18, 18],
			[72, 18],
			[18, 72],
		] as const) {
			for (let offset = 0; offset < 4; offset++) stars.push(star(x + offset, y, { elongation: 2.2, theta: 0, trailLength: 70 }))
		}
		expect(evaluateStreakCues(aligned, { image: image(100, 100), stars })).toMatchObject({ strengths: { fieldElongation: 1 }, fieldIdentifies: true })
		expect(evaluateStreakCues(aligned, { stars }).strengths.fieldElongation).toBeUndefined()
		expect(evaluateStreakCues(aligned, { image: image(100, 100), stars: stars.map((item) => Object.assign({}, item, { trailLength: undefined })) }).fieldIdentifies).toBeFalse()
		expect(evaluateStreakCues(measured({ start: { x: 50, y: 20 }, end: { x: 50, y: 70 } }), { image: image(100, 100), stars }).strengths.fieldElongation).toBeUndefined()
	})

	test('finds a full-span sensor line and a locus repeated in earlier frames', () => {
		const column = measured({ start: { x: 40, y: 1 }, end: { x: 40, y: 99 }, width: 1.1, clippedAtBorder: true })
		expect(evaluateStreakCues(column, { image: image(80, 100) }).strengths.sensorLine).toBe(1)
		expect(evaluateStreakCues(column).strengths.sensorLine).toBeUndefined()
		expect(evaluateStreakCues(measured({ start: { x: 40, y: 500 }, end: { x: 960, y: 500 }, width: 1 }), { image: image(1000, 1000) }).strengths.sensorLine).toBe(0)
		expect(evaluateStreakCues(measured({ start: { x: 40, y: 1 }, end: { x: 40, y: 99 }, width: 4 }), { image: image(80, 100) }).strengths.sensorLine).toBe(0)

		const diagonal = measured({ start: { x: 20, y: 20 }, end: { x: 90, y: 90 }, width: 4 })
		const copy = measured({ start: { x: 20.2, y: 20.2 }, end: { x: 90.2, y: 90.2 }, width: 4 })
		expect(evaluateStreakCues(diagonal, { priorFrames: [{ streaks: [copy, copy] }] }).strengths.sensorPersistence).toBe(0.95)
		expect(evaluateStreakCues(diagonal, { priorFrames: [{ streaks: [copy] }, { streaks: [copy] }] }).strengths.sensorPersistence).toBe(1)
		expect(evaluateStreakCues(diagonal, { priorFrames: [{ streaks: [measured({ start: { x: 20, y: 32 }, end: { x: 90, y: 102 }, width: 4 })] }] }).strengths.sensorPersistence).toBe(0)
		expect(evaluateStreakCues(diagonal, { priorFrames: [] }).strengths.sensorPersistence).toBeUndefined()
	})
})
