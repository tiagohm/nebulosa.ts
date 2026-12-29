import { DEG2RAD, PIOVERTWO } from '../../core/constants'
import type { Writable } from '../../core/types'
import type { Point } from '../../math/numerical/geometry'
import { clamp } from '../../math/numerical/math'
import type { Angle } from '../../math/units/angle'
import { type AxisPulse, type CalibrationMatrix, type GuideDirectionDEC, type GuideDirectionRA, NO_PULSE, oppositeDEC, oppositeRA } from './guider'
import { type GuideFrame, type GuideTrackerResult, trackingOf } from './tracker'
import { starTrackingOf } from './tracker.star'

// Frame-by-frame autoguider calibration. The GuidingCalibrator state machine issues RA and DEC pulses,
// tracks the resulting target displacement across frames, and solves the image-motion and inverse
// (image-to-axis) 2×2 calibration matrices used by the Guider. It handles RA forward travel, an optional
// clearing move back toward the origin that keeps pulsing until the measurement is close enough, crosses the
// origin, or hits `maxClearingSteps` (with longer pulses first when `fastClearing`, PHD2's fast recenter of its east
// leg), DEC backlash absorption, an optional DEC return toward the origin once both axes are solved (PHD2's south
// leg and nudges), and rejects frames that are noisy, edge-clipped, or show impossible jumps. With
// `assumeDecOrthogonalToRa`, the DEC axis is taken perpendicular to the measured RA axis while the measured DEC fit is kept for
// review. Every measured step is recorded with its leg, and the completed result carries a detached review of them (the
// steps excluded from the fits included) for display. Positions/distances are pixels; pulse durations are milliseconds;
// angles are radians.

// Phase of the calibration state machine.
export type GuidingCalibrationPhase =
	| 'idle'
	| 'precheck'
	| 'acquireLock'
	| 'raForwardPulse'
	| 'raForwardMeasure'
	| 'raForwardComplete'
	| 'raClearPulse'
	| 'raClearMeasure'
	| 'decForwardPulse'
	| 'decForwardMeasure'
	| 'decBacklashClearing'
	| 'decForwardComplete'
	| 'solving'
	| 'validating'
	| 'decReturnPulse'
	| 'decReturnMeasure'
	| 'completed'
	| 'failed'

// Reason a calibration run aborted.
export type GuidingCalibrationFailureCode =
	| 'invalid_config'
	| 'no_usable_star'
	| 'bad_frame'
	| 'star_lost'
	| 'star_near_edge'
	| 'impossible_jump'
	| 'insufficient_ra_movement'
	| 'insufficient_dec_movement'
	| 'too_many_ra_no_motion_steps'
	| 'too_many_dec_no_motion_steps'
	| 'ra_clearing_failed'
	| 'axis_rate_invalid'
	| 'axis_direction_inconsistent'
	| 'axes_too_parallel'
	| 'matrix_singular'

// A pulse pair issued for one calibration step; only the active axis is non-zero.
export interface CalibrationPulseCommand {
	// RA-axis pulse.
	readonly ra: AxisPulse
	// DEC-axis pulse.
	readonly dec: AxisPulse
}

// Calibration tuning. Positions/distances are pixels; pulses are milliseconds; angles are radians.
export interface GuidingCalibrationConfig {
	// RA calibration pulse duration at the celestial equator, in milliseconds; setDeclination lengthens it for the
	// declination the mount points at.
	readonly raPulse: number
	// DEC calibration pulse duration, in milliseconds.
	readonly decPulse: number
	// RA pulse direction used for the forward leg.
	readonly raDirection: GuideDirectionRA
	// DEC pulse direction used for the forward leg.
	readonly decDirection: GuideDirectionDEC
	// Maximum RA forward steps before aborting.
	readonly maxRaSteps: number
	// Maximum DEC forward steps before aborting.
	readonly maxDecSteps: number
	// Allowed consecutive RA steps without measurable motion.
	readonly maxRaNoMotionSteps: number
	// Allowed consecutive DEC steps without measurable motion, both while absorbing backlash
	// and after DEC motion has started.
	readonly maxDecNoMotionSteps: number
	// Minimum per-step displacement to count as motion, in pixels.
	readonly minMovePerStepPx: number
	// Required net RA travel before solving, in pixels.
	readonly minNetRaTravelPx: number
	// Required net DEC travel before solving, in pixels.
	readonly minNetDecTravelPx: number
	// Maximum allowed per-frame measurement jump, in pixels. A larger displacement counts toward
	// `maxBadFrames` so a single seeing spike does not abort the run; exceeding that budget fails
	// as `impossible_jump`. Defaults to the guider jump limit so a sidereal-scale calibration pulse
	// is not rejected as a meteor.
	readonly maxFrameJumpPx: number
	// Allowed consecutive bad frames before aborting.
	readonly maxBadFrames: number
	// Frames to skip after a pulse to let the mount settle.
	readonly settleFramesAfterMove: number
	// Whether to perform the RA clearing move back toward the origin.
	readonly clearingMoveEnabled: boolean
	// Planned reverse steps as a fraction of the RA forward steps, used for diagnostics. Aborting
	// a clearing leg uses `maxClearingSteps`, not this estimate, so RA-reversal backlash still has
	// budget to finish returning to the origin.
	readonly clearingMoveFraction: number
	// Maximum RA reverse pulses while returning toward the origin. This is the abort limit; clearing
	// continues until the measurement is close enough, the reverse step crosses the origin, or this cap is hit.
	readonly maxClearingSteps: number
	// Maximum residual offset from origin to consider clearing complete, in pixels.
	readonly maxClearingOffsetPx: number
	// Whether the clearing move starts with longer pulses, as PHD2's fast recenter of its east leg: the RA pulse time of
	// the forward leg is sent back in pulses that each move the target by up to 0.8 of the smaller of
	// `maxClearingMovePx` and `maxFrameJumpPx` at the solved RA rate, at least `raPulse` and at most `maxClearingPulse`
	// long, before the closed loop resumes with `raPulse` steps.
	readonly fastClearing: boolean
	// Largest target motion of one fast clearing pulse before the margin, in pixels (PHD2's maximum move, the search
	// half-side); > 0.
	readonly maxClearingMovePx: number
	// Longest fast clearing pulse, in milliseconds (PHD2 uses the RA maximum pulse of the guider); > 0.
	readonly maxClearingPulse: number
	// Whether, once both axes are solved and validated, the target is brought back toward the calibration origin along
	// DEC, as PHD2's south leg: the DEC pulse time that moved it (the backlash excluded) is sent back opposite
	// `decDirection`, in pulses sized like the fast clearing ones (at least `decPulse`, at most `maxDecReturnPulse`) when
	// `fastClearing`, else in `decPulse` steps, then up to `maxDecNudges` shorter nudges toward the origin. The return
	// never fails a calibration whose solution is valid, but a lost or edge-clipped target still fails it.
	readonly decReturnEnabled: boolean
	// Longest fast DEC return pulse, in milliseconds (PHD2 uses the DEC maximum pulse of the guider); > 0.
	readonly maxDecReturnPulse: number
	// Most nudges after the DEC return pulses (PHD2's MAX_NUDGES, 3); >= 0. A nudge is sent only while the target is
	// farther than `decNudgeTolerancePx` from the origin, closer than where the return started, and off the origin
	// mostly along DEC (within 40° of the reverse of the DEC axis); it moves the target by the DEC part of that offset, at
	// most `maxClearingMovePx`, in a pulse of at most `decPulse`.
	readonly maxDecNudges: number
	// Distance from the origin below which no nudge is sent, in pixels (PHD2's NUDGE_TOLERANCE, 2); >= 0.
	readonly decNudgeTolerancePx: number
	// Minimum RA/DEC axis separation angle to accept the solve, in radians.
	readonly minAxisSeparation: Angle
	// Minimum acceptable normalized image-motion matrix determinant, dimensionless.
	readonly minDeterminant: number
	// Edge exclusion margin, in pixels.
	readonly edgeMarginPx: number
	// Minimum acceptable frame quality in [0, 1]. The tracker defines the candidate set and
	// denominator used for this score, including any search-region semantics.
	readonly minFrameQuality: number
	// Minimum accepted axis rate, in pixels per millisecond.
	readonly minRatePxPerMs: number
	// Maximum accepted axis rate, in pixels per millisecond.
	readonly maxRatePxPerMs: number
	// Whether the solved DEC axis is the measured RA axis turned by 90° toward the measured DEC motion, with the DEC rate
	// projected on it, instead of the measured DEC axis (PHD2's "Assume Dec orthogonal to RA"). The DEC leg is measured and
	// validated as without it, and the measured DEC axis stays in the review.
	readonly assumeDecOrthogonalToRa: boolean
}

// Leg of the calibration a sample was measured in: the RA forward pulses, the RA clearing back toward the origin, the
// DEC forward pulses (the backlash absorption included) or the DEC return toward the origin.
export type GuidingCalibrationLeg = 'raForward' | 'raClearing' | 'decForward' | 'decReturn'

