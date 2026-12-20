import type { Rect } from '../../../math/numerical/geometry'
import { medianOf, STANDARD_DEVIATION_SCALE } from '../../../math/numerical/statistics'
import { RobustReservoir } from '../robust'
import { resolveSensorArea, resolveSensorPlaneGeometry, validateSensorSpatialStack } from './grid'
import type { SensorFrameSet, SensorPlane, SensorSpatialBuffers } from './types'

// Bounded-memory fixed-pattern defect classification for matched dark and flat stacks. Statistics
// are reread in three passes; only a compact mask, O(width+height) profiles, and fixed robust samples
// are retained. Thresholds are Gaussian standard deviations estimated by the normalized MAD; temporal
// variances are compared through their cube roots, which the Wilson–Hilferty transform makes nearly
// Gaussian, so the right skew of sample variances from short stacks does not inflate noisy counts.
// Caller buffers are overwritten with response and combined temporal variance.

// Defect categories represented by the compact per-pixel bit mask.
export type SensorDefectType = 'hot' | 'cold' | 'noisy' | 'unstable' | 'saturated' | 'row' | 'column'

// Bit marking a persistently elevated dark pixel.
export const SENSOR_DEFECT_HOT = 1 << 0
// Bit marking a persistently weak flat-response pixel.
export const SENSOR_DEFECT_COLD = 1 << 1
// Bit marking excessive temporal variance.
export const SENSOR_DEFECT_NOISY = 1 << 2
// Bit marking non-Gaussian high-variance temporal behavior.
export const SENSOR_DEFECT_UNSTABLE = 1 << 3
// Bit marking a flat-stack pixel at the configured digital clipping code.
export const SENSOR_DEFECT_SATURATED = 1 << 4

// Defect counts, structural row/column indices, and optional dense plane-grid mask.
export interface SensorDefects {
	// Compact bit mask on the selected plane grid when maps are requested.
	readonly mask?: Uint8Array
	// Number of pixels with elevated persistent dark signal.
	readonly hot: number
	// Number of pixels with depressed persistent flat response.
	readonly cold: number
	// Number of pixels with excessive temporal variance.
	readonly noisy: number
	// Number of noisy pixels with non-Gaussian temporal behavior.
	readonly unstable: number
	// Dense plane-grid rows containing an anomalous aggregate or robust profile deviation.
	readonly rows: readonly number[]
	// Dense plane-grid columns containing an anomalous aggregate or robust profile deviation.
	readonly columns: readonly number[]
}

// Options controlling robust thresholds, CFA selection, resources, and retained maps.
export interface SensorDefectOptions {
	// Inclusive-exclusive image ROI; defaults to the full frame.
	readonly area?: Readonly<Rect>
	// Mono or CFA plane to classify.
	readonly plane?: SensorPlane
	// CFA phase offset of image coordinate (0,0), unbinned sensor pixels.
	readonly cfaOffset?: readonly [number, number]
	// Threshold in Gaussian standard deviations estimated by the normalized median absolute deviation;
	// defaults to five.
	readonly rejectionSigma?: number
	// Known upper digital clipping code in DN for saturated-pixel flags.
	readonly digitalClip?: number
	// Whether to retain a compact defect mask.
	readonly maps?: 'none' | 'defects' | 'all'
	// Caller-owned response, variance, and mask buffers overwritten during classification.
	readonly spatialBuffers?: SensorSpatialBuffers
}

// Computes finite stack mean, unbiased temporal variance, and optional clipping into output[0..2].
function pixelStatistics(set: SensorFrameSet, sourceIndex: number, output: Float64Array, digitalClip?: number): void {
	let count = 0
	let mean = 0
	let m2 = 0
	let clipped = false
	for (let frameIndex = 0; frameIndex < set.frames.length; frameIndex++) {
		const value = set.frames[frameIndex].raw[sourceIndex]
		if (!Number.isFinite(value)) continue
		if (digitalClip !== undefined && value >= digitalClip) clipped = true
		count++
		const delta = value - mean
		mean += delta / count
		m2 += delta * (value - mean)
	}
	output[0] = count > 0 ? mean : Number.NaN
	output[1] = count > 1 ? m2 / (count - 1) : Number.NaN
	output[2] = clipped ? 1 : 0
}

