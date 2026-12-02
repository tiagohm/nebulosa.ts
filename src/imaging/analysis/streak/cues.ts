import { associateMeteorTrack } from '../../../astronomy/meteors/trajectory'
import type { MeteorTrack } from '../../../astronomy/meteors/types'
import { DAYSEC, PIOVERTWO } from '../../../core/constants'
import type { NumberArray } from '../../../math/numerical/math'
import { meanOf, medianBySelectionOf, standardDeviationOf } from '../../../math/numerical/statistics'
import { deg } from '../../../math/units/angle'
import type { Image } from '../../model/types'
import { type CelestialStreakTrack, celestialStreakTrack, matchPredictedStreakTrack, type PredictedTrackWindow } from './celestial'
import { falling, type MeteorRadiantCandidate, type PredictedStreakTrack, rising, type StreakClassificationContext, type StreakClassificationStar, type StreakCue, type StreakTemporalFrame } from './classification.types'
import { normalizeStreakAngle, streakAxialAngleDistance, streakLineDistance, streakLineVectors, streakSegmentProjectionRelation } from './geometry'
import type { Streak } from './types'

// Measures the cues of one streak that the classifier combines: its shape, the brightness profile along its
// centerline, its relation to the other streaks and the bright stars of the frame, and its agreement with the
// caller-supplied context (predicted tracks, meteor radiants, field tracking, earlier frames). Every strength is a
// bounded rule-based weight in [0, 1], not a probability. The profile is measured in units of the frame's own noise
// beside the trail, so faint and bright trails are judged alike. Nothing here performs network or catalog access.
// Pixel coordinates are received-image pixels (origin at the upper-left sample center, +X right, +Y down) and angles
// axial radians. Each call allocates its own small sample buffers and never mutates its inputs.

// Minimum SNR of a star that can anchor an optical-artifact cue.
const BRIGHT_STAR_SNR = 25
// Flux quantile, in [0, 1], above which a star counts as one of the brightest of the frame.
const BRIGHT_STAR_QUANTILE = 0.95
// Along-track tolerance of a star anchoring a spike, as a fraction of the trail length; at least three widths.
const ANCHOR_FRACTION = 0.03
// Minimum SNR of a star used for field coherence or a PSF-width estimate.
const FIELD_STAR_SNR = 8
// Elongation at which a star joins the coherent-trail sample.
const ELONGATED_STAR = 1.25
// Minimum usable and oriented stars before a star field can show tracking failure.
const MIN_FIELD_STARS = 12
// Minimum usable stars in a tracking snapshot before it can show tracking failure.
const MIN_TRACKING_STARS = 8
// Minimum stars before their FWHM/HFD values define a PSF width.
const MIN_PSF_STARS = 5
// Largest axial separation, in radians, between a streak and a coherent field angle.
const TRACK_ALIGNMENT = deg(12)
// |log(length / medianTrail)| that still counts as the same trail scale.
const TRAIL_SCALE_AGREE = Math.log(2)
// |log(length / medianTrail)| at which the streak is no longer the stellar trail population.
const TRAIL_SCALE_REJECT = Math.log(6)
// Minimum axial separation, in radians, between two spikes of one optical family.
const SPIKE_SEPARATION = deg(20)
// Cross-track residual, in radians, accepted for a radiant association before the score ramps to zero.
const RADIANT_GATE = deg(2)
// Axial tolerance, in radians, for two streaks that occupy the same sensor locus.
const SENSOR_ANGLE = deg(4)
// Extra perpendicular tolerance, in pixels, for a repeated sensor line.
const SENSOR_LOCUS_PIXELS = 1.5
// Coverage at which a trail starts to count as continuous: the detector's own minimum coverage.
const COVERAGE_LOW = 0.5
// Coverage at which a trail is fully continuous.
const COVERAGE_HIGH = 0.85
// Largest axial separation, in radians, of two parallel trails of one aircraft.
const PARALLEL_ANGLE = deg(1.5)
// Smallest offset of a parallel trail, in trail widths, so a duplicate or a collinear train is not one.
const PARALLEL_MIN_OFFSET_WIDTHS = 3
// Smallest offset of a parallel trail, in pixels.
const PARALLEL_MIN_OFFSET = 6
// Largest offset of a parallel trail, as a fraction of the shorter trail length.
const PARALLEL_MAX_OFFSET = 0.1
// Smallest along-track overlap of two parallel trails, as a fraction of the shorter one.
const PARALLEL_OVERLAP = 0.6
// Shortest trail, in pixels, whose centerline profile is measured.
const MIN_PROFILE_LENGTH = 16
// Most centerline samples of a profile; longer trails are sampled more sparsely than one per pixel.
const MAX_PROFILE_SAMPLES = 4096
// Nominal block length, in pixels, of the median profile.
const BLOCK_LENGTH = 12
// Fewest and most blocks of the median profile.
const MIN_BLOCKS = 8
const MAX_BLOCKS = 32
// Nominal bin length, in pixels, of the mean profile used for strobes.
const BIN_LENGTH = 2
// Most bins of the mean profile.
const MAX_BINS = 256
// Nearest lateral offset, in pixels, of the background samples beside the trail; at least three widths.
const LATERAL_OFFSET = 6
// Extra lateral offset, in pixels, of the second pair of background samples.
const LATERAL_STEP = 3
// Fewest lateral samples a block needs for its own background; other blocks use the whole trail's.
const MIN_LATERAL_SAMPLES = 8
// Significance, in profile noise units, that a profile feature must reach to be interpreted.
const PROFILE_SIGNIFICANCE = 5
// Significance, in bin noise units, of the bright knots of a strobe trail.
const STROBE_SIGNIFICANCE = 6
// Fraction of the blocks at each end that serve as the reference level of a hump.
const EDGE_FRACTION = 0.15
// Noise inflation of neighbouring centerline samples, which share pixels through the interpolation and the PSF.
const SAMPLE_CORRELATION = Math.SQRT2
// Smallest noise level, in normalized units: one step of a 16-bit sensor. It keeps a noiseless frame finite.
const MIN_NOISE = 1 / 65535
// Scale of the MAD to the standard deviation of a normal distribution.
const MAD_SCALE = 1.482602218505602
// Standard error of a median relative to that of a mean, for a normal distribution: sqrt(π / 2).
const MEDIAN_ERROR = 1.2533141373155

