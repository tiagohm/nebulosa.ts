import type { Rect } from '../../../math/numerical/geometry'
import { measureSensorDarkCurrent, type SensorDarkCurrent } from './dark'
import { measureSensorDefects, type SensorDefects } from './defects'
import { measureSensorLinearity, type SensorLinearity } from './linearity'
import { characterizeSensorTemporal, type PhotonTransferPoint, type SensorBias, type SensorGain, type SensorReadNoise } from './ptc'
import { computeSensorDynamicRange, detectSensorSaturation, type SensorDynamicRange, type SensorSaturation } from './saturation'
import { measureSensorSpatial, type SensorPhotoResponse, type SensorSpatialNoise } from './spatial'
import { BAYER_SENSOR_PLANES, DEFAULT_SENSOR_CHARACTERIZATION_OPTIONS, MONO_SENSOR_PLANES, SENSOR_CLIPPED_FRACTION, type SensorCharacterizationInput, type SensorCharacterizationOptions, type SensorFrameSet, type SensorOperatingPoint, type SensorPlane } from './types'

// Public orchestration for one sensor operating point. It validates structural acquisition contracts,
// characterizes each mono/CFA plane independently, and converts recoverable failures into explicit
// diagnostics. Temporal analysis is synchronous, allocation-bounded per level, and never mutates frames.

// Diagnostic severity and stable machine-readable code.
export type SensorDiagnosticCode =
	| 'insufficientBiasFrames'
	| 'insufficientFlatLevels'
	| 'insufficientDarkLevels'
	| 'mixedDimensions'
	| 'mixedCfaPattern'
	| 'unknownCfaOrigin'
	| 'mixedOperatingPoint'
	| 'temperatureDrift'
	| 'unstableIllumination'
	| 'nonMonotonicResponse'
	| 'saturationNotFound'
	| 'poorGainFit'
	| 'practicalPtcNonlinearity'
	| 'ptcModelNotLinear'
	| 'poorLinearityFit'
	| 'negativeCorrectedVariance'
	| 'sourceGradientDetected'
	| 'tooManySaturatedPixels'
	| 'darkCurrentMismatch'
	| 'darkCurrentUnresolved'
	| 'ampGlowDetected'
	| 'quantizationCorrectionUnavailable'
	| 'missingSpectralCalibration'
	| 'invalidQuantumEfficiency'
	| 'spatialBuffersRequired'
	| 'insufficientSpatialFrames'
	| 'mixedSpatialExposure'
	| 'insufficientValidPixels'

// One acquisition or measurement diagnostic.
export interface SensorDiagnostic {
	// Information, warning, or result-invalidating error.
	readonly severity: 'info' | 'warning' | 'error'
	// Stable programmatic diagnostic code.
	readonly code: SensorDiagnosticCode
	// Human-readable explanation with no parsing contract.
	readonly message: string
	// Affected mono/CFA plane when applicable.
	readonly plane?: SensorPlane
	// Zero-based acquisition level when applicable.
	readonly level?: number
}

// Validated acquisition geometry and dataset counts.
export interface SensorAcquisitionReport {
	// Frame width in output pixels.
	readonly width: number
	// Frame height in output pixels.
	readonly height: number
	// Inclusive-exclusive measurement ROI.
	readonly roi: Readonly<Rect>
	// Number of supplied bias frames.
	readonly biasFrames: number
	// Number of supplied flat levels.
	readonly flatLevels: number
	// Number of supplied dark levels.
	readonly darkLevels: number
	// Minimum and maximum recorded temperatures, degrees Celsius.
	readonly temperatures: readonly [number, number] | undefined
}

