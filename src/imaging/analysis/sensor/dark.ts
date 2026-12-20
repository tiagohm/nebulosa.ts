import { weightedLinearRegression, weightedLinearRegressionScore, type LinearRegression } from '../../../math/numerical/regression'
import { medianBySelectionOf } from '../../../math/numerical/statistics'
import { resolveSensorArea, validateSensorSpatialStack } from './grid'
import { aggregateSensorPairs, measureSensorPair, type SensorPairAggregate, type SensorPairOptions, type SensorPairStatistics } from './pair'
import type { SensorRegressionFit } from './ptc'
import type { SensorFrameSet, SensorPlane, SensorTileOptions } from './types'

// Dark-current analysis across multiple exposure times. Mean and temporal-variance slopes are fitted
// independently with unknown intercepts and converted to electrons/pixel/second, each with a standard
// error: the frame-to-frame offset noise measured by the drift within each pair, of the darks and of any
// offset references, bounds the mean slope, and Gaussian sampling of the pair variances bounds the
// variance slope. Optional tile slopes retain localized amp-glow structure without allocating
// full-resolution maps; frame offsets are common to every tile and cancel from the excess of the hottest
// tile over the median one.

// Tile-resolved dark-current summary used to identify localized amplifier glow.
export interface SensorAmpGlow {
	// Tile width in output pixels.
	readonly tileWidth: number
	// Tile height in output pixels.
	readonly tileHeight: number
	// Number of tile columns.
	readonly columns: number
	// Number of tile rows.
	readonly rows: number
	// Dark-current slope for each row-major tile, electrons/pixel/second, unclamped so noise may make it
	// negative; NaN marks an empty or unfittable tile.
	readonly current: Float32Array
	// Median tile current, electrons/pixel/second.
	readonly median: number
	// Maximum tile current, electrons/pixel/second.
	readonly maximum: number
	// Maximum minus median tile current, electrons/pixel/second; frame offsets common to every tile cancel.
	readonly excess: number
	// Standard error of the excess from the temporal noise of the hottest and a median tile mean,
	// electrons/pixel/second.
	readonly excessStandardError: number
	// Maximum-to-median ratio when the median is positive.
	readonly ratio?: number
}

// Dark-current estimates from mean and temporal-variance growth.
export interface SensorDarkCurrent {
	// Current estimated from mean dark signal, clamped at zero, electrons/pixel/second.
	readonly mean: number
	// Standard error of the mean-derived current, electrons/pixel/second: the larger of the frame-offset
	// noise measured by the drift within each dark and offset-reference pair and the scatter of the fit
	// residuals. A current below a few standard errors is unresolved rather than measured.
	readonly meanStandardError: number
	// Current estimated independently from temporal variance, electrons/pixel/second.
	readonly variance?: number
	// Standard error of the variance-derived current, electrons/pixel/second: the larger of Gaussian
	// sampling of the pair variances and the scatter of the fit residuals; present with variance.
	readonly varianceStandardError?: number
	// Weighted mean-signal regression report.
	readonly meanFit: SensorRegressionFit
	// Weighted temporal-variance regression report.
	readonly varianceFit?: SensorRegressionFit
	// Mean recorded sensor temperature, degrees Celsius.
	readonly temperature?: number
	// Tile-resolved localized dark-current summary.
	readonly ampGlow?: SensorAmpGlow
}

// Dark-current options shared with paired and tiled measurements.
export interface SensorDarkCurrentOptions extends SensorPairOptions {
	// Tile dimensions for amp-glow analysis; defaults to 64x64 output pixels.
	readonly tile?: Readonly<SensorTileOptions>
	// Further dark-type sets, such as bias and exposure-matched darks, whose pair drift joins the estimate of
	// the frame-to-frame offset noise; they are never fitted, so their exposure may be any.
	readonly offsetReferences?: readonly SensorFrameSet[]
}

// Dark pair aggregate at one exact exposure duration, seconds.
interface SensorDarkLevel {
	// Exposure duration shared by every pair of the level, seconds.
	readonly exposure: number
	// Weighted aggregate of the level's non-overlapping pairs.
	readonly statistics: SensorPairAggregate
}