// Best match of a caller-supplied track or radiant.
export interface StreakCueMatch {
	// Combined geometric (and, for tracks, temporal) score in [0, 1].
	readonly score: number
	// Track or radiant identifier, when the caller supplied one.
	readonly id?: string | number
}

// Cues measured on one streak.
export interface StreakCueEvaluation {
	// Strength in [0, 1] of every cue that could be measured; a cue missing here lacked its data.
	readonly strengths: Readonly<Partial<Record<StreakCue, number>>>
	// Best caller-supplied satellite track, when one matched.
	readonly satelliteTrack?: StreakCueMatch
	// Best caller-supplied moving-object track, when one matched.
	readonly movingObjectTrack?: StreakCueMatch
	// Best compatible meteor radiant, when one matched.
	readonly radiant?: StreakCueMatch
	// Whether `fieldElongation` agrees with the streak in both axis and trail length, so it identifies a tracking
	// failure; otherwise the field is only coherently trailed and leaves the streak ambiguous.
	readonly fieldIdentifies: boolean
	// Whether the centerline profile was significant enough to measure `steady`, `glint`, `flare`, `taper`, and `strobes`.
	readonly profiled: boolean
}

// Measures every cue of `streak`. `peers` are the streaks of the same frame, including `streak` itself, used for
// parallel trails and spike families. Missing context leaves its cues out of `strengths`.
export function evaluateStreakCues(streak: Streak, context: Readonly<StreakClassificationContext> = {}, peers: readonly Streak[] = [streak]): StreakCueEvaluation {
	const strengths: Partial<Record<StreakCue, number>> = {}
	const stellarWidth = medianStellarWidth(context.stars)
	const size = frameSize(context.image)

	strengths.thin = stellarWidth === undefined ? falling(streak.width, 5, 9) : falling(streak.width / stellarWidth, 1.6, 2.5)
	strengths.broad = stellarWidth === undefined ? rising(streak.width, 8, 14) : rising(streak.width / stellarWidth, 2, 3.5)
	strengths.straight = Math.min(rising(streak.linearity, 0.9, 0.98), falling(streak.rmsResidual / Math.max(streak.width, 1), 0.3, 0.8))
	strengths.continuous = rising(streak.coverage, COVERAGE_LOW, COVERAGE_HIGH)
	strengths.short = Math.min(rising(streak.length, 8, 14), falling(streak.length, 36, 70))
	strengths.parallelTrails = parallelTrailScore(streak, peers)

	const profile = trailProfile(context.image, streak)

	if (profile !== undefined) {
		const hump = humpScores(profile)
		strengths.steady = steadyScore(profile)
		strengths.glint = hump.glint
		strengths.flare = hump.flare
		strengths.taper = taperScore(profile)
		strengths.strobes = strobeScore(profile)
	}

	const bright = brightStars(context.stars)

	if (bright !== undefined) {
		strengths.brightStar = anchoredToBrightStar(streak, bright, size) ? 1 : 0
		strengths.spikeFamily = sharesBrightStarWithAnotherAxis(streak, peers, bright) ? 1 : 0
	}

	if (size !== undefined) strengths.sensorLine = sensorLineScore(streak, size)
	if (context.priorFrames !== undefined && context.priorFrames.length > 0) strengths.sensorPersistence = persistenceScore(streak, context.priorFrames)

	const field = context.tracking !== undefined ? trackingSnapshotScore(streak, context) : starFieldScore(streak, context, size)
	if (field !== undefined) strengths.fieldElongation = field.score

	const observed = context.wcs === undefined ? undefined : celestialStreakTrack(streak, context.wcs)
	let satelliteTrack: StreakCueMatch | undefined
	let movingObjectTrack: StreakCueMatch | undefined
	let radiant: StreakCueMatch | undefined

	if (observed !== undefined) {
		const exposure = exposureWindow(context)
		satelliteTrack = bestTrack(observed, context.satelliteTracks, exposure)
		movingObjectTrack = bestTrack(observed, context.movingObjectTracks, exposure)
		radiant = bestRadiant(observed, context.meteorRadiants)
		if (satelliteTrack !== undefined || movingObjectTrack !== undefined) strengths.predictedTrack = Math.max(satelliteTrack?.score ?? 0, movingObjectTrack?.score ?? 0)
		if (radiant !== undefined) strengths.radiant = radiant.score
	}

	return { strengths, satelliteTrack, movingObjectTrack, radiant, fieldIdentifies: field?.identifies === true, profiled: profile !== undefined }
}