// Why a forward step was measured but left out of its axis fit: the target did not move by `minMovePerStepPx`, while
// absorbing the DEC backlash before any DEC motion (`backlash`) or otherwise (`noMotion`).
export type GuidingCalibrationSampleExclusion = 'noMotion' | 'backlash'

// One recorded calibration measurement for a single pulse step.
export interface GuidingCalibrationSample {
	// Leg the step belongs to.
	readonly leg: GuidingCalibrationLeg
	// Why the step was left out of its axis fit; absent for a step the fit used, and always absent on the clearing and
	// return legs, which no fit uses.
	readonly excluded?: GuidingCalibrationSampleExclusion
	// 1-based step index within its leg.
	readonly step: number
	// Pulse duration applied for this step, in milliseconds.
	readonly pulse: number
	// Pulse direction applied for this step.
	readonly pulseDirection: GuideDirectionRA | GuideDirectionDEC
	// Measured target X, in pixels.
	readonly x: number
	// Measured target Y, in pixels.
	readonly y: number
	// Displacement from the previous sample along X, in pixels.
	readonly deltaX: number
	// Displacement from the previous sample along Y, in pixels.
	readonly deltaY: number
	// Net X offset from the leg origin, in pixels.
	readonly netX: number
	// Net Y offset from the leg origin, in pixels.
	readonly netY: number
	// Magnitude of this step's displacement, in pixels.
	readonly stepDistance: number
	// Magnitude of the net offset from origin, in pixels.
	readonly netDistance: number
	// Displacement projected onto the expected axis direction, in pixels.
	readonly projectedDistance: number
	// Net offset projected onto the axis-orthogonal seed direction, in pixels.
	readonly orthogonalDistance: number
	// Frame identifier, if available.
	readonly frameId?: number
	// Frame timestamp, in milliseconds, if available.
	readonly timestamp?: number
}

// Solved axis geometry: unit direction, rate, travel, and residual diagnostics.
export interface GuidingCalibrationAxisSolution {
	// Unit axis direction X component (image space).
	readonly unitX: number
	// Unit axis direction Y component (image space).
	readonly unitY: number
	// Axis motion rate, in pixels per millisecond.
	readonly ratePxPerMs: number
	// Total projected travel, in pixels.
	readonly totalTravelPx: number
	// Total pulse time accumulated, in milliseconds.
	readonly totalPulse: number
	// Axis angle in image space, in radians.
	readonly angle: Angle
	// RMS of the orthogonal residuals, in pixels.
	readonly rmsOrthogonalResidualPx: number
	// Count of steps that projected opposite to the axis direction.
	readonly negativeProjectionCount: number
}

// An axis solution tagged with its commanded direction.
export interface GuidingCalibrationAxisSolutionForDirection<D> extends GuidingCalibrationAxisSolution {
	// Commanded direction this solution corresponds to.
	readonly direction: D
}

// Structured calibration failure with the phase and frame where it occurred.
export interface GuidingCalibrationFailure {
	// Machine-readable failure code.
	readonly code: GuidingCalibrationFailureCode
	// Phase active when the failure occurred.
	readonly phase: GuidingCalibrationPhase
	// Human-readable explanation.
	readonly message: string
	// Frame identifier where the failure occurred, if available.
	readonly frameId?: number
}

// Completed calibration: both axis solutions and the derived calibration matrices.
export interface GuidingCalibrationResult {
	// Solved RA axis with its direction.
	readonly ra: GuidingCalibrationAxisSolutionForDirection<GuideDirectionRA>
	// Solved DEC axis with its direction.
	readonly dec: GuidingCalibrationAxisSolutionForDirection<GuideDirectionDEC>
	// Forward (axis-to-image) motion matrix.
	readonly imageMotion: CalibrationMatrix
	// Inverse (image-to-axis) matrix used by the guider.
	readonly imageToAxis: CalibrationMatrix
	// Determinant of the image-motion matrix.
	readonly determinant: number
	// Estimated DEC backlash, in milliseconds.
	readonly backlash: number
	// RA leg origin X, in pixels.
	readonly startX: number
	// RA leg origin Y, in pixels.
	readonly startY: number
	// DEC leg origin X, in pixels.
	readonly decStartX: number
	// DEC leg origin Y, in pixels.
	readonly decStartY: number
	// Number of clearing steps performed.
	readonly clearingSteps: number
	// Number of DEC return pulses performed, nudges included; 0 without a DEC return.
	readonly decReturnSteps: number
	// Non-fatal warnings raised during the solve and the DEC return.
	readonly warnings: readonly string[]
	// Whether `dec` was assumed perpendicular to `ra` (see `assumeDecOrthogonalToRa`).
	readonly orthogonalAssumed: boolean
	// Measurements behind the solution, for review; a transformation of the solution (a flip) leaves it as measured.
	readonly review: GuidingCalibrationReview
}

// Measurements of a completed calibration, detached from the calibrator: fresh arrays never written again. Sample
// positions are guide-image pixels as measured, the RA forward, clearing and DEC return legs against the RA origin
// (`startX`, `startY`), the DEC forward leg against the DEC origin.
export interface GuidingCalibrationReview {
	// RA forward steps the RA fit used, in order.
	readonly raSamples: readonly GuidingCalibrationSample[]
	// RA clearing steps, in order.
	readonly clearingSamples: readonly GuidingCalibrationSample[]
	// DEC forward steps the DEC fit used, in order.
	readonly decSamples: readonly GuidingCalibrationSample[]
	// DEC return steps, nudges included, in order.
	readonly decReturnSamples: readonly GuidingCalibrationSample[]
	// Forward steps measured but left out of the fits, in order, each with its `excluded` reason.
	readonly excludedSamples: readonly GuidingCalibrationSample[]
	// Ordered phase transitions of the run.
	readonly phaseHistory: readonly GuidingCalibrationPhase[]
	// DEC axis as fitted from `decSamples`, before the orthogonal assumption; the same geometry as the result's `dec`
	// without it.
	readonly measuredDec: GuidingCalibrationAxisSolution
	// How far the measured RA and DEC axes are from perpendicular, |π/2 − separation|, in radians within [0, π/2].
	readonly orthogonalityError: Angle
}

// Applies a 180-degree image flip and an optional DEC output reversal to a solved calibration.
// `minDeterminant` is the minimum normalized determinant, independent of pixel rate.
export function flipGuidingCalibration(calibration: GuidingCalibrationResult, reverseDecOutput: boolean = false, minDeterminant: number = DEFAULT_GUIDING_CALIBRATOR_CONFIG.minDeterminant): GuidingCalibrationResult {
	const raImageScale = -1
	const decImageScale = reverseDecOutput ? 1 : -1
	const [m00, m01, m10, m11] = calibration.imageMotion
	const flippedM00 = m00 * raImageScale
	const flippedM01 = m01 * decImageScale
	const flippedM10 = m10 * raImageScale
	const flippedM11 = m11 * decImageScale
	const determinant = flippedM00 * flippedM11 - flippedM01 * flippedM10
	const columnNormProduct = Math.hypot(flippedM00, flippedM10) * Math.hypot(flippedM01, flippedM11)
	const normalizedDeterminant = Math.abs(determinant) / columnNormProduct

	if (!Number.isFinite(determinant) || !Number.isFinite(normalizedDeterminant) || normalizedDeterminant < minDeterminant) {
		throw new Error(`invalid flipped calibration matrix: determinant=${determinant}`)
	}

	return {
		...calibration,
		ra: flipedCalibrationAxisSolution(calibration.ra, raImageScale, calibration.ra.direction),
		dec: flipedCalibrationAxisSolution(calibration.dec, decImageScale, reverseDecOutput ? oppositeDEC(calibration.dec.direction) : calibration.dec.direction),
		imageMotion: [flippedM00, flippedM01, flippedM10, flippedM11],
		imageToAxis: [flippedM11 / determinant, -flippedM01 / determinant, -flippedM10 / determinant, flippedM00 / determinant],
		determinant,
		warnings: calibration.warnings.slice(),
	}
}

