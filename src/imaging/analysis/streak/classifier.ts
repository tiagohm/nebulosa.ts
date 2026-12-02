import { DEFAULT_STREAK_CLASSIFIER_OPTIONS, rising, type StreakClass, type StreakClassification, type StreakClassificationContext, type StreakClassifierOptions, type StreakCue } from './classification.types'
import { evaluateStreakCues, type StreakCueEvaluation, type StreakCueMatch } from './cues'
import type { Streak } from './types'

// Classifies measured streaks from the cues of cues.ts, in two stages. An identification (a caller-supplied track or
// radiant, a field trailed along the same axis and scale, two spikes crossing at one bright star, a defective sensor
// line) decides first, because it rests on context the trail alone cannot fake. Without one, the appearance decides:
// a thin, straight, continuous trail with a level or slowly glinting profile is a satellite; regular strobes or a
// parallel twin trail are an aircraft; a narrow flare, or a taper on a broad or short trail, is a meteor. A class is
// named only when its score clears `minimumScore` and leads every competing class of its stage by `minimumMargin`;
// otherwise the streak is `unknown`. Scores are rule-based weights, not probabilities.

// A class other than `unknown`.
type NamedClass = Exclude<StreakClass, 'unknown'>

// Classes in the tie-break order used when scores are equal.
const CLASS_ORDER = ['satellite', 'airplane', 'meteor', 'movingObject', 'trackingFailure', 'opticalArtifact', 'sensorArtifact'] as const satisfies readonly NamedClass[]

// Cues that support each class, in the order reported when their strengths are equal.
const CLASS_CUES: Readonly<Record<NamedClass, readonly StreakCue[]>> = {
	satellite: ['predictedTrack', 'thin', 'straight', 'continuous', 'steady', 'glint', 'taper'],
	airplane: ['strobes', 'parallelTrails', 'broad', 'continuous'],
	meteor: ['radiant', 'flare', 'taper', 'broad'],
	movingObject: ['predictedTrack', 'short', 'thin', 'straight'],
	trackingFailure: ['fieldElongation'],
	opticalArtifact: ['spikeFamily', 'brightStar'],
	sensorArtifact: ['sensorLine', 'sensorPersistence'],
}

// Every cue, in the order reported for an unknown streak when strengths are equal.
const CUE_ORDER: readonly StreakCue[] = ['predictedTrack', 'radiant', 'fieldElongation', 'spikeFamily', 'sensorLine', 'sensorPersistence', 'brightStar', 'thin', 'broad', 'straight', 'continuous', 'steady', 'glint', 'strobes', 'flare', 'taper', 'short', 'parallelTrails']

// Smallest strength of a cue that is reported.
const REPORTED_CUE = 0.5

// Trail length, in pixels, at which a trail starts to count as long, and at which it fully does.
const LONG_LOW = 40
const LONG_HIGH = 100

// Photometric support of a satellite when the frame or the trail is too faint for a profile.
const UNPROFILED_PHOTOMETRY = 0.75

// Largest appearance score of a short PSF-wide trail or of a single bright-star anchor: below the default gate, so
// these hint at a moving object or a spike but cannot name it without an ephemeris track or a second spike.
const HINT_WEIGHT = 0.55

// Score of one candidate class.
interface Candidate {
	// Class.
	readonly class: NamedClass
	// Score in [0, 1].
	readonly score: number
	// Identifier of the matched track or radiant, if any.
	readonly id?: string | number
}

// Classifies one streak. Parallel trails and spike families depend on other streaks and need `classifyStreaks`.
export function classifyStreak(streak: Streak, context: Readonly<StreakClassificationContext> = {}, options: Readonly<StreakClassifierOptions> = {}): StreakClassification {
	return classifyStreaks([streak], context, options)[0]
}

// Classifies every streak of one frame, in input order. The streaks are each other's peers.
export function classifyStreaks(streaks: readonly Streak[], context: Readonly<StreakClassificationContext> = {}, options: Readonly<StreakClassifierOptions> = {}): readonly StreakClassification[] {
	const minimumScore = options.minimumScore ?? DEFAULT_STREAK_CLASSIFIER_OPTIONS.minimumScore
	const minimumMargin = options.minimumMargin ?? DEFAULT_STREAK_CLASSIFIER_OPTIONS.minimumMargin
	const results = new Array<StreakClassification>(streaks.length)

	for (let index = 0; index < streaks.length; index++) {
		const cues = evaluateStreakCues(streaks[index], context, streaks)
		const identified = identificationCandidates(cues)
		const leader = identified[0]
		// A strong identification decides alone, even when a competing one leaves the streak unknown.
		const chosen = leader !== undefined && leader.score >= minimumScore ? select(identified, minimumScore, minimumMargin) : select(appearanceCandidates(streaks[index], cues), minimumScore, minimumMargin)
		results[index] = chosen === undefined ? { class: 'unknown', score: 0, cues: reportedCues(cues, CUE_ORDER) } : named(chosen, cues)
	}

	return results
}

