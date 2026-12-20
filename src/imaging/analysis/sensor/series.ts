import type { SensorCharacterization } from './characterization'
import type { SensorOperatingPoint, SensorPlane } from './types'

// Comparison of characterized operating points and conservative interpolation of the configured
// camera setting where measured system gain reaches one DN per electron. Camera gain settings are
// either proportional to system gain or in decibels of it, so the bracket is interpolated along the
// scale whose straight line best predicts the neighboring measured points; a bracket with no neighbor
// cannot tell them apart and is never interpolated.

// Axis along which measured system gain varies linearly with the configured setting: the system gain
// itself for proportional settings, or its natural logarithm for settings in decibels.
export type SensorGainScale = 'linear' | 'logarithmic'

// Operating-point bracket and interpolated configured gain for unity system gain.
export interface SensorOperatingPointEstimate {
	// Interpolated device gain setting where system gain is one DN per electron.
	readonly configuredGain: number
	// Lower configured-gain endpoint; equals upper for an exact measured point.
	readonly lower: SensorOperatingPoint
	// Upper configured-gain endpoint; equals lower for an exact measured point.
	readonly upper: SensorOperatingPoint
	// Scale the interpolation followed; absent for an exact measured point.
	readonly scale?: SensorGainScale
}

// Stable diagnostic codes for series compatibility and interpolation limitations.
export type SensorSeriesDiagnosticCode = 'insufficientProfiles' | 'incompatibleProfiles' | 'invalidConfiguredGain' | 'ambiguousPlane' | 'missingPlaneGain' | 'nonMonotonicGainSeries' | 'regimeChangeDetected' | 'unityGainNotBracketed'

// One diagnostic explaining why series comparison or unity interpolation was limited.
export interface SensorSeriesDiagnostic {
	// Severity of the limitation.
	readonly severity: 'warning' | 'error'
	// Stable programmatic diagnostic code.
	readonly code: SensorSeriesDiagnosticCode
	// Human-readable explanation with no parsing contract.
	readonly message: string
}

// Compatible profiles sorted by configured gain, with an optional conservative unity estimate.
export interface SensorProfileSeries {
	// Characterizations sorted by finite configured gain when possible.
	readonly profiles: readonly SensorCharacterization[]
	// Unity-gain interpolation only when compatible monotonic points bracket one DN per electron and a third
	// point next to the bracket selects the gain scale.
	readonly unityGain?: SensorOperatingPointEstimate
	// Explicit compatibility and interpolation limitations.
	readonly diagnostics: readonly SensorSeriesDiagnostic[]
}

// Options controlling plane selection and compatibility/regime tolerances.
export interface SensorSeriesOptions {
	// Mono or CFA plane whose measured system-gain curve is compared.
	readonly plane?: SensorPlane
	// Maximum temperature difference considered compatible, degrees Celsius.
	readonly temperatureTolerance?: number
	// Maximum adjacent slope ratio allowed across the interpolation interval.
	readonly regimeSlopeRatio?: number
}

// Compares optional scalar settings exactly, treating two absent values as compatible.
function sameScalar<T>(first: T | undefined, second: T | undefined): boolean {
	return first === second
}

// Compares optional two-element numeric tuples exactly.
function samePair(first: readonly [number, number] | undefined, second: readonly [number, number] | undefined): boolean {
	return first === undefined ? second === undefined : second !== undefined && first[0] === second[0] && first[1] === second[1]
}

// Compares optional ROI sizes exactly.
function sameSize(first: SensorOperatingPoint['size'], second: SensorOperatingPoint['size']): boolean {
	return first === undefined ? second === undefined : second !== undefined && first.width === second.width && first.height === second.height
}

// Reports whether two operating points differ in any acquisition field other than configured gain.
function compatibleOperatingPoints(first: SensorOperatingPoint, second: SensorOperatingPoint): boolean {
	return (
		sameScalar(first.camera, second.camera) &&
		sameScalar(first.offset, second.offset) &&
		sameScalar(first.readoutMode, second.readoutMode) &&
		sameScalar(first.bitDepth, second.bitDepth) &&
		samePair(first.binning, second.binning) &&
		samePair(first.sensorOrigin, second.sensorOrigin) &&
		sameSize(first.size, second.size)
	)
}

// Reports whether two profiles measured the same image dimensions and inclusive-exclusive analysis ROI.
function compatibleAcquisitions(first: SensorCharacterization['acquisition'], second: SensorCharacterization['acquisition']): boolean {
	return first.width === second.width && first.height === second.height && first.roi.left === second.roi.left && first.roi.top === second.roi.top && first.roi.right === second.roi.right && first.roi.bottom === second.roi.bottom
}