// Per-step diagnostics snapshot for monitoring and tests. Distances are pixels; backlash is milliseconds.
export interface GuidingCalibrationDiagnostics {
	// Current phase.
	readonly phase: GuidingCalibrationPhase
	// Frame identifier, if available.
	readonly frameId?: number
	// Deprecated stellar alias; generic calibration leaves it at zero.
	readonly totalStars: number
	// Deprecated stellar alias; generic calibration leaves it at zero.
	readonly acceptedStars: number
	// Generic candidate count reported by the tracker.
	readonly candidateCount: number
	// Generic accepted count reported by the tracker.
	readonly acceptedCount: number
	// Accepted/total ratio in [0, 1].
	readonly qualityScore: number
	// Count of rejected candidates by reason.
	readonly rejectedReasons: Readonly<Record<string, number>>
	// Calibration origin X, in pixels.
	readonly startX?: number
	// Calibration origin Y, in pixels.
	readonly startY?: number
	// Current tracked X, in pixels.
	readonly currentX?: number
	// Current tracked Y, in pixels.
	readonly currentY?: number
	// DEC leg origin X, in pixels.
	readonly decStartX?: number
	// DEC leg origin Y, in pixels.
	readonly decStartY?: number
	// RA forward steps taken.
	readonly raSteps: number
	// DEC forward steps taken.
	readonly decSteps: number
	// Clearing steps taken.
	readonly clearingSteps: number
	// DEC return pulses taken, nudges included.
	readonly decReturnSteps: number
	// Net RA travel, in pixels.
	readonly raNetDistancePx: number
	// Net DEC travel, in pixels.
	readonly decNetDistancePx: number
	// Distance from origin during/after clearing and the DEC return, in pixels.
	readonly clearingDistancePx: number
	// Consecutive bad frames.
	readonly badFrames: number
	// Estimated DEC backlash, in milliseconds.
	readonly backlash: number
	// Whether DEC motion has been detected past the backlash.
	readonly decMotionDetected: boolean
	// Pulse queued for the caller to execute, if any.
	readonly pendingPulse?: CalibrationPulseCommand
	// Accumulated non-fatal warnings.
	readonly warnings: readonly string[]
	// Free-form per-step notes.
	readonly notes: readonly string[]
	// Generic tracking result used by this calibration step.
	readonly tracking?: GuideTrackerResult
	// Ordered phase transition history.
	readonly phaseHistory: readonly GuidingCalibrationPhase[]
	// Recorded RA forward samples.
	readonly raSamples: readonly GuidingCalibrationSample[]
	// Recorded DEC samples.
	readonly decSamples: readonly GuidingCalibrationSample[]
	// Recorded clearing samples.
	readonly clearingSamples: readonly GuidingCalibrationSample[]
	// Recorded DEC return samples, against the calibration origin.
	readonly decReturnSamples: readonly GuidingCalibrationSample[]
	// Recorded forward steps left out of the fits.
	readonly excludedSamples: readonly GuidingCalibrationSample[]
}

// Outcome of one processFrame call: phase, optional pulse to execute, terminal result, and diagnostics.
export interface CalibrationStepResult {
	// Phase after processing the frame.
	readonly phase: GuidingCalibrationPhase
	// Pulse the caller should execute before the next frame, if any.
	readonly pulse?: CalibrationPulseCommand
	// Final calibration result once completed.
	readonly completed?: GuidingCalibrationResult
	// Failure detail once failed.
	readonly failure?: GuidingCalibrationFailure
	// Diagnostics for this step.
	readonly diagnostics: GuidingCalibrationDiagnostics
	// Generic tracking result consumed by calibration and reused by the client overlay.
	readonly tracking: GuideTrackerResult
}

// Internal mutable state of the calibration state machine.
interface GuidingCalibratorState {
	phase: GuidingCalibrationPhase
	startX: number
	startY: number
	lastX: number
	lastY: number
	currentX: number
	currentY: number
	decStartX: number
	decStartY: number
	raSteps: number
	decSteps: number
	raNoMotionSteps: number
	decNoMotionSteps: number
	clearingSteps: number
	plannedClearingSteps: number
	// RA pulse time still to send back with fast clearing pulses, in milliseconds, and the length of one.
	clearingRemainingMs: number
	clearingPulseMs: number
	// DEC return pulses and nudges taken, the DEC pulse time still to send back in return pulses and the length of one,
	// in milliseconds, and the distance from the origin where the return started, in pixels.
	decReturnSteps: number
	decReturnNudges: number
	decReturnRemainingMs: number
	decReturnPulseMs: number
	decReturnStartDistance: number
	settleFramesRemaining: number
	pendingPulseAxis?: 'ra' | 'dec'
	pendingPulseDirection?: GuideDirectionRA | GuideDirectionDEC
	pendingPulseMs: number
	raSamples: GuidingCalibrationSample[]
	decSamples: GuidingCalibrationSample[]
	clearingSamples: GuidingCalibrationSample[]
	decReturnSamples: GuidingCalibrationSample[]
	excludedSamples: GuidingCalibrationSample[]
	raSolution?: GuidingCalibrationAxisSolution
	decSolution?: GuidingCalibrationAxisSolution
	// Validated solution waiting for the DEC return to end before it becomes the result.
	solved?: SolvedGuidingCalibration
	result?: GuidingCalibrationResult
	failure?: GuidingCalibrationFailure
	badFrames: number
	decMotionDetected: boolean
	decBacklashMs: number
	warnings: string[]
	phaseHistory: GuidingCalibrationPhase[]
	lastDiagnostics: GuidingCalibrationDiagnostics
}

// A validated solution before its review is attached, once the DEC return ends.
type SolvedGuidingCalibration = Omit<GuidingCalibrationResult, 'review'>

// A configuration-validation problem: which key failed and why.
interface GuidingCalibrationConfigIssue {
	readonly key: string
	readonly reason: string
}

// Default calibration tuning: ~650 ms pulses, west/north legs, RA clearing enabled with PHD2's fast recenter (a 32 px
// maximum move, half the guider client's default search square, and the guider's 2000 ms RA maximum pulse), a DEC
// return as PHD2's (pulses of at most the guider's 2500 ms DEC maximum, 3 nudges, 2 px tolerance), 12 px jump limit
// matching the guider, 12° minimum axis separation.
export const DEFAULT_GUIDING_CALIBRATOR_CONFIG: Readonly<GuidingCalibrationConfig> = {
	raPulse: 650,
	decPulse: 650,
	raDirection: 'WEST',
	decDirection: 'NORTH',
	maxRaSteps: 20,
	maxDecSteps: 20,
	maxRaNoMotionSteps: 4,
	maxDecNoMotionSteps: 8,
	minMovePerStepPx: 0.15,
	minNetRaTravelPx: 12,
	minNetDecTravelPx: 10,
	maxFrameJumpPx: 12,
	maxBadFrames: 3,
	settleFramesAfterMove: 0,
	clearingMoveEnabled: true,
	clearingMoveFraction: 1,
	maxClearingSteps: 20,
	maxClearingOffsetPx: 4,
	fastClearing: true,
	maxClearingMovePx: 32,
	maxClearingPulse: 2000,
	decReturnEnabled: true,
	maxDecReturnPulse: 2500,
	maxDecNudges: 3,
	decNudgeTolerancePx: 2,
	minAxisSeparation: 12 * DEG2RAD,
	minDeterminant: 1e-6,
	edgeMarginPx: 12,
	minFrameQuality: 0.2,
	minRatePxPerMs: 1e-4,
	maxRatePxPerMs: 2,
	assumeDecOrthogonalToRa: false,
}

// Largest |declination| the RA calibration pulse is lengthened for, in radians: beyond it 1/cos(declination) grows too
// fast for a pulse to stay a small step, so the pulse of 60° is kept.
export const MAX_CALIBRATION_PULSE_DECLINATION: Angle = 60 * DEG2RAD

// Returns the RA calibration pulse, in milliseconds, for a mount pointing at declination (radians, absent when unknown):
// pulse, the step at the celestial equator, divided by the cosine of the declination, so the star travels about as far
// on the sky per step as it would at the equator; |declination| is limited to MAX_CALIBRATION_PULSE_DECLINATION, and an
// unknown declination keeps pulse. Rounded to whole milliseconds.
export function calibrationRaPulse(pulse: number, declination?: Angle) {
	if (declination === undefined) return pulse
	return Math.round(pulse / Math.cos(Math.min(Math.abs(declination), MAX_CALIBRATION_PULSE_DECLINATION)))
}

// Pristine diagnostics snapshot for the idle state.
const EMPTY_DIAGNOSTICS: Readonly<GuidingCalibrationDiagnostics> = {
	phase: 'idle',
	totalStars: 0,
	acceptedStars: 0,
	candidateCount: 0,
	acceptedCount: 0,
	qualityScore: 0,
	rejectedReasons: {},
	raSteps: 0,
	decSteps: 0,
	clearingSteps: 0,
	decReturnSteps: 0,
	raNetDistancePx: 0,
	decNetDistancePx: 0,
	clearingDistancePx: 0,
	badFrames: 0,
	backlash: 0,
	decMotionDetected: false,
	warnings: [],
	notes: [],
	phaseHistory: ['idle'],
	raSamples: [],
	decSamples: [],
	clearingSamples: [],
	decReturnSamples: [],
	excludedSamples: [],
}

// Pristine internal state cloned on construction and reset.
const EMPTY_GUIDING_CALIBRATOR_STATE: Readonly<GuidingCalibratorState> = {
	phase: 'idle',
	startX: 0,
	startY: 0,
	lastX: 0,
	lastY: 0,
	currentX: 0,
	currentY: 0,
	decStartX: 0,
	decStartY: 0,
	raSteps: 0,
	decSteps: 0,
	raNoMotionSteps: 0,
	decNoMotionSteps: 0,
	clearingSteps: 0,
	plannedClearingSteps: 0,
	clearingRemainingMs: 0,
	clearingPulseMs: 0,
	decReturnSteps: 0,
	decReturnNudges: 0,
	decReturnRemainingMs: 0,
	decReturnPulseMs: 0,
	decReturnStartDistance: 0,
	settleFramesRemaining: 0,
	pendingPulseAxis: undefined,
	pendingPulseDirection: undefined,
	pendingPulseMs: 0,
	raSamples: [],
	decSamples: [],
	clearingSamples: [],
	decReturnSamples: [],
	excludedSamples: [],
	// Explicit undefined so reset()'s Object.assign clears these optional fields. Without the keys present,
	// a stale solution or a stale completed/failure result would survive reset and be surfaced by
	// #makeStepResult on every step of the next calibration run.
	raSolution: undefined,
	decSolution: undefined,
	solved: undefined,
	result: undefined,
	failure: undefined,
	badFrames: 0,
	decMotionDetected: false,
	decBacklashMs: 0,
	warnings: [],
	phaseHistory: ['idle'],
	lastDiagnostics: EMPTY_DIAGNOSTICS,
}