// Median FWHM, or HFD when FWHM is absent, of the brighter stars, in pixels; undefined with too few stars.
function medianStellarWidth(stars: readonly StreakClassificationStar[] | undefined): number | undefined {
	if (stars === undefined) return undefined

	const widths: number[] = []

	for (let index = 0; index < stars.length; index++) {
		const star = stars[index]
		if (!(star.snr >= FIELD_STAR_SNR)) continue
		const width = star.fwhm ?? star.hfd
		if (width > 0) widths.push(width)
	}

	if (widths.length < MIN_PSF_STARS) return undefined
	return medianBySelectionOf(widths)
}

// One when another streak runs parallel to this one at a short offset and overlaps most of it, as the separate
// navigation lights of one aircraft do; zero otherwise. A collinear train of satellites has no offset and does not count.
function parallelTrailScore(streak: Streak, peers: readonly Streak[]): number {
	const rho = lineRho(streak)

	for (let index = 0; index < peers.length; index++) {
		const peer = peers[index]
		if (peer === streak || streakAxialAngleDistance(peer.angle, streak.angle) > PARALLEL_ANGLE) continue
		const shorter = Math.min(streak.length, peer.length)
		const offset = streakLineDistance(peer.center, streak.angle, rho)
		const minimum = Math.max(PARALLEL_MIN_OFFSET_WIDTHS * Math.max(streak.width, peer.width), PARALLEL_MIN_OFFSET)
		if (!(offset >= minimum && offset <= PARALLEL_MAX_OFFSET * shorter)) continue
		if (streakSegmentProjectionRelation(streak, peer, streak.angle).overlap >= PARALLEL_OVERLAP * shorter) return 1
	}

	return 0
}

// Brightness along a trail centerline, background-subtracted with the samples beside it, in image units.
interface TrailProfile {
	// Median of the centerline samples of each block, so stars lying on the trail are ignored.
	readonly blocks: Float64Array
	// Standard error of one block value.
	readonly blockNoise: number
	// Mean of the centerline samples of each bin, short enough to resolve the knots of a strobe trail.
	readonly bins: Float64Array
	// Standard error of one bin value.
	readonly binNoise: number
}

// Robust level and spread of a set of samples.
interface RobustLevel {
	// Median, in image units.
	readonly median: number
	// MAD scaled to a standard deviation, in image units, at least MIN_NOISE.
	readonly sigma: number
}

