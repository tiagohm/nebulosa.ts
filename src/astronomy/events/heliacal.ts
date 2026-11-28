import { DEG2RAD, ONE_SECOND, TAU } from '../../core/constants'
import { brentRoot } from '../../math/numerical/optimization'
import { type Angle, normalizePI } from '../../math/units/angle'
import { equatorial, type PositionOverTime } from '../coordinates/astrometry'
import { equatorialFromJ2000 } from '../coordinates/coordinate'
import { type GeographicPosition, localSiderealTime } from '../observer/location'
import { type Time, timeShift, timeSubtract } from '../time/time'
import { altitudeOf, STANDARD_HORIZON } from './horizon'
import type { TimeSearchOptions } from './search'

// Classical heliacal phenomena: the four annual first/last-visibility events of a star or planet, using an
// arcus-visionis (arc of vision) model rather than a full sky-brightness photometric model.
//
// As the Sun moves along the ecliptic, a fixed object cycles once a year through four visibility
// transitions, each defined by which horizon the object is on (rising in the east / setting in the west)
// and which twilight the event happens in (morning, just before sunrise / evening, just after sunset):
//
//   - heliacal rising   — first morning the object is seen rising in the east before dawn (emerges from the
//                          solar glare on the morning side; the famous Sothic rising of Sirius);
//   - acronychal rising — last evening the object is seen rising in the east at dusk (the opposition-side
//                          boundary, after which it rises before the sky is dark enough);
//   - heliacal setting  — last evening the object is seen setting in the west after dusk (before it is lost
//                          in the solar glare going into conjunction);
//   - cosmical setting   — first morning the object is seen setting in the west before dawn (the
//                          opposition-side boundary, symmetric to the acronychal rising).
//
// The visibility test is the arcus visionis: at the instant the object crosses the horizon (its rise or set,
// including refraction through the chosen horizon), the object is visible only if the Sun is at least
// `arcusVisionis` below the (geometric) horizon. A bright object needs a smaller depression than a faint
// one, so the arc of vision stands in for the object's brightness and the sky-brightness threshold; the
// classical value for a first-magnitude star such as Sirius is about 11 deg. This is a geometric,
// per-observer criterion (no sky-brightness integration, no extinction-vs-magnitude model), adequate for
// the calendar-scale dating these events are used for.
//
// Each event is the day the corresponding combination's visibility switches: heliacal rising and cosmical
// setting are the first visible day of the morning rise / morning set season; acronychal rising and heliacal
// setting are the last visible day of the evening rise / evening set season. Angles are radians. The window
// should span a full year and start near the object's conjunction (all four combinations invisible) so each
// season's boundary falls inside it. Circumpolar or never-rising objects have no phases.
//
// heliacalTransitions reports every switch of every combination instead, over any number of seasons: the first
// and last visible day of each run. It is the form a planet needs, whose seasons repeat several times a year and
// whose inner members are seen setting in the evening and rising in the morning (evening first and last, morning
// first and last visibility).
//
// Each day is scanned on the object's and the Sun's places of date at its start and its end, interpolated linearly
// in between, so a day costs two precessions per body instead of one per altitude: the curvature of the Sun's and the
// planets' motion over a day moves an altitude by about 0.001 deg, which suits stars and planets but not the Moon. The
// crossings of the days whose Sun depression lies within VISIBILITY_MARGIN of the arc of vision, and of every reported
// transition, are refined on the exact altitudes, so a reported instant and depression are exact.

// One of the four classical heliacal phenomena.
export type HeliacalPhaseKind = 'heliacalRising' | 'acronychalRising' | 'heliacalSetting' | 'cosmicalSetting'

// A located heliacal phenomenon: the transition day, the object's horizon-crossing instant, and the arc of
// vision realized there.
export interface HeliacalPhase {
	// Which of the four phenomena this is.
	readonly kind: HeliacalPhaseKind
	// Instant of the object's rise (rising phenomena) or set (setting phenomena) on the transition day.
	readonly time: Time
	// Sun depression below the geometric horizon at that crossing, radians; at least `arcusVisionis`.
	readonly arcusVisionis: Angle
}

// Options for the heliacal-phase scan.
export interface HeliacalPhaseOptions extends TimeSearchOptions {
	// Required Sun depression below the horizon for the object to be visible at its crossing, radians.
	// Defaults to 11 deg, the classical arc of vision of a first-magnitude star. Larger values (fainter
	// object, worse sky) push first visibility later and last visibility earlier.
	readonly arcusVisionis?: Angle
	// Horizon altitude the object's rise/set is measured against, radians. Defaults to STANDARD_HORIZON
	// (point-source refraction at the sea horizon).
	readonly horizon?: Angle
}