// Temporal characterization for one mono or CFA plane.
export interface SensorPlaneCharacterization {
	// Plane represented by this result.
	readonly plane: SensorPlane
	// Bias pedestal and drift.
	readonly bias: SensorBias
	// Conversion/system gain when the PTC fit is valid.
	readonly gain?: SensorGain
	// Temporal read noise in DN and optionally electrons.
	readonly readNoise: SensorReadNoise
	// Observable output saturation capacity.
	readonly saturation?: SensorSaturation
	// Practical and EMVA dynamic-range definitions.
	readonly dynamicRange?: SensorDynamicRange
	// Relative or photon-calibrated response linearity.
	readonly linearity?: SensorLinearity
	// Dark-corrected photon-transfer points.
	readonly photonTransfer: readonly PhotonTransferPoint[]
	// DN per incident photon when radiometrically calibrated.
	readonly responsivity?: number
	// Electrons per incident photon when physically valid.
	readonly quantumEfficiency?: number
	// Dark current and optional tile-resolved amp glow.
	readonly darkCurrent?: SensorDarkCurrent
	// Dark-signal nonuniformity in electrons RMS.
	readonly dsnu?: SensorSpatialNoise
	// Photo-response nonuniformity as fractional RMS.
	readonly prnu?: SensorPhotoResponse
	// Persistent, temporal, and structural pixel defects.
	readonly defects?: SensorDefects
}

// Complete characterization of one operating point.
export interface SensorCharacterization {
	// Camera configuration represented by the result.
	readonly operatingPoint: SensorOperatingPoint
	// Independent mono or CFA-plane results.
	readonly planes: readonly SensorPlaneCharacterization[]
	// Validated acquisition geometry and counts.
	readonly acquisition: SensorAcquisitionReport
	// Explicit limitations, warnings, and errors.
	readonly diagnostics: readonly SensorDiagnostic[]
}

// Returns all frame sets used by structural validation.
function frameSets(input: SensorCharacterizationInput): readonly SensorFrameSet[] {
	const sets: SensorFrameSet[] = [input.bias]
	for (const flat of input.flats) {
		sets.push(flat)
		if (flat.darkFrames) sets.push({ ...flat, frames: flat.darkFrames })
	}
	if (input.darks) for (const dark of input.darks) sets.push(dark)
	if (input.spatial) sets.push(input.spatial.dark, input.spatial.flat)
	return sets
}

// Returns the lowest finite upper digital-number bound declared by any input frame.
function minimumDigitalMaximum(sets: readonly SensorFrameSet[]): number | undefined {
	let maximum = Number.POSITIVE_INFINITY
	for (const set of sets) {
		for (const frame of set.frames) {
			const candidate = frame.digitalRange?.[1]
			if (candidate !== undefined && Number.isFinite(candidate)) maximum = Math.min(maximum, candidate)
		}
	}
	return Number.isFinite(maximum) ? maximum : undefined
}

// Resolves and validates the inclusive-exclusive analysis ROI.
function resolveArea(area: Readonly<Rect> | undefined, width: number, height: number): Readonly<Rect> {
	const roi = area ?? { left: 0, top: 0, right: width, bottom: height }
	if (!Number.isInteger(roi.left) || !Number.isInteger(roi.top) || !Number.isInteger(roi.right) || !Number.isInteger(roi.bottom) || !(roi.left >= 0) || !(roi.top >= 0) || !(roi.right <= width) || !(roi.bottom <= height) || !(roi.left < roi.right) || !(roi.top < roi.bottom)) {
		throw new RangeError('sensor characterization area must be a non-empty inclusive-exclusive integer rectangle')
	}
	return roi
}

// Collects the finite temperature span declared by frame sets and their operating points.
function temperatureRange(sets: readonly SensorFrameSet[]): readonly [number, number] | undefined {
	let minimum = Number.POSITIVE_INFINITY
	let maximum = Number.NEGATIVE_INFINITY
	for (const set of sets) {
		const temperature = set.temperature ?? set.operatingPoint?.temperature
		if (temperature !== undefined && Number.isFinite(temperature)) {
			minimum = Math.min(minimum, temperature)
			maximum = Math.max(maximum, temperature)
		}
	}
	return minimum <= maximum ? [minimum, maximum] : undefined
}

// Reports whether recorded temperatures, degrees Celsius, span more than the tolerance or depart from a
// finite expected operating temperature by more than it.
function temperatureDrifted(temperatures: readonly [number, number] | undefined, expected: number | undefined, tolerance: number): boolean {
	if (!temperatures) return false
	if (temperatures[1] - temperatures[0] > tolerance) return true
	return expected !== undefined && Number.isFinite(expected) && Math.max(Math.abs(temperatures[0] - expected), Math.abs(temperatures[1] - expected)) > tolerance
}