// Dark levels in ascending exposure with the offset noise of one pair mean.
interface SensorDarkLevels {
	// Levels sorted by ascending exposure, at least three distinct durations.
	readonly levels: readonly SensorDarkLevel[]
	// Variance of one pair's mean level from frame-to-frame offset and temporal noise, DN²: one quarter of
	// the mean squared first-minus-second drift over every dark and offset-reference pair, since
	// drift = A − B and mean = (A + B) / 2.
	readonly pairMeanVariance: number
}

// Standard error of a weighted least-squares slope whose sample i has known variance, by the sandwich
// formula sqrt(Σ wᵢ²(xᵢ−x̄)²σᵢ²) / Σ wᵢ(xᵢ−x̄)², in y units per x unit; valid for any positive weights.
// Returns +Infinity when the abscissae do not vary.
function knownVarianceSlopeError(x: Float64Array, weights: Float64Array, variances: Float64Array): number {
	let weightSum = 0
	let xMean = 0
	for (let i = 0; i < x.length; i++) {
		weightSum += weights[i]
		xMean += (x[i] - xMean) * (weights[i] / weightSum)
	}
	let sxx = 0
	let numerator = 0
	for (let i = 0; i < x.length; i++) {
		const dx = x[i] - xMean
		sxx += weights[i] * dx * dx
		numerator += weights[i] * weights[i] * dx * dx * variances[i]
	}
	return sxx > 0 ? Math.sqrt(numerator) / sxx : Number.POSITIVE_INFINITY
}

// Converts generic weighted score fields into the sensor regression contract.
function sensorFit(regression: LinearRegression, x: Float64Array, y: Float64Array, weights: Float64Array): SensorRegressionFit {
	const score = weightedLinearRegressionScore(regression, x, y, weights)
	return { r: score.r, r2: score.r2, rss: score.rss, rmsd: score.rmsd, pointCount: score.pointCount, weighted: true, slopeStandardError: score.slopeStandardError, interceptStandardError: score.interceptStandardError }
}

// Returns the selected 2x2 CFA slot, or -1 for mono.
function planeSlot(pattern: string | undefined, plane: SensorPlane | undefined): number {
	if (!pattern) {
		if (plane !== undefined && plane !== 'mono') throw new RangeError('non-CFA dark analysis supports only the mono plane')
		return -1
	}
	if (plane === undefined || plane === 'mono') throw new RangeError('CFA dark analysis requires an explicit color plane')
	const channel = plane === 'red' ? 'R' : plane === 'blue' ? 'B' : 'G'
	const slot = plane === 'green2' ? pattern.indexOf(channel, pattern.indexOf(channel) + 1) : pattern.indexOf(channel)
	if (!(slot >= 0)) throw new RangeError(`sensor plane ${plane} is absent from CFA pattern ${pattern}`)
	return slot
}

// Measures and groups non-overlapping dark pairs by exact exposure duration, pooling their drift with that
// of the offset-reference pairs.
function darkLevels(darks: readonly SensorFrameSet[], options: Partial<SensorDarkCurrentOptions>): SensorDarkLevels {
	const reference = darks[0]?.frames[0]
	if (!reference) throw new RangeError('dark-current analysis requires a non-empty reference stack')
	for (const set of darks) validateSensorSpatialStack(set, reference)
	const offsetReferences = options.offsetReferences ?? []
	for (const set of offsetReferences) validateSensorSpatialStack(set, reference)
	const grouped = new Map<number, SensorPairStatistics[]>()
	for (const set of darks) {
		if (!Number.isFinite(set.exposure) || !(set.exposure >= 0)) throw new RangeError('dark exposure must be finite and non-negative')
		let group = grouped.get(set.exposure)
		if (!group) grouped.set(set.exposure, (group = []))
		for (let i = 0; i + 1 < set.frames.length; i += 2) group.push(measureSensorPair(set.frames[i], set.frames[i + 1], options))
	}
	const levels: SensorDarkLevel[] = []
	let squaredDrift = 0
	let pairCount = 0
	for (const [exposure, pairs] of grouped) {
		if (pairs.length === 0) continue
		levels.push({ exposure, statistics: aggregateSensorPairs(pairs) })
		for (const pair of pairs) squaredDrift += pair.drift * pair.drift
		pairCount += pairs.length
	}
	if (levels.length < 3) throw new RangeError('dark-current regression requires at least three distinct exposure times')
	for (const set of offsetReferences) {
		for (let i = 0; i + 1 < set.frames.length; i += 2) {
			const { drift } = measureSensorPair(set.frames[i], set.frames[i + 1], options)
			squaredDrift += drift * drift
			pairCount++
		}
	}
	levels.sort((a, b) => a.exposure - b.exposure)
	return { levels, pairMeanVariance: squaredDrift / pairCount / 4 }
}