// Default arc of vision: 11 deg, the classical value for a first-magnitude star (e.g. Sirius).
const DEFAULT_ARCUS_VISIONIS: Angle = 11 * DEG2RAD

// Default coarse step of a day's crossing scan, days (one hour).
const DEFAULT_STEP = 1 / 24

// Default refinement tolerance of a crossing, days (about 0.09 s).
const DEFAULT_TOLERANCE = 1e-6

// Half-width of the bracket around an interpolated crossing searched on the exact altitudes, days (about 7 minutes).
const REFINE_BRACKET = 0.005

// Band around the arc of vision (radians, 0.05 deg) within which a day's visibility is decided on the exact altitudes
// rather than the interpolated ones, fifty times the interpolation's error.
const VISIBILITY_MARGIN = 0.05 * DEG2RAD

// Local sidereal rate, radians per day of mean solar time.
const SIDEREAL_RATE = TAU * 1.00273790935

// Which horizon crossing a visibility season is about: the object's rise or its set.
export type HeliacalCrossing = 'rise' | 'set'

// Which twilight a visibility season is in: the morning, before sunrise, or the evening, after sunset.
export type HeliacalTwilight = 'morning' | 'evening'

// A switch of a visibility season: its first or last visible day.
export interface HeliacalTransition {
	readonly crossing: HeliacalCrossing
	readonly twilight: HeliacalTwilight
	// Whether the day is the first visible one of a run or the last.
	readonly transition: 'first' | 'last'
	// Instant of the object's crossing on that day.
	readonly time: Time
	// Sun depression below the geometric horizon at that crossing, radians; at least the arc of vision.
	readonly arcusVisionis: Angle
}

// Per-day visibility of one horizon crossing (a rise or a set) in one twilight (morning or evening).
interface CrossingSample {
	// Whether the object is above the arc-of-vision threshold at the crossing this day.
	readonly visible: boolean
	// Instant of the crossing this day, when it exists and belongs to this combination.
	readonly time?: Time
	// Sun depression below the horizon at the crossing, radians.
	readonly depression: number
	// Whether the instant and the depression come from the exact altitudes rather than the interpolated ones.
	readonly exact: boolean
}

// A not-visible placeholder for a day whose crossing is absent or belongs to the other twilight.
const ABSENT: CrossingSample = { visible: false, depression: 0, exact: true }

// A body's place of date over one day: its right ascension and declination at the start and their change over the day.
interface DayTrack {
	readonly rightAscension: number
	readonly declination: number
	readonly rightAscensionChange: number
	readonly declinationChange: number
}

// The track of a body over the day from `time`, from its J2000 directions at the start and the end of the day.
function dayTrack(directionAt: PositionOverTime, time: Time): DayTrack {
	const end = timeShift(time, 1)
	const [ra0, dec0] = equatorial(directionAt(time))
	const [ra1, dec1] = equatorial(directionAt(end))
	const [rightAscension, declination] = equatorialFromJ2000(ra0, dec0, time)
	const [endRightAscension, endDeclination] = equatorialFromJ2000(ra1, dec1, end)
	return { rightAscension, declination, rightAscensionChange: normalizePI(endRightAscension - rightAscension), declinationChange: endDeclination - declination }
}

// Geometric altitude of a body on its day track at `x` days after the start, from the local apparent sidereal time
// at the start and the site's latitude.
function trackAltitude(track: DayTrack, siderealTime: number, latitude: number, x: number) {
	const declination = track.declination + track.declinationChange * x
	const hourAngle = siderealTime + SIDEREAL_RATE * x - track.rightAscension - track.rightAscensionChange * x
	return Math.asin(Math.max(-1, Math.min(1, Math.sin(latitude) * Math.sin(declination) + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle))))
}

// The first rising and the first setting of an altitude through `horizon` in [0, 1] days, scanned at `step` days and
// located by bisection, as days after the start.
function dayCrossings(altitudeAt: (x: number) => number, horizon: number, step: number) {
	let rise: number | undefined
	let set: number | undefined
	let previous = altitudeAt(0) - horizon

	for (let x = step; ; x = Math.min(1, x + step)) {
		const current = altitudeAt(x) - horizon

		if (previous <= 0 !== current <= 0) {
			let low = x - step
			let high = x
			const rising = current > 0

			for (let k = 0; k < 30; k++) {
				const middle = (low + high) / 2
				if (altitudeAt(middle) - horizon > 0 === rising) high = middle
				else low = middle
			}

			if (rising) rise ??= (low + high) / 2
			else set ??= (low + high) / 2
		}

		previous = current
		if (x >= 1) break
	}

	return { rise, set }
}