// GuidingCalibrator drives a frame-by-frame RA/DEC calibration sequence.
export class GuidingCalibrator {
	readonly config: GuidingCalibrationConfig
	// RA pulse of the forward and clearing steps, in milliseconds: config.raPulse adjusted by setDeclination.
	#raPulse: number
	readonly state: GuidingCalibratorState

	constructor(config?: Partial<GuidingCalibrationConfig>) {
		this.config = { ...DEFAULT_GUIDING_CALIBRATOR_CONFIG, ...config }
		this.#raPulse = this.config.raPulse

		const issues = validateGuidingCalibratorConfig(this.config)

		if (issues.length > 0) {
			const message = issues.map((issue) => `${issue.key}:${issue.reason}`).join(', ')
			throw new Error(`invalid guiding calibrator config: ${message}`)
		}

		this.state = structuredClone(EMPTY_GUIDING_CALIBRATOR_STATE)
	}

	// Processes one post-pulse frame and advances the calibration state machine.
	processFrame(frame: GuideFrame) {
		if (this.state.phase === 'idle') {
			this.reset()
			this.#transitionTo('precheck')
			const acquired = this.#acquireInitialMeasurement(frame)
			if (acquired.failure !== undefined) return acquired
			return this.#queuePulse('raForwardPulse', 'ra', this.config.raDirection, this.#raPulse, frame, ['calibration_started'])
		}

		if (this.state.phase === 'completed' || this.state.phase === 'failed') {
			return this.#makeStepResult(undefined, frame, ['terminal_state'])
		}

		if (this.state.pendingPulseAxis === undefined) {
			return this.#fail('bad_frame', 'no pending calibration pulse to measure', frame, ['missing_pending_pulse'])
		}

		if (this.state.settleFramesRemaining > 0) {
			this.state.settleFramesRemaining--
			return this.#makeStepResult(undefined, frame, ['settling'])
		}

		const tracked = this.#trackMeasurement(frame)
		if (tracked.failure !== undefined) return tracked.failure

		const { point, tracking } = tracked

		switch (this.state.phase) {
			case 'raForwardPulse':
				return this.#handleRaForwardMeasurement(frame, point, tracking)
			case 'raClearPulse':
				return this.#handleRaClearMeasurement(frame, point, tracking)
			case 'decForwardPulse':
			case 'decBacklashClearing':
				return this.#handleDecMeasurement(frame, point, tracking)
			case 'decReturnPulse':
				return this.#handleDecReturnMeasurement(frame, point, tracking)
			default:
				return this.#fail('bad_frame', `unexpected calibration phase ${this.state.phase}`, frame, ['invalid_phase'], tracking)
		}
	}

	// Enables or disables the fast clearing pulses of the next clearing move; a clearing move in progress keeps its plan.
	setFastClearing(enabled: boolean) {
		;(this.config as Writable<GuidingCalibrationConfig>).fastClearing = enabled
	}

	// Declares the declination the mount points at (radians, apparent of date; absent when unknown or when the RA guide
	// rate of the mount already follows the declination), which the RA pulse of the next calibrations is lengthened for
	// (calibrationRaPulse). The pulse of a calibration in progress changes from its next step.
	setDeclination(declination?: Angle) {
		this.#raPulse = calibrationRaPulse(this.config.raPulse, declination)
	}

	// RA pulse of the forward and clearing steps, in milliseconds, as setDeclination last adjusted it.
	get raPulse() {
		return this.#raPulse
	}

	// Resets runtime state while preserving immutable configuration.
	reset() {
		Object.assign(this.state, structuredClone(EMPTY_GUIDING_CALIBRATOR_STATE))
	}

	// Returns a public snapshot of the mutable calibration state.
	get currentState() {
		return {
			phase: this.state.phase,
			startX: this.state.startX,
			startY: this.state.startY,
			currentX: this.state.currentX,
			currentY: this.state.currentY,
			decStartX: this.state.decStartX,
			decStartY: this.state.decStartY,
			raSteps: this.state.raSteps,
			decSteps: this.state.decSteps,
			raNoMotionSteps: this.state.raNoMotionSteps,
			decNoMotionSteps: this.state.decNoMotionSteps,
			clearingSteps: this.state.clearingSteps,
			plannedClearingSteps: this.state.plannedClearingSteps,
			decReturnSteps: this.state.decReturnSteps,
			decMotionDetected: this.state.decMotionDetected,
			backlash: this.state.decBacklashMs,
		}
	}

	// Returns diagnostics from the most recent calibration step.
	lastDiagnostics() {
		return this.state.lastDiagnostics
	}

	// Validates the initial generic measurement and locks the calibration origin.
	#acquireInitialMeasurement(frame: GuideFrame) {
		this.#transitionTo('acquireLock')

		const tracking = trackingOf(frame)
		const measurement = tracking.measurement

		if (measurement === undefined || tracking.qualityScore < this.config.minFrameQuality) {
			return this.#fail('no_usable_star', 'no usable tracking measurement available for calibration start', frame, ['precheck_failed'], tracking)
		}

		if (isNearEdge(measurement, frame.width, frame.height, this.config.edgeMarginPx)) {
			return this.#fail('star_near_edge', 'tracking measurement is too close to the image edge for calibration', frame, ['start_edge'], tracking)
		}

		this.state.startX = measurement.x
		this.state.startY = measurement.y
		this.state.lastX = measurement.x
		this.state.lastY = measurement.y
		this.state.currentX = measurement.x
		this.state.currentY = measurement.y
		this.state.decStartX = measurement.x
		this.state.decStartY = measurement.y

		this.#updateDiagnostics(frame, tracking, ['lock_acquired'])

