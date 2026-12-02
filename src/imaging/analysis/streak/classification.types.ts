import type { MeteorRadiant } from '../../../astronomy/meteors/types'
import type { Time } from '../../../astronomy/time/time'
import type { FitsHeader } from '../../../io/formats/fits/fits'
import type { Angle } from '../../../math/units/angle'
import type { Image } from '../../model/types'
import type { DetectedStar } from '../../stars/detector'
import type { Streak } from './types'

// Contracts for classifying measured streaks and for the context a caller may supply.
// Scores are rule-based weights in [0, 1], not probabilities fitted to a labeled sample.
// Angles are radians. Pixel positions use received-image coordinates, x right and y down.

// Physical or technical interpretation of one streak.
export type StreakClass = 'meteor' | 'satellite' | 'airplane' | 'movingObject' | 'trackingFailure' | 'opticalArtifact' | 'sensorArtifact' | 'unknown'

// Observation behind a classification. Appearance cues are measured on the streak and its centerline:
// - thin: as narrow as the stars, or a few pixels wide without stars.
// - broad: much wider than the stars, like a defocused aircraft or a bright meteor.
// - straight: the trail centroids follow the fitted line.
// - continuous: most of the trail has significant signal.
// - steady: the brightness stays level along the trail.
// - glint: one smooth hump over a large part of the trail, a slowly turning satellite catching the Sun.
// - strobes: regularly spaced bright knots, the beacons of an aircraft.
// - flare: one narrow burst far above the rest of the trail, the fragmentation of a meteor.
// - taper: the brightness rises or falls monotonically from one end to the other.
// - short: a trail a few stellar widths long, the motion of a slow object during the exposure.
// - parallelTrails: another trail runs beside this one at a short offset, the navigation lights of an aircraft.
// Identification cues compare the streak with the context:
// - predictedTrack: a caller-supplied satellite or ephemeris track matches it on the sky.
// - radiant: it lies on the great circle of a caller-supplied meteor radiant.
// - fieldElongation: the field stars are trailed along the same axis.
// - brightStar: one of the brightest stars sits at its middle or at one of its ends.
// - spikeFamily: another streak crosses it at the same bright star on a different axis.
// - sensorLine: it is a thin row or column spanning the sensor.
// - sensorPersistence: the same sensor locus repeats in an earlier frame.
export type StreakCue = 'thin' | 'broad' | 'straight' | 'continuous' | 'steady' | 'glint' | 'strobes' | 'flare' | 'taper' | 'short' | 'parallelTrails' | 'predictedTrack' | 'radiant' | 'fieldElongation' | 'brightStar' | 'spikeFamily' | 'sensorLine' | 'sensorPersistence'

// What one streak is, how strongly, and why.
export interface StreakClassification {
	// Chosen class; `unknown` when no class clears the score and margin gates.
	readonly class: StreakClass
	// Rule-based weight of `class` in [0, 1]; zero for `unknown`.
	readonly score: number
	// Cues that support `class`, strongest first; for `unknown`, every cue observed on the streak.
	readonly cues: readonly StreakCue[]
	// Identifier of the caller-supplied track or radiant that identified the streak, when it has one.
	readonly id?: string | number
}

// Caller-supplied sky segment in the same equatorial frame as the image WCS.
export interface PredictedStreakTrack {
	// Optional identifier copied into a matching classification.
	readonly id?: string | number
	// Segment start as right ascension and declination, in radians.
	readonly start: readonly [Angle, Angle]
	// Segment end as right ascension and declination, in radians.
	readonly end: readonly [Angle, Angle]
	// Optional predicted time of `start`. Compared only with times of the same timescale.
	readonly startTime?: Time
	// Optional predicted time of `end`.
	readonly endTime?: Time
}

// Shower or sporadic radiant candidate in the same equatorial frame as the image WCS.
export interface MeteorRadiantCandidate extends MeteorRadiant {
	// Optional identifier copied into a matching classification.
	readonly id?: string | number
}

