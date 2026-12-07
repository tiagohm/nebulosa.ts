import type { FlatBrightnessEstimate, FlatBrightnessInput, FlatDiagnostic, FlatExposureEstimate, FlatExposureInput } from './types'

// Pure scalar estimation of the control of a flat for one explicitly selected plane: the exposure at a fixed illumination,
// or the brightness of a panel at a fixed exposure. Both share one model of the level over the control: corrected
// signals may use proportional scaling; observed levels require interpolation or a positive-slope affine pedestal model.

// Maximum affine fit RMSE relative to the observed level span or magnitude.
const MAXIMUM_AFFINE_RELATIVE_RMSE = 0.05

// One scalar observation of the level at a value of the control: an exposure in seconds or a brightness in panel units.
interface ControlObservation {
	// Value of the control, positive.
	readonly value: number
	// Observed or pedestal-corrected level, in digital numbers.
	readonly level: number
}

// Words of a control in the diagnostics.
interface ControlWords {
	// Name of the control, such as "exposure".
	readonly name: string
	// Plural of its values, such as "exposures".
	readonly plural: string
	// What its values are, such as "durations".
	readonly values: string
	// What one value is, such as "duration".
	readonly value: string
}

// Words of the exposure, kept as the diagnostics have always read.
const EXPOSURE_WORDS: ControlWords = { name: 'exposure', plural: 'exposures', values: 'durations', value: 'duration' }

// Words of the brightness of a panel.
const BRIGHTNESS_WORDS: ControlWords = { name: 'brightness', plural: 'brightness values', values: 'values', value: 'value' }

// Scalar input of the shared estimator.
interface ControlInput {
	readonly observations: readonly ControlObservation[]
	readonly levelMode: 'observed' | 'corrected'
	readonly targetRange: readonly [number, number]
	// Ordered inclusive allowed interval of the control, positive.
	readonly range: readonly [number, number]
	// Maximum absolute change from the current value of the control.
	readonly maximumStep?: number
}

// Outcome of the shared estimator.
interface ControlEstimate {
	readonly status: FlatExposureEstimate['status']
	readonly method: FlatExposureEstimate['method']
	readonly recommended?: number
	readonly predictedLevel?: number
	readonly diagnostics: readonly FlatDiagnostic[]
}

// Affine level prediction used by interpolation, regression, and the corrected through-origin ratio.
interface ControlModel {
	// Model intercept in digital numbers.
	readonly intercept: number
	// Model slope in digital numbers per unit of the control.
	readonly slope: number
	// Public method represented by the coefficients.
	readonly method: 'ratio' | 'interpolation' | 'affine'
}

// Estimates the next exposure from approved scalar observations for one physical plane.
export function estimateFlatExposure(input: FlatExposureInput): FlatExposureEstimate {
	const { recommended, ...estimate } = estimateControl({ ...input, observations: input.observations.map(({ exposure, level }) => ({ value: exposure, level })), range: input.exposureRange }, EXPOSURE_WORDS)
	return recommended === undefined ? estimate : { ...estimate, recommendedExposure: recommended }
}

// Estimates the next brightness of a flat panel at a fixed exposure from approved scalar observations for one physical
// plane. The brightness is in the panel's own units, above zero; with step, the recommendation is rounded to a multiple of
// it within the range, and moves by at least one step from the current brightness while the target is not reached.
export function estimateFlatBrightness(input: FlatBrightnessInput): FlatBrightnessEstimate {
	if (input.step !== undefined && !(Number.isFinite(input.step) && input.step > 0)) return { status: 'invalid', method: 'none', diagnostics: [{ severity: 'error', code: 'targetUnavailable', message: 'brightness step must be finite and positive' }] }
	const estimate = estimateControl({ ...input, observations: input.observations.map(({ brightness, level }) => ({ value: brightness, level })), range: input.brightnessRange }, BRIGHTNESS_WORDS)
	const { recommended, ...rest } = estimate
	if (recommended === undefined) return rest
	if (input.step === undefined || estimate.status === 'accepted') return { ...rest, recommendedBrightness: recommended }

	const [minimum, maximum] = input.brightnessRange
	const step = input.step
	const current = input.observations.at(-1)!.brightness
	let rounded = Math.round(recommended / step) * step
	// A rounding back onto the current brightness would stall the search: it moves one step the way the model asks.
	if (rounded === current && rest.status !== 'belowMinimum' && rest.status !== 'aboveMaximum') rounded = current + (rest.status === 'increase' ? step : -step)
	rounded = Math.max(Math.ceil(minimum / step) * step, Math.min(Math.floor(maximum / step) * step, rounded))
	return { ...rest, recommendedBrightness: rounded }
}