		return this.#makeStepResult(undefined, frame, ['lock_acquired'], tracking)
	}

	// Tracks the current generic measurement and rejects invalid frames.
	#trackMeasurement(frame: GuideFrame) {
		const tracking = trackingOf(frame)
		const measurement = tracking.measurement

		if (measurement === undefined || tracking.qualityScore < this.config.minFrameQuality) {
			this.state.badFrames++

			if (this.state.badFrames > this.config.maxBadFrames) {
				return { failure: this.#fail('bad_frame', 'too many unusable frames during calibration', frame, ['bad_frame_limit'], tracking) } as const
			}

			return { failure: this.#makeStepResult(undefined, frame, ['bad_frame'], tracking) } as const
		}

		if (isNearEdge(measurement, frame.width, frame.height, this.config.edgeMarginPx)) {
			return { failure: this.#fail('star_near_edge', 'tracking measurement moved too close to the image edge during calibration', frame, ['edge_abort'], tracking) } as const
		}

		const jumpX = measurement.x - this.state.lastX
		const jumpY = measurement.y - this.state.lastY
		const jumpDistance = Math.hypot(jumpX, jumpY)

		if (jumpDistance > this.config.maxFrameJumpPx) {
			return { failure: this.#rejectJump(frame, tracking) } as const
		}

		this.state.badFrames = 0

		return { point: { x: measurement.x, y: measurement.y }, tracking } as const
	}

	// Records one RA-forward sample and either continues pulsing or advances to clearing.
	#handleRaForwardMeasurement(frame: GuideFrame, point: Point, filtered: GuideTrackerResult) {
		this.#transitionTo('raForwardMeasure')
		const sample = this.#recordSample('raForward', this.state.raSteps + 1, this.#raPulse, this.config.raDirection, point, this.state.startX, this.state.startY, frame)
		this.state.raSteps++
		this.#finishMeasurement(point)

		if (sample.stepDistance < this.config.minMovePerStepPx) {
			this.state.raNoMotionSteps++
			this.state.excludedSamples.push({ ...sample, excluded: 'noMotion' })

			if (this.state.raNoMotionSteps > this.config.maxRaNoMotionSteps) {
				return this.#fail('too_many_ra_no_motion_steps', 'RA calibration pulses did not produce measurable motion', frame, ['ra_no_motion'], filtered)
			}

			this.#updateDiagnostics(frame, filtered, ['ra_no_motion'])

			if (this.state.raSteps >= this.config.maxRaSteps) {
				return this.#fail('insufficient_ra_movement', 'RA calibration did not reach the required net travel before the step limit', frame, ['ra_travel_short'], filtered)
			}

			return this.#queuePulse('raForwardPulse', 'ra', this.config.raDirection, this.#raPulse, frame, ['ra_continue'], filtered)
		}

		this.state.raNoMotionSteps = 0
		this.state.raSamples.push(sample)
		this.#updateDiagnostics(frame, filtered, ['ra_measured'])

		if (sample.netDistance >= this.config.minNetRaTravelPx) {
			this.state.raSolution = solveAxisFromSamples(this.state.raSamples)

			if (!isAxisRateValid(this.state.raSolution, this.config.minRatePxPerMs, this.config.maxRatePxPerMs)) {
				return this.#fail('axis_rate_invalid', 'RA calibration rate is outside the accepted range', frame, ['ra_rate_invalid'], filtered)
			}

			if (this.state.raSolution.negativeProjectionCount > Math.max(1, Math.floor(this.state.raSamples.length / 3))) {
				return this.#fail('axis_direction_inconsistent', 'RA calibration samples contain too many reverse projections', frame, ['ra_projection_inconsistent'], filtered)
			}

			this.#transitionTo('raForwardComplete')

			if (!this.config.clearingMoveEnabled) {
				this.#startDecPhase(point)
				return this.#queuePulse('decForwardPulse', 'dec', this.config.decDirection, this.config.decPulse, frame, ['dec_started'], filtered)
			}

			if (this.config.fastClearing) {
				// As PHD2's east leg: the whole forward pulse time goes back, in pulses as long as the motion limits allow.
				this.state.clearingRemainingMs = this.state.raSteps * this.#raPulse
				this.state.clearingPulseMs = fastClearingPulse(this.state.raSolution.ratePxPerMs, this.#raPulse, this.config.maxClearingPulse, this.config)
				this.state.plannedClearingSteps = Math.trunc(clamp(Math.ceil(this.state.clearingRemainingMs / this.state.clearingPulseMs), 1, this.config.maxClearingSteps))
			} else {
				this.state.plannedClearingSteps = Math.trunc(clamp(Math.round(this.state.raSamples.length * this.config.clearingMoveFraction), 1, this.config.maxClearingSteps))
			}

			return this.#queuePulse('raClearPulse', 'ra', oppositeRA(this.config.raDirection), this.#nextClearingPulse(), frame, ['ra_clearing_started'], filtered)
		}

		if (this.state.raSteps >= this.config.maxRaSteps) {
			return this.#fail('insufficient_ra_movement', 'RA calibration did not reach the required net travel before the step limit', frame, ['ra_travel_short'], filtered)
		}

		return this.#queuePulse('raForwardPulse', 'ra', this.config.raDirection, this.#raPulse, frame, ['ra_continue'], filtered)
	}

	// Records one RA clearing sample and either continues reversing or starts DEC.
	#handleRaClearMeasurement(frame: GuideFrame, point: Point, filtered: GuideTrackerResult) {
		this.#transitionTo('raClearMeasure')

		const previousNetX = this.state.lastX - this.state.startX
		const previousNetY = this.state.lastY - this.state.startY
		const sample = this.#recordSample('raClearing', this.state.clearingSteps + 1, this.state.pendingPulseMs, oppositeRA(this.config.raDirection), point, this.state.startX, this.state.startY, frame)

		this.state.clearingSteps++
		this.state.clearingSamples.push(sample)
		this.#finishMeasurement(point)
		this.#updateDiagnostics(frame, filtered, ['ra_clearing_measured'])

		// A reverse step that passed through the origin would recede if we kept pulsing the same way,
		// so treat that closest approach as a successful return even when the overshoot exceeds the
		// residual offset. Backlash zeros are excluded: they do not move the target.
		if (sample.netDistance <= this.config.maxClearingOffsetPx || crossedCalibrationOrigin(previousNetX, previousNetY, sample.netX, sample.netY, sample.stepDistance, this.config.minMovePerStepPx)) {
			this.#startDecPhase(point)
			return this.#queuePulse('decForwardPulse', 'dec', this.config.decDirection, this.config.decPulse, frame, ['dec_started'], filtered)
		}

		if (this.state.clearingSteps >= this.config.maxClearingSteps) {
			return this.#fail('ra_clearing_failed', 'RA clearing pulses did not return the target close enough to the calibration origin', frame, ['ra_clearing_failed'], filtered)
		}

		return this.#queuePulse('raClearPulse', 'ra', oppositeRA(this.config.raDirection), this.#nextClearingPulse(), frame, ['ra_clearing_continue'], filtered)
	}

	// Returns the duration of the next clearing pulse, in milliseconds: a fast pulse while forward pulse time is left to
	// send back (the last one only the remainder), then the calibration RA pulse.
	#nextClearingPulse() {
		if (this.state.clearingRemainingMs <= 0) return this.#raPulse
		const duration = Math.min(this.state.clearingPulseMs, this.state.clearingRemainingMs)
		this.state.clearingRemainingMs -= duration
		return duration
	}

	// Records one DEC sample, applies backlash tolerance, and either continues or solves calibration.
	#handleDecMeasurement(frame: GuideFrame, point: Point, filtered: GuideTrackerResult) {
		const sample = this.#recordDecSample(this.state.decSteps + 1, point, frame)
		this.state.decSteps++
		this.#finishMeasurement(point)

		if (sample.projectedDistance < this.config.minMovePerStepPx) {
			this.state.decNoMotionSteps++
			this.state.excludedSamples.push({ ...sample, excluded: this.state.decMotionDetected ? 'noMotion' : 'backlash' })

			if (!this.state.decMotionDetected) {
				this.state.decBacklashMs = this.state.decSteps * this.config.decPulse
				this.#transitionTo('decBacklashClearing')
				this.#updateDiagnostics(frame, filtered, ['dec_backlash'])
			} else {
				this.#updateDiagnostics(frame, filtered, ['dec_no_motion'])
			}

			if (this.state.decNoMotionSteps > this.config.maxDecNoMotionSteps) {
				const message = this.state.decMotionDetected ? 'DEC calibration stalled after measurable motion was detected' : 'DEC calibration never showed measurable motion before backlash tolerance was exhausted'
				return this.#fail('too_many_dec_no_motion_steps', message, frame, ['dec_no_motion'], filtered)
			}

			if (this.state.decSteps >= this.config.maxDecSteps) {
				const message = this.state.decMotionDetected ? 'DEC calibration did not reach the required net travel before the step limit' : 'DEC calibration did not begin moving before the step limit'
				return this.#fail('insufficient_dec_movement', message, frame, ['dec_travel_short'], filtered)
			}

			const phase = this.state.decMotionDetected ? 'decForwardPulse' : 'decBacklashClearing'
			const notes = this.state.decMotionDetected ? (['dec_continue'] as const) : (['dec_backlash_continue'] as const)
			return this.#queuePulse(phase, 'dec', this.config.decDirection, this.config.decPulse, frame, notes, filtered)
		}

		if (!this.state.decMotionDetected) {
			this.state.decMotionDetected = true
			this.state.decBacklashMs = (this.state.decSteps - 1) * this.config.decPulse
		}

		this.state.decNoMotionSteps = 0
		this.#transitionTo('decForwardMeasure')
		this.state.decSamples.push(sample)
		this.#updateDiagnostics(frame, filtered, ['dec_measured'])

		const decTravel = computeDecTravel(this.state.decSamples)
		if (decTravel >= this.config.minNetDecTravelPx) {
			this.state.decSolution = solveAxisFromSamples(this.state.decSamples)

			if (!isAxisRateValid(this.state.decSolution, this.config.minRatePxPerMs, this.config.maxRatePxPerMs)) {
				return this.#fail('axis_rate_invalid', 'DEC calibration rate is outside the accepted range', frame, ['dec_rate_invalid'], filtered)
			}

			if (this.state.decSolution.negativeProjectionCount > Math.max(1, Math.floor(this.state.decSamples.length / 3))) {
				return this.#fail('axis_direction_inconsistent', 'DEC calibration samples contain too many reverse projections', frame, ['dec_projection_inconsistent'], filtered)
			}

			this.#transitionTo('decForwardComplete')

			return this.#solveAndValidate(frame, filtered)
		}

		if (this.state.decSteps >= this.config.maxDecSteps) {
			return this.#fail('insufficient_dec_movement', 'DEC calibration did not reach the required net travel before the step limit', frame, ['dec_travel_short'], filtered)
		}

		return this.#queuePulse('decForwardPulse', 'dec', this.config.decDirection, this.config.decPulse, frame, ['dec_continue'], filtered)
	}

	// Solves the 2x2 calibration matrices and validates the final geometry.
	#solveAndValidate(frame: GuideFrame, filtered: GuideTrackerResult) {
		this.#transitionTo('solving')

		const { raSolution, decSolution: measuredDec } = this.state

		if (raSolution === undefined || measuredDec === undefined) {
			return this.#fail('matrix_singular', 'calibration solve requires both RA and DEC axis solutions', frame, ['solve_missing_axis'], filtered)
		}

		const separation = axisSeparation(raSolution, measuredDec)
		if (separation < this.config.minAxisSeparation) {
			return this.#fail('axes_too_parallel', 'RA and DEC calibration vectors are too close to parallel', frame, ['axes_parallel'], filtered)
		}

		// The DEC motion is at least minAxisSeparation away from the RA axis here, so its side of it is unambiguous.
		const decSolution = this.config.assumeDecOrthogonalToRa ? orthogonalDecSolution(raSolution, measuredDec, this.state.decSamples) : measuredDec

		if (decSolution !== measuredDec && !isAxisRateValid(decSolution, this.config.minRatePxPerMs, this.config.maxRatePxPerMs)) {
			return this.#fail('axis_rate_invalid', 'DEC calibration rate projected perpendicular to RA is outside the accepted range', frame, ['dec_rate_invalid'], filtered)
		}

		const m00 = raSolution.unitX * raSolution.ratePxPerMs
		const m10 = raSolution.unitY * raSolution.ratePxPerMs
		const m01 = decSolution.unitX * decSolution.ratePxPerMs
		const m11 = decSolution.unitY * decSolution.ratePxPerMs
		const determinant = m00 * m11 - m01 * m10
		// Normalize by the column norms so the conditioning threshold is independent of pixel rate.
		const normalizedDeterminant = Math.abs(raSolution.unitX * decSolution.unitY - raSolution.unitY * decSolution.unitX)

		if (!Number.isFinite(determinant) || !Number.isFinite(normalizedDeterminant) || normalizedDeterminant < this.config.minDeterminant) {
			return this.#fail('matrix_singular', 'calibration image-motion matrix is singular or ill-conditioned', frame, ['matrix_singular'], filtered)
		}

		const imageToAxis: CalibrationMatrix = [m11 / determinant, -m01 / determinant, -m10 / determinant, m00 / determinant]
		if (!imageToAxis.every(Number.isFinite)) {
			return this.#fail('matrix_singular', 'calibration image-motion matrix inverse is not finite', frame, ['matrix_singular'], filtered)
		}

		this.#transitionTo('validating')

		const warnings = this.state.warnings.slice()
		if (this.state.clearingSteps > 0 && Math.hypot(this.state.decStartX - this.state.startX, this.state.decStartY - this.state.startY) > this.config.maxClearingOffsetPx * 0.6) {
			warnings.push('ra_clearing_finished_near_threshold')
		}

		const result: SolvedGuidingCalibration = {
			ra: { ...raSolution, direction: this.config.raDirection },
			dec: { ...decSolution, direction: this.config.decDirection },
			imageMotion: [m00, m01, m10, m11],
			imageToAxis,
			determinant,
			backlash: this.state.decBacklashMs,
			startX: this.state.startX,
			startY: this.state.startY,
			decStartX: this.state.decStartX,
			decStartY: this.state.decStartY,
			clearingSteps: this.state.clearingSteps,
			decReturnSteps: 0,
			warnings,
			orthogonalAssumed: this.config.assumeDecOrthogonalToRa,
		}

		this.state.warnings = warnings.slice()
		if (!this.config.decReturnEnabled) return this.#complete(result, frame, filtered)

		// As PHD2's south leg, which starts once the north leg has solved the axes: the result waits for the return.
		this.state.solved = result
		this.state.decReturnRemainingMs = decSolution.totalPulse
		this.state.decReturnPulseMs = this.config.fastClearing ? fastClearingPulse(decSolution.ratePxPerMs, this.config.decPulse, this.config.maxDecReturnPulse, this.config) : this.config.decPulse
		this.state.decReturnStartDistance = Math.hypot(this.state.currentX - this.state.startX, this.state.currentY - this.state.startY)
		return this.#queuePulse('decReturnPulse', 'dec', oppositeDEC(this.config.decDirection), this.#nextDecReturnPulse(), frame, ['dec_return_started'], filtered)
	}

	// Records one DEC return sample and sends the next return pulse or nudge, or completes the calibration.
	#handleDecReturnMeasurement(frame: GuideFrame, point: Point, filtered: GuideTrackerResult) {
		this.#transitionTo('decReturnMeasure')
		const solved = this.state.solved
		if (solved === undefined) return this.#fail('bad_frame', 'DEC return without a solved calibration', frame, ['invalid_phase'], filtered)

		const sample = this.#recordSample('decReturn', this.state.decReturnSteps + 1, this.state.pendingPulseMs, oppositeDEC(this.config.decDirection), point, this.state.startX, this.state.startY, frame)
		this.state.decReturnSteps++
		this.state.decReturnSamples.push(sample)
		this.#finishMeasurement(point)
		this.#updateDiagnostics(frame, filtered, ['dec_return_measured'])

		if (this.state.decReturnRemainingMs > 0) {
			return this.#queuePulse('decReturnPulse', 'dec', oppositeDEC(this.config.decDirection), this.#nextDecReturnPulse(), frame, ['dec_return_continue'], filtered)
		}

		const nudge = this.#decNudgePulse(point, solved.dec)
		if (nudge > 0) {
			this.state.decReturnNudges++
			return this.#queuePulse('decReturnPulse', 'dec', oppositeDEC(this.config.decDirection), nudge, frame, ['dec_return_nudge'], filtered)
		}

		const warnings = solved.warnings.slice()
		if (Math.hypot(point.x - this.state.startX, point.y - this.state.startY) > this.config.maxClearingOffsetPx) warnings.push('dec_return_short')
		this.state.warnings = warnings.slice()
		return this.#complete({ ...solved, decReturnSteps: this.state.decReturnSteps, warnings }, frame, filtered)
	}

	// Returns the duration of the next DEC return pulse, in milliseconds: the return pulse length, the last one only the
	// remainder of the DEC pulse time to send back.
	#nextDecReturnPulse() {
		const duration = Math.min(this.state.decReturnPulseMs, this.state.decReturnRemainingMs)
		this.state.decReturnRemainingMs -= duration
		return duration
	}

	// Returns the duration of a nudge toward the origin after the DEC return pulses, in milliseconds, or 0 when no nudge is
	// due (see maxDecNudges): the pulse that moves the target at the solved DEC rate by its offset from the origin along
	// the DEC axis, at most maxClearingMovePx, capped at decPulse, as PHD2's south nudges.
	#decNudgePulse(point: Point, dec: GuidingCalibrationAxisSolution) {
		if (this.state.decReturnNudges >= this.config.maxDecNudges) return 0
		const dx = point.x - this.state.startX
		const dy = point.y - this.state.startY
		const distance = Math.hypot(dx, dy)
		if (distance <= this.config.decNudgeTolerancePx || distance >= this.state.decReturnStartDistance) return 0
		// Offset still along the forward DEC direction, which a pulse opposite decDirection takes back.
		const along = dx * dec.unitX + dy * dec.unitY
		if (along < DEC_NUDGE_MIN_COSINE * distance) return 0
		return Math.max(1, Math.min(Math.floor(Math.min(along, this.config.maxClearingMovePx) / dec.ratePxPerMs), this.config.decPulse))
	}

	// Publishes a validated result and ends the calibration.
	#complete(solved: SolvedGuidingCalibration, frame: GuideFrame, filtered: GuideTrackerResult) {
		const ra = this.state.raSolution!
		const measuredDec = this.state.decSolution!
		const review: GuidingCalibrationReview = {
			raSamples: this.state.raSamples.slice(),
			clearingSamples: this.state.clearingSamples.slice(),
			decSamples: this.state.decSamples.slice(),
			decReturnSamples: this.state.decReturnSamples.slice(),
			excludedSamples: this.state.excludedSamples.slice(),
			phaseHistory: [...this.state.phaseHistory, 'completed'],
			measuredDec: { ...measuredDec },
			orthogonalityError: Math.abs(PIOVERTWO - axisSeparation(ra, measuredDec)),
		}

		this.state.result = { ...solved, review }
		this.#transitionTo('completed')
		this.#updateDiagnostics(frame, filtered, ['completed'])

		return this.#makeStepResult(undefined, frame, ['completed'], filtered)
	}

	// Starts the DEC phase from the most recent post-clearing position.
	#startDecPhase(point: Point) {
		this.state.decStartX = point.x
		this.state.decStartY = point.y
		this.state.decSteps = 0
		this.state.decNoMotionSteps = 0
		this.state.decMotionDetected = false
		this.state.decBacklashMs = 0
	}

	// Finalizes one measured frame by clearing the pending pulse and updating the track point.
	#finishMeasurement(point: Point) {
		this.state.currentX = point.x
		this.state.currentY = point.y
		this.state.lastX = point.x
		this.state.lastY = point.y
		this.state.pendingPulseAxis = undefined
		this.state.pendingPulseDirection = undefined
		this.state.pendingPulseMs = 0
	}

	// Records one generic calibration sample against the provided origin.
	#recordSample(leg: GuidingCalibrationLeg, step: number, pulse: number, pulseDirection: GuideDirectionRA | GuideDirectionDEC, point: Point, originX: number, originY: number, frame: GuideFrame): GuidingCalibrationSample {
		const deltaX = point.x - this.state.lastX
		const deltaY = point.y - this.state.lastY
		const netX = point.x - originX
		const netY = point.y - originY
		return { leg, step, pulse, pulseDirection, x: point.x, y: point.y, deltaX, deltaY, netX, netY, stepDistance: Math.hypot(deltaX, deltaY), netDistance: Math.hypot(netX, netY), projectedDistance: Math.hypot(deltaX, deltaY), orthogonalDistance: 0, frameId: frame.frameId, timestamp: frame.timestamp }
	}

	// Records one DEC sample projected onto the RA-orthogonal seed direction.
	#recordDecSample(step: number, point: Point, frame: GuideFrame): GuidingCalibrationSample {
		const deltaX = point.x - this.state.lastX
		const deltaY = point.y - this.state.lastY
		const netX = point.x - this.state.decStartX
		const netY = point.y - this.state.decStartY
		const raUnit = this.state.raSolution ?? solveAxisFromSamples(this.state.raSamples)
		const seedX = -raUnit.unitY
		const seedY = raUnit.unitX
		const { decPulse, decDirection } = this.config

		return {
			leg: 'decForward',
			step,
			pulse: decPulse,
			pulseDirection: decDirection,
			x: point.x,
			y: point.y,
			deltaX,
			deltaY,
			netX,
			netY,
			stepDistance: Math.hypot(deltaX, deltaY),
			netDistance: Math.hypot(netX, netY),
			projectedDistance: Math.abs(dot2(deltaX, deltaY, seedX, seedY)),
			orthogonalDistance: dot2(netX, netY, seedX, seedY),
			frameId: frame.frameId,
			timestamp: frame.timestamp,
		}
	}

	// Queues the next pulse and returns the step result the caller should execute.
	#queuePulse(phase: GuidingCalibrationPhase, axis: 'ra' | 'dec', direction: GuideDirectionRA | GuideDirectionDEC, duration: number, frame: GuideFrame, notes: readonly string[], filtered = trackingOf(frame)) {
		this.#transitionTo(phase)
		this.state.pendingPulseAxis = axis
		this.state.pendingPulseDirection = direction
		this.state.pendingPulseMs = duration
		this.state.settleFramesRemaining = this.config.settleFramesAfterMove
		const pulse: CalibrationPulseCommand = axis === 'ra' ? { ra: { direction, duration }, dec: NO_PULSE } : { ra: NO_PULSE, dec: { direction, duration } }
		this.#updateDiagnostics(frame, filtered, notes, pulse)
		return this.#makeStepResult(pulse, frame, notes, filtered)
	}

	// Counts an oversized measurement jump as a recoverable bad frame. The pending pulse is left in place
	// so the next good frame can still measure it; a persistent jump exhausts `maxBadFrames` and
	// fails as `impossible_jump` rather than a lost target.
	#rejectJump(frame: GuideFrame, filtered: GuideTrackerResult) {
		this.state.badFrames++

		if (this.state.badFrames > this.config.maxBadFrames) {
			return this.#fail('impossible_jump', 'measured target displacement exceeded the allowed frame jump threshold', frame, ['jump_rejected'], filtered)
		}

		return this.#makeStepResult(undefined, frame, ['jump_rejected'], filtered)
	}

	// Fails calibration with a structured reason and snapshot diagnostics.
	#fail(code: GuidingCalibrationFailureCode, message: string, frame: GuideFrame, notes: readonly string[], filtered = trackingOf(frame)) {
		this.state.failure = { code, phase: this.state.phase, message, frameId: frame.frameId }
		this.#transitionTo('failed')
		this.#updateDiagnostics(frame, filtered, notes)
		return this.#makeStepResult(undefined, frame, notes, filtered)
	}

	// Updates the mutable diagnostics snapshot used by tests and callers.
	#updateDiagnostics(frame: GuideFrame, filtered: GuideTrackerResult, notes: readonly string[], pendingPulse?: CalibrationPulseCommand) {
		const raNet = this.state.raSamples.length > 0 ? this.state.raSamples.at(-1)!.netDistance : 0
		const decNet = computeDecTravel(this.state.decSamples)
		const clearingDistance = Math.hypot(this.state.currentX - this.state.startX, this.state.currentY - this.state.startY)
		const stellar = starTrackingOf(filtered)
		this.state.lastDiagnostics = {
			phase: this.state.phase,
			frameId: frame.frameId,
			totalStars: stellar?.detections.length ?? 0,
			acceptedStars: stellar?.accepted.length ?? 0,
			candidateCount: filtered.candidateCount,
			acceptedCount: filtered.acceptedCount,
			qualityScore: filtered.qualityScore,
			rejectedReasons: filtered.rejectedReasons,
			startX: this.state.phase === 'idle' ? undefined : this.state.startX,
			startY: this.state.phase === 'idle' ? undefined : this.state.startY,
			currentX: this.state.phase === 'idle' ? undefined : this.state.currentX,
			currentY: this.state.phase === 'idle' ? undefined : this.state.currentY,
			decStartX: hasDecOrigin(this.state.phase, this.state.decSteps) ? this.state.decStartX : undefined,
			decStartY: hasDecOrigin(this.state.phase, this.state.decSteps) ? this.state.decStartY : undefined,
			raSteps: this.state.raSteps,
			decSteps: this.state.decSteps,
			clearingSteps: this.state.clearingSteps,
			decReturnSteps: this.state.decReturnSteps,
			raNetDistancePx: raNet,
			decNetDistancePx: decNet,
			clearingDistancePx: clearingDistance,
			badFrames: this.state.badFrames,
			backlash: this.state.decBacklashMs,
			decMotionDetected: this.state.decMotionDetected,
			pendingPulse,
			warnings: this.state.warnings.slice(),
			notes,
			phaseHistory: this.state.phaseHistory.slice(),
			raSamples: this.state.raSamples.slice(),
			decSamples: this.state.decSamples.slice(),
			clearingSamples: this.state.clearingSamples.slice(),
			decReturnSamples: this.state.decReturnSamples.slice(),
			excludedSamples: this.state.excludedSamples.slice(),
			tracking: filtered,
		}
	}

	// Converts internal state into the public step result payload.
	#makeStepResult(pulse: CalibrationPulseCommand | undefined, frame: GuideFrame, notes: readonly string[], filtered = trackingOf(frame)): CalibrationStepResult {
		if (this.state.lastDiagnostics.phase !== this.state.phase || this.state.lastDiagnostics.frameId !== frame.frameId) {
			this.#updateDiagnostics(frame, filtered, notes, pulse)
		}

		return { phase: this.state.phase, pulse, completed: this.state.result, failure: this.state.failure, diagnostics: this.state.lastDiagnostics, tracking: filtered }
	}

	// Appends a phase transition while avoiding duplicate adjacent entries.
	#transitionTo(phase: GuidingCalibrationPhase) {
		this.state.phase = phase

		if (this.state.phaseHistory.at(-1) !== phase) {
			this.state.phaseHistory.push(phase)
		}
	}
}