// Computes the mean of one frame stack for each output tile and selected sensor plane, skipping nonzero mask
// samples, with the number of samples (pixels times frames) behind each mean.
function tileMeans(set: SensorFrameSet, tileWidth: number, tileHeight: number, area: Readonly<{ left: number; top: number; right: number; bottom: number }>, plane: SensorPlane | undefined, cfaOffset: readonly [number, number] | undefined, mask: Readonly<Uint8Array> | undefined): readonly [Float64Array, Uint32Array] {
	const first = set.frames[0]
	const { width, bayer } = first.metadata
	const columns = Math.ceil((area.right - area.left) / tileWidth)
	const rows = Math.ceil((area.bottom - area.top) / tileHeight)
	const sums = new Float64Array(columns * rows)
	const counts = new Uint32Array(columns * rows)
	const slot = planeSlot(bayer, plane)
	if (slot >= 0 && cfaOffset === undefined) throw new RangeError('CFA amp-glow analysis requires an explicit sensor origin')
	const offsetX = cfaOffset?.[0] ?? 0
	const offsetY = cfaOffset?.[1] ?? 0
	if (!Number.isInteger(offsetX) || !Number.isInteger(offsetY)) throw new RangeError('amp-glow CFA offset must use integer sensor coordinates')

	for (const frame of set.frames) {
		for (let y = area.top; y < area.bottom; y++) {
			let index = y * width + area.left
			const tileRow = Math.trunc((y - area.top) / tileHeight) * columns
			for (let x = area.left; x < area.right; x++, index++) {
				if (slot >= 0 && ((((y + offsetY) & 1) << 1) | ((x + offsetX) & 1)) !== slot) continue
				const value = frame.raw[index]
				if (mask?.[index] || !Number.isFinite(value)) continue
				const tile = tileRow + Math.trunc((x - area.left) / tileWidth)
				sums[tile] += value
				counts[tile]++
			}
		}
	}

	for (let i = 0; i < sums.length; i++) sums[i] = counts[i] > 0 ? sums[i] / counts[i] : Number.NaN
	return [sums, counts]
}

// Fits per-tile dark slopes and summarizes localized current above the median tile. The temporal variance of
// each exposure level gives the noise of every tile mean, hence the standard error of the excess.
function measureAmpGlow(darks: readonly SensorFrameSet[], levels: readonly SensorDarkLevel[], conversionGain: number, options: Partial<SensorDarkCurrentOptions>): SensorAmpGlow | undefined {
	const first = darks[0]?.frames[0]
	if (!first) return undefined
	const tileWidth = options.tile?.width ?? 64
	const tileHeight = options.tile?.height ?? 64
	if (!Number.isInteger(tileWidth) || !Number.isInteger(tileHeight) || !(tileWidth > 0) || !(tileHeight > 0)) throw new RangeError('amp-glow tile dimensions must be positive integers')
	const area = resolveSensorArea(options.area, first.metadata.width, first.metadata.height)
	const columns = Math.ceil((area.right - area.left) / tileWidth)
	const rows = Math.ceil((area.bottom - area.top) / tileHeight)
	const tileCount = columns * rows
	const sets = darks.toSorted((a, b) => a.exposure - b.exposure)
	const unique = new Set(sets.map((set) => set.exposure))
	if (unique.size < 3) return undefined
	const temporalVariance = new Map<number, number>()
	for (const level of levels) temporalVariance.set(level.exposure, level.statistics.variance)
	const means = sets.map((set) => tileMeans(set, tileWidth, tileHeight, area, options.plane, options.cfaOffset, options.mask))
	const x = new Float64Array(sets.length)
	const y = new Float64Array(sets.length)
	const weights = new Float64Array(sets.length)
	const variances = new Float64Array(sets.length)
	for (let i = 0; i < sets.length; i++) {
		x[i] = sets[i].exposure
		weights[i] = sets[i].frames.length
	}

	const current = new Float32Array(tileCount)
	current.fill(Number.NaN)
	const sortedCurrents = new Float64Array(tileCount)
	const sortedErrors = new Float64Array(tileCount)
	let maximum = Number.NEGATIVE_INFINITY
	let maximumError = Number.NaN
	let validCount = 0
	for (let tile = 0; tile < tileCount; tile++) {
		let valid = true
		for (let level = 0; level < sets.length; level++) {
			const [tileMean, counts] = means[level]
			y[level] = tileMean[tile]
			variances[level] = (temporalVariance.get(sets[level].exposure) ?? Number.NaN) / counts[tile]
			valid &&= Number.isFinite(y[level])
		}
		if (!valid) continue
		try {
			const regression = weightedLinearRegression(x, y, weights)
			const value = regression.slope * conversionGain
			const error = knownVarianceSlopeError(x, weights, variances) * conversionGain
			current[tile] = value
			sortedCurrents[validCount] = value
			sortedErrors[validCount++] = error
			if (value > maximum) {
				maximum = value
				maximumError = error
			}
		} catch {
			continue
		}
	}
	if (validCount === 0) return undefined
	const median = medianBySelectionOf(sortedCurrents, validCount)
	const excess = maximum - median
	const excessStandardError = Math.hypot(maximumError, medianBySelectionOf(sortedErrors, validCount))
	return { tileWidth, tileHeight, columns, rows, current, median, maximum, excess, excessStandardError, ratio: median > 0 ? maximum / median : undefined }
}

