import { AU_KM, DAYSPERJC, DEG2RAD, J2000 } from '../../../../core/constants'
import { matTransposeMulVec } from '../../../../math/linear-algebra/mat3'
import type { MutVec3 } from '../../../../math/linear-algebra/vec3'
import { bodyFixedMatrix, PLUTO_ROTATION, type RotationElements, TRITON_ROTATION } from '../../../bodies/orientation'
import type { PositionAndVelocityMut } from '../../../coordinates/astrometry'
import { type Time, tdb, timeShift } from '../../../time/time'

// Display-grade theories of two synchronous satellites, Triton (relative to Neptune's centre) and Charon (relative
// to Pluto's centre), built on the IAU WGCCRE 2015 rotation elements: a synchronous body keeps one meridian toward
// its companion, so the body-fixed frame of the IAU model carries the direction between the two centres. The
// satellite lies on a circle of the published mean orbital radius in that frame's equatorial plane, at a small
// longitude from the meridian that is linear in time and was fitted to JPL Horizons vectors (Triton NEP097/NEP098,
// Charon PLU060) sampled every 97 days over 1950-2050. Over that span Triton stays within 230 km of Horizons
// (0.011" at 29 AU) and Charon within 30 km (0.0013" at 32 AU); outside it the error grows with the drift of the
// IAU models. The eccentricities (below 1e-4) and the forced obliquities are neglected. Positions are AU and
// velocities AU/day in ICRF axes; velocities are central differences of the positions over VELOCITY_HALF_SPAN.
// Every call returns freshly allocated vectors.

// A satellite on a circle in the equatorial plane of a synchronous rotation model.
interface SynchronousOrbit {
	// IAU rotation elements whose +X axis points along the line of centres.
	readonly rotation: RotationElements
	// Mean orbital radius, centre to centre (AU).
	readonly radius: number
	// +1 when the satellite lies along the frame's +X axis (the planet's model), −1 when the frame is the
	// satellite's own and its planet lies along +X.
	readonly sign: 1 | -1
	// Longitude of the satellite from the frame's +X axis at J2000 TDB (radians).
	readonly longitude: number
	// Drift of that longitude (radians per Julian century TDB).
	readonly drift: number
}

// Half-width of the central difference that gives the velocity, in days (one minute): Triton, the faster of the
// two, turns about 0.04 deg in it, so the truncation error of the velocity is below 1e-7 of its value.
const VELOCITY_HALF_SPAN = 1 / 1440

// Triton: Jacobson (2009, AJ 137, 4322) mean orbital radius 354,759 km, on the equator of TRITON_ROTATION opposite
// its prime meridian, which faces Neptune; the longitude offset 2.7408 deg and drift 0.0888 deg per century were
// fitted to JPL Horizons over 1950-2050.
const TRITON_ORBIT: SynchronousOrbit = { rotation: TRITON_ROTATION, radius: 354759 / AU_KM, sign: -1, longitude: 2.7408 * DEG2RAD, drift: 0.0888 * DEG2RAD }

// Charon: Brozović et al. (2015, Icarus 246, 317) mean orbital radius 19,596 km, on the equator of PLUTO_ROTATION
// toward Pluto's prime meridian, which the IAU defines as the sub-Charon meridian; the longitude offset 1.4287 deg and
// drift 0.2842 deg per century were fitted to JPL Horizons over 1950-2050.
const CHARON_ORBIT: SynchronousOrbit = { rotation: PLUTO_ROTATION, radius: 19596 / AU_KM, sign: 1, longitude: 1.4287 * DEG2RAD, drift: 0.2842 * DEG2RAD }

// Position of the satellite relative to its planet's centre (AU, ICRF), freshly allocated.
function position(orbit: SynchronousOrbit, time: Time): MutVec3 {
	const t = tdb(time)
	const centuries = (t.day - J2000 + t.fraction) / DAYSPERJC
	const longitude = orbit.longitude + orbit.drift * centuries
	const r = orbit.sign * orbit.radius
	return matTransposeMulVec(bodyFixedMatrix(orbit.rotation, t), [r * Math.cos(longitude), r * Math.sin(longitude), 0])
}

// State of the satellite relative to its planet's centre: position AU and velocity AU/day, ICRF.
function state(orbit: SynchronousOrbit, time: Time): PositionAndVelocityMut {
	const before = position(orbit, timeShift(time, -VELOCITY_HALF_SPAN))
	const after = position(orbit, timeShift(time, VELOCITY_HALF_SPAN))
	const scale = 1 / (2 * VELOCITY_HALF_SPAN)
	return [position(orbit, time), [(after[0] - before[0]) * scale, (after[1] - before[1]) * scale, (after[2] - before[2]) * scale]]
}

// Neptunecentric state of Triton at a time of any scale: position AU and velocity AU/day, ICRF.
export function triton(time: Time): PositionAndVelocityMut {
	return state(TRITON_ORBIT, time)
}

// Plutocentric state of Charon (relative to Pluto's centre, not to the system barycenter) at a time of any scale:
// position AU and velocity AU/day, ICRF.
export function charon(time: Time): PositionAndVelocityMut {
	return state(CHARON_ORBIT, time)
}
