import { expect, test } from 'bun:test'
import { measureSensorSpatial } from '../../../../src/imaging/analysis/sensor/spatial'
import type { SensorFrameSet } from '../../../../src/imaging/analysis/sensor/types'
import type { DigitalImage } from '../../../../src/imaging/model/types'

// Spatial tests use repeated deterministic frames so temporal residual correction is exactly zero.

// Wraps a mono or CFA raw plane as a digital image.
function image(raw: Float64Array, width: number, bayer?: DigitalImage['metadata']['bayer']): DigitalImage {
	const height = raw.length / width
	return {
		header: { SIMPLE: true, BITPIX: 16, NAXIS: 2, NAXIS1: width, NAXIS2: height, BAYERPAT: bayer },
		raw,
		metadata: { width, height, channels: 1, pixelCount: raw.length, pixelSizeInBytes: 2, strideInBytes: width * 2, stride: width, bitpix: 16, bayer },
		sampleScale: 'digital',
		digitalRange: [0, 65535],
		quantizationStep: 1,
	}
}

// Creates a two-frame fixed-exposure stack sharing the same spatial signal.
function stack(raw: Float64Array, width: number, exposure: number = 10, bayer?: DigitalImage['metadata']['bayer']): SensorFrameSet {
	return { frames: [image(raw.slice(), width, bayer), image(raw.slice(), width, bayer)], exposure }
}

// Transposes one square row-major image while preserving non-finite samples.
function transpose(raw: Float64Array, width: number): Float64Array {
	const result = new Float64Array(raw.length)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) result[x * width + y] = raw[y * width + x]
	}
	return result
}

test('recovers high-frequency DSNU without retaining full-resolution workspaces', () => {
	const width = 32
	const darkRaw = new Float64Array(width * width)
	const flatRaw = new Float64Array(width * width)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) {
			const index = y * width + x
			const dsnu = ((x + y) & 1) === 0 ? 2 : -2
			darkRaw[index] = 100 + dsnu
			flatRaw[index] = darkRaw[index] + 1000
		}
	}
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, { tile: { width: 8, height: 8 }, maps: 'none' })
	expect(result.dsnu.overall).toBeCloseTo(4, 2)
	expect(result.prnu.emva.overall).toBeCloseTo(0, 8)
	expect(result.dsnu.map).toBeUndefined()
	expect(result.sampleCount).toBe(width * width)
})

test('recovers PRNU after a smooth illumination gradient and fills optional maps and buffers', () => {
	const width = 32
	const darkRaw = new Float64Array(width * width)
	const flatRaw = new Float64Array(width * width)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) {
			const index = y * width + x
			const model = 1000 + 5 * x + 3 * y
			const response = ((x + y) & 1) === 0 ? 1.02 : 0.98
			darkRaw[index] = 100
			flatRaw[index] = 100 + model * response
		}
	}
	const mean = new Float64Array(width * width)
	const variance = new Float64Array(width * width)
	const mask = new Uint8Array(width * width)
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, {
		tile: { width: 8, height: 8 },
		spatialDetrend: 'plane',
		maps: 'all',
		spatialBuffers: { mean, variance, mask },
	})

	expect(result.prnu.corrected?.overall).toBeCloseTo(0.02, 3)
	expect(result.prnu.undetrended.overall).toBeGreaterThan(result.prnu.corrected!.overall)
	expect(result.prnu.map).toHaveLength(width * width)
	expect(result.dsnu.map).toHaveLength(width * width)
	expect(mean[0]).toBeCloseTo(1020, 12)
	expect(mask.every((value) => value === 0)).toBeTrue()
})

