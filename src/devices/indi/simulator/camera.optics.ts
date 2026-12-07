import { pixelScale } from '../../../astronomy/formulas'
import { TAU } from '../../../core/constants'
import type { SyntheticAberrationConfig } from '../../../imaging/synthetic/aberration'
import { type Angle, arcsec } from '../../../math/units/angle'
import type { NewNumberVector, NewSwitchVector } from '../types'
import type { CameraOpticsConfig } from './camera.config'
import { type ComponentBus, type FlagBinding, makeBoundNumberVector, makeFlagVector, type NumberBinding, readBoundNumberVector, readFlagVector, SimulatorComponent } from './component'
import { SIMULATION } from './constants'
import { applyMultiSwitchValues, applyNumberVectorValues } from './util'

// Optics circuit of the simulated camera: the telescope in front of the sensor, whether the image
// reaches the sensor mirrored, where it focuses, how that focus drifts with the temperature of the snooped
// focuser's probe, and how the image degrades across the field. Lengths are millimetres, focus positions
// focuser steps, temperatures °C and angles radians.

// Aberration settings, without the overall flag derived from them.
type AberrationSettings = CameraOpticsConfig['aberration']

// Focal length and aperture, TELESCOPE_INFO, millimetres.
const TELESCOPE: readonly NumberBinding<'focalLength' | 'aperture'>[] = [
	['FOCAL_LENGTH', 'Focal Length (mm)', 'focalLength', 1, 10000, 1, '%.0f'],
	['APERTURE', 'Aperture (mm)', 'aperture', 1, 3000, 1, '%.0f'],
]

// Aberrations switched on, SIMULATOR_ABERRATION_FEATURES.
const FEATURES: readonly FlagBinding<'sensorTiltEnabled' | 'backfocusEnabled' | 'fieldCurvatureEnabled' | 'comaEnabled' | 'astigmatismEnabled' | 'decenterEnabled' | 'collimationEnabled'>[] = [
	['SENSOR_TILT', 'Sensor Tilt', 'sensorTiltEnabled'],
	['BACKFOCUS', 'Backfocus', 'backfocusEnabled'],
	['FIELD_CURVATURE', 'Field Curvature', 'fieldCurvatureEnabled'],
	['COMA', 'Coma', 'comaEnabled'],
	['ASTIGMATISM', 'Astigmatism', 'astigmatismEnabled'],
	['DECENTER', 'Decenter', 'decenterEnabled'],
	['COLLIMATION', 'Collimation', 'collimationEnabled'],
]

// Image path to the sensor, SIMULATOR_OPTICAL_TRAIN: whether it goes through a reflection, as through the
// pickoff prism of an off-axis guider.
const TRAIN: readonly FlagBinding<'mirrored'>[] = [['MIRRORED', 'Mirrored (OAG)', 'mirrored']]

// Focus model, SIMULATOR_ABERRATION_FOCUS: best focus, range and the best-focus surface, steps.
const FOCUS: readonly NumberBinding<'bestFocus' | 'focusRange' | 'tilt' | 'tiltAngle' | 'curvature'>[] = [
	['BEST_FOCUS', 'Best Focus (steps)', 'bestFocus', 0, 100000, 1, '%.0f'],
	['FOCUS_RANGE', 'Focus Range (steps)', 'focusRange', 1, 100000, 10, '%.0f'],
	['TILT', 'Sensor Tilt (steps)', 'tilt', -50000, 50000, 10, '%.0f'],
	['TILT_ANGLE', 'Tilt Angle (rad)', 'tiltAngle', -TAU, TAU, 0.01, '%.3f'],
	['CURVATURE', 'Field Curvature (steps)', 'curvature', -50000, 50000, 10, '%.0f'],
]