// Estimates dark current from mean and temporal-variance growth across exposure times, with standard errors.
export function measureSensorDarkCurrent(darks: readonly SensorFrameSet[], conversionGain: number, options: Partial<SensorDarkCurrentOptions> = {}): SensorDarkCurrent {
	if (!Number.isFinite(conversionGain) || !(conversionGain > 0)) throw new RangeError('dark-current conversion gain must be finite and positive')
	const { levels, pairMeanVariance } = darkLevels(darks, options)
	const x = new Float64Array(levels.length)
	const means = new Float64Array(levels.length)
	const variances = new Float64Array(levels.length)
	const weights = new Float64Array(levels.length)
	const meanNoise = new Float64Array(levels.length)
	const varianceNoise = new Float64Array(levels.length)
	for (let i = 0; i < levels.length; i++) {
		const { statistics } = levels[i]
		x[i] = levels[i].exposure
		means[i] = statistics.mean
		variances[i] = statistics.variance
		weights[i] = statistics.sampleCount
		meanNoise[i] = pairMeanVariance / statistics.pairCount
		varianceNoise[i] = (2 * statistics.variance * statistics.variance) / statistics.sampleCount
	}

	const meanRegression = weightedLinearRegression(x, means, weights)
	if (!Number.isFinite(meanRegression.slope)) throw new RangeError('dark mean slope must be finite')
	const mean = Math.max(0, meanRegression.slope) * conversionGain
	const meanFit = sensorFit(meanRegression, x, means, weights)
	const meanStandardError = Math.max(knownVarianceSlopeError(x, weights, meanNoise), meanFit.slopeStandardError ?? 0) * conversionGain
	const varianceRegression = weightedLinearRegression(x, variances, weights)
	const variance = varianceRegression.slope > 0 ? varianceRegression.slope * conversionGain * conversionGain : undefined
	const varianceFit = variance === undefined ? undefined : sensorFit(varianceRegression, x, variances, weights)
	const varianceStandardError = varianceFit === undefined ? undefined : Math.max(knownVarianceSlopeError(x, weights, varianceNoise), varianceFit.slopeStandardError ?? 0) * conversionGain * conversionGain
	let temperatureSum = 0
	let temperatureCount = 0
	for (const dark of darks) {
		const temperature = dark.temperature ?? dark.operatingPoint?.temperature
		if (temperature !== undefined && Number.isFinite(temperature)) {
			temperatureSum += temperature
			temperatureCount++
		}
	}

	return { mean, meanStandardError, variance, varianceStandardError, meanFit, varianceFit, temperature: temperatureCount > 0 ? temperatureSum / temperatureCount : undefined, ampGlow: measureAmpGlow(darks, levels, conversionGain, options) }
}