// Validates calibrator configuration values before runtime use.
function validateGuidingCalibratorConfig(config: GuidingCalibrationConfig) {
	const issues: GuidingCalibrationConfigIssue[] = []
	if (config.raPulse <= 0) issues.push({ key: 'raPulseMs', reason: 'must be > 0' })
	if (config.decPulse <= 0) issues.push({ key: 'decPulseMs', reason: 'must be > 0' })
	if (config.maxRaSteps <= 0) issues.push({ key: 'maxRaSteps', reason: 'must be > 0' })
	if (config.maxDecSteps <= 0) issues.push({ key: 'maxDecSteps', reason: 'must be > 0' })
	if (config.maxRaNoMotionSteps < 0) issues.push({ key: 'maxRaNoMotionSteps', reason: 'must be >= 0' })
	if (config.maxDecNoMotionSteps < 0) issues.push({ key: 'maxDecNoMotionSteps', reason: 'must be >= 0' })
	if (config.minMovePerStepPx <= 0) issues.push({ key: 'minMovePerStepPx', reason: 'must be > 0' })
	if (config.minNetRaTravelPx <= 0) issues.push({ key: 'minNetRaTravelPx', reason: 'must be > 0' })
	if (config.minNetDecTravelPx <= 0) issues.push({ key: 'minNetDecTravelPx', reason: 'must be > 0' })
	if (config.maxFrameJumpPx <= 0) issues.push({ key: 'maxFrameJumpPx', reason: 'must be > 0' })
	if (config.maxBadFrames < 0) issues.push({ key: 'maxBadFrames', reason: 'must be >= 0' })
	if (config.settleFramesAfterMove < 0) issues.push({ key: 'settleFramesAfterMove', reason: 'must be >= 0' })
	if (config.clearingMoveFraction <= 0) issues.push({ key: 'clearingMoveFraction', reason: 'must be > 0' })
	if (config.maxClearingSteps <= 0) issues.push({ key: 'maxClearingSteps', reason: 'must be > 0' })
	if (config.maxClearingOffsetPx < 0) issues.push({ key: 'maxClearingOffsetPx', reason: 'must be >= 0' })
	if (!(config.maxClearingMovePx > 0)) issues.push({ key: 'maxClearingMovePx', reason: 'must be > 0' })
	if (!(config.maxClearingPulse > 0)) issues.push({ key: 'maxClearingPulse', reason: 'must be > 0' })
	if (!(config.maxDecReturnPulse > 0)) issues.push({ key: 'maxDecReturnPulse', reason: 'must be > 0' })
	if (!(config.maxDecNudges >= 0)) issues.push({ key: 'maxDecNudges', reason: 'must be >= 0' })
	if (!(config.decNudgeTolerancePx >= 0)) issues.push({ key: 'decNudgeTolerancePx', reason: 'must be >= 0' })
	if (config.minAxisSeparation <= 0 || config.minAxisSeparation >= PIOVERTWO) issues.push({ key: 'minAxisSeparation', reason: 'must be within (0, pi/2)' })
	if (config.minDeterminant <= 0) issues.push({ key: 'minDeterminant', reason: 'must be > 0' })
	if (config.edgeMarginPx < 0) issues.push({ key: 'edgeMarginPx', reason: 'must be >= 0' })
	if (config.minFrameQuality < 0 || config.minFrameQuality > 1) issues.push({ key: 'minFrameQuality', reason: 'must be within [0, 1]' })
	if (config.minRatePxPerMs <= 0) issues.push({ key: 'minRatePxPerMs', reason: 'must be > 0' })
	if (config.maxRatePxPerMs <= config.minRatePxPerMs) issues.push({ key: 'maxRatePxPerMs', reason: 'must be > minRatePxPerMs' })
	return issues
}