// Shape of the aberrations, SIMULATOR_ABERRATION_SHAPE: dimensionless coefficients, blurs in unbinned
// pixels, angles in radians and decentering as fractions of the field.
const SHAPE: readonly NumberBinding<'backfocus' | 'backfocusBlur' | 'backfocusEllipticity' | 'coma' | 'astigmatism' | 'astigmatismBlur' | 'astigmatismAngle' | 'decenterX' | 'decenterY' | 'collimation' | 'collimationAngle'>[] = [
	['BACKFOCUS', 'Backfocus', 'backfocus', -1, 1, 0.01, '%.3f'],
	['BACKFOCUS_BLUR', 'Backfocus Blur (px)', 'backfocusBlur', 0, 100, 0.1, '%.2f'],
	['BACKFOCUS_ELLIPTICITY', 'Backfocus Ellipticity', 'backfocusEllipticity', 0, 0.8, 0.01, '%.3f'],
	['COMA', 'Coma', 'coma', 0, 1, 0.01, '%.3f'],
	['ASTIGMATISM', 'Astigmatism', 'astigmatism', -0.8, 0.8, 0.01, '%.3f'],
	['ASTIGMATISM_BLUR', 'Astigmatism Blur (px)', 'astigmatismBlur', 0, 100, 0.1, '%.2f'],
	['ASTIGMATISM_ANGLE', 'Astigmatism Angle (rad)', 'astigmatismAngle', -TAU, TAU, 0.01, '%.3f'],
	['DECENTER_X', 'Decenter X', 'decenterX', -0.5, 0.5, 0.01, '%.3f'],
	['DECENTER_Y', 'Decenter Y', 'decenterY', -0.5, 0.5, 0.01, '%.3f'],
	['COLLIMATION', 'Collimation', 'collimation', 0, 1, 0.01, '%.3f'],
	['COLLIMATION_ANGLE', 'Collimation Angle (rad)', 'collimationAngle', -TAU, TAU, 0.01, '%.3f'],
]

// Thermal drift of the best focus, SIMULATOR_THERMAL_FOCUS: steps per °C of the snooped focuser's probe, and the
// temperature, °C, at which there is none.
const THERMAL: readonly NumberBinding<'thermalDrift' | 'thermalReference'>[] = [
	['DRIFT', 'Drift (steps/°C)', 'thermalDrift', -10000, 10000, 1, '%.0f'],
	['REFERENCE', 'Reference (°C)', 'thermalReference', -50, 70, 0.1, '%.1f'],
]

// Optics of one frame, taken when the shutter closes.
export interface CameraOpticsState {
	// Focal length and aperture, millimetres.
	readonly focalLength: number
	readonly aperture: number
	// Angle the camera is mounted at on the tube, radians.
	readonly cameraAngle: Angle
	// Whether the sensor x axis is reversed about the sensor centre after the rotation.
	readonly mirrored: boolean
	// Focuser position of best focus, steps; zero disables the focus model.
	readonly bestFocus: number
	// Aberrations, `enabled` when any of them is.
	readonly aberration: SyntheticAberrationConfig
}

// Angular size of one unbinned pixel of pitch `pixelSize` micrometres behind `focalLength`
// millimetres, radians.
export function cameraPixelScale(pixelSize: number, focalLength: number): Angle {
	return arcsec(pixelScale(pixelSize, focalLength))
}

// Returns the optics of a frame with the best focus moved by `shift` steps, the shift of the filter in the
// light path; `optics` itself when there is no shift or the focus model is disabled (best focus zero),
// which no filter enables. Allocates a new state otherwise.
export function opticsWithFocusShift(optics: CameraOpticsState, shift: number | undefined): CameraOpticsState {
	return !shift || optics.bestFocus === 0 ? optics : { ...optics, bestFocus: optics.bestFocus + shift }
}

// Telescope, image path, focus model and aberrations.
export class CameraOptics extends SimulatorComponent {
	readonly #telescope: ReturnType<typeof makeBoundNumberVector>
	readonly #train: ReturnType<typeof makeFlagVector>
	readonly #features: ReturnType<typeof makeFlagVector>
	readonly #focus: ReturnType<typeof makeBoundNumberVector>
	readonly #shape: ReturnType<typeof makeBoundNumberVector>
	readonly #thermal: ReturnType<typeof makeBoundNumberVector>

