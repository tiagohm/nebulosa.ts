import { expect, test } from 'bun:test'
import { tanUnproject } from '../../../../src/astrometry/wcs/fits.wcs'
import { meteorRadiantVector } from '../../../../src/astronomy/meteors/radiant'
import { meteorTrackGreatCircle, meteorTrackLength, meteorTrackPositionAngle } from '../../../../src/astronomy/meteors/trajectory'
import { time, Timescale } from '../../../../src/astronomy/time/time'
import { PI, PIOVERTWO, TAU } from '../../../../src/core/constants'
import { type CelestialStreakTrack, celestialStreakTrack, matchPredictedStreakTrack } from '../../../../src/imaging/analysis/streak/celestial'
import type { StreakClassificationContext, StreakClassificationStar } from '../../../../src/imaging/analysis/streak/classification.types'
import { classifyStreak, classifyStreaks } from '../../../../src/imaging/analysis/streak/classifier'
import { normalizeStreakAngle } from '../../../../src/imaging/analysis/streak/geometry'
import type { Streak } from '../../../../src/imaging/analysis/streak/types'
import { measureTrackingQuality } from '../../../../src/imaging/analysis/tracking/quality'
import type { Image } from '../../../../src/imaging/model/types'
import { renderSyntheticStreak, type SyntheticStreakProfile } from '../../../../src/imaging/synthetic/streak'
import type { FitsHeader } from '../../../../src/io/formats/fits/fits'
import { sphericalDestination, sphericalSeparation } from '../../../../src/math/numerical/geometry'
import { mulberry32, normal } from '../../../../src/math/numerical/random'
import { type Angle, arcsec, deg, normalizeAngle, normalizePI } from '../../../../src/math/units/angle'

function image(width: number, height: number, fill = 0): Image {
	const raw = new Float32Array(width * height).fill(fill)
	return { raw, header: {}, metadata: { width, height, channels: 1, stride: width, pixelCount: width * height, strideInBytes: width * 4, pixelSizeInBytes: 4, bitpix: -32, bayer: undefined } }
}