// Fraction of the motion limits a fast clearing pulse is sized for, as PHD2's south return, so an error of the solved
// rate does not take the target past the frame jump limit or out of the search box.
const FAST_CLEARING_MARGIN = 0.8

// Smallest cosine between the offset of the target from the origin and the forward DEC axis for a DEC nudge: PHD2 only
// nudges while the way back is within 40° of the reverse of its north moves.
const DEC_NUDGE_MIN_COSINE = Math.cos(40 * DEG2RAD)

// Returns the length of a fast return pulse, in milliseconds, for the solved rate of its axis in pixels per millisecond:
// the pulse that moves the target by FAST_CLEARING_MARGIN of the smaller of maxClearingMovePx and maxFrameJumpPx,
// rounded down to a whole millisecond and clamped to [minPulse, maxPulse], with minPulse (the calibration pulse of the
// axis) winning, as in PHD2.
function fastClearingPulse(ratePxPerMs: number, minPulse: number, maxPulse: number, config: GuidingCalibrationConfig) {
	const movePx = FAST_CLEARING_MARGIN * Math.min(config.maxClearingMovePx, config.maxFrameJumpPx)
	return Math.max(minPulse, Math.min(Math.floor(movePx / ratePxPerMs), maxPulse))
}

// Solves one axis vector from measured pulse-to-pulse displacements.
function solveAxisFromSamples(samples: readonly GuidingCalibrationSample[]): GuidingCalibrationAxisSolution {
	let sumX = 0
	let sumY = 0
	let totalPulse = 0

	for (const sample of samples) {
		sumX += sample.deltaX
		sumY += sample.deltaY
		totalPulse += sample.pulse
	}

	const travel = Math.hypot(sumX, sumY)
	const unitX = sumX / travel
	const unitY = sumY / travel
	const perpX = -unitY
	const perpY = unitX
	let projectedTravel = 0
	let orthogonalSq = 0
	let negativeProjectionCount = 0

	for (const sample of samples) {
		const projection = dot2(sample.deltaX, sample.deltaY, unitX, unitY)
		if (projection < 0) negativeProjectionCount++
		projectedTravel += projection
		const orthogonal = dot2(sample.deltaX, sample.deltaY, perpX, perpY)
		orthogonalSq += orthogonal * orthogonal
	}

	return { unitX, unitY, ratePxPerMs: projectedTravel / totalPulse, totalTravelPx: projectedTravel, totalPulse, angle: Math.atan2(unitY, unitX), rmsOrthogonalResidualPx: Math.sqrt(orthogonalSq / samples.length), negativeProjectionCount }
}