// Samples the centerline and both sides of the trail and reduces them to block medians and bin means above the local
// background. Undefined without a usable frame, for a trail too short, or when the trail does not stand at least
// PROFILE_SIGNIFICANCE block noises above the background over a quarter of its blocks.
function trailProfile(image: Image | undefined, streak: Streak): TrailProfile | undefined {
	if (image === undefined) return undefined
	const { channels, stride, height } = image.metadata
	if (channels < 1 || image.raw.length < stride * height) return undefined
	const dx = streak.end.x - streak.start.x
	const dy = streak.end.y - streak.start.y
	const length = Math.hypot(dx, dy)
	if (!(length >= MIN_PROFILE_LENGTH)) return undefined

	const ux = dx / length
	const uy = dy / length
	const count = Math.min(MAX_PROFILE_SAMPLES, Math.floor(length) + 1)
	const binCount = Math.min(MAX_BINS, Math.max(MIN_BLOCKS, Math.round(length / BIN_LENGTH)))
	const inner = Math.max(LATERAL_OFFSET, 3 * streak.width)
	const offsets = [inner, inner + LATERAL_STEP, -inner, -inner - LATERAL_STEP]
	const core = new Float64Array(count)
	const lateral = new Float64Array(count * offsets.length)

	for (let index = 0; index < count; index++) {
		const t = (index * length) / (count - 1)
		const x = streak.start.x + ux * t
		const y = streak.start.y + uy * t
		core[index] = sampleLuminance(image, x, y) ?? Number.NaN
		for (let k = 0; k < offsets.length; k++) lateral[index * offsets.length + k] = sampleLuminance(image, x - uy * offsets[k], y + ux * offsets[k]) ?? Number.NaN
	}

	const scratch = new Float64Array(lateral.length)
	const deviations = new Float64Array(lateral.length)
	const background = robustLevel(lateral, 0, lateral.length, scratch, deviations)
	if (background === undefined) return undefined

	// A faint trail is measured in fewer, longer blocks, halving their number until its signal stands out.
	let blocks: TrailBlocks | undefined

	for (let blockCount = Math.min(MAX_BLOCKS, Math.max(MIN_BLOCKS, Math.round(length / BLOCK_LENGTH))); blockCount >= MIN_BLOCKS; blockCount = Math.floor(blockCount / 2)) {
		const candidate = trailBlocks(core, lateral, offsets.length, blockCount, background, scratch, deviations)
		if (candidate === undefined) return undefined
		if (quantile(candidate.values, 0.75) >= PROFILE_SIGNIFICANCE * candidate.noise) {
			blocks = candidate
			break
		}
	}

	if (blocks === undefined) return undefined

	const blockCount = blocks.values.length
	const bins = new Float64Array(binCount)

	for (let bin = 0; bin < binCount; bin++) {
		const from = Math.floor((bin * count) / binCount)
		const to = Math.max(from + 1, Math.floor(((bin + 1) * count) / binCount))
		const block = Math.min(blockCount - 1, Math.floor((((from + to) / 2) * blockCount) / count))
		let sum = 0
		let n = 0

		for (let index = from; index < to; index++) {
			if (!Number.isFinite(core[index])) continue
			sum += core[index]
			n++
		}

		bins[bin] = n > 0 ? sum / n - blocks.baselines[block] : 0
	}

	return { blocks: blocks.values, blockNoise: blocks.noise, bins, binNoise: (SAMPLE_CORRELATION * blocks.sigma) / Math.sqrt(count / binCount) }
}

// Block reduction of the centerline and lateral samples of a trail.
interface TrailBlocks {
	// Median centerline sample of each block minus its local background, in image units.
	readonly values: Float64Array
	// Local background of each block, in image units.
	readonly baselines: Float64Array
	// Typical per-sample noise of the background, in image units.
	readonly sigma: number
	// Standard error of one block value, in image units.
	readonly noise: number
}

// Splits `count` centerline samples (and their `stride` lateral samples each) into `blockCount` blocks. A block with
// too few lateral samples uses the whole trail's `background`. Undefined when a block has no finite centerline sample.
// `scratch` and `deviations` are overwritten.
function trailBlocks(core: Float64Array, lateral: Float64Array, stride: number, blockCount: number, background: RobustLevel, scratch: Float64Array, deviations: Float64Array): TrailBlocks | undefined {
	const count = core.length
	const values = new Float64Array(blockCount)
	const baselines = new Float64Array(blockCount)
	const sigmas = new Float64Array(blockCount)

	for (let block = 0; block < blockCount; block++) {
		const from = Math.floor((block * count) / blockCount)
		const to = Math.floor(((block + 1) * count) / blockCount)
		const local = robustLevel(lateral, from * stride, to * stride, scratch, deviations, MIN_LATERAL_SAMPLES) ?? background
		const centerline = robustLevel(core, from, to, scratch, deviations, 1)
		if (centerline === undefined) return undefined
		values[block] = centerline.median - local.median
		baselines[block] = local.median
		sigmas[block] = local.sigma
	}

	const sigma = medianBySelectionOf(sigmas)
	const perBlock = count / blockCount
	const noise = MEDIAN_ERROR * SAMPLE_CORRELATION * sigma * Math.sqrt(1 / perBlock + 1 / (stride * perBlock))
	return { values, baselines, sigma, noise }
}

// Median and scaled MAD of the finite values of `values[from, to)`, or undefined with fewer than `minimum` of them.
// `scratch` and `deviations` are overwritten and must hold at least `to - from` entries.
function robustLevel(values: Float64Array, from: number, to: number, scratch: Float64Array, deviations: Float64Array, minimum = 1): RobustLevel | undefined {
	let n = 0
	for (let index = from; index < to; index++) if (Number.isFinite(values[index])) scratch[n++] = values[index]
	if (n < minimum || n === 0) return undefined
	const median = medianBySelectionOf(scratch, n)
	for (let index = 0; index < n; index++) deviations[index] = Math.abs(scratch[index] - median)
	return { median, sigma: Math.max(MIN_NOISE, MAD_SCALE * medianBySelectionOf(deviations, n)) }
}