// Estimates the next value of the control from approved scalar observations for one physical plane.
function estimateControl(input: ControlInput, words: ControlWords): ControlEstimate {
	const invalidReason = validateControlInput(input, words)
	if (invalidReason) return invalidControl(invalidReason)
	const observations = deduplicateObservations(input.observations, words)
	if (typeof observations === 'string') return invalidControl(observations)

	const current = input.observations.at(-1)!
	const [targetMinimum, targetMaximum] = input.targetRange
	if (current.level >= targetMinimum && current.level <= targetMaximum) {
		if (current.value < input.range[0]) return { status: 'belowMinimum', method: 'none', recommended: input.range[0], diagnostics: [] }
		if (current.value > input.range[1]) return { status: 'aboveMaximum', method: 'none', recommended: input.range[1], diagnostics: [] }
		return { status: 'accepted', method: 'none', recommended: current.value, predictedLevel: current.level, diagnostics: [] }
	}

	const target = targetMinimum + (targetMaximum - targetMinimum) * 0.5
	const bracket = bracketModel(observations, target)
	if (bracket) return finishEstimate(current, target, bracket, input.range, input.maximumStep, words)

	if (input.levelMode === 'corrected') {
		const model = { intercept: 0, slope: current.level / current.value, method: 'ratio' } as const
		return finishEstimate(current, target, model, input.range, input.maximumStep, words)
	}

	if (observations.length < 2) return invalidControl('one observed level cannot separate illumination signal from its pedestal', 'insufficientSamples')
	const affine = affineModel(observations, words)
	if (typeof affine === 'string') return invalidControl(affine)
	return finishEstimate(current, target, affine, input.range, input.maximumStep, words)
}

// Returns an error message for structurally or numerically unusable scalar input.
function validateControlInput(input: ControlInput, words: ControlWords): string | undefined {
	if (!Array.isArray(input.observations) || input.observations.length === 0) return `at least one ${words.name} observation is required`
	if (input.levelMode !== 'observed' && input.levelMode !== 'corrected') return `${words.name} level mode must be observed or corrected`
	const [targetMinimum, targetMaximum] = input.targetRange
	if (!Number.isFinite(targetMinimum) || !Number.isFinite(targetMaximum) || targetMinimum > targetMaximum) return 'target range must contain ordered finite levels'
	const [minimum, maximum] = input.range
	if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum <= 0 || minimum >= maximum) return `${words.name} range must contain ordered finite positive ${words.values}`
	if (input.maximumStep !== undefined && (!Number.isFinite(input.maximumStep) || input.maximumStep <= 0)) return `maximum ${words.name} step must be finite and positive`
	for (const observation of input.observations) {
		if (!Number.isFinite(observation.value) || observation.value <= 0 || !Number.isFinite(observation.level)) return `${words.name} observations must contain finite positive ${words.values} and finite levels`
		if (input.levelMode === 'corrected' && observation.level <= 0) return `corrected ${words.name} levels must be positive`
	}
	return undefined
}

// Sorts observations by the control and collapses exact duplicates while rejecting contradictory levels.
function deduplicateObservations(observations: readonly ControlObservation[], words: ControlWords): ControlObservation[] | string {
	const sorted = Array.from(observations).sort((a, b) => a.value - b.value)
	const unique: ControlObservation[] = []
	for (const observation of sorted) {
		const previous = unique.at(-1)
		if (previous?.value === observation.value) {
			if (previous.level !== observation.level) return `duplicate ${words.plural} contain contradictory levels`
			continue
		}
		unique.push(observation)
	}
	return unique
}