function noisy(width: number, height: number, sigma: number, seed = 11): Image {
	const frame = image(width, height, 0.1)
	const noise = normal(mulberry32(seed), 0, sigma)
	for (let index = 0; index < frame.raw.length; index++) frame.raw[index] += noise()
	return frame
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

function skyStreak(): Streak {
	return measured({ start: { x: 29.5, y: 49.5 }, end: { x: 69.5, y: 49.5 } })
}

function skyTrack(startRa: number, startDec: number, endRa: number, endDec: number): CelestialStreakTrack {
	const track = { start: { rightAscension: normalizeAngle(startRa), declination: startDec }, end: { rightAscension: normalizeAngle(endRa), declination: endDec } }
	const length = meteorTrackLength(track)
	const normal = meteorTrackGreatCircle(track)
	if (length === undefined || normal === undefined) throw new Error('degenerate high-declination fixture')
	const positionAngle = meteorTrackPositionAngle(track.start, track.end)
	return {
		start: [track.start.rightAscension, track.start.declination],
		end: [track.end.rightAscension, track.end.declination],
		startVector: meteorRadiantVector(track.start),
		endVector: meteorRadiantVector(track.end),
		length,
		positionAngle,
		axialPositionAngle: normalizeStreakAngle(positionAngle),
		normal: [normal[0], normal[1], normal[2]],
	}
}

function outwardRadiant(track: CelestialStreakTrack, id = 'PER') {
	const [rightAscension, declination] = sphericalDestination(track.start[0], track.start[1], normalizeAngle(track.positionAngle + PI), deg(5))
	return { id, rightAscension, declination }
}

function star(x: number, y: number, overrides: Partial<StreakClassificationStar> = {}): StreakClassificationStar {
	return { x, y, hfd: 3, fwhm: 3, snr: 30, flux: 80, elongation: 1.05, ...overrides }
}

function trailedStars(): StreakClassificationStar[] {
	const stars: StreakClassificationStar[] = []
	for (const x of [18, 72]) {
		for (const y of [18, 72]) {
			for (let offset = 0; offset < 4; offset++) stars.push(star(x + offset, y + offset, { hfd: 5, fwhm: 4, elongation: 2.2, eccentricity: 0.8, theta: 0, trailLength: 70 }))
		}
	}
	return stars
}

// Classifies a 200 px horizontal trail of a 240 x 64 frame rendered with the given profile and width.
function rendered(profile: SyntheticStreakProfile | undefined, overrides: Partial<Streak> = {}, frame = image(240, 64), intensity = 0.9) {
	const segment = { start: { x: 20, y: 32 }, end: { x: 220, y: 32 } }
	const width = overrides.width ?? 2.5
	renderSyntheticStreak(frame, { ...segment, width, intensity, profile })
	return classifyStreak(measured({ ...segment, ...overrides }), { image: frame })
}

test('names a long, thin, steady trail a satellite from its appearance', () => {
	const result = rendered(undefined)
	expect(result).toEqual({ class: 'satellite', score: 1, cues: ['thin', 'straight', 'continuous', 'steady'] })
	expect(classifyStreak(measured({ start: { x: 10, y: 40 }, end: { x: 190, y: 40 } }))).toMatchObject({ class: 'satellite', score: 0.75 })
	const faint = rendered(undefined, {}, noisy(240, 64, 0.002), 0.006)
	expect(faint.class).toBe('satellite')
	expect(faint.cues).toContain('steady')
})

test('names a satellite that glints, and a meteor that flares', () => {
	const glint = rendered({ type: 'gaussian', center: 0.5, sigma: 0.15 })
	expect(glint.class).toBe('satellite')
	expect(glint.cues).toContain('glint')

	const frame = image(240, 64)
	renderSyntheticStreak(frame, { start: { x: 20, y: 32 }, end: { x: 220, y: 32 }, width: 2.5, intensity: 0.2 })
	const flare = rendered({ type: 'gaussian', center: 0.45, sigma: 0.025 }, {}, frame)
	expect(flare).toEqual({ class: 'meteor', score: 1, cues: ['flare'] })
})

test('names a long tapered trail a satellite and a short or broad one a meteor', () => {
	expect(rendered({ type: 'linear', start: 1, end: 0.1 }).class).toBe('satellite')

	const shortFrame = image(80, 40)
	renderSyntheticStreak(shortFrame, { start: { x: 10, y: 20 }, end: { x: 50, y: 20 }, width: 2.5, intensity: 0.9, profile: { type: 'linear', start: 1, end: 0.1 } })
	const short = classifyStreak(measured({ start: { x: 10, y: 20 }, end: { x: 50, y: 20 } }), { image: shortFrame })
	expect(short.class).toBe('meteor')
	expect(short.cues).toEqual(['taper'])

	const broad = rendered({ type: 'linear', start: 1, end: 0.1 }, { width: 14 }, image(240, 128))
	expect(broad.class).toBe('meteor')
	expect(broad.cues).toEqual(['taper', 'broad'])
})

test('names an aircraft from strobes or a parallel twin, and a broad continuous trail', () => {
	const intervals = []
	for (let start = 0; start < 1; start += 16 / 200) intervals.push({ start, end: Math.min(1, start + 8 / 200) })
	const strobes = rendered({ type: 'segments', intervals }, { coverage: 0.6 })
	expect(strobes.class).toBe('airplane')
	expect(strobes.cues[0]).toBe('strobes')

	const lights = [measured({ start: { x: 10, y: 40 }, end: { x: 210, y: 40 } }), measured({ start: { x: 12, y: 52 }, end: { x: 205, y: 52 } })]
	expect(classifyStreaks(lights).map((result) => [result.class, result.cues[0]])).toEqual([
		['airplane', 'parallelTrails'],
		['airplane', 'parallelTrails'],
	])

	expect(classifyStreak(measured({ start: { x: 10, y: 40 }, end: { x: 210, y: 40 }, width: 16, rmsResidual: 2 }))).toMatchObject({ class: 'airplane', cues: ['broad', 'continuous'] })
})

test('names a collinear or widely spaced satellite train, not an aircraft or a tracking failure', () => {
	const train = [20, 60, 100, 140].map((y) => measured({ start: { x: 10, y }, end: { x: 180, y } }))
	expect(classifyStreaks(train).every((result) => result.class === 'satellite')).toBeTrue()
	const collinear = [measured({ start: { x: 10, y: 40 }, end: { x: 180, y: 40 } }), measured({ start: { x: 200, y: 40 }, end: { x: 380, y: 40 } })]
	expect(classifyStreaks(collinear).map((result) => result.class)).toEqual(['satellite', 'satellite'])
})

test('names a satellite or moving object only from a matching caller-supplied track', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!
	const context: StreakClassificationContext = { wcs: header, satelliteTracks: [{ id: 'ISS', start: track.start, end: track.end }] }
	const matched = classifyStreak(streak, context)
	expect(matched).toMatchObject({ class: 'satellite', id: 'ISS' })
	expect(matched.score).toBeGreaterThan(0.9)
	expect(matched.cues[0]).toBe('predictedTrack')
	expect(classifyStreak(streak, { wcs: header, satelliteTracks: [{ id: 'REV', start: track.end, end: track.start }] }).id).toBe('REV')

	const short = measured({ start: { x: 30, y: 40 }, end: { x: 52, y: 40 }, width: 3.1, length: 22 })
	const stars = [0, 1, 2, 3, 4].map((index) => star(10 + index * 8, 12))
	const hint = classifyStreak(short, { stars })
	expect(hint.class).toBe('unknown')
	expect(hint.score).toBe(0)
	expect(hint.cues).toContain('short')
	const ephemeris = celestialStreakTrack(short, header)!
	expect(classifyStreak(short, { stars, wcs: header, movingObjectTracks: [{ id: '2024 AB', start: ephemeris.start, end: ephemeris.end }] })).toMatchObject({ class: 'movingObject', id: '2024 AB' })
})

