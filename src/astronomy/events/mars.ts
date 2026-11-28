import { TAU } from '../../core/constants'
import { type Vec3, vecCross, vecDot, vecNormalize } from '../../math/linear-algebra/vec3'
import { type Angle, normalizeAngle } from '../../math/units/angle'
import { MARS_ROTATION, subObserverPoint } from '../bodies/orientation'
import { type Time, timeShift, timeSubtract, timeYMD, Timescale } from '../time/time'
import { planetPole } from './satellites.geometry'
import { searchRoots } from './search'

// Martian central meridian, season and year. The central meridian is the west-positive planetographic longitude of the
// sub-observer point on the IAU MARS_ROTATION frame, the convention of the amateur (BAA, ALPO) and almanac tables. The
// areocentric solar longitude Ls is the longitude of the Sun as seen from Mars, measured in Mars's orbital plane from
// the Martian northern vernal equinox in the sense of the orbital motion, built geometrically from Mars's heliocentric
// state and the IAU pole, so it is coherent with whatever ephemeris gives the state: the equinox is the direction of
// the Sun when it crosses Mars's equator going north. The Mars Year is the count of Ls = 0 crossings in the Clancy et
// al. (2000) convention, Mars Year 1 beginning on 1955 April 11. Angles are radians.

// Mean length of the Martian tropical year in days, the spacing of the Ls = 0 crossings (Allison & McEwen 2000).
const MARS_TROPICAL_YEAR = 686.9726

// Half-width in days of the window searched around a predicted Ls = 0 crossing: the crossings stay within a few days
// of the mean spacing, since the equinox moves slowly.
const EQUINOX_WINDOW = 20

// Step in days of the Ls = 0 search, far below the half-year between the roots of sin Ls.
const EQUINOX_STEP = 5

// Start of Mars Year 1 in the Clancy et al. (2000) convention: Ls = 0 on 1955 April 11 (TDB, to the day).
const MARS_YEAR_ONE = timeYMD(1955, 4, 11, 0, Timescale.TDB)

// Computes the central meridian of Mars seen by an observer: the west-positive planetographic longitude of the
// sub-observer point, in [0, TAU). `marsToObserver` is the vector from Mars's centre to the observer (AU, ICRF), whose
// length sets the light-time delay of the rotation; it increases by about 350.9 deg per day.
export function marsCentralMeridian(time: Time, marsToObserver: Vec3): Angle {
	return normalizeAngle(TAU - subObserverPoint(MARS_ROTATION, time, marsToObserver).longitude)
}

// Computes the areocentric solar longitude Ls of Mars (radians, [0, TAU)) from Mars's heliocentric position and
// velocity (Sun to Mars, AU and AU/day, ICRF) at a time: 0 at the northern spring equinox, π/2 at the northern summer
// solstice, π at the autumn equinox, 3π/2 at the winter solstice. The orbit normal is r × v, the equinox the unit
// vector along pole × normal, and Ls the angle from the equinox to the Sun's direction −r about the normal. The pole is
// evaluated at `time`; its slow drift and the planetary perturbations of the osculating plane are part of the result.
export function marsSolarLongitude(time: Time, position: Vec3, velocity: Vec3): Angle {
	const normal = vecNormalize(vecCross(position, velocity))
	const equinox = vecNormalize(vecCross(planetPole(MARS_ROTATION, time), normal))
	const sun: Vec3 = [-position[0], -position[1], -position[2]]
	return normalizeAngle(Math.atan2(vecDot(vecCross(equinox, sun), normal), vecDot(equinox, sun)))
}

// A Mars Year and when it began.
export interface MarsYear {
	// Mars Year number in the Clancy et al. (2000) convention; Mars Year 1 began on 1955 April 11.
	readonly year: number
	// The Ls = 0 crossing that began it, the latest at or before the instant.
	readonly start: Time
}

// Finds the Mars Year holding an instant: the Ls = 0 crossing at or before it, searched as a root of sin Ls with cos Ls
// positive within EQUINOX_WINDOW days of the crossing the mean tropical year predicts, and its count from Mars Year 1.
// `solarLongitudeAt` gives Ls at a time (marsSolarLongitude of a state). Returns undefined when no crossing is found
// near the prediction, which the mean year rules out for 1600-2400.
export function marsYear(time: Time, solarLongitudeAt: (time: Time) => Angle): MarsYear | undefined {
	const elapsed = timeSubtract(time, MARS_YEAR_ONE)
	const predicted = Math.floor(elapsed / MARS_TROPICAL_YEAR)

	// The crossing near the start of the n-th year after Mars Year 1 (n = 0 for Mars Year 1).
	const crossing = (n: number) => {
		const centre = timeShift(MARS_YEAR_ONE, n * MARS_TROPICAL_YEAR)
		const roots = searchRoots((t) => Math.sin(solarLongitudeAt(t)), timeShift(centre, -EQUINOX_WINDOW), timeShift(centre, EQUINOX_WINDOW), { step: EQUINOX_STEP })
		return roots.find((t) => Math.cos(solarLongitudeAt(t)) > 0)
	}

	for (const n of [predicted + 1, predicted, predicted - 1]) {
		const start = crossing(n)
		if (start !== undefined && timeSubtract(time, start) >= 0) return { year: n + 1, start }
	}

	return undefined
}