// Value at quantile `q` in [0, 1] of `values`, by the lower order statistic; the input is not modified.
function quantile(values: Readonly<NumberArray>, q: number): number {
	const sorted = Float64Array.from(values).sort()
	return sorted[Math.floor(q * (sorted.length - 1))]
}

// One when the block values stay level within the noise, falling to zero as their spread beyond the noise reaches 40 %
// of the median level. A trail whose median block is not significant is not steady.
function steadyScore(profile: TrailProfile): number {
	const { blocks, blockNoise } = profile
	const level = quantile(blocks, 0.5)
	if (!(level >= PROFILE_SIGNIFICANCE * blockNoise)) return 0
	const deviations = new Float64Array(blocks.length)
	for (let index = 0; index < blocks.length; index++) deviations[index] = Math.abs(blocks[index] / level - 1)
	const spread = MAD_SCALE * medianBySelectionOf(deviations)
	const noise = blockNoise / level
	return falling(Math.sqrt(Math.max(0, spread * spread - noise * noise)), 0.15, 0.4)
}

// Scores of one interior hump above both ends of the trail: `glint` when it is broad (a fifth or more of the
// trail), `flare` when it is narrow (under a tenth) and much brighter than the ends. A peak at either end is a taper.
function humpScores(profile: TrailProfile): { readonly glint: number; readonly flare: number } {
	const { blocks, blockNoise } = profile
	const n = blocks.length
	const edge = Math.max(1, Math.round(EDGE_FRACTION * n))
	let peakIndex = 0
	for (let index = 1; index < n; index++) if (blocks[index] > blocks[peakIndex]) peakIndex = index
	if (peakIndex < edge || peakIndex >= n - edge) return { glint: 0, flare: 0 }

	const peak = blocks[peakIndex]
	const base = Math.max(meanOf(blocks, 0, edge), meanOf(blocks, n - edge, n))
	if (!(peak - base >= PROFILE_SIGNIFICANCE * blockNoise)) return { glint: 0, flare: 0 }

	const ratio = peak / Math.max(base, 2 * blockNoise)
	const half = base + 0.5 * (peak - base)
	let low = peakIndex
	let high = peakIndex
	while (low > 0 && blocks[low - 1] >= half) low--
	while (high < n - 1 && blocks[high + 1] >= half) high++
	const extent = (high - low + 1) / n

	return { glint: rising(ratio, 1.5, 2.5) * rising(extent, 0.12, 0.2), flare: rising(ratio, 2, 4) * falling(extent, 0.08, 0.15) }
}

// Score of a monotonic end-to-end brightness change, as distinct from a central hump.
function taperScore(profile: TrailProfile): number {
	const { blocks, blockNoise } = profile
	const third = Math.floor(blocks.length / 3)
	if (third < 2) return 0
	const start = meanOf(blocks, 0, third)
	const middle = meanOf(blocks, third, blocks.length - third)
	const end = meanOf(blocks, blocks.length - third, blocks.length)
	const descending = start > middle && middle > end
	const ascending = end > middle && middle > start
	if (!descending && !ascending) return 0
	const high = descending ? start : end
	const low = descending ? end : start
	if (!(high - low >= PROFILE_SIGNIFICANCE * blockNoise)) return 0
	let peak = 0
	for (let index = 0; index < blocks.length; index++) if (blocks[index] > peak) peak = blocks[index]
	const ratio = high / Math.max(low, 2 * blockNoise, peak * 0.05)
	return rising(ratio, 1.5, 3) * rising((high - low) / peak, 0.25, 0.6)
}

// Regularity of repeated bright knots along the bins. A steady, tapered, or noise-dominated trail scores zero.
function strobeScore(profile: TrailProfile): number {
	const { bins, binNoise } = profile
	const reference = quantile(bins, 0.9)
	if (!(reference >= STROBE_SIGNIFICANCE * binNoise)) return 0

	const high = reference * 0.45
	const gaps: number[] = []
	let runs = 0
	let highCount = 0
	let inRun = false
	let lastStart = -1

	for (let index = 0; index < bins.length; index++) {
		if (bins[index] >= high) {
			highCount++

			if (!inRun) {
				if (lastStart >= 0) gaps.push(index - lastStart)
				lastStart = index
				runs++
				inRun = true
			}
		} else {
			inRun = false
		}
	}

	const duty = highCount / bins.length
	if (runs < 3 || gaps.length < 2 || !(duty >= 0.08 && duty <= 0.75)) return 0
	return falling(standardDeviationOf(gaps) / meanOf(gaps), 0.1, 0.5)
}