// Reports non-finite numeric metadata that cannot identify a stable sensor operating point.
function hasNonFiniteOperatingPoint(point: SensorOperatingPoint): boolean {
	const scalarKeys = ['gain', 'offset', 'temperature', 'bitDepth'] as const
	for (const key of scalarKeys) if (point[key] !== undefined && !Number.isFinite(point[key])) return true
	if (point.binning && (!Number.isFinite(point.binning[0]) || !Number.isFinite(point.binning[1]))) return true
	if (point.sensorOrigin && (!Number.isFinite(point.sensorOrigin[0]) || !Number.isFinite(point.sensorOrigin[1]))) return true
	return point.size !== undefined && (!Number.isFinite(point.size.width) || !Number.isFinite(point.size.height))
}

// Reports whether supplied configured operating-point fields contradict expected fields. Temperature is a
// measured condition, not a setting: its drift is reported as a warning and never invalidates the result.
function operatingPointDiffers(expected: SensorOperatingPoint, actual: SensorOperatingPoint): boolean {
	if (hasNonFiniteOperatingPoint(actual)) return true
	const scalarKeys = ['gain', 'offset', 'readoutMode', 'bitDepth', 'camera'] as const
	for (const key of scalarKeys) if (expected[key] !== undefined && actual[key] !== undefined && expected[key] !== actual[key]) return true
	if (expected.binning && actual.binning && (expected.binning[0] !== actual.binning[0] || expected.binning[1] !== actual.binning[1])) return true
	if (expected.sensorOrigin && actual.sensorOrigin && (expected.sensorOrigin[0] !== actual.sensorOrigin[0] || expected.sensorOrigin[1] !== actual.sensorOrigin[1])) return true
	if (expected.size !== undefined && actual.size !== undefined && (expected.size.width !== actual.size.width || expected.size.height !== actual.size.height)) return true
	return false
}

// Fills undeclared reference fields from one compatible frame-set operating point.
function mergeOperatingPoint(reference: SensorOperatingPoint, actual: SensorOperatingPoint): SensorOperatingPoint {
	return {
		gain: reference.gain ?? actual.gain,
		offset: reference.offset ?? actual.offset,
		temperature: reference.temperature ?? actual.temperature,
		readoutMode: reference.readoutMode ?? actual.readoutMode,
		binning: reference.binning ?? actual.binning,
		sensorOrigin: reference.sensorOrigin ?? actual.sensorOrigin,
		size: reference.size ?? actual.size,
		bitDepth: reference.bitDepth ?? actual.bitDepth,
		camera: reference.camera ?? actual.camera,
	}
}

// Resolves CFA phase from the merged sensor origin or consistent Bayer offsets across every frame.
function cfaOffset(operatingPoint: SensorOperatingPoint, sets: readonly SensorFrameSet[]): readonly [number, number] | undefined {
	const origin = operatingPoint.sensorOrigin
	if (origin) return Number.isInteger(origin[0]) && Number.isInteger(origin[1]) ? origin : undefined

	let reference: readonly [number, number] | undefined
	for (const set of sets) {
		for (const frame of set.frames) {
			const x = frame.header.XBAYROFF
			const y = frame.header.YBAYROFF
			if (typeof x !== 'number' || typeof y !== 'number' || !Number.isInteger(x) || !Number.isInteger(y)) return undefined
			if (!reference) reference = [x, y]
			else if (reference[0] !== x || reference[1] !== y) return undefined
		}
	}
	return reference
}

// Standard errors a dark-current slope must exceed to count as measured: a one-sided Gaussian false-alarm
// probability of about 1.3e-3.
const DARK_CURRENT_RESOLUTION_SIGMA = 3

// Standard errors the hottest tile's excess over the median tile must exceed to count as amp glow: a one-sided
// Gaussian false-alarm probability of about 2.9e-7, which keeps the maximum of thousands of tiles quiet.
const AMP_GLOW_SIGMA = 5