test('lets a strong identification override the appearance, and competing ones stay unknown', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!
	const prediction = { start: track.start, end: track.end }
	expect(classifyStreak(streak, { wcs: header, movingObjectTracks: [{ id: 'NEO', ...prediction }] }).class).toBe('movingObject')
	const both = classifyStreak(streak, { wcs: header, satelliteTracks: [{ id: 'SAT', ...prediction }], movingObjectTracks: [{ id: 'NEO', ...prediction }] })
	expect(both.class).toBe('unknown')
	expect(both.cues).toContain('predictedTrack')

	const ahead = sphericalDestination(track.start[0], track.start[1], track.positionAngle, deg(20))
	const farther = sphericalDestination(track.start[0], track.start[1], track.positionAngle, deg(24))
	expect(classifyStreak(streak, { wcs: header, movingObjectTracks: [{ start: ahead, end: farther }] }).class).toBe('unknown')
})

test('drops a geometric satellite match whose exposure window misses the prediction', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!
	const startTime = time(2460000, 0, Timescale.UTC)
	const overlapping = classifyStreak(streak, {
		wcs: header,
		exposure: 30,
		startTime,
		satelliteTracks: [{ id: 'TIMED', start: track.start, end: track.end, startTime, endTime: time(2460000, 30 / 86400, Timescale.UTC) }],
	})
	const missed = classifyStreak(streak, {
		wcs: header,
		exposure: 30,
		startTime,
		satelliteTracks: [{ start: track.start, end: track.end, startTime: time(2460000, 0.4, Timescale.UTC), endTime: time(2460000, 0.5, Timescale.UTC) }],
	})
	expect(overlapping.id).toBe('TIMED')
	expect(missed.id).toBeUndefined()
	expect(missed.cues).not.toContain('predictedTrack')
	expect(matchPredictedStreakTrack(track, { start: track.start, end: track.end })?.score).toBeGreaterThan(0.9)

	const fast = classifyStreak(streak, {
		wcs: header,
		exposure: 30,
		startTime,
		satelliteTracks: [{ id: 'FAST', start: track.start, end: track.end, startTime: time(2460000, 10 / 86400, Timescale.UTC), endTime: time(2460000, 11 / 86400, Timescale.UTC) }],
	})
	expect(fast.id).toBe('FAST')
	const fastComparison = matchPredictedStreakTrack(
		track,
		{ start: track.start, end: track.end, startTime: time(2460000, 10 / 86400, Timescale.UTC), endTime: time(2460000, 11 / 86400, Timescale.UTC) },
		{ start: startTime, end: { day: startTime.day, fraction: startTime.fraction + 30 / 86400, scale: startTime.scale } },
	)
	expect(fastComparison?.temporalOverlap).toBeCloseTo(1, 6)
	const partial = matchPredictedStreakTrack(track, { start: track.start, end: track.end, startTime: time(2460000, 20 / 86400, Timescale.UTC), endTime: time(2460000, 40 / 86400, Timescale.UTC) }, { start: startTime, end: { day: startTime.day, fraction: startTime.fraction + 30 / 86400, scale: startTime.scale } })
	expect(partial?.temporalOverlap).toBeCloseTo(0.5, 6)
})