// Stars that may anchor a diffraction spike: bright enough and among the brightest BRIGHT_STAR_QUANTILE of the
// supplied stars by flux. Undefined without stars.
function brightStars(stars: readonly StreakClassificationStar[] | undefined): readonly StreakClassificationStar[] | undefined {
	if (stars === undefined || stars.length === 0) return undefined
	const threshold = quantile(
		Float64Array.from(stars, (star) => star.flux),
		BRIGHT_STAR_QUANTILE,
	)
	return stars.filter((star) => star.snr >= BRIGHT_STAR_SNR && star.flux >= threshold)
}

// True when a bright star lies on the trail axis at its middle (a symmetric spike) or at one of its ends (a spike on one
// side). A trail that reaches the frame border at both ends crosses the field and is never a spike of one star.
function anchoredToBrightStar(streak: Streak, stars: readonly StreakClassificationStar[], size: FrameSize | undefined): boolean {
	if (size !== undefined && nearBorder(streak.start.x, streak.start.y, streak, size) && nearBorder(streak.end.x, streak.end.y, streak, size)) return false
	const length = streak.length
	if (!(length > 0)) return false
	const ux = (streak.end.x - streak.start.x) / length
	const uy = (streak.end.y - streak.start.y) / length
	const across = Math.max(2.5, streak.width)
	const along = Math.max(3 * streak.width, ANCHOR_FRACTION * length)

	for (let index = 0; index < stars.length; index++) {
		const x = stars[index].x - streak.start.x
		const y = stars[index].y - streak.start.y
		if (Math.abs(x * uy - y * ux) > across) continue
		const t = x * ux + y * uy
		if (Math.abs(t) <= along || Math.abs(t - length) <= along || Math.abs(t - length / 2) <= along) return true
	}

	return false
}

// True when a point lies within the streak's width (plus a pixel) of a frame border.
function nearBorder(x: number, y: number, streak: Streak, size: FrameSize): boolean {
	const margin = Math.max(streak.width, 2) + 1
	return x <= margin || y <= margin || x >= size.width - 1 - margin || y >= size.height - 1 - margin
}

// True when another peer crosses the same bright star on a clearly different axis.
function sharesBrightStarWithAnotherAxis(streak: Streak, peers: readonly Streak[], stars: readonly StreakClassificationStar[]): boolean {
	for (let starIndex = 0; starIndex < stars.length; starIndex++) {
		if (!starOnStreak(stars[starIndex], streak)) continue

		for (let peerIndex = 0; peerIndex < peers.length; peerIndex++) {
			const peer = peers[peerIndex]
			if (peer !== streak && streakAxialAngleDistance(peer.angle, streak.angle) > SPIKE_SEPARATION && starOnStreak(stars[starIndex], peer)) return true
		}
	}

	return false
}

// True when the star center lies within the transverse tolerance of the finite segment.
// The test uses the endpoints directly, so it does not depend on which way the axial angle points.
function starOnStreak(star: StreakClassificationStar, streak: Streak): boolean {
	const dx = streak.end.x - streak.start.x
	const dy = streak.end.y - streak.start.y
	const lengthSquared = dx * dx + dy * dy
	const tolerance = Math.max(2.5, streak.width)
	if (!(lengthSquared > 0)) return Math.hypot(star.x - streak.start.x, star.y - streak.start.y) <= tolerance
	const projection = ((star.x - streak.start.x) * dx + (star.y - streak.start.y) * dy) / lengthSquared
	const margin = tolerance / Math.sqrt(lengthSquared)
	if (!(projection >= -margin && projection <= 1 + margin)) return false
	const closestX = streak.start.x + Math.min(1, Math.max(0, projection)) * dx
	const closestY = streak.start.y + Math.min(1, Math.max(0, projection)) * dy
	return Math.hypot(star.x - closestX, star.y - closestY) <= tolerance
}

// Field score for one streak from a tracking snapshot. The snapshot's spatially guarded score limits it; a missing
// angle or median trail length leaves it ambiguous, and a mismatched angle or scale returns nothing.
function trackingSnapshotScore(streak: Streak, context: Readonly<StreakClassificationContext>): { readonly score: number; readonly identifies: boolean } | undefined {
	const tracking = context.tracking
	if (tracking === undefined || !(tracking.usableStarCount >= MIN_TRACKING_STARS)) return undefined
	const field = rising(tracking.elongatedFraction, 0.4, 0.7) * rising(tracking.directionCoherence, 0.65, 0.9) * tracking.score
	if (!(field > 0)) return undefined
	if (tracking.angle === undefined) return { score: field, identifies: false }
	if (streakAxialAngleDistance(streak.angle, tracking.angle) > TRACK_ALIGNMENT) return undefined
	if (tracking.medianTrail === undefined) return { score: field, identifies: false }
	const scale = trailScaleScore(streak.length, tracking.medianTrail)
	if (!(scale > 0)) return undefined
	return { score: field * scale, identifies: true }
}

