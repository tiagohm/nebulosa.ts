import { expect, test } from 'bun:test'
import { characterizeSensorTemporal, fitPhotonTransferGain, type PhotonTransferPoint } from '../../../../src/imaging/analysis/sensor/ptc'
import { detectSensorSaturation } from '../../../../src/imaging/analysis/sensor/saturation'
import type { SensorFlatFrameSet, SensorFrameSet } from '../../../../src/imaging/analysis/sensor/types'
import type { DigitalImage } from '../../../../src/imaging/model/types'

// Exact synthetic PTC tests with prescribed pair means and temporal population variances.

// Creates an eight-pixel digital frame pair around a mean with exact temporal variance.
function pairedFrames(mean: number, variance: number, width: number = 4): readonly [DigitalImage, DigitalImage] {
	const difference = Math.sqrt(2 * variance)
	const first = new Float64Array(8)
	const second = new Float64Array(8)
	for (let i = 0; i < first.length; i++) {
		const signed = (i & 1) === 0 ? difference : -difference
		first[i] = mean + signed / 2
		second[i] = mean - signed / 2
	}

	// Wraps one raw buffer as an immutable digital image contract.
	function image(raw: Float64Array): DigitalImage {
		const height = raw.length / width
		return {
			header: { SIMPLE: true, BITPIX: 16, NAXIS: 2, NAXIS1: width, NAXIS2: height },
			raw,
			metadata: { width, height, channels: 1, pixelCount: 8, pixelSizeInBytes: 2, strideInBytes: width * 2, stride: width, bitpix: 16, bayer: undefined },
			sampleScale: 'digital',
			digitalRange: [0, 65535],
			quantizationStep: 1,
		}
	}

	return [image(first), image(second)]
}

test('recovers system gain, conversion gain, and read noise from exact paired levels', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(1000, 4), exposure: 0.001 }
	const signals = [100, 200, 400, 600, 800]
	const flats: SensorFlatFrameSet[] = signals.map((signal, index) => ({
		frames: pairedFrames(1000 + signal, 4 + 0.5 * signal),
		darkFrames: pairedFrames(1000, 4),
		exposure: index + 1,
	}))
	const result = characterizeSensorTemporal(bias, flats)

	expect(result.bias.mean).toBeCloseTo(1000, 12)
	expect(result.gain).toBeDefined()
	expect(result.gain!.system).toBeCloseTo(0.5, 12)
	expect(result.gain!.conversion).toBeCloseTo(2, 12)
	expect(result.gain!.intercept).toBeCloseTo(0, 10)
	expect(result.gain!.fit.r2).toBeCloseTo(1, 12)
	expect(result.gain!.fit.pointCount).toBe(3)
	expect(result.readNoise.digital).toBeCloseTo(2, 12)
	expect(result.readNoise.totalElectrons).toBeCloseTo(4, 12)
	expect(result.readNoise.sensorElectrons).toBeCloseTo(Math.sqrt(4 - 1 / 12) * 2, 12)
	for (let i = 0; i < signals.length; i++) expect(result.photonTransfer[i].variance).toBeCloseTo(signals[i] * 0.5, 10)
})

test('marks nonpositive and clipped PTC levels instead of fitting them', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const flats: SensorFlatFrameSet[] = [
		{ frames: pairedFrames(90, 1), exposure: 1 },
		{ frames: pairedFrames(200, 20), exposure: 2 },
	]
	const result = characterizeSensorTemporal(bias, flats, { digitalClip: 150 })
	expect(result.gain).toBeUndefined()
	expect(result.photonTransfer[0].fitRejectionReasons).toContain('nonPositiveSignal')
	expect(result.photonTransfer[1].fitRejectionReasons).toContain('clipped')
})

test('rejects dark-reference clipping without treating a linear flat series as saturated', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const darkFrames = pairedFrames(100, 0)
	darkFrames[0].raw[0] = 1000
	darkFrames[1].raw[0] = 1000
	const flats: SensorFlatFrameSet[] = [
		{ frames: pairedFrames(150, 27), darkFrames: pairedFrames(100, 2), exposure: 1 },
		{ frames: pairedFrames(400, 90), darkFrames, exposure: 2 },
		{ frames: pairedFrames(350, 127), darkFrames: pairedFrames(100, 2), exposure: 3 },
	]
	const result = characterizeSensorTemporal(bias, flats, { digitalClip: 1000, gainRange: [0, 1] })
	const point = result.photonTransfer.find((candidate) => candidate.level === 1)!
	expect(point.valid).toBeTrue()
	expect(point.clippedFraction).toBe(0)
	expect(point.darkClippedFraction).toBeGreaterThan(0)
	expect(point.fitRejectionReasons).toContain('clipped')
	expect(detectSensorSaturation(result.photonTransfer, result.gain)).toBeUndefined()
})

test('keeps partially calibrated flat stimuli on the relative exposure-intensity scale', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const flats: SensorFlatFrameSet[] = [
		{ frames: pairedFrames(200, 20), exposure: 10, intensity: 2, photons: 500 },
		{ frames: pairedFrames(300, 40), exposure: 10, intensity: 3 },
	]
	const result = characterizeSensorTemporal(bias, flats, { gainRange: [0, 1] })
	expect(result.photonTransfer.find((point) => point.level === 0)?.stimulus).toBe(20)
	expect(result.photonTransfer.find((point) => point.level === 1)?.stimulus).toBe(30)
})

