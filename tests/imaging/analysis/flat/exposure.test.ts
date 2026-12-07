import { expect, test } from 'bun:test'
import { estimateFlatBrightness, estimateFlatExposure } from '../../../../src/imaging/analysis/flat/exposure'

test('keeps an exposure whose current level is already inside the target', () => {
	const result = estimateFlatExposure({ observations: [{ exposure: 1, level: 100 }], levelMode: 'observed', targetRange: [90, 110], exposureRange: [0.1, 10] })
	expect(result).toMatchObject({ status: 'accepted', method: 'none', recommendedExposure: 1, predictedLevel: 100 })
})

test('constrains a target-compatible exposure to the allowed range', () => {
	const above = estimateFlatExposure({ observations: [{ exposure: 10, level: 500 }], levelMode: 'observed', targetRange: [400, 600], exposureRange: [1, 5] })
	expect(above).toEqual({ status: 'aboveMaximum', method: 'none', recommendedExposure: 5, diagnostics: [] })

	const below = estimateFlatExposure({ observations: [{ exposure: 0.5, level: 500 }], levelMode: 'observed', targetRange: [400, 600], exposureRange: [1, 5] })
	expect(below).toEqual({ status: 'belowMinimum', method: 'none', recommendedExposure: 1, diagnostics: [] })
})

test('uses a through-origin ratio only for positive corrected signal', () => {
	const result = estimateFlatExposure({ observations: [{ exposure: 1, level: 100 }], levelMode: 'corrected', targetRange: [190, 210], exposureRange: [0.1, 10] })
	expect(result).toMatchObject({ status: 'increase', method: 'ratio', recommendedExposure: 2, predictedLevel: 200 })

	const invalid = estimateFlatExposure({ observations: [{ exposure: 1, level: 0 }], levelMode: 'corrected', targetRange: [190, 210], exposureRange: [0.1, 10] })
	expect(invalid.status).toBe('invalid')
})

test('interpolates the closest positive-slope bracket regardless of pedestal', () => {
	const result = estimateFlatExposure({
		observations: [
			{ exposure: 0.5, level: 100 },
			{ exposure: 1.5, level: 300 },
		],
		levelMode: 'observed',
		targetRange: [190, 210],
		exposureRange: [0.1, 10],
	})
	expect(result).toMatchObject({ status: 'decrease', method: 'interpolation', recommendedExposure: 1, predictedLevel: 200 })
})

test('fits a positive affine pedestal model from distinct observed exposures', () => {
	const result = estimateFlatExposure({
		observations: [
			{ exposure: 1, level: 150 },
			{ exposure: 2, level: 250 },
		],
		levelMode: 'observed',
		targetRange: [340, 360],
		exposureRange: [0.1, 10],
	})
	expect(result).toMatchObject({ status: 'increase', method: 'affine', recommendedExposure: 3, predictedLevel: 350 })
})

test('rejects insufficient, contradictory, non-positive-slope, and unstable observed models', () => {
	const one = estimateFlatExposure({ observations: [{ exposure: 1, level: 100 }], levelMode: 'observed', targetRange: [190, 210], exposureRange: [0.1, 10] })
	expect(one.status).toBe('invalid')
	expect(one.diagnostics[0].code).toBe('insufficientSamples')

	const duplicate = estimateFlatExposure({
		observations: [
			{ exposure: 1, level: 100 },
			{ exposure: 1, level: 101 },
		],
		levelMode: 'observed',
		targetRange: [100, 102],
		exposureRange: [0.1, 10],
	})
	expect(duplicate.status).toBe('invalid')

	const decreasing = estimateFlatExposure({
		observations: [
			{ exposure: 1, level: 200 },
			{ exposure: 2, level: 100 },
		],
		levelMode: 'observed',
		targetRange: [290, 310],
		exposureRange: [0.1, 10],
	})
	expect(decreasing.status).toBe('invalid')

	const unstable = estimateFlatExposure({
		observations: [
			{ exposure: 1, level: 100 },
			{ exposure: 2, level: 300 },
			{ exposure: 3, level: 110 },
		],
		levelMode: 'observed',
		targetRange: [390, 410],
		exposureRange: [0.1, 10],
	})
	expect(unstable.status).toBe('invalid')
	expect(unstable.diagnostics[0].message).toContain('unstable')
})

test('rejects an unstable affine fit even when the target dwarfs the observed span', () => {
	const observations = [
		{ exposure: 1, level: 100 },
		{ exposure: 2, level: 300 },
		{ exposure: 3, level: 110 },
	] as const
	const far = estimateFlatExposure({
		observations,
		levelMode: 'observed',
		targetRange: [19900, 20100],
		exposureRange: [0.1, 10000],
	})
	expect(far.status).toBe('invalid')
	expect(far.diagnostics[0].message).toContain('unstable')

	const collinear = estimateFlatExposure({
		observations: [
			{ exposure: 1, level: 150 },
			{ exposure: 2, level: 250 },
			{ exposure: 3, level: 350 },
		],
		levelMode: 'observed',
		targetRange: [19900, 20100],
		exposureRange: [0.1, 10000],
	})
	expect(collinear).toMatchObject({ status: 'increase', method: 'affine', recommendedExposure: 199.5, predictedLevel: 20000 })
})