// One when `length` is within a factor of two of `medianTrail`, falling to zero by a factor of six.
function trailScaleScore(length: number, medianTrail: number): number {
	if (!(medianTrail > 0) || !(length > 0)) return 0
	return falling(Math.abs(Math.log(length / medianTrail)), TRAIL_SCALE_AGREE, TRAIL_SCALE_REJECT)
}

// Field score from elongated stars spread over at least three image quadrants. Round stars do not fill a quadrant.
// Identifying also requires at least MIN_FIELD_STARS measured trail lengths whose median matches this streak.
function starFieldScore(streak: Streak, context: Readonly<StreakClassificationContext>, size: FrameSize | undefined): { readonly score: number; readonly identifies: boolean } | undefined {
	const stars = context.stars
	if (stars === undefined || size === undefined) return undefined

	let usable = 0
	let elongated = 0
	let cosine = 0
	let sine = 0
	let weight = 0
	const quadrants = [false, false, false, false]
	const trailLengths: number[] = []

	for (let index = 0; index < stars.length; index++) {
		const star = stars[index]
		if (!(star.snr >= FIELD_STAR_SNR)) continue
		usable++
		if (!((star.elongation ?? 1) >= ELONGATED_STAR) || star.theta === undefined) continue
		elongated++
		quadrants[(star.x >= size.width * 0.5 ? 1 : 0) + (star.y >= size.height * 0.5 ? 2 : 0)] = true
		if (star.trailLength !== undefined && star.trailLength > 0) trailLengths.push(star.trailLength)
		const sampleWeight = Math.min(star.snr, 50)
		cosine += sampleWeight * Math.cos(2 * star.theta)
		sine += sampleWeight * Math.sin(2 * star.theta)
		weight += sampleWeight
	}

	let occupied = 0
	for (let index = 0; index < quadrants.length; index++) if (quadrants[index]) occupied++
	if (!(usable >= MIN_FIELD_STARS) || !(elongated >= MIN_FIELD_STARS) || !(weight > 0) || occupied < 3) return undefined
	const angle = normalizeStreakAngle(0.5 * Math.atan2(sine / weight, cosine / weight))
	if (streakAxialAngleDistance(streak.angle, angle) > TRACK_ALIGNMENT) return undefined
	const field = rising(elongated / usable, 0.4, 0.7) * rising(Math.min(1, Math.hypot(cosine / weight, sine / weight)), 0.65, 0.9)
	if (!(field > 0)) return undefined
	if (trailLengths.length < MIN_FIELD_STARS) return { score: field, identifies: false }
	const scale = trailScaleScore(streak.length, medianBySelectionOf(trailLengths))
	if (!(scale > 0)) return undefined
	return { score: field * scale, identifies: true }
}

// Score for one thin row or column that reaches both opposite sensor borders. A short, interior, or diagonal trail scores zero.
function sensorLineScore(streak: Streak, size: FrameSize): number {
	const toHorizontal = streakAxialAngleDistance(streak.angle, 0)
	const toVertical = streakAxialAngleDistance(streak.angle, PIOVERTWO)
	const horizontal = toHorizontal <= toVertical
	if (!reachesOppositeBorders(streak, horizontal, size.width, size.height)) return 0
	const span = streak.length / (horizontal ? size.width : size.height)
	return falling(Math.min(toHorizontal, toVertical), deg(0.4), deg(2)) * falling(streak.width, 1.5, 3.5) * rising(span, 0.75, 0.92) * rising(streak.linearity, 0.9, 0.98) * rising(streak.coverage, 0.85, 0.97)
}

// True when the endpoints reach both borders of the streak's axis, within its width or residual.
function reachesOppositeBorders(streak: Streak, horizontal: boolean, width: number, height: number): boolean {
	const tolerance = Math.max(streak.width, streak.rmsResidual, 1)

	if (horizontal) {
		const minX = Math.min(streak.start.x, streak.end.x)
		const maxX = Math.max(streak.start.x, streak.end.x)
		return minX <= tolerance && maxX >= width - 1 - tolerance
	} else {
		const minY = Math.min(streak.start.y, streak.end.y)
		const maxY = Math.max(streak.start.y, streak.end.y)
		return minY <= tolerance && maxY >= height - 1 - tolerance
	}
}

// Score when at least one earlier frame repeats this sensor locus. Motion between frames scores zero.
function persistenceScore(streak: Streak, frames: readonly StreakTemporalFrame[]): number {
	let matches = 0

	for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
		const prior = frames[frameIndex].streaks

		for (let streakIndex = 0; streakIndex < prior.length; streakIndex++) {
			if (sameSensorLocus(streak, prior[streakIndex])) {
				matches++
				break
			}
		}
	}

	if (matches === 0) return 0
	return matches >= 2 ? 1 : 0.95
}