// Resolves an unambiguous plane shared by every profile.
function resolveSeriesPlane(profiles: readonly SensorCharacterization[], requested: SensorPlane | undefined): SensorPlane | undefined {
	if (requested !== undefined) return requested
	if (profiles.length === 0) return undefined
	if (profiles.every((profile) => profile.planes.some((plane) => plane.plane === 'mono'))) return 'mono'
	if (profiles[0].planes.length !== 1) return undefined
	const plane = profiles[0].planes[0].plane
	return profiles.every((profile) => profile.planes.length === 1 && profile.planes[0].plane === plane) ? plane : undefined
}

// Returns the measured system gain for one plane when finite and positive.
function systemGain(profile: SensorCharacterization, plane: SensorPlane): number | undefined {
	const value = profile.planes.find((candidate) => candidate.plane === plane)?.gain?.system
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

// Maps a positive system gain, DN per electron, onto the axis of a gain scale.
function scaledGain(system: number, scale: SensorGainScale): number {
	return scale === 'linear' ? system : Math.log(system)
}

// Chooses the scale whose straight line through the bracket endpoints predicts the measured system gain
// at the points next to the bracket with the smallest largest relative error; undefined when the bracket
// has no neighbor, since two points fit both scales exactly.
function bracketScale(gains: readonly number[], systems: readonly number[], interval: number): SensorGainScale | undefined {
	let best: SensorGainScale | undefined
	let bestError = Number.POSITIVE_INFINITY
	for (const scale of ['linear', 'logarithmic'] as const) {
		const lower = scaledGain(systems[interval], scale)
		const slope = (scaledGain(systems[interval + 1], scale) - lower) / (gains[interval + 1] - gains[interval])
		let error = 0
		let neighbors = 0
		for (const neighbor of [interval - 1, interval + 2]) {
			if (neighbor < 0 || neighbor >= gains.length) continue
			const value = lower + slope * (gains[neighbor] - gains[interval])
			const predicted = scale === 'linear' ? value : Math.exp(value)
			error = Math.max(error, Math.abs(predicted - systems[neighbor]) / systems[neighbor])
			neighbors++
		}
		if (neighbors === 0) return undefined
		if (error < bestError) {
			bestError = error
			best = scale
		}
	}
	return best
}

// Reports a slope discontinuity adjacent to the proposed crossing interval, with values on one gain scale.
function crossesRegime(gains: readonly number[], values: readonly number[], interval: number, maximumRatio: number): boolean {
	const crossingSlope = Math.abs((values[interval + 1] - values[interval]) / (gains[interval + 1] - gains[interval]))
	for (const neighbor of [interval - 1, interval + 1]) {
		if (neighbor < 0 || neighbor >= gains.length - 1) continue
		const neighborSlope = Math.abs((values[neighbor + 1] - values[neighbor]) / (gains[neighbor + 1] - gains[neighbor]))
		const smaller = Math.min(crossingSlope, neighborSlope)
		const larger = Math.max(crossingSlope, neighborSlope)
		if (smaller === 0 || larger / smaller > maximumRatio) return true
	}
	return false
}

// Builds a compatible gain series and interpolates unity gain only inside one monotonic regime.
export function characterizeSensorSeries(profiles: readonly SensorCharacterization[], options: Partial<SensorSeriesOptions> = {}): SensorProfileSeries {
	const diagnostics: SensorSeriesDiagnostic[] = []
	if (profiles.length === 0) return { profiles: [], diagnostics: [{ severity: 'error', code: 'insufficientProfiles', message: 'At least one characterized operating point is required.' }] }
	const temperatureTolerance = options.temperatureTolerance ?? 0.5
	const regimeSlopeRatio = options.regimeSlopeRatio ?? 5
	if (!Number.isFinite(temperatureTolerance) || !(temperatureTolerance >= 0)) throw new RangeError('series temperature tolerance must be finite and non-negative')
	if (!Number.isFinite(regimeSlopeRatio) || !(regimeSlopeRatio > 1)) throw new RangeError('series regime slope ratio must be finite and greater than one')
	const gains = profiles.map((profile) => profile.operatingPoint.gain)
	if (gains.some((gain) => gain === undefined || !Number.isFinite(gain))) {
		diagnostics.push({ severity: 'error', code: 'invalidConfiguredGain', message: 'Every series profile requires a finite configured gain.' })
		return { profiles: [...profiles], diagnostics }
	}
	const ordered = profiles.toSorted((first, second) => first.operatingPoint.gain! - second.operatingPoint.gain!)
	for (let i = 1; i < ordered.length; i++) {
		if (ordered[i - 1].operatingPoint.gain === ordered[i].operatingPoint.gain) {
			diagnostics.push({ severity: 'error', code: 'invalidConfiguredGain', message: 'Configured gain values must be unique to define an ordered curve.' })
			return { profiles: ordered, diagnostics }
		}
	}
	const referenceProfile = ordered[0]
	const reference = referenceProfile.operatingPoint
	let minimumTemperature = Number.POSITIVE_INFINITY
	let maximumTemperature = Number.NEGATIVE_INFINITY
	let validTemperatures = true
	let profilesWithTemperature = 0
	for (const profile of ordered) {
		const temperature = profile.operatingPoint.temperature
		const temperatures = profile.acquisition.temperatures
		if (temperature !== undefined || temperatures !== undefined) profilesWithTemperature++
		if (temperature !== undefined) {
			if (!Number.isFinite(temperature)) validTemperatures = false
			else {
				minimumTemperature = Math.min(minimumTemperature, temperature)
				maximumTemperature = Math.max(maximumTemperature, temperature)
			}
		}
		if (temperatures) {
			if (!Number.isFinite(temperatures[0]) || !Number.isFinite(temperatures[1]) || temperatures[0] > temperatures[1]) validTemperatures = false
			else {
				minimumTemperature = Math.min(minimumTemperature, temperatures[0])
				maximumTemperature = Math.max(maximumTemperature, temperatures[1])
			}
		}
	}
	const temperatureCoverageCompatible = profilesWithTemperature === 0 || profilesWithTemperature === ordered.length
	const temperatureCompatible = validTemperatures && temperatureCoverageCompatible && (minimumTemperature === Number.POSITIVE_INFINITY || maximumTemperature - minimumTemperature <= temperatureTolerance)
	if (!temperatureCompatible || ordered.some((profile) => !compatibleOperatingPoints(reference, profile.operatingPoint) || !compatibleAcquisitions(referenceProfile.acquisition, profile.acquisition))) {
		diagnostics.push({ severity: 'error', code: 'incompatibleProfiles', message: 'Profiles differ in camera, offset, temperature, readout mode, bit depth, binning, or ROI.' })
		return { profiles: ordered, diagnostics }
	}
	const plane = resolveSeriesPlane(ordered, options.plane)
	if (plane === undefined) {
		diagnostics.push({ severity: 'error', code: 'ambiguousPlane', message: 'A common mono plane or explicit CFA plane is required for gain-series comparison.' })
		return { profiles: ordered, diagnostics }
	}
	const systems = ordered.map((profile) => systemGain(profile, plane))
	if (systems.some((gain) => gain === undefined)) {
		diagnostics.push({ severity: 'error', code: 'missingPlaneGain', message: `Every profile requires a valid measured gain for plane ${plane}.` })
		return { profiles: ordered, diagnostics }
	}
	const configured = ordered.map((profile) => profile.operatingPoint.gain!)
	const measured = systems as number[]
	let direction = 0
	for (let i = 1; i < measured.length; i++) {
		const delta = measured[i] - measured[i - 1]
		if (delta === 0 || (direction !== 0 && Math.sign(delta) !== direction)) {
			diagnostics.push({ severity: 'error', code: 'nonMonotonicGainSeries', message: 'Measured system gain must be strictly monotonic with configured gain.' })
			return { profiles: ordered, diagnostics }
		}
		direction = Math.sign(delta)
	}
	for (let i = 0; i < measured.length; i++) {
		if (measured[i] === 1) return { profiles: ordered, unityGain: { configuredGain: configured[i], lower: ordered[i].operatingPoint, upper: ordered[i].operatingPoint }, diagnostics }
	}
	let interval = -1
	for (let i = 0; i < measured.length - 1; i++) {
		if ((measured[i] < 1 && measured[i + 1] > 1) || (measured[i] > 1 && measured[i + 1] < 1)) {
			interval = i
			break
		}
	}
	if (interval < 0) {
		diagnostics.push({ severity: 'warning', code: 'unityGainNotBracketed', message: 'Measured points do not bracket one DN per electron; unity gain was not extrapolated.' })
		return { profiles: ordered, diagnostics }
	}
	const scale = bracketScale(configured, measured, interval)
	if (scale === undefined) {
		diagnostics.push({ severity: 'warning', code: 'insufficientProfiles', message: 'A third gain point next to the unity bracket is required to tell a proportional gain setting from one in decibels; unity gain was not interpolated.' })
		return { profiles: ordered, diagnostics }
	}
	const values = measured.map((system) => scaledGain(system, scale))
	if (crossesRegime(configured, values, interval, regimeSlopeRatio)) {
		diagnostics.push({ severity: 'warning', code: 'regimeChangeDetected', message: 'Adjacent gain-curve slopes indicate a regime change across the unity bracket.' })
		return { profiles: ordered, diagnostics }
	}
	const fraction = (scaledGain(1, scale) - values[interval]) / (values[interval + 1] - values[interval])
	const configuredGain = configured[interval] + fraction * (configured[interval + 1] - configured[interval])
	return { profiles: ordered, unityGain: { configuredGain, lower: ordered[interval].operatingPoint, upper: ordered[interval + 1].operatingPoint, scale }, diagnostics }
}