// Gaussian P(|Z| < 1/2) = erf(1/(2√2)); expected fraction of samples inside ±0.5 σ under a normal null.
const GAUSSIAN_HALF_SIGMA_PROBABILITY = 0.382924922548026
// Fewest finite dark samples before G2 or a binomial central-gap test can reject Gaussian noise.
const UNSTABLE_MIN_SAMPLES = 8
// Standardized threshold, in Gaussian standard errors, for G2 and central occupancy.
const UNSTABLE_GAUSSIAN_SIGMA = 3

// Returns whether a noisy dark time series is inconsistent with Gaussian samples.
// `mean` is the finite-sample dark mean in DN and `sampleVariance` is the unbiased temporal
// variance in DN². Non-finite stack slots are ignored; the sample size is the finite count, not
// frames.length. Fewer than eight finite samples never flag. Heavy tails use Fisher's
// bias-corrected excess kurtosis G2 against its Gaussian standard error. RTS-like two-level
// series are flagged when occupancy inside ±0.5 σ is three standard errors below the Gaussian
// binomial expectation.
function isTemporallyUnstable(set: SensorFrameSet, sourceIndex: number, mean: number, sampleVariance: number): boolean {
	const std = Math.sqrt(sampleVariance)
	if (!(std > 0)) return false
	const halfSigma = 0.5 * std
	let count = 0
	let fourth = 0
	let nearCenter = 0
	for (let frameIndex = 0; frameIndex < set.frames.length; frameIndex++) {
		const value = set.frames[frameIndex].raw[sourceIndex]
		if (!Number.isFinite(value)) continue
		const residual = value - mean
		const squared = residual * residual
		fourth += squared * squared
		count++
		if (Math.abs(residual) < halfSigma) nearCenter++
	}
	if (count < UNSTABLE_MIN_SAMPLES) return false
	const populationVariance = (sampleVariance * (count - 1)) / count
	if (!(populationVariance > 0)) return false
	const g2 = fourth / count / (populationVariance * populationVariance) - 3
	const g2BiasCorrected = ((count - 1) / ((count - 2) * (count - 3))) * ((count + 1) * g2 + 6)
	const g2Variance = (24 * count * (count - 1) * (count - 1)) / ((count - 2) * (count - 3) * (count + 3) * (count + 5))
	if (g2BiasCorrected > UNSTABLE_GAUSSIAN_SIGMA * Math.sqrt(g2Variance)) return true
	const expectedCenter = GAUSSIAN_HALF_SIGMA_PROBABILITY * count
	const centerVariance = count * GAUSSIAN_HALF_SIGMA_PROBABILITY * (1 - GAUSSIAN_HALF_SIGMA_PROBABILITY)
	return nearCenter < expectedCenter - UNSTABLE_GAUSSIAN_SIGMA * Math.sqrt(centerVariance)
}

// Computes an exact robust center and normalized MAD, a Gaussian standard-deviation estimate, for a small
// row/column profile.
function robustCenterScale(values: Float64Array): readonly [number, number] {
	let count = 0
	const scratch = new Float64Array(values.length)
	for (let i = 0; i < values.length; i++) if (Number.isFinite(values[i])) scratch[count++] = values[i]
	if (count === 0) return [Number.NaN, Number.NaN]
	const selected = scratch.subarray(0, count)
	const center = medianOf(selected.sort())
	for (let i = 0; i < count; i++) scratch[i] = Math.abs(scratch[i] - center)
	return [center, medianOf(selected.sort()) * STANDARD_DEVIATION_SCALE]
}