	readonly properties: readonly ReturnType<typeof makeBoundNumberVector | typeof makeFlagVector>[]

	// `config` gives the initial optics and fixes the camera angle.
	constructor(
		bus: ComponentBus,
		readonly config: CameraOpticsConfig,
	) {
		super(bus)
		this.#telescope = makeBoundNumberVector('TELESCOPE_INFO', 'Telescope Info', SIMULATION, TELESCOPE, config)
		this.#train = makeFlagVector('SIMULATOR_OPTICAL_TRAIN', 'Optical Train', SIMULATION, TRAIN, config)
		this.#features = makeFlagVector('SIMULATOR_ABERRATION_FEATURES', 'Aberration Features', SIMULATION, FEATURES, config.aberration)
		this.#focus = makeBoundNumberVector('SIMULATOR_ABERRATION_FOCUS', 'Aberration Focus', SIMULATION, FOCUS, { ...config.aberration, bestFocus: config.bestFocus })
		this.#shape = makeBoundNumberVector('SIMULATOR_ABERRATION_SHAPE', 'Aberration Shape', SIMULATION, SHAPE, config.aberration)
		this.#thermal = makeBoundNumberVector('SIMULATOR_THERMAL_FOCUS', 'Thermal Focus', SIMULATION, THERMAL, config)
		this.properties = [this.#telescope, this.#train, this.#features, this.#focus, this.#shape, this.#thermal]
	}

	// Focal length, millimetres.
	get focalLength() {
		return this.#telescope.elements.FOCAL_LENGTH.value
	}

	// Aperture, millimetres.
	get aperture() {
		return this.#telescope.elements.APERTURE.value
	}

	// Shift of the best focus, steps, when the snooped focuser's probe reads `temperature` °C: the drift times the
	// distance from the reference temperature, or 0 without a reading.
	thermalShift(temperature: number | undefined) {
		const { thermalDrift, thermalReference } = readBoundNumberVector(this.#thermal, THERMAL)
		return temperature === undefined || thermalDrift === 0 ? 0 : thermalDrift * (temperature - thermalReference)
	}

	// Current optics.
	snapshot(): CameraOpticsState {
		const features = readFlagVector(this.#features, FEATURES)
		const { bestFocus, ...focus } = readBoundNumberVector(this.#focus, FOCUS)
		const aberration: AberrationSettings = { ...features, ...focus, ...readBoundNumberVector(this.#shape, SHAPE) }
		const enabled = Object.values(features).some(Boolean)
		return { focalLength: this.focalLength, aperture: this.aperture, cameraAngle: this.config.cameraAngle, mirrored: this.#train.elements.MIRRORED.value, bestFocus, aberration: { ...aberration, enabled } }
	}

	// Handles TELESCOPE_INFO, SIMULATOR_ABERRATION_FOCUS, SIMULATOR_ABERRATION_SHAPE and SIMULATOR_THERMAL_FOCUS.
	handleNumber(vector: NewNumberVector) {
		const property = [this.#telescope, this.#focus, this.#shape, this.#thermal].find((candidate) => candidate.name === vector.name)
		if (property === undefined) return false
		if (applyNumberVectorValues(property, vector.elements)) this.bus.notify(property)
		return true
	}

	// Handles SIMULATOR_OPTICAL_TRAIN and SIMULATOR_ABERRATION_FEATURES.
	handleSwitch(vector: NewSwitchVector) {
		const property = vector.name === this.#train.name ? this.#train : vector.name === this.#features.name ? this.#features : undefined
		if (property === undefined) return false
		if (applyMultiSwitchValues(property, vector.elements)) this.bus.notify(property)
		return true
	}
}