// Adds high-level fit and acquisition diagnostics for one plane.
function diagnosePlane(result: SensorPlaneCharacterization, diagnostics: SensorDiagnostic[]) {
	const plane = result.plane
	if (!result.gain) diagnostics.push({ severity: 'error', code: 'poorGainFit', message: 'Fewer than two valid PTC points or a non-positive gain slope prevented conversion-gain estimation.', plane })
	else {
		if (!Number.isFinite(result.gain.fit.r2) || result.gain.fit.r2 < 0.98) diagnostics.push({ severity: 'warning', code: 'poorGainFit', message: 'The weighted PTC gain fit has r² below 0.98.', plane })
		const fittedSpan = result.gain.system * (result.gain.range[1] - result.gain.range[0])
		if (fittedSpan > 0 && result.gain.fit.rmsd / fittedSpan > 0.03) diagnostics.push({ severity: 'warning', code: 'practicalPtcNonlinearity', message: 'PTC residual RMS exceeds the practical 3% fitted-span threshold; this is not the EMVA spline test.', plane })
	}
	if (!result.saturation) diagnostics.push({ severity: 'warning', code: 'saturationNotFound', message: 'No measured clipping, response compression, variance collapse, plateau, or digital limit established saturation.', plane })
	if (!result.linearity) diagnostics.push({ severity: 'warning', code: 'poorLinearityFit', message: 'Fewer than two compatible positive-stimulus levels were available for linearity.', plane })
	else if (result.linearity.error > 0.01) diagnostics.push({ severity: 'warning', code: 'poorLinearityFit', message: 'Mean absolute relative linearity error exceeds 1%.', plane })
	if (result.readNoise.sensorElectrons === undefined) diagnostics.push({ severity: 'info', code: 'quantizationCorrectionUnavailable', message: 'Electronic read noise could not be separated from quantization.', plane })
	const darkCurrent = result.darkCurrent
	if (darkCurrent) {
		const meanResolved = darkCurrent.mean > DARK_CURRENT_RESOLUTION_SIGMA * darkCurrent.meanStandardError
		const varianceResolved = darkCurrent.variance !== undefined && darkCurrent.varianceStandardError !== undefined && darkCurrent.variance > DARK_CURRENT_RESOLUTION_SIGMA * darkCurrent.varianceStandardError
		if (!meanResolved)
			diagnostics.push({
				severity: 'warning',
				code: 'darkCurrentUnresolved',
				message: `The mean dark signal does not grow by ${DARK_CURRENT_RESOLUTION_SIGMA} standard errors over the dark exposures: the dark current is below about ${(DARK_CURRENT_RESOLUTION_SIGMA * darkCurrent.meanStandardError).toPrecision(2)} e⁻/s.`,
				plane,
			})
		else if (varianceResolved) {
			const difference = Math.abs(darkCurrent.mean - darkCurrent.variance)
			if (difference > 0.5 * darkCurrent.mean && difference > DARK_CURRENT_RESOLUTION_SIGMA * Math.hypot(darkCurrent.meanStandardError, darkCurrent.varianceStandardError))
				diagnostics.push({ severity: 'warning', code: 'darkCurrentMismatch', message: 'Mean- and variance-derived dark currents differ by more than 50% and by more than their uncertainty.', plane })
		}
		const glow = darkCurrent.ampGlow
		if (glow && glow.excess > AMP_GLOW_SIGMA * glow.excessStandardError && (glow.median <= 0 || glow.excess > 0.5 * glow.median))
			diagnostics.push({ severity: 'warning', code: 'ampGlowDetected', message: `The hottest tile's dark current exceeds the median tile by more than 50% and ${AMP_GLOW_SIGMA} standard errors.`, plane })
	}
	if (result.prnu) {
		const reference = result.prnu.corrected?.overall ?? result.prnu.emva.overall
		if (result.prnu.undetrended.overall > Math.max(0.01, reference * 2)) diagnostics.push({ severity: 'warning', code: 'sourceGradientDetected', message: 'Undetrended response variation substantially exceeds detrended PRNU.', plane })
	}

	const ordered = result.photonTransfer.toSorted((a, b) => a.level - b.level)
	let maximum = 0
	for (const point of ordered) maximum = Math.max(maximum, point.signal)
	for (let i = 0; i < ordered.length; i++) {
		const point = ordered[i]
		if (point.variance <= 0) diagnostics.push({ severity: 'warning', code: 'negativeCorrectedVariance', message: 'Dark correction produced non-positive temporal variance.', plane, level: point.level })
		if (point.clippedFraction > SENSOR_CLIPPED_FRACTION) diagnostics.push({ severity: 'warning', code: 'tooManySaturatedPixels', message: 'More than 1% of valid samples reached the known digital clip.', plane, level: point.level })
		if (i > 0 && ordered[i - 1].signal - point.signal > maximum * 0.01) diagnostics.push({ severity: 'warning', code: 'nonMonotonicResponse', message: 'Dark-corrected response decreases by more than 1% of the observed range.', plane, level: point.level })
	}
}