test('preserves the illumination gradient in undetrended PRNU maps', () => {
	const width = 32
	const darkRaw = new Float64Array(width * width).fill(100)
	const flatRaw = new Float64Array(width * width)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) flatRaw[y * width + x] = 1100 + 10 * x + 5 * y
	}
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, { spatialDetrend: 'none', maps: 'all', tile: { width: 8, height: 8 } })
	const map = result.prnu.map!
	const signalMean = 1000 + 10 * ((width - 1) / 2) + 5 * ((width - 1) / 2)

	expect(map[0]).toBeCloseTo(1000 / signalMean - 1, 7)
	expect(map.at(-1)).toBeCloseTo((1000 + 15 * (width - 1)) / signalMean - 1, 7)
	expect(map[0]).toBeLessThan(0)
	expect(map.at(-1)).toBeGreaterThan(0)
})

test('analyzes a CFA plane on its dense plane grid with sensor-origin phase', () => {
	const width = 16
	const darkRaw = new Float64Array(width * width).fill(100)
	const flatRaw = new Float64Array(width * width).fill(1100)
	const result = measureSensorSpatial(stack(darkRaw, width, 10, 'RGGB'), stack(flatRaw, width, 10, 'RGGB'), 2, { plane: 'red', cfaOffset: [0, 0], tile: { width: 4, height: 4 } })
	expect(result.sampleCount).toBe(64)
	expect(result.prnu.rowProfile).toHaveLength(8)
	expect(result.prnu.columnProfile).toHaveLength(8)
})

test('ignores isolated non-finite samples without poisoning neighboring smoothing windows', () => {
	const width = 32
	const darkRaw = new Float64Array(width * width).fill(100)
	const flatRaw = new Float64Array(width * width).fill(1100)
	darkRaw[width + 1] = Number.NaN
	flatRaw[width + 1] = Number.NaN
	const mean = new Float64Array(width * width)
	const variance = new Float64Array(width * width)
	const mask = new Uint8Array(width * width)
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, { maps: 'all', spatialBuffers: { mean, variance, mask }, tile: { width: 8, height: 8 } })
	expect(result.sampleCount).toBe(width * width - 1)
	expect(Number.isNaN(result.dsnu.map![width + 1])).toBeTrue()
	expect(Number.isNaN(mean[width + 1])).toBeTrue()
	expect(mask[width + 1]).toBe(1)
})

test('weights finite pixels consistently across horizontal and vertical smoothing', () => {
	const width = 32
	const darkRaw = new Float64Array(width * width).fill(100)
	const flatRaw = new Float64Array(width * width)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) flatRaw[y * width + x] = 1100 + 3 * x + 7 * y
	}
	for (let x = 10; x <= 18; x++) flatRaw[14 * width + x] = Number.NaN
	const original = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, { maps: 'all', tile: { width, height: width } })
	const transposed = measureSensorSpatial(stack(transpose(darkRaw, width), width), stack(transpose(flatRaw, width), width), 2, { maps: 'all', tile: { width, height: width } })
	const center = 16 * width + 16
	expect(original.prnu.map![center]).toBeCloseTo(transposed.prnu.map![center], 12)
})

test('marks spatial row and column profiles without finite samples as missing', () => {
	const width = 32
	const missingRow = 5
	const missingColumn = 7
	const darkRaw = new Float64Array(width * width).fill(100)
	const flatRaw = new Float64Array(width * width).fill(1100)
	for (let x = 0; x < width; x++) {
		darkRaw[missingRow * width + x] = Number.NaN
		flatRaw[missingRow * width + x] = Number.NaN
	}
	for (let y = 0; y < width; y++) {
		darkRaw[y * width + missingColumn] = Number.NaN
		flatRaw[y * width + missingColumn] = Number.NaN
	}
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2, { tile: { width: 8, height: 8 } })
	expect(result.sampleCount).toBe((width - 1) * (width - 1))
	expect(Number.isNaN(result.dsnu.rowProfile![missingRow])).toBeTrue()
	expect(Number.isNaN(result.prnu.rowProfile![missingRow])).toBeTrue()
	expect(Number.isNaN(result.dsnu.columnProfile![missingColumn])).toBeTrue()
	expect(Number.isNaN(result.prnu.columnProfile![missingColumn])).toBeTrue()
})