test('matches only the predicted arc that occurs during the exposure', () => {
	const originRa = 0
	const originDec = 0
	const predictedEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(10))
	const earlyEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(1))
	const lateStart = sphericalDestination(originRa, originDec, PIOVERTWO, deg(8))
	const lateEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(9))
	const startTime = time(2460000, 0, Timescale.UTC)
	const prediction = { start: [originRa, originDec] as const, end: predictedEnd, startTime, endTime: time(2460000, 100 / 86400, Timescale.UTC) }
	const exposure = { start: startTime, end: { day: startTime.day, fraction: startTime.fraction + 10 / 86400, scale: startTime.scale } }

	const early = matchPredictedStreakTrack(skyTrack(originRa, originDec, earlyEnd[0], earlyEnd[1]), prediction, exposure)
	expect(early?.crossTrack).toBeLessThan(arcsec(1))
	expect(early?.overlap).toBeGreaterThan(0.99)
	expect(early?.temporalOverlap).toBeCloseTo(1, 6)
	expect(early?.score).toBeGreaterThan(0.9)

	const late = matchPredictedStreakTrack(skyTrack(lateStart[0], lateStart[1], lateEnd[0], lateEnd[1]), prediction, exposure)
	expect(late?.crossTrack).toBeLessThan(arcsec(1))
	expect(late?.overlap).toBeLessThan(0.05)
	expect(late?.temporalOverlap).toBeCloseTo(1, 6)
	expect(late?.score).toBeLessThan(0.05)

	const disjoint = matchPredictedStreakTrack(skyTrack(originRa, originDec, earlyEnd[0], earlyEnd[1]), prediction, { start: time(2460000, 200 / 86400, Timescale.UTC), end: time(2460000, 210 / 86400, Timescale.UTC) })
	expect(disjoint?.overlap).toBe(0)
	expect(disjoint?.temporalOverlap).toBe(0)
	expect(disjoint?.score).toBe(0)
})