// Classifies a horizon crossing as morning (Sun ascending toward sunrise) or evening (Sun descending after sunset) and
// measures the Sun's depression there, on the exact altitudes. Returns undefined when the crossing does not exist.
function classifyCrossing(sun: PositionOverTime, location: GeographicPosition, crossing: Time | undefined, arcusVisionis: Angle): { morning: boolean; sample: CrossingSample } | undefined {
	if (crossing === undefined) return undefined
	const altitude = altitudeOf(sun(crossing), crossing, location)
	// Sun ascending one second later means dawn (morning); descending means dusk (evening).
	const later = timeShift(crossing, ONE_SECOND)
	const morning = altitudeOf(sun(later), later, location) > altitude
	const depression = -altitude
	return { morning, sample: { visible: depression >= arcusVisionis, time: crossing, depression, exact: true } }
}

// The exact crossing of the object near `x` days after `dayStart`: the root of its exact altitude minus the horizon
// in a bracket around the interpolated one, or the interpolated one when the bracket holds no root.
function exactCrossing(body: PositionOverTime, location: GeographicPosition, dayStart: Time, x: number, horizon: number, tolerance: number): Time {
	const f = (y: number) => {
		const t = timeShift(dayStart, y)
		return altitudeOf(body(t), t, location) - horizon
	}

	const low = x - REFINE_BRACKET
	const high = x + REFINE_BRACKET
	if (f(low) > 0 === f(high) > 0) return timeShift(dayStart, x)
	return timeShift(dayStart, brentRoot(f, low, high, { tolerance }).root)
}

// The visibility of each (crossing, twilight) combination on each day of a scan.
interface DaySamples {
	readonly morningRise: CrossingSample[]
	readonly eveningRise: CrossingSample[]
	readonly morningSet: CrossingSample[]
	readonly eveningSet: CrossingSample[]
	// Makes a sample exact: its crossing refined and its Sun depression measured on the exact altitudes.
	readonly exact: (sample: CrossingSample) => CrossingSample
}

// Scans `days` days from `start` for the visibility of the object's rise and set in each twilight. Each crossing is
// found and classified on the day tracks, and refined on the exact altitudes when its Sun depression lies within
// VISIBILITY_MARGIN of the arc of vision.
function scanDays(body: PositionOverTime, sun: PositionOverTime, location: GeographicPosition, start: Time, days: number, arcusVisionis: Angle, horizon: Angle, step: number, tolerance: number): DaySamples {
	const out: DaySamples = {
		morningRise: [],
		eveningRise: [],
		morningSet: [],
		eveningSet: [],
		exact: (sample) => {
			if (sample.exact || sample.time === undefined) return sample
			return classifyCrossing(sun, location, exactCrossing(body, location, sample.time, 0, horizon, tolerance), arcusVisionis)?.sample ?? sample
		},
	}

	for (let d = 0; d < days; d++) {
		const dayStart = timeShift(start, d)
		const siderealTime = localSiderealTime(dayStart, location, false)
		const bodyTrack = dayTrack(body, dayStart)
		const sunTrack = dayTrack(sun, dayStart)
		const sunAltitude = (x: number) => trackAltitude(sunTrack, siderealTime, location.latitude, x)
		const { rise, set } = dayCrossings((x) => trackAltitude(bodyTrack, siderealTime, location.latitude, x), horizon, step)

		// The sample of a crossing, exact when its depression is near the arc of vision.
		const sampleOf = (x: number | undefined) => {
			if (x === undefined) return undefined
			const depression = -sunAltitude(x)
			if (Math.abs(depression - arcusVisionis) < VISIBILITY_MARGIN) return classifyCrossing(sun, location, exactCrossing(body, location, dayStart, x, horizon, tolerance), arcusVisionis)
			const morning = sunAltitude(x + ONE_SECOND) > -depression
			return { morning, sample: { visible: depression >= arcusVisionis, time: timeShift(dayStart, x), depression, exact: false } }
		}

		const risen = sampleOf(rise)
		const sat = sampleOf(set)
		// A crossing feeds only its own twilight bucket; the others get the not-visible placeholder.
		out.morningRise.push(risen && risen.morning ? risen.sample : ABSENT)
		out.eveningRise.push(risen && !risen.morning ? risen.sample : ABSENT)
		out.morningSet.push(sat && sat.morning ? sat.sample : ABSENT)
		out.eveningSet.push(sat && !sat.morning ? sat.sample : ABSENT)
	}

	return out
}

// First day a season becomes visible: the first interior day that is visible with its previous day not
// visible. Day 0 is skipped because its predecessor is outside the window, so a season already underway at
// the window start is not mistaken for a transition.
function firstOnset(samples: readonly CrossingSample[]): CrossingSample | undefined {
	for (let d = 1; d < samples.length; d++) {
		if (samples[d].visible && !samples[d - 1].visible) return samples[d]
	}
	return undefined
}