// Returns the separation of two solved axes, ignoring their sense, in radians within [0, π/2]: atan2 of the cross and
// dot products, which stays accurate near both ends where acos does not.
function axisSeparation(a: GuidingCalibrationAxisSolution, b: GuidingCalibrationAxisSolution) {
	return Math.atan2(Math.abs(a.unitX * b.unitY - a.unitY * b.unitX), Math.abs(dot2(a.unitX, a.unitY, b.unitX, b.unitY)))
}

// Returns the DEC axis assumed perpendicular to the measured RA axis: the RA unit vector turned by 90° toward the side
// the measured DEC motion went, with the rate, travel, residual and reverse-step count of the DEC steps projected on it.
// The caller ensures the measured DEC axis is not parallel to RA, so the side is defined.
function orthogonalDecSolution(ra: GuidingCalibrationAxisSolution, measured: GuidingCalibrationAxisSolution, samples: readonly GuidingCalibrationSample[]): GuidingCalibrationAxisSolution {
	const sense = dot2(measured.unitX, measured.unitY, -ra.unitY, ra.unitX) >= 0 ? 1 : -1
	const unitX = -ra.unitY * sense
	const unitY = ra.unitX * sense
	let projectedTravel = 0
	let orthogonalSq = 0
	let negativeProjectionCount = 0

	for (const sample of samples) {
		const projection = dot2(sample.deltaX, sample.deltaY, unitX, unitY)
		if (projection < 0) negativeProjectionCount++
		projectedTravel += projection
		const orthogonal = dot2(sample.deltaX, sample.deltaY, -unitY, unitX)
		orthogonalSq += orthogonal * orthogonal
	}

	return { unitX, unitY, ratePxPerMs: projectedTravel / measured.totalPulse, totalTravelPx: projectedTravel, totalPulse: measured.totalPulse, angle: Math.atan2(unitY, unitX), rmsOrthogonalResidualPx: Math.sqrt(orthogonalSq / samples.length), negativeProjectionCount }
}

// Flips one solved axis basis vector while preserving the measured scalar rate and residual diagnostics.
function flipedCalibrationAxisSolution<D extends GuideDirectionRA | GuideDirectionDEC>(solution: GuidingCalibrationAxisSolution, imageScale: number, direction: D): GuidingCalibrationAxisSolutionForDirection<D> {
	const unitX = solution.unitX * imageScale
	const unitY = solution.unitY * imageScale
	return { unitX, unitY, ratePxPerMs: solution.ratePxPerMs, totalTravelPx: solution.totalTravelPx, totalPulse: solution.totalPulse, angle: Math.atan2(unitY, unitX), rmsOrthogonalResidualPx: solution.rmsOrthogonalResidualPx, negativeProjectionCount: solution.negativeProjectionCount, direction }
}

// Validates that an axis solution is finite and within the configured rate bounds.
function isAxisRateValid(solution: GuidingCalibrationAxisSolution, minRatePxPerMs: number, maxRatePxPerMs: number) {
	return Number.isFinite(solution.unitX) && Number.isFinite(solution.unitY) && Number.isFinite(solution.ratePxPerMs) && solution.totalTravelPx > 0 && solution.ratePxPerMs >= minRatePxPerMs && solution.ratePxPerMs <= maxRatePxPerMs
}

// Computes accepted DEC travel from detected-motion samples only.
function computeDecTravel(samples: readonly GuidingCalibrationSample[]) {
	let sumX = 0
	let sumY = 0

	for (const sample of samples) {
		sumX += sample.deltaX
		sumY += sample.deltaY
	}

	return Math.hypot(sumX, sumY)
}

// Tests whether a tracked image point is too close to any image edge.
function isNearEdge(point: Point, width: number, height: number, margin: number) {
	return point.x < margin || point.y < margin || point.x >= width - margin || point.y >= height - margin
}

// Indicates whether the current state should expose the DEC origin in diagnostics.
function hasDecOrigin(phase: GuidingCalibrationPhase, decSteps: number) {
	return decSteps > 0 || phase === 'decForwardPulse' || phase === 'decBacklashClearing' || phase === 'decForwardMeasure' || phase === 'decForwardComplete' || phase === 'solving' || phase === 'validating' || phase === 'decReturnPulse' || phase === 'decReturnMeasure' || phase === 'completed'
}

// Returns whether a reverse clearing step passed the closest approach to the calibration origin.
// `previousNet` is the origin offset before the step and `(netX, netY)` is the offset after, both in
// pixels. A step below `minMovePx` is ignored so RA-reversal backlash cannot look like a crossing.
function crossedCalibrationOrigin(previousNetX: number, previousNetY: number, netX: number, netY: number, stepDistance: number, minMovePx: number) {
	if (stepDistance < minMovePx) return false

	const deltaX = netX - previousNetX
	const deltaY = netY - previousNetY
	return dot2(previousNetX, previousNetY, deltaX, deltaY) < 0 && dot2(netX, netY, deltaX, deltaY) >= 0
}

// Computes a 2D dot product.
function dot2(ax: number, ay: number, bx: number, by: number) {
	return ax * bx + ay * by
}