test('rejects an antipodal prediction before clipping invents an arc', () => {
	const startTime = time(2460000, 0, Timescale.UTC)
	const exposure = { start: startTime, end: { day: startTime.day, fraction: startTime.fraction + 10 / 86400, scale: startTime.scale } }
	const observed = skyTrack(0, deg(-18), 0, deg(-16))
	const timing = { startTime, endTime: time(2460000, 100 / 86400, Timescale.UTC) }
	expect(matchPredictedStreakTrack(observed, { start: [0, 0], end: [PI, 0], ...timing }, exposure)).toBeUndefined()
	expect(matchPredictedStreakTrack(observed, { start: [0, 0], end: [PI, 0] })).toBeUndefined()

	// Inside meteorTrackGreatCircle's dot-product tolerance of 1e-15 around an antipode.
	const nearDeclination = 1e-9
	expect(meteorTrackGreatCircle({ start: { rightAscension: 0, declination: 0 }, end: { rightAscension: PI, declination: nearDeclination } })).toBeUndefined()
	expect(matchPredictedStreakTrack(observed, { start: [0, 0], end: [PI, nearDeclination], ...timing }, exposure)).toBeUndefined()
})

test('clips the same subarc when the prediction times run backwards', () => {
	const originRa = 0
	const originDec = 0
	const predictedEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(10))
	const earlyEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(1))
	const lateStart = sphericalDestination(originRa, originDec, PIOVERTWO, deg(8))
	const lateEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(9))
	const startTime = time(2460000, 0, Timescale.UTC)
	const endTime = time(2460000, 100 / 86400, Timescale.UTC)
	const exposure = { start: startTime, end: { day: startTime.day, fraction: startTime.fraction + 10 / 86400, scale: startTime.scale } }
	const early = skyTrack(originRa, originDec, earlyEnd[0], earlyEnd[1])
	const late = skyTrack(lateStart[0], lateStart[1], lateEnd[0], lateEnd[1])
	const forward = { start: [originRa, originDec] as const, end: predictedEnd, startTime, endTime }
	const reversed = { start: predictedEnd, end: [originRa, originDec] as const, startTime: endTime, endTime: startTime }

	const forwardEarly = matchPredictedStreakTrack(early, forward, exposure)
	const reversedEarly = matchPredictedStreakTrack(early, reversed, exposure)
	expect(forwardEarly?.score).toBeGreaterThan(0.9)
	expect(reversedEarly?.overlap).toBeCloseTo(forwardEarly?.overlap ?? Number.NaN, 8)
	expect(reversedEarly?.orientation).toBeCloseTo(forwardEarly?.orientation ?? Number.NaN, 8)
	expect(reversedEarly?.crossTrack).toBeCloseTo(forwardEarly?.crossTrack ?? Number.NaN, 8)
	expect(reversedEarly?.score).toBeCloseTo(forwardEarly?.score ?? Number.NaN, 8)

	const forwardLate = matchPredictedStreakTrack(late, forward, exposure)
	const reversedLate = matchPredictedStreakTrack(late, reversed, exposure)
	expect(forwardLate?.score).toBeLessThan(0.05)
	expect(reversedLate?.overlap).toBeCloseTo(forwardLate?.overlap ?? Number.NaN, 8)
	expect(reversedLate?.orientation).toBeCloseTo(forwardLate?.orientation ?? Number.NaN, 8)
	expect(reversedLate?.score).toBeCloseTo(forwardLate?.score ?? Number.NaN, 8)
})

test('names a meteor from either extension of a radiant great circle', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!
	const outward = classifyStreak(streak, { wcs: header, meteorRadiants: [outwardRadiant(track)] })
	expect(outward).toMatchObject({ class: 'meteor', id: 'PER', cues: ['radiant'] })
	expect(outward.score).toBeGreaterThan(0.9)

	const [rightAscension, declination] = sphericalDestination(track.end[0], track.end[1], track.positionAngle, deg(5))
	expect(classifyStreak(streak, { wcs: header, meteorRadiants: [{ id: 'OPP', rightAscension, declination }] })).toMatchObject({ class: 'meteor', id: 'OPP' })
	expect(classifyStreak(streak, { wcs: header, meteorRadiants: [{ rightAscension: track.start[0], declination: track.start[1] + deg(30) }] }).class).not.toBe('meteor')

	const polarHeader = tanWcs({ CRVAL2: 80 })
	const polar = measured({ start: { x: 40.5, y: 49.5 }, end: { x: 60.5, y: 49.5 } })
	expect(classifyStreak(polar, { wcs: polarHeader, meteorRadiants: [outwardRadiant(celestialStreakTrack(polar, polarHeader)!, 'QUA')] })).toMatchObject({ class: 'meteor', id: 'QUA' })
})