// Classes identified from context, highest first.
function identificationCandidates({ strengths, satelliteTrack, movingObjectTrack, radiant, fieldIdentifies }: StreakCueEvaluation): Candidate[] {
	const candidates: Candidate[] = []
	pushMatch(candidates, 'satellite', satelliteTrack)
	pushMatch(candidates, 'movingObject', movingObjectTrack)
	pushMatch(candidates, 'meteor', radiant)
	if (fieldIdentifies) push(candidates, 'trackingFailure', strengths.fieldElongation ?? 0)
	push(candidates, 'opticalArtifact', strengths.spikeFamily ?? 0)
	push(candidates, 'sensorArtifact', Math.max(strengths.sensorLine ?? 0, strengths.sensorPersistence ?? 0))
	return candidates.sort(compareCandidates)
}

// Classes suggested by the trail's appearance, highest first.
function appearanceCandidates(streak: Streak, { strengths, profiled, fieldIdentifies }: StreakCueEvaluation): Candidate[] {
	const cue = (name: StreakCue) => strengths[name] ?? 0
	const long = rising(streak.length, LONG_LOW, LONG_HIGH)
	const photometry = profiled ? Math.max(cue('steady'), cue('glint'), cue('taper')) : UNPROFILED_PHOTOMETRY
	// A field trailed along this axis but of unknown scale could have drawn this trail too.
	const ambiguousField = fieldIdentifies ? 0 : cue('fieldElongation')
	const satellite = Math.min(cue('thin'), cue('straight'), cue('continuous'), long, photometry) * (1 - cue('strobes')) * (1 - cue('parallelTrails')) * (1 - cue('flare')) * (1 - 0.5 * cue('brightStar')) * (1 - ambiguousField)
	// A defocused aircraft is broad and level; a broad trail that tapers or flares is a bright meteor.
	const airplane = Math.max(cue('strobes'), cue('parallelTrails'), Math.min(cue('broad'), long, cue('continuous')) * (1 - cue('taper')) * (1 - cue('flare')))
	const meteor = Math.max(cue('flare'), cue('taper') * Math.max(cue('broad'), 1 - long))
	const signal = streak.snr === undefined ? 0.6 : rising(streak.snr, 6, 15)
	const movingObject = HINT_WEIGHT * Math.min(cue('short'), cue('thin'), cue('straight')) * signal
	const candidates: Candidate[] = []
	push(candidates, 'satellite', satellite)
	push(candidates, 'airplane', airplane)
	push(candidates, 'meteor', meteor)
	push(candidates, 'movingObject', movingObject)
	push(candidates, 'opticalArtifact', HINT_WEIGHT * cue('brightStar'))
	return candidates.sort(compareCandidates)
}

// The leading candidate when it clears the score gate and leads the next one by the margin.
function select(candidates: readonly Candidate[], minimumScore: number, minimumMargin: number): Candidate | undefined {
	const leader = candidates[0]
	if (leader === undefined || !(leader.score >= minimumScore)) return undefined
	return leader.score - (candidates[1]?.score ?? 0) >= minimumMargin ? leader : undefined
}

// Classification of a named candidate with the cues that support its class.
function named(candidate: Candidate, cues: StreakCueEvaluation): StreakClassification {
	const result = { class: candidate.class, score: Math.min(1, candidate.score), cues: reportedCues(cues, CLASS_CUES[candidate.class]) }
	return candidate.id === undefined ? result : { ...result, id: candidate.id }
}

// Cues among `names` with at least REPORTED_CUE strength, strongest first; equal strengths keep the order of `names`.
function reportedCues({ strengths }: StreakCueEvaluation, names: readonly StreakCue[]): StreakCue[] {
	return names.filter((name) => (strengths[name] ?? 0) >= REPORTED_CUE).sort((left, right) => (strengths[right] ?? 0) - (strengths[left] ?? 0))
}

// Adds a positive candidate.
function push(candidates: Candidate[], kind: NamedClass, score: number): void {
	if (score > 0) candidates.push({ class: kind, score })
}

// Adds the candidate of a matched track or radiant, with its identifier.
function pushMatch(candidates: Candidate[], kind: NamedClass, match: StreakCueMatch | undefined): void {
	if (match === undefined || !(match.score > 0)) return
	candidates.push(match.id === undefined ? { class: kind, score: match.score } : { class: kind, score: match.score, id: match.id })
}

// Orders scores descending, then by the fixed class order so equal scores stay deterministic.
function compareCandidates(left: Candidate, right: Candidate): number {
	return right.score - left.score || CLASS_ORDER.indexOf(left.class) - CLASS_ORDER.indexOf(right.class)
}