test('removes finite-stack temporal variance from undetrended PRNU', () => {
	const width = 32
	const capacity = width * width
	const darkRaw = new Float64Array(capacity).fill(100)
	const brightA = new Float64Array(capacity)
	const brightB = new Float64Array(capacity).fill(1100)
	for (let i = 0; i < capacity; i++) brightA[i] = 1100 + ((i & 1) === 0 ? 20 : -20)
	const dark = stack(darkRaw, width)
	const flat: SensorFrameSet = { frames: [image(brightA, width), image(brightB, width)], exposure: 10 }
	const result = measureSensorSpatial(dark, flat, 2, { tile: { width: 8, height: 8 } })
	expect(result.prnu.undetrended.overall).toBeCloseTo(0, 10)
})

test('removes temporally correlated row noise from the DSNU decomposition', () => {
	const width = 32
	const capacity = width * width
	const darkA = new Float64Array(capacity)
	const darkB = new Float64Array(capacity)
	const flatA = new Float64Array(capacity)
	const flatB = new Float64Array(capacity)
	for (let y = 0; y < width; y++) {
		for (let x = 0; x < width; x++) {
			const index = y * width + x
			const pixelDsnu = ((x + y) & 1) === 0 ? 2 : -2
			const temporalRowNoise = (y & 1) === 0 ? 1 : -1
			darkA[index] = 100 + pixelDsnu + 2 * temporalRowNoise
			darkB[index] = 100 + pixelDsnu
			flatA[index] = darkA[index] + 1000
			flatB[index] = darkB[index] + 1000
		}
	}
	const dark: SensorFrameSet = { frames: [image(darkA, width), image(darkB, width)], exposure: 10 }
	const flat: SensorFrameSet = { frames: [image(flatA, width), image(flatB, width)], exposure: 10 }
	const result = measureSensorSpatial(dark, flat, 1, { tile: { width: 8, height: 8 } })
	const transposed = measureSensorSpatial({ frames: [image(transpose(darkA, width), width), image(transpose(darkB, width), width)], exposure: 10 }, { frames: [image(transpose(flatA, width), width), image(transpose(flatB, width), width)], exposure: 10 }, 1, { tile: { width: 8, height: 8 } })

	expect(result.dsnu.overall).toBeCloseTo(2, 2)
	expect(result.dsnu.rows).toBeLessThan(0.1)
	expect(result.dsnu.pixels).toBeCloseTo(result.dsnu.overall, 2)
	expect(transposed.dsnu.columns).toBeLessThan(0.1)
	expect(transposed.dsnu.pixels).toBeCloseTo(transposed.dsnu.overall, 2)
})

// Returns a deterministic standard-normal generator (mulberry32 uniform deviates through Box–Muller).
function gaussianGenerator(seed: number): () => number {
	let state = seed
	const uniform = () => {
		state = (state + 0x6d2b79f5) | 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
	return () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform())
}

test('removes the pixel variance row and column means retain from white fixed-pattern noise', () => {
	const width = 96
	const gaussian = gaussianGenerator(4)
	// White DSNU of 2 DN and PRNU of 0.5%, with no row or column structure at all.
	const darkRaw = Float64Array.from({ length: width * width }, () => 100 + 2 * gaussian())
	const flatRaw = darkRaw.map((dark) => dark + 4000 * (1 + 0.005 * gaussian()))
	const result = measureSensorSpatial(stack(darkRaw, width), stack(flatRaw, width), 2)

	// Each row or column mean of 96 samples keeps 1/96 of the pixel variance: about 10% of the overall RMS.
	expect(result.dsnu.overall).toBeCloseTo(4, 0)
	expect(result.dsnu.rows).toBeLessThan(0.05 * result.dsnu.overall)
	expect(result.dsnu.columns).toBeLessThan(0.05 * result.dsnu.overall)
	expect(result.prnu.emva.rows).toBeLessThan(0.05 * result.prnu.emva.overall)
	expect(result.prnu.emva.columns).toBeLessThan(0.05 * result.prnu.emva.overall)
})