test('names tracking failure only for a coherent field aligned with the streak', () => {
	const aligned = measured({ start: { x: 15, y: 50 }, end: { x: 85, y: 50 } })
	const snapshot = { starCount: 40, usableStarCount: 30, elongatedFraction: 0.85, directionCoherence: 0.93, angle: 0 as Angle, medianTrail: 70, score: 0.9 }
	expect(classifyStreak(aligned, { tracking: snapshot })).toMatchObject({ class: 'trackingFailure', score: 0.9, cues: ['fieldElongation'] })
	expect(classifyStreak(aligned, { tracking: { ...snapshot, angle: undefined } }).class).toBe('unknown')
	const long = measured({ start: { x: 10, y: 40 }, end: { x: 210, y: 40 } })
	expect(classifyStreak(long, { tracking: { ...snapshot, medianTrail: undefined } })).toMatchObject({ class: 'unknown', cues: expect.arrayContaining(['fieldElongation', 'thin']) })
	expect(classifyStreak(long, { tracking: { ...snapshot, medianTrail: 6 } }).class).toBe('satellite')
	expect(classifyStreak(measured({ start: { x: 10, y: 40 }, end: { x: 18, y: 40 } }), { tracking: { ...snapshot, medianTrail: 6 } }).class).toBe('trackingFailure')
	expect(classifyStreak(measured({ start: { x: 40, y: 20 }, end: { x: 70, y: 70 }, width: 4 }), { tracking: snapshot }).class).not.toBe('trackingFailure')
	expect(classifyStreak(aligned, { tracking: { ...snapshot, elongatedFraction: 0.05, directionCoherence: 0.2, score: 0.1 } }).class).not.toBe('trackingFailure')

	const frame = image(100, 100)
	expect(classifyStreak(aligned, { image: frame, stars: trailedStars() }).class).toBe('trackingFailure')
	const oneQuadrant = trailedStars().map((item) => Object.assign(item, { x: item.x > 50 ? item.x - 50 : item.x, y: item.y > 50 ? item.y - 50 : item.y }))
	expect(classifyStreak(aligned, { image: frame, stars: oneQuadrant }).class).not.toBe('trackingFailure')
	const unscaled = trailedStars().map((item) => Object.assign(item, { trailLength: undefined }))
	expect(classifyStreak(aligned, { image: frame, stars: unscaled }).class).not.toBe('trackingFailure')
})

test('tracking snapshots retain their spatial safeguards in streak classification', () => {
	const frame = image(100, 100)
	const observed = measured({ start: { x: 15, y: 20 }, end: { x: 35, y: 20 } })
	const local = Array.from({ length: 12 }, (_, index) => star(12 + (index % 4) * 8, 12 + Math.floor(index / 4) * 8, { majorVariance: 1 + (20 * 20) / 12, minorVariance: 1, theta: 0 }))
	const localQuality = measureTrackingQuality(frame, local)
	expect(localQuality.diagnostics.quadrantCoverage).toBe(0.25)
	expect(localQuality.diagnostics.opticalPatternSuspected).toBe(true)
	expect(classifyStreak(observed, { tracking: localQuality }).class).not.toBe('trackingFailure')

	const distributed: StreakClassificationStar[] = []
	for (const y of [18, 32, 68, 82]) for (const x of [18, 32, 68, 82]) distributed.push(star(x, y, { majorVariance: 1 + (20 * 20) / 12, minorVariance: 1, theta: 0 }))
	const fieldQuality = measureTrackingQuality(frame, distributed)
	expect(fieldQuality.diagnostics.quadrantCoverage).toBe(1)
	expect(fieldQuality.score).toBeGreaterThan(0.9)
	expect(classifyStreak(observed, { tracking: fieldQuality }).class).toBe('trackingFailure')
})