test('reports allowed-range bounds and limits each absolute exposure step', () => {
	const above = estimateFlatExposure({ observations: [{ exposure: 1, level: 100 }], levelMode: 'corrected', targetRange: [390, 410], exposureRange: [0.5, 3] })
	expect(above).toMatchObject({ status: 'aboveMaximum', method: 'ratio', recommendedExposure: 3, predictedLevel: 300 })

	const below = estimateFlatExposure({ observations: [{ exposure: 4, level: 400 }], levelMode: 'corrected', targetRange: [90, 110], exposureRange: [2, 10] })
	expect(below).toMatchObject({ status: 'belowMinimum', method: 'ratio', recommendedExposure: 2, predictedLevel: 200 })

	const stepped = estimateFlatExposure({ observations: [{ exposure: 1, level: 100 }], levelMode: 'corrected', targetRange: [390, 410], exposureRange: [0.5, 10], maximumStep: 0.5 })
	expect(stepped).toMatchObject({ status: 'increase', method: 'ratio', recommendedExposure: 1.5, predictedLevel: 150 })
})

test('returns invalid instead of exposing non-finite scalar input or predictions', () => {
	const result = estimateFlatExposure({ observations: [{ exposure: Number.NaN, level: 100 }], levelMode: 'corrected', targetRange: [90, 110], exposureRange: [0.1, 10] })
	expect(result).toEqual({ status: 'invalid', method: 'none', diagnostics: [expect.objectContaining({ code: 'targetUnavailable' })] })
})

test('searches the brightness of a panel at a fixed exposure, rounded to its step, until the level lands in the target', () => {
	// A linear panel over a pedestal of 1000: 120 digital numbers per unit of brightness.
	const level = (brightness: number) => 1000 + 120 * brightness
	const observations: [{ brightness: number; level: number }, ...{ brightness: number; level: number }[]] = [{ brightness: 40, level: level(40) }]
	const input = { levelMode: 'observed' as const, targetRange: [24000, 26000] as const, brightnessRange: [1, 255] as const, step: 1 }

	expect(estimateFlatBrightness({ ...input, observations }).diagnostics[0].code).toBe('insufficientSamples')
	observations.push({ brightness: 80, level: level(80) })
	const next = estimateFlatBrightness({ ...input, observations })
	expect(next).toMatchObject({ status: 'increase', method: 'affine', recommendedBrightness: 200 })
	observations.push({ brightness: 200, level: level(200) })
	expect(estimateFlatBrightness({ ...input, observations })).toMatchObject({ status: 'accepted', recommendedBrightness: 200 })
})

test('a slightly non-linear panel still converges by interpolation, and a rounding never stalls on the current brightness', () => {
	// A gamma-like response.
	const level = (brightness: number) => 1000 + 60000 * (brightness / 255) ** 1.2
	const input = { levelMode: 'observed' as const, targetRange: [29000, 31000] as const, brightnessRange: [1, 255] as const, step: 1 }
	const observations: [{ brightness: number; level: number }, ...{ brightness: number; level: number }[]] = [
		{ brightness: 50, level: level(50) },
		{ brightness: 200, level: level(200) },
	]

	for (let i = 0; i < 6; i++) {
		const estimate = estimateFlatBrightness({ ...input, observations })
		if (estimate.status === 'accepted') break
		observations.push({ brightness: estimate.recommendedBrightness!, level: level(estimate.recommendedBrightness!) })
	}

	const last = observations.at(-1)!
	expect(last.level).toBeGreaterThanOrEqual(29000)
	expect(last.level).toBeLessThanOrEqual(31000)
	expect(Number.isInteger(last.brightness)).toBeTrue()

	// The model asks for a fraction of a step above the current brightness: it moves one whole step.
	const near = estimateFlatBrightness({ levelMode: 'corrected', targetRange: [1009, 1011], brightnessRange: [1, 255], step: 1, observations: [{ brightness: 100, level: 1000 }] })
	expect(near).toMatchObject({ status: 'increase', recommendedBrightness: 101 })
})

test('a brightness range starting at zero or a step that is not positive is invalid', () => {
	const observations: [{ brightness: number; level: number }] = [{ brightness: 10, level: 100 }]
	expect(estimateFlatBrightness({ observations, levelMode: 'corrected', targetRange: [190, 210], brightnessRange: [0, 255] }).diagnostics[0].message).toBe('brightness range must contain ordered finite positive values')
	expect(estimateFlatBrightness({ observations, levelMode: 'corrected', targetRange: [190, 210], brightnessRange: [1, 255], step: 0 }).status).toBe('invalid')
})