// Finds the closest positive-slope adjacent pair whose levels bracket the target.
function bracketModel(observations: readonly ControlObservation[], target: number): ControlModel | undefined {
	let best: ControlModel | undefined
	let bestSpan = Number.POSITIVE_INFINITY
	for (let i = 1; i < observations.length; i++) {
		const lower = observations[i - 1]
		const upper = observations[i]
		if (upper.level <= lower.level || target < lower.level || target > upper.level) continue
		const span = upper.value - lower.value
		if (span >= bestSpan) continue
		const slope = (upper.level - lower.level) / span
		const intercept = lower.level - slope * lower.value
		if (!Number.isFinite(slope) || !Number.isFinite(intercept) || slope <= 0) continue
		best = { intercept, slope, method: 'interpolation' }
		bestSpan = span
	}
	return best
}

// Fits a positive-slope affine observed-level model and rejects unstable fits with three or more points.
function affineModel(observations: readonly ControlObservation[], words: ControlWords): ControlModel | string {
	let meanValue = 0
	let meanLevel = 0
	for (let i = 0; i < observations.length; i++) {
		meanValue += (observations[i].value - meanValue) / (i + 1)
		meanLevel += (observations[i].level - meanLevel) / (i + 1)
	}

	let covariance = 0
	let valueVariance = 0
	let minimumLevel = Number.POSITIVE_INFINITY
	let maximumLevel = Number.NEGATIVE_INFINITY
	for (const observation of observations) {
		const dx = observation.value - meanValue
		covariance += dx * (observation.level - meanLevel)
		valueVariance += dx * dx
		if (observation.level < minimumLevel) minimumLevel = observation.level
		if (observation.level > maximumLevel) maximumLevel = observation.level
	}
	const slope = covariance / valueVariance
	const intercept = meanLevel - slope * meanValue
	if (!Number.isFinite(slope) || !Number.isFinite(intercept) || slope <= 0) return `observed ${words.name} levels do not define a finite positive-slope affine model`

	if (observations.length >= 3) {
		let squaredResiduals = 0
		for (const observation of observations) {
			const residual = observation.level - (intercept + slope * observation.value)
			squaredResiduals += residual * residual
		}
		const rmse = Math.sqrt(squaredResiduals / observations.length)
		const scale = Math.max(maximumLevel - minimumLevel, Math.abs(minimumLevel), Math.abs(maximumLevel), 1)
		if (!Number.isFinite(rmse) || rmse > scale * MAXIMUM_AFFINE_RELATIVE_RMSE) return `observed ${words.name} levels are too unstable for an affine recommendation`
	}

	return { intercept, slope, method: 'affine' }
}

// Applies absolute-step and allowed-range limits and predicts the signal at the returned value of the control.
function finishEstimate(current: ControlObservation, target: number, model: ControlModel, range: readonly [number, number], maximumStep: number | undefined, words: ControlWords): ControlEstimate {
	const unconstrained = (target - model.intercept) / model.slope
	if (!Number.isFinite(unconstrained) || unconstrained <= 0) return invalidControl(`the ${words.name} model predicts no finite positive ${words.value} for the target`)

	let recommended = unconstrained
	if (maximumStep !== undefined) recommended = Math.max(current.value - maximumStep, Math.min(current.value + maximumStep, recommended))
	const belowMinimum = unconstrained < range[0]
	const aboveMaximum = unconstrained > range[1]
	recommended = Math.max(range[0], Math.min(range[1], recommended))
	const predicted = model.intercept + model.slope * recommended
	if (!Number.isFinite(recommended) || !Number.isFinite(predicted)) return invalidControl(`the constrained ${words.name} prediction is not finite`)

	return {
		status: belowMinimum ? 'belowMinimum' : aboveMaximum ? 'aboveMaximum' : current.level < target ? 'increase' : 'decrease',
		method: model.method,
		recommended,
		predictedLevel: predicted,
		diagnostics: [],
	}
}

// Builds a stable invalid estimate without exposing non-finite model intermediates.
function invalidControl(message: string, code: FlatDiagnostic['code'] = 'targetUnavailable'): ControlEstimate {
	return {
		status: 'invalid',
		method: 'none',
		diagnostics: [{ severity: 'error', code, message }],
	}
}