test('names a full-span hot column and a repeated sensor locus over the appearance', () => {
	const column = measured({ start: { x: 40, y: 1 }, end: { x: 40, y: 99 }, width: 1.1, clippedAtBorder: true })
	expect(classifyStreak(column, { image: image(80, 100) })).toMatchObject({ class: 'sensorArtifact', score: 1, cues: ['sensorLine'] })

	const diagonal = measured({ start: { x: 20, y: 20 }, end: { x: 120, y: 120 }, width: 2.5 })
	expect(classifyStreak(diagonal).class).toBe('satellite')
	const repeated = classifyStreak(diagonal, { priorFrames: [{ streaks: [measured({ start: { x: 20.2, y: 20.2 }, end: { x: 120.2, y: 120.2 } })] }] })
	expect(repeated).toMatchObject({ class: 'sensorArtifact', cues: ['sensorPersistence'] })
	expect(classifyStreak(diagonal, { priorFrames: [{ streaks: [measured({ start: { x: 20, y: 32 }, end: { x: 120, y: 132 } })] }] }).class).toBe('satellite')
})

test('needs a second axis through a bright star to name an optical artifact', () => {
	const bright = star(50, 100, { snr: 80, flux: 500 })
	const horizontal = measured({ start: { x: 20, y: 100 }, end: { x: 80, y: 100 } })
	const single = classifyStreak(horizontal, { stars: [bright] })
	expect(single.class).toBe('unknown')
	expect(single.cues).toContain('brightStar')

	const vertical = measured({ start: { x: 50, y: 70 }, end: { x: 50, y: 130 } })
	const family = classifyStreaks([horizontal, vertical], { stars: [bright], image: image(200, 200) })
	expect(family.map((result) => [result.class, result.cues])).toEqual([
		['opticalArtifact', ['spikeFamily', 'brightStar']],
		['opticalArtifact', ['spikeFamily', 'brightStar']],
	])
})

test('stays unknown for a weak blob, reports its cues, and repeats deterministically', () => {
	const blob = measured({ start: { x: 5, y: 5 }, end: { x: 12, y: 7 }, width: 4, linearity: 0.6, coverage: 0.4, snr: 3 })
	const once = classifyStreak(blob)
	expect(once).toEqual({ class: 'unknown', score: 0, cues: ['thin'] })
	expect(classifyStreak(blob)).toEqual(once)
	expect(classifyStreak(blob, {}, { minimumScore: 0 }).class).toBe('unknown')

	const frame = image(80, 100)
	const column = measured({ start: { x: 40, y: 1 }, end: { x: 40, y: 99 }, width: 1.1, clippedAtBorder: true })
	expect(classifyStreaks([blob, column, blob], { image: frame }).map((result) => result.class)).toEqual(['unknown', 'sensorArtifact', 'unknown'])
	expect(classifyStreaks([])).toEqual([])
	expect(() => classifyStreak(skyStreak(), { meteorRadiants: [{ rightAscension: 0, declination: 0 }] })).not.toThrow()
})

test('honours the score and margin gates', () => {
	const streak = measured({ start: { x: 10, y: 40 }, end: { x: 190, y: 40 } })
	expect(classifyStreak(streak).class).toBe('satellite')
	expect(classifyStreak(streak, {}, { minimumScore: 0.8 }).class).toBe('unknown')
	const header = tanWcs()
	const sky = skyStreak()
	const track = celestialStreakTrack(sky, header)!
	const tied: StreakClassificationContext = { wcs: header, satelliteTracks: [{ id: 'SAT', start: track.start, end: track.end }], movingObjectTracks: [{ id: 'NEO', start: track.start, end: track.end }] }
	expect(classifyStreak(sky, tied).class).toBe('unknown')
	expect(classifyStreak(sky, tied, { minimumMargin: 0 })).toMatchObject({ class: 'satellite', id: 'SAT' })
})