// Detects structural rows and columns from defect density or robust response-profile deviations.
function classifyStructures(rowProfiles: Float64Array, columnProfiles: Float64Array, mask: Uint8Array, width: number, height: number, sigma: number): readonly [readonly number[], readonly number[]] {
	const rowStats = robustCenterScale(rowProfiles)
	const columnStats = robustCenterScale(columnProfiles)
	const rows: number[] = []
	const columns: number[] = []
	for (let y = 0; y < height; y++) {
		let anomalies = 0
		for (let x = 0; x < width; x++) if ((mask[y * width + x] & 0x0f) !== 0) anomalies++
		if (anomalies >= Math.max(2, Math.ceil(width * 0.25)) || (rowStats[1] > 0 && Math.abs(rowProfiles[y] - rowStats[0]) > sigma * rowStats[1])) rows.push(y)
	}
	for (let x = 0; x < width; x++) {
		let anomalies = 0
		for (let y = 0; y < height; y++) if ((mask[y * width + x] & 0x0f) !== 0) anomalies++
		if (anomalies >= Math.max(2, Math.ceil(height * 0.25)) || (columnStats[1] > 0 && Math.abs(columnProfiles[x] - columnStats[0]) > sigma * columnStats[1])) columns.push(x)
	}
	return [rows, columns]
}