test('uses calibrated photons when every flat level defines them', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const flats: SensorFlatFrameSet[] = [
		{ frames: pairedFrames(200, 20), exposure: 10, intensity: 2, photons: 500 },
		{ frames: pairedFrames(300, 40), exposure: 10, intensity: 3, photons: 700 },
	]
	const result = characterizeSensorTemporal(bias, flats, { gainRange: [0, 1] })
	expect(result.photonTransfer.find((point) => point.level === 0)?.stimulus).toBe(500)
	expect(result.photonTransfer.find((point) => point.level === 1)?.stimulus).toBe(700)
})

test('rejects temporal flat levels with mismatched dimensions', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const flats: SensorFlatFrameSet[] = [{ frames: pairedFrames(200, 20, 8), exposure: 1 }]

	expect(() => characterizeSensorTemporal(bias, flats)).toThrow('temporal frame sets must share dimensions and CFA pattern')
})

test('rejects temporal flat levels with negative exposure', () => {
	const bias: SensorFrameSet = { frames: pairedFrames(100, 2), exposure: 0 }
	const flats: SensorFlatFrameSet[] = [{ frames: pairedFrames(200, 20), exposure: -1 }]

	expect(() => characterizeSensorTemporal(bias, flats)).toThrow('flat exposure must be finite and non-negative')
})

test('returns annotated points without gain when selected signals are duplicated', () => {
	const points: PhotonTransferPoint[] = [1, 2].map((variance, level) => ({
		level,
		exposure: level + 1,
		signal: 100,
		variance,
		darkMean: 10,
		darkVariance: 1,
		clippedFraction: 0,
		pairCount: 1,
		valid: true,
		selectedForGainFit: false,
		fitRejectionReasons: [],
	}))
	const [annotated, gain] = fitPhotonTransferGain(points, [0, 1])
	expect(gain).toBeUndefined()
	expect(annotated.every((point) => point.selectedForGainFit)).toBeTrue()
})

test('keeps invalid positive PTC points out of the gain fit', () => {
	const points: PhotonTransferPoint[] = [100, 200, 300].map((signal, level) => ({
		level,
		exposure: level + 1,
		signal,
		variance: level === 1 ? 500 : signal * 0.5,
		darkMean: 10,
		darkVariance: 1,
		clippedFraction: 0,
		pairCount: 1,
		valid: level !== 1,
		selectedForGainFit: false,
		fitRejectionReasons: [],
	}))
	const [annotated, gain] = fitPhotonTransferGain(points, [0, 1])
	expect(annotated[1].selectedForGainFit).toBeFalse()
	expect(annotated[1].fitRejectionReasons).toContain('invalidPoint')
	expect(gain?.system).toBeCloseTo(0.5, 12)
})

test('keeps levels whose isolated defects reach the digital clip in the gain fit', () => {
	const point = (level: number, signal: number, clippedFraction: number, darkClippedFraction: number): PhotonTransferPoint => ({
		level,
		exposure: level + 1,
		signal,
		variance: signal * 0.5,
		darkMean: 100,
		darkVariance: 4,
		clippedFraction,
		darkClippedFraction,
		pairCount: 1,
		valid: true,
		selectedForGainFit: false,
		fitRejectionReasons: [],
	})
	// One stuck pixel at the clip in a 512×512 crop is a 2^-18 fraction of the samples of every flat and dark.
	const stuck = 2 ** -18
	const [annotated, gain] = fitPhotonTransferGain([point(0, 1000, stuck, stuck), point(1, 2000, stuck, stuck), point(2, 3000, stuck, stuck), point(3, 4000, 0.02, stuck)], [0, 1])

	expect(gain?.system).toBeCloseTo(0.5, 12)
	expect(annotated.slice(0, 3).every((item) => item.selectedForGainFit)).toBeTrue()
	expect(annotated[3].fitRejectionReasons).toContain('clipped')
})

test('recovers the ADC code spacing of frames scaled into a 16-bit container', () => {
	// A 12-bit ADC scaled by 16: every bias sample is an odd multiple of 16 DN, 1616 ± 32.
	const bias: SensorFrameSet = { frames: pairedFrames(1616, 2048), exposure: 0.001 }
	const flats: SensorFlatFrameSet[] = [400, 800, 1200, 1600].map((signal, index) => ({ frames: pairedFrames(1600 + signal, 2048 + 0.5 * signal), darkFrames: pairedFrames(1600, 2048), exposure: index + 1 }))
	const scaled = characterizeSensorTemporal(bias, flats)
	const native = characterizeSensorTemporal({ frames: pairedFrames(1601, 2048), exposure: 0.001 }, flats)

	expect(scaled.readNoise.quantizationStep).toBe(16)
	expect(scaled.readNoise.sensorElectrons).toBeCloseTo(Math.sqrt(2048 - 256 / 12) * 2, 10)
	expect(native.readNoise.quantizationStep).toBe(1)
	expect(native.readNoise.sensorElectrons).toBeCloseTo(Math.sqrt(2048 - 1 / 12) * 2, 10)
})