test('converts streaks across the right-ascension branch cut and near the pole', () => {
	const header = tanWcs()
	const streak = skyStreak()
	const track = celestialStreakTrack(streak, header)!
	const start = tanUnproject(header, streak.start.x + 1, streak.start.y + 1)!
	const end = tanUnproject(header, streak.end.x + 1, streak.end.y + 1)!
	expect(track.start[0]).toBeCloseTo(start[0], 10)
	expect(track.start[1]).toBeCloseTo(start[1], 10)
	expect(track.end[0]).toBeCloseTo(end[0], 10)
	expect(Math.abs(track.end[0] - track.start[0])).toBeGreaterThan(PI)
	expect(track.length).toBeLessThan(deg(5))
	expect(track.length).toBeCloseTo(sphericalSeparation(track.start[0], track.start[1], track.end[0], track.end[1]), 8)
	expect(track.positionAngle).toBeGreaterThanOrEqual(0)
	expect(track.positionAngle).toBeLessThan(TAU)
	expect(Math.hypot(track.normal[0], track.normal[1], track.normal[2])).toBeCloseTo(1, 10)
	expect(celestialStreakTrack(streak, {})).toBeUndefined()
	expect(celestialStreakTrack(measured({ start: { x: 10, y: 10 }, end: { x: 10, y: 10 } }), header)).toBeUndefined()

	const polarHeader = tanWcs({ CRVAL2: 89 })
	const polar = celestialStreakTrack(streak, polarHeader)!
	const polarStart = tanUnproject(polarHeader, streak.start.x + 1, streak.start.y + 1)!
	const polarEnd = tanUnproject(polarHeader, streak.end.x + 1, streak.end.y + 1)!
	const separation = sphericalSeparation(polarStart[0], polarStart[1], polarEnd[0], polarEnd[1])
	expect(polar.length).toBeCloseTo(separation, 8)
	expect(Math.abs(normalizePI(polarEnd[0] - polarStart[0]))).toBeGreaterThan(polar.length * 5)
	expect(classifyStreak(streak, { wcs: header, satelliteTracks: [{ id: 'WRAP', start: track.start, end: track.end }] }).id).toBe('WRAP')
})

test('matches a high-declination subarc of the same great circle', () => {
	const originRa = 0
	const originDec = deg(70)
	const predictedEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(30))
	const observedStart = sphericalDestination(originRa, originDec, PIOVERTWO, deg(15))
	const observedEnd = sphericalDestination(originRa, originDec, PIOVERTWO, deg(20))
	const observed = skyTrack(observedStart[0], observedStart[1], observedEnd[0], observedEnd[1])
	const forward = matchPredictedStreakTrack(observed, { start: [originRa, originDec], end: predictedEnd })
	const reversed = matchPredictedStreakTrack(observed, { start: predictedEnd, end: [originRa, originDec] })
	for (const comparison of [forward, reversed]) {
		expect(comparison?.crossTrack).toBeLessThan(arcsec(1))
		expect(comparison?.overlap).toBeGreaterThan(0.99)
		expect(comparison?.orientation).toBeLessThan(arcsec(1))
		expect(comparison?.score).toBeGreaterThan(0.9)
	}
})

test('reports a direct cross-track residual below an arcsecond for identical arcs', () => {
	const track = celestialStreakTrack(skyStreak(), tanWcs())!
	const comparison = matchPredictedStreakTrack(track, { start: track.start, end: track.end })
	expect(comparison?.crossTrack).toBeLessThan(arcsec(1))
	expect(comparison?.overlap).toBeGreaterThan(0.95)
	expect(comparison?.temporalOverlap).toBeUndefined()
})