// Characterizes all requested planes for a single validated sensor operating point.
export function characterizeSensor(input: SensorCharacterizationInput, options: Partial<SensorCharacterizationOptions> = {}): SensorCharacterization {
	if (options.digitalClip !== undefined && !Number.isFinite(options.digitalClip)) throw new RangeError('sensor digital clip must be finite')
	if (options.temperatureTolerance !== undefined && (!Number.isFinite(options.temperatureTolerance) || !(options.temperatureTolerance >= 0))) throw new RangeError('sensor temperature tolerance must be finite and non-negative')
	if (options.rejectionSigma !== undefined && (!Number.isFinite(options.rejectionSigma) || !(options.rejectionSigma > 0))) throw new RangeError('sensor rejection sigma must be finite and positive')
	const diagnostics: SensorDiagnostic[] = []
	const temperatureTolerance = options.temperatureTolerance ?? DEFAULT_SENSOR_CHARACTERIZATION_OPTIONS.temperatureTolerance
	const sets = frameSets(input)
	const first = input.bias.frames?.[0]
	if (!first || input.bias.frames.length < 2) {
		return {
			operatingPoint: input.operatingPoint,
			planes: [],
			acquisition: { width: 0, height: 0, roi: { left: 0, top: 0, right: 0, bottom: 0 }, biasFrames: input.bias.frames?.length ?? 0, flatLevels: input.flats.length, darkLevels: input.darks?.length ?? 0, temperatures: temperatureRange(sets) },
			diagnostics: [{ severity: 'error', code: 'insufficientBiasFrames', message: 'At least two bias frames are required.' }],
		}
	}

	const { width, height, bayer, channels } = first.metadata
	let roi: Readonly<Rect>
	try {
		roi = resolveArea(options.area, width, height)
	} catch (error) {
		return {
			operatingPoint: input.operatingPoint,
			planes: [],
			acquisition: { width, height, roi: { left: 0, top: 0, right: width, bottom: height }, biasFrames: input.bias.frames.length, flatLevels: input.flats.length, darkLevels: input.darks?.length ?? 0, temperatures: temperatureRange(sets) },
			diagnostics: [{ severity: 'error', code: 'insufficientValidPixels', message: error instanceof Error ? error.message : 'Invalid sensor analysis area.' }],
		}
	}

	let structuralError = false
	if (channels !== 1) {
		diagnostics.push({ severity: 'error', code: 'mixedDimensions', message: 'Sensor characterization requires undebayered single-channel frames.' })
		structuralError = true
	}
	let operatingPointReference = input.operatingPoint
	if (hasNonFiniteOperatingPoint(operatingPointReference)) {
		diagnostics.push({ severity: 'error', code: 'mixedOperatingPoint', message: 'The expected sensor operating point contains non-finite numeric metadata.' })
		structuralError = true
	}
	for (const set of sets) {
		if (!Number.isFinite(set.exposure) || set.exposure < 0) {
			diagnostics.push({ severity: 'error', code: 'mixedOperatingPoint', message: 'Every frame set exposure must be finite and non-negative.' })
			structuralError = true
		}
		let contradictoryOperatingPoint = false
		if (set.operatingPoint) {
			contradictoryOperatingPoint = operatingPointDiffers(operatingPointReference, set.operatingPoint)
			if (!contradictoryOperatingPoint) operatingPointReference = mergeOperatingPoint(operatingPointReference, set.operatingPoint)
		}
		if (set.temperature !== undefined) {
			if (!Number.isFinite(set.temperature)) contradictoryOperatingPoint = true
			else if (!contradictoryOperatingPoint) operatingPointReference = mergeOperatingPoint(operatingPointReference, { temperature: set.temperature })
		}
		if (contradictoryOperatingPoint) {
			diagnostics.push({ severity: 'error', code: 'mixedOperatingPoint', message: 'A frame set contradicts the expected or previously declared sensor operating point.' })
			structuralError = true
		}
		for (const frame of set.frames) {
			const pixelCount = frame.metadata.width * frame.metadata.height
			if (frame.sampleScale !== 'digital' || frame.metadata.pixelCount !== pixelCount || frame.raw.length < pixelCount) {
				diagnostics.push({ severity: 'error', code: 'mixedDimensions', message: 'Every sensor frame must be digital and contain its declared pixel geometry.' })
				structuralError = true
			}
			if (frame.metadata.width !== width || frame.metadata.height !== height || frame.metadata.channels !== channels) {
				diagnostics.push({ severity: 'error', code: 'mixedDimensions', message: 'All sensor frames must have identical dimensions and channel counts.' })
				structuralError = true
			}
			if (frame.metadata.bayer !== bayer) {
				diagnostics.push({ severity: 'error', code: 'mixedCfaPattern', message: 'All sensor frames must have the same CFA pattern.' })
				structuralError = true
			}
		}
	}

	if (input.flats.length < 9) diagnostics.push({ severity: input.flats.length < 2 ? 'error' : 'warning', code: 'insufficientFlatLevels', message: 'At least nine flat levels are recommended for production gain and linearity fits.' })
	if (input.darks && input.darks.length < 6) diagnostics.push({ severity: input.darks.length < 3 ? 'error' : 'warning', code: 'insufficientDarkLevels', message: 'At least six dark exposure levels are recommended; three distinct times are the mathematical minimum.' })
	if (input.spatial && (input.spatial.dark.frames.length < 100 || input.spatial.flat.frames.length < 100)) diagnostics.push({ severity: 'warning', code: 'insufficientSpatialFrames', message: 'Spatial DSNU/PRNU stacks contain fewer than the recommended 100 frames.' })
	const skipSpatial = input.spatial !== undefined && input.spatial.dark.exposure !== input.spatial.flat.exposure
	if (skipSpatial) diagnostics.push({ severity: 'error', code: 'mixedSpatialExposure', message: 'Spatial dark and flat stacks must use the same exposure; DSNU, PRNU, and defect analysis were skipped.' })
	const temperatures = temperatureRange(sets)
	if (temperatureDrifted(temperatures, input.operatingPoint.temperature, temperatureTolerance))
		diagnostics.push({ severity: 'warning', code: 'temperatureDrift', message: `Recorded temperatures span more than ${temperatureTolerance} °C or depart from the expected temperature by more than that; dark current depends on temperature.` })

	const offset = bayer ? cfaOffset(operatingPointReference, sets) : undefined
	if (bayer && (!offset || channels !== 1 || (operatingPointReference.binning && (operatingPointReference.binning[0] !== 1 || operatingPointReference.binning[1] !== 1)))) {
		diagnostics.push({ severity: 'error', code: 'unknownCfaOrigin', message: 'CFA analysis requires an integer sensor origin or consistent Bayer offsets across all unbinned single-channel frames.' })
		structuralError = true
	}
	const acquisition: SensorAcquisitionReport = { width, height, roi, biasFrames: input.bias.frames.length, flatLevels: input.flats.length, darkLevels: input.darks?.length ?? 0, temperatures }
	if (structuralError) return { operatingPoint: operatingPointReference, planes: [], acquisition, diagnostics }

	const digitalMaximum = options.digitalClip ?? minimumDigitalMaximum(sets)
	const planes = options.planes ?? (bayer ? BAYER_SENSOR_PLANES : MONO_SENSOR_PLANES)
	// Bias and exposure-matched darks measure the frame-to-frame offset noise of the dark-current slope.
	const offsetReferences: SensorFrameSet[] = [input.bias]
	for (const flat of input.flats) if (flat.darkFrames) offsetReferences.push({ frames: flat.darkFrames, exposure: flat.exposure })
	const results: SensorPlaneCharacterization[] = []
	for (const plane of planes) {
		try {
			const temporal = characterizeSensorTemporal(input.bias, input.flats, { area: roi, plane, cfaOffset: offset, digitalClip: digitalMaximum, gainRange: options.gainRange })
			const digitalSignalLimit = digitalMaximum !== undefined ? digitalMaximum - temporal.bias.mean : undefined
			const saturation = detectSensorSaturation(temporal.photonTransfer, temporal.gain, digitalSignalLimit)
			const linearityAnalysis = measureSensorLinearity(temporal.photonTransfer, input.flats, saturation, temporal.gain, options.linearityRange)
			const photonTransfer = temporal.photonTransfer.map((point) => ({ ...point, saturationFraction: saturation ? point.signal / saturation.signal : undefined }))
			let darkCurrent: SensorDarkCurrent | undefined
			if (input.darks && input.darks.length >= 3 && temporal.gain) {
				try {
					darkCurrent = measureSensorDarkCurrent(input.darks, temporal.gain.conversion, { area: roi, plane, cfaOffset: offset, digitalClip: digitalMaximum, tile: options.tile, offsetReferences })
				} catch (error) {
					diagnostics.push({ severity: 'error', code: 'insufficientDarkLevels', message: error instanceof Error ? error.message : 'Dark-current analysis failed.', plane })
				}
			}
			let dsnu: SensorSpatialNoise | undefined
			let prnu: SensorPhotoResponse | undefined
			let defects: SensorDefects | undefined
			if (input.spatial && temporal.gain && !skipSpatial) {
				try {
					const spatial = measureSensorSpatial(input.spatial.dark, input.spatial.flat, temporal.gain.conversion, { area: roi, plane, cfaOffset: offset, spatialDetrend: options.spatialDetrend, maps: options.maps, spatialBuffers: options.spatialBuffers, tile: options.tile })
					dsnu = spatial.dsnu
					prnu = spatial.prnu
				} catch (error) {
					diagnostics.push({ severity: 'error', code: 'insufficientValidPixels', message: error instanceof Error ? error.message : 'Spatial sensor analysis failed.', plane })
				}
			}
			if (input.spatial && !skipSpatial) {
				try {
					const measuredDefects = measureSensorDefects(input.spatial.dark, input.spatial.flat, { area: roi, plane, cfaOffset: offset, rejectionSigma: options.rejectionSigma, digitalClip: digitalMaximum, maps: options.maps, spatialBuffers: options.spatialBuffers })
					defects = measuredDefects?.mask && options.spatialBuffers?.mask ? { ...measuredDefects, mask: measuredDefects.mask.slice() } : measuredDefects
					if (!defects) diagnostics.push({ severity: 'warning', code: 'spatialBuffersRequired', message: 'Defect counts require retained maps or caller-provided mean, variance, and mask buffers.', plane })
				} catch (error) {
					diagnostics.push({ severity: 'error', code: 'insufficientValidPixels', message: error instanceof Error ? error.message : 'Sensor defect analysis failed.', plane })
				}
			}
			const result: SensorPlaneCharacterization = {
				plane,
				bias: temporal.bias,
				gain: temporal.gain,
				readNoise: temporal.readNoise,
				saturation,
				dynamicRange: saturation ? computeSensorDynamicRange(saturation, temporal.readNoise) : undefined,
				linearity: linearityAnalysis.linearity,
				photonTransfer,
				responsivity: linearityAnalysis.responsivity,
				quantumEfficiency: linearityAnalysis.quantumEfficiency,
				darkCurrent,
				dsnu,
				prnu,
				defects,
			}
			results.push(result)
			diagnosePlane(result, diagnostics)
			if (linearityAnalysis.quantumEfficiencyUnavailable === 'missingSpectralCalibration') diagnostics.push({ severity: 'warning', code: 'missingSpectralCalibration', message: 'Quantum efficiency requires one finite, positive, consistent wavelength across photon-calibrated flat levels.', plane })
			else if (linearityAnalysis.quantumEfficiencyUnavailable === 'outOfRange') diagnostics.push({ severity: 'error', code: 'invalidQuantumEfficiency', message: 'Photon responsivity and system gain imply quantum efficiency outside 0..1.', plane })
		} catch (error) {
			diagnostics.push({ severity: 'error', code: 'insufficientValidPixels', message: error instanceof Error ? error.message : 'Sensor-plane analysis failed.', plane })
		}
	}

	return { operatingPoint: operatingPointReference, planes: results, acquisition, diagnostics }
}