// True when two streaks share an axis, a centerline, and most of the shorter segment.
function sameSensorLocus(first: Streak, second: Streak): boolean {
	if (streakAxialAngleDistance(first.angle, second.angle) > SENSOR_ANGLE) return false
	if (streakLineDistance(second.center, first.angle, lineRho(first)) > Math.max(SENSOR_LOCUS_PIXELS, 0.5 * (first.width + second.width))) return false
	const shorter = Math.min(first.length, second.length)
	if (!(shorter > 0)) return false
	return streakSegmentProjectionRelation(first, second, first.angle).overlap >= 0.6 * shorter
}

// Normal-form rho of the streak axis, using its measured center, in pixels.
function lineRho(streak: Streak): number {
	const { normal } = streakLineVectors(streak.angle)
	return streak.center.x * normal.x + streak.center.y * normal.y
}

// Best geometric match among caller-supplied tracks, ignoring weak scores.
function bestTrack(observed: CelestialStreakTrack, tracks: readonly PredictedStreakTrack[] | undefined, exposure: PredictedTrackWindow | undefined): StreakCueMatch | undefined {
	if (tracks === undefined || tracks.length === 0) return undefined

	let best: StreakCueMatch | undefined

	for (let index = 0; index < tracks.length; index++) {
		const comparison = matchPredictedStreakTrack(observed, tracks[index], exposure)
		if (comparison === undefined || !(comparison.score > 0.05)) continue
		if (best === undefined || comparison.score > best.score) best = withId(comparison.score, tracks[index].id)
	}

	return best
}

// Best radiant whose great circle the trail lies on. A still frame has no motion arrow, so either extension of the
// great circle is accepted. Undefined when no radiant is compatible.
function bestRadiant(observed: CelestialStreakTrack, radiants: readonly MeteorRadiantCandidate[] | undefined): StreakCueMatch | undefined {
	if (radiants === undefined || radiants.length === 0) return undefined
	const track: MeteorTrack = { start: { rightAscension: observed.start[0], declination: observed.start[1] }, end: { rightAscension: observed.end[0], declination: observed.end[1] } }
	let best: StreakCueMatch | undefined

	for (let index = 0; index < radiants.length; index++) {
		const radiant = radiants[index]
		const association = associateMeteorTrack(radiant, track, { maximumCrossTrackError: RADIANT_GATE, requireDirectionCompatibility: false })
		if (!association.compatible) continue
		const score = falling(association.crossTrackError, deg(0.2), RADIANT_GATE)
		if (score > 0 && (best === undefined || score > best.score)) best = withId(score, radiant.id)
	}

	return best
}

// Builds one match, omitting an identifier the caller did not supply.
function withId(score: number, id: string | number | undefined): StreakCueMatch {
	return id === undefined ? { score } : { score, id }
}

// Exposure window in the start time's timescale. A non-positive duration disables the comparison.
function exposureWindow(context: Readonly<StreakClassificationContext>): PredictedTrackWindow | undefined {
	const start = context.startTime
	if (start === undefined || context.exposure === undefined || !(context.exposure > 0)) return undefined
	return { start, end: { day: start.day, fraction: start.fraction + context.exposure / DAYSEC, scale: start.scale } }
}

// Dimensions of a frame, in pixels.
interface FrameSize {
	// Width, in pixels.
	readonly width: number
	// Height, in pixels.
	readonly height: number
}

// Positive image dimension pair, or undefined when the context has no frame.
function frameSize(image: Image | undefined): FrameSize | undefined {
	if (image === undefined) return undefined
	const { width, height } = image.metadata
	if (!(width > 0) || !(height > 0)) return undefined
	return { width, height }
}

// Bilinear sample at a received-image position, or undefined outside the frame. Three-channel frames use green;
// other frames use the mean of the stored channels.
function sampleLuminance(image: Image, x: number, y: number): number | undefined {
	const { width, height, channels, stride } = image.metadata
	if (!(x >= 0 && y >= 0 && x <= width - 1 && y <= height - 1)) return undefined

	const x0 = Math.floor(x)
	const y0 = Math.floor(y)
	const x1 = Math.min(width - 1, x0 + 1)
	const y1 = Math.min(height - 1, y0 + 1)
	const tx = x - x0
	const ty = y - y0

	function sample(px: number, py: number) {
		const index = py * stride + px * channels
		if (channels === 1) return image.raw[index]
		if (channels === 3) return image.raw[index + 1]
		let sum = 0
		for (let channel = 0; channel < channels; channel++) sum += image.raw[index + channel]
		return sum / channels
	}

	const value = sample(x0, y0) * (1 - tx) * (1 - ty) + sample(x1, y0) * tx * (1 - ty) + sample(x0, y1) * (1 - tx) * ty + sample(x1, y1) * tx * ty
	return Number.isFinite(value) ? value : undefined
}