// Star measurement plus the optional major-axis angle and trail length needed for field coherence.
export interface StreakClassificationStar extends DetectedStar {
	// Major-axis orientation in received-image radians in [0, π). `theta` and `theta + π` are the same axis.
	readonly theta?: Angle
	// Measured major-axis trail length, in received-image pixels. Elongation and FWHM are not converted into this length.
	readonly trailLength?: number
}

// Field-wide tracking snapshot consumed as identification evidence.
// Structurally compatible with the tracking-quality measurement: this module does not import it.
export interface StreakTrackingQuality {
	// Stars supplied to the tracking measurement.
	readonly starCount: number
	// Stars that passed that measurement's quality cuts.
	readonly usableStarCount: number
	// Fraction of usable stars that were significantly elongated, in [0, 1].
	readonly elongatedFraction: number
	// Axial coherence of major-axis angles, in [0, 1]. One means a shared axis modulo π.
	readonly directionCoherence: number
	// Dominant major-axis angle in received-image radians in [0, π), when defined.
	readonly angle?: Angle
	// Representative stellar trail length, in received-image pixels, when defined.
	readonly medianTrail?: number
	// Tracking measurement's bounded field-wide score, including spatial safeguards; scales the field cue.
	readonly score: number
}

// One earlier exposure in the same received-image pixel frame.
export interface StreakTemporalFrame {
	// Streaks measured in that exposure.
	readonly streaks: readonly Streak[]
	// Optional exposure start. Persistence matching does not require it.
	readonly startTime?: Time
}

// Optional context. Missing fields leave their cues unmeasured; they are not filled by network lookups.
export interface StreakClassificationContext {
	// Frame whose samples supply the centerline profile. Pixel layout matches `Streak` coordinates.
	readonly image?: Image
	// Stars measured in the same received-image pixel frame.
	readonly stars?: readonly StreakClassificationStar[]
	// Exposure duration, in seconds.
	readonly exposure?: number
	// Exposure start. Timescale must match any predicted-track times being compared.
	readonly startTime?: Time
	// TAN or TAN-SIP header for this raster. CRPIX is FITS 1-based; streak pixels are 0-based centers.
	readonly wcs?: FitsHeader
	// Predicted satellite segments. A geometric match identifies a satellite and does not propagate TLEs.
	readonly satelliteTracks?: readonly PredictedStreakTrack[]
	// Predicted asteroid, comet, or other ephemeris segments supplied by the caller.
	readonly movingObjectTracks?: readonly PredictedStreakTrack[]
	// Radiant candidates, usually active showers, in the WCS equatorial frame.
	readonly meteorRadiants?: readonly MeteorRadiantCandidate[]
	// Field-wide tracking measurement. An isolated streak is not treated as tracking failure without it or coherent stars.
	readonly tracking?: Readonly<StreakTrackingQuality>
	// Earlier frames used for sensor-coordinate persistence.
	readonly priorFrames?: readonly StreakTemporalFrame[]
}

// Decision gates. Omitted fields use `DEFAULT_STREAK_CLASSIFIER_OPTIONS`.
export interface StreakClassifierOptions {
	// Minimum class score, in [0, 1], required to name a class.
	readonly minimumScore?: number
	// Minimum lead, in score units, of the named class over the next competing class. A smaller lead stays `unknown`.
	readonly minimumMargin?: number
}

// Default decision gates. They compare rule-based weights, not calibrated probabilities.
export const DEFAULT_STREAK_CLASSIFIER_OPTIONS: Required<StreakClassifierOptions> = {
	minimumScore: 0.6,
	minimumMargin: 0.15,
}

// Rises from zero at `low` to one at `high`.
export function rising(value: number, low: number, high: number): number {
	if (!(high > low)) return value >= high ? 1 : 0
	if (value <= low) return 0
	if (value >= high) return 1
	return (value - low) / (high - low)
}

// Falls from one at `low` to zero at `high`.
export function falling(value: number, low: number, high: number): number {
	return 1 - rising(value, low, high)
}