// Last day a season stays visible: the last interior day that is visible with its next day not visible. The
// final day is skipped because its successor is outside the window, so a season still open at the window end
// is not mistaken for a transition.
function lastOffset(samples: readonly CrossingSample[]): CrossingSample | undefined {
	for (let d = samples.length - 2; d >= 0; d--) {
		if (samples[d].visible && !samples[d + 1].visible) return samples[d]
	}
	return undefined
}

// Whether an instant lies inside [start, stop].
function inside(time: Time | undefined, start: Time, stop: Time): time is Time {
	return time !== undefined && timeSubtract(time, start) >= 0 && timeSubtract(stop, time) >= 0
}

function HeliacalPhaseComparator(a: HeliacalPhase, b: HeliacalPhase) {
	return timeSubtract(a.time, b.time)
}

// Computes the four classical heliacal phenomena of an object over a time window, from one observer.
//
// `body` and `sun` return the geocentric J2000/ICRS direction toward the object and the Sun at a time (the
// natural output of the VSOP/ELP ephemerides and of icrs()); only the directions are used. `location` is
// the observer. The window [`start`, `stop`] should span a full year starting near the object's conjunction.
//
// Each day, the object's first rise and first set (through `horizon`) are found on the day tracks (`step` is the
// coarse scan of a day, one hour by default, and `tolerance` the refinement of a reported crossing, in days); each
// crossing is classified into morning or evening from the Sun's motion and tested against the arc of vision. The
// morning-rise and morning-set seasons yield the heliacal rising and cosmical setting at their first visible day; the
// evening-rise and evening-set seasons yield the acronychal rising and heliacal setting at their last visible day.
// Only the phenomena whose transition falls inside the window are returned; results are chronological. A circumpolar
// or never-rising object returns none.
export function heliacalPhases(body: PositionOverTime, sun: PositionOverTime, location: GeographicPosition, start: Time, stop: Time, { arcusVisionis = DEFAULT_ARCUS_VISIONIS, horizon = STANDARD_HORIZON, step = DEFAULT_STEP, tolerance = DEFAULT_TOLERANCE }: HeliacalPhaseOptions = {}): HeliacalPhase[] {
	const span = timeSubtract(stop, start)
	if (span <= 0) return []

	const samples = scanDays(body, sun, location, start, Math.ceil(span), arcusVisionis, horizon, step, tolerance)
	const phases: HeliacalPhase[] = []

	function add(kind: HeliacalPhaseKind, found: CrossingSample | undefined) {
		// The last scanned day's crossing can fall past `stop`; drop a transition outside the requested window.
		if (found === undefined) return
		const sample = samples.exact(found)
		if (inside(sample.time, start, stop)) phases.push({ kind, time: sample.time, arcusVisionis: sample.depression })
	}

	add('heliacalRising', firstOnset(samples.morningRise))
	add('cosmicalSetting', firstOnset(samples.morningSet))
	add('acronychalRising', lastOffset(samples.eveningRise))
	add('heliacalSetting', lastOffset(samples.eveningSet))

	phases.sort(HeliacalPhaseComparator)

	return phases
}

// Computes every first and last visible day of every (crossing, twilight) season of an object over a time window,
// from one observer, with the same inputs, scan and arc-of-vision test as heliacalPhases. A run of visible days open
// at the window's start or end has no transition there, and a transition whose crossing falls outside [start, stop] is
// dropped. Results are chronological; the instants and depressions are exact.
export function heliacalTransitions(body: PositionOverTime, sun: PositionOverTime, location: GeographicPosition, start: Time, stop: Time, { arcusVisionis = DEFAULT_ARCUS_VISIONIS, horizon = STANDARD_HORIZON, step = DEFAULT_STEP, tolerance = DEFAULT_TOLERANCE }: HeliacalPhaseOptions = {}): HeliacalTransition[] {
	const span = timeSubtract(stop, start)
	if (span <= 0) return []

	const samples = scanDays(body, sun, location, start, Math.ceil(span), arcusVisionis, horizon, step, tolerance)
	const transitions: HeliacalTransition[] = []
	const seasons = [
		['rise', 'morning', samples.morningRise],
		['rise', 'evening', samples.eveningRise],
		['set', 'morning', samples.morningSet],
		['set', 'evening', samples.eveningSet],
	] as const

	for (const [crossing, twilight, days] of seasons) {
		for (let d = 1; d < days.length; d++) {
			const before = days[d - 1]
			const after = days[d]
			if (before.visible === after.visible) continue
			const sample = samples.exact(after.visible ? after : before)
			if (inside(sample.time, start, stop)) transitions.push({ crossing, twilight, transition: after.visible ? 'first' : 'last', time: sample.time, arcusVisionis: sample.depression })
		}
	}

	return transitions.sort((a, b) => timeSubtract(a.time, b.time))
}