// Classifies defects in matched fixed-exposure dark and flat stacks using three bounded passes.
export function measureSensorDefects(dark: SensorFrameSet, flat: SensorFrameSet, options: Partial<SensorDefectOptions> = {}): SensorDefects | undefined {
	if (!Number.isFinite(dark.exposure) || !(dark.exposure >= 0) || !Number.isFinite(flat.exposure) || !(flat.exposure >= 0) || dark.exposure !== flat.exposure) throw new RangeError('defect dark and flat stacks must have matching finite non-negative exposure')
	if (options.digitalClip !== undefined && !Number.isFinite(options.digitalClip)) throw new RangeError('defect digital clip must be finite')
	const reference = dark.frames[0]
	validateSensorSpatialStack(dark, reference)
	validateSensorSpatialStack(flat, reference)
	const area = resolveSensorArea(options.area, reference.metadata.width, reference.metadata.height)
	const geometry = resolveSensorPlaneGeometry(reference, area, options.plane, options.cfaOffset)
	const capacity = geometry.width * geometry.height
	const retainMask = options.maps === 'defects' || options.maps === 'all'
	const supplied = options.spatialBuffers?.mean && options.spatialBuffers.variance && options.spatialBuffers.mask
	if (!retainMask && !supplied) return undefined
	const meanBuffer = options.spatialBuffers?.mean
	const varianceBuffer = options.spatialBuffers?.variance
	const mask = options.spatialBuffers?.mask ?? new Uint8Array(capacity)
	if ((meanBuffer && meanBuffer.length < capacity) || (varianceBuffer && varianceBuffer.length < capacity) || mask.length < capacity) throw new RangeError('defect buffer is smaller than the selected plane/ROI')
	const activeMask = mask.subarray(0, capacity)
	activeMask.fill(0)
	if (meanBuffer) meanBuffer.fill(Number.NaN, 0, capacity)
	if (varianceBuffer) varianceBuffer.fill(Number.NaN, 0, capacity)
	const sigma = options.rejectionSigma ?? 5
	if (!Number.isFinite(sigma) || !(sigma > 0)) throw new RangeError('defect rejection sigma must be finite and positive')

	const darkMeans = new RobustReservoir(capacity)
	const darkVariances = new RobustReservoir(capacity)
	const responses = new RobustReservoir(capacity)
	const sourceWidth = reference.metadata.width
	const darkStatistics = new Float64Array(3)
	const flatStatistics = new Float64Array(3)
	for (let y = 0; y < geometry.height; y++) {
		const sourceY = geometry.sourceTop + y * geometry.step
		for (let x = 0; x < geometry.width; x++) {
			const sourceIndex = sourceY * sourceWidth + geometry.sourceLeft + x * geometry.step
			pixelStatistics(dark, sourceIndex, darkStatistics)
			pixelStatistics(flat, sourceIndex, flatStatistics)
			darkMeans.push(darkStatistics[0])
			darkVariances.push(Math.cbrt(darkStatistics[1]))
			responses.push(flatStatistics[0] - darkStatistics[0])
		}
	}
	const darkCenter = darkMeans.median()
	// Median cube root of the unbiased dark temporal variance, DN^(2/3).
	const varianceCenter = darkVariances.median()
	const responseCenter = responses.median()
	if (!Number.isFinite(darkCenter) || !Number.isFinite(varianceCenter) || !Number.isFinite(responseCenter)) throw new RangeError('defect analysis has no finite stack statistics')

	const darkDeviations = new RobustReservoir(capacity)
	const varianceDeviations = new RobustReservoir(capacity)
	const responseDeviations = new RobustReservoir(capacity)
	for (let y = 0; y < geometry.height; y++) {
		const sourceY = geometry.sourceTop + y * geometry.step
		for (let x = 0; x < geometry.width; x++) {
			const sourceIndex = sourceY * sourceWidth + geometry.sourceLeft + x * geometry.step
			pixelStatistics(dark, sourceIndex, darkStatistics)
			pixelStatistics(flat, sourceIndex, flatStatistics)
			darkDeviations.push(Math.abs(darkStatistics[0] - darkCenter))
			varianceDeviations.push(Math.abs(Math.cbrt(darkStatistics[1]) - varianceCenter))
			responseDeviations.push(Math.abs(flatStatistics[0] - darkStatistics[0] - responseCenter))
		}
	}
	const hotLimit = darkCenter + sigma * STANDARD_DEVIATION_SCALE * darkDeviations.median()
	// Limit on the cube root of the unbiased temporal variance, DN^(2/3).
	const noisyLimit = varianceCenter + sigma * STANDARD_DEVIATION_SCALE * varianceDeviations.median()
	const coldLimit = responseCenter - sigma * STANDARD_DEVIATION_SCALE * responseDeviations.median()
	const rowProfiles = new Float64Array(geometry.height)
	const columnProfiles = new Float64Array(geometry.width)
	const rowCounts = new Uint32Array(geometry.height)
	const columnCounts = new Uint32Array(geometry.width)
	let hot = 0
	let cold = 0
	let noisy = 0
	let unstable = 0
	for (let y = 0; y < geometry.height; y++) {
		const sourceY = geometry.sourceTop + y * geometry.step
		for (let x = 0; x < geometry.width; x++) {
			const sourceIndex = sourceY * sourceWidth + geometry.sourceLeft + x * geometry.step
			const index = y * geometry.width + x
			pixelStatistics(dark, sourceIndex, darkStatistics)
			pixelStatistics(flat, sourceIndex, flatStatistics, options.digitalClip)
			const darkMean = darkStatistics[0]
			const darkVariance = darkStatistics[1]
			const flatMean = flatStatistics[0]
			const response = flatMean - darkMean
			if (darkMean > hotLimit) {
				activeMask[index] |= SENSOR_DEFECT_HOT
				hot++
			}
			if (Math.cbrt(darkVariance) > noisyLimit) {
				activeMask[index] |= SENSOR_DEFECT_NOISY
				noisy++
				if (isTemporallyUnstable(dark, sourceIndex, darkMean, darkVariance)) {
					activeMask[index] |= SENSOR_DEFECT_UNSTABLE
					unstable++
				}
			}
			if (response < coldLimit) {
				activeMask[index] |= SENSOR_DEFECT_COLD
				cold++
			}
			if (flatStatistics[2] !== 0) activeMask[index] |= SENSOR_DEFECT_SATURATED
			// Structural density already counts point defects; the profile must not let one outlier shift a row/column mean.
			if (Number.isFinite(response) && (activeMask[index] & 0x0f) === 0) {
				rowProfiles[y] += response
				columnProfiles[x] += response
				rowCounts[y]++
				columnCounts[x]++
			}
			if (meanBuffer) meanBuffer[index] = response
			if (varianceBuffer) varianceBuffer[index] = darkVariance + flatStatistics[1]
		}
	}
	for (let y = 0; y < geometry.height; y++) rowProfiles[y] = rowCounts[y] > 0 ? rowProfiles[y] / rowCounts[y] : Number.NaN
	for (let x = 0; x < geometry.width; x++) columnProfiles[x] = columnCounts[x] > 0 ? columnProfiles[x] / columnCounts[x] : Number.NaN
	const structures = classifyStructures(rowProfiles, columnProfiles, activeMask, geometry.width, geometry.height, sigma)
	return { mask: retainMask ? activeMask : undefined, hot, cold, noisy, unstable, rows: structures[0], columns: structures[1] }
}
