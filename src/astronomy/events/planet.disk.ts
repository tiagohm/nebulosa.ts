import { SPEED_OF_LIGHT_AU_DAY } from '../../core/constants'
import { type MutVec3, type Vec3, vecAngle, vecCross, vecDot, vecLength, vecMinus, vecNormalize } from '../../math/linear-algebra/vec3'
import type { Angle } from '../../math/units/angle'
import { subObserverPoint, type SurfacePoint, subSolarPoint } from '../bodies/orientation'
import type { SatelliteEphemeris } from '../ephemeris/satellites'
import type { Time } from '../time/time'
import { type PlanetModel, type PlanetSystemState, planetSystemState, retard, type SkyBasis, skyBasis, skyPositionAngle } from './satellites.geometry'

// Apparent disk of a planet for a geocentric observer: its angular size and oblateness, the position angle of its
// projected north pole, the sub-Earth and sub-solar points, the phase angle and illuminated fraction, the position
// angle of the bright limb, the defect of illumination, the elongation from the Sun, and the sunlit part of the disk as
// a polygon on the sky. Built on planetSystemState, so the conventions are those of satellites.geometry.ts: the
// observed instant is geocentric, the planet is light-time retarded and its pole and rotation are evaluated at the
// emission instant, the Sun is retarded for the Sun-to-planet light time, aberration is neglected, and the sky basis is
// the true equator of date (east toward increasing right ascension, north toward the true celestial pole).
//
// The planet is an oblate spheroid of the model's radii, and the sunlit polygon is exact for it under an orthographic
// projection: in the coordinates that turn the spheroid into the unit sphere (the polar axis stretched by a/b), the
// terminator and the limb are the great circles perpendicular to the stretched Sun and Earth directions, so the
// visible terminator and the sunlit limb are two half circles meeting at the two points of contact. Offsets are in
// apparent equatorial radii of the planet (east, north); angles are radians, distances AU. Every call allocates its
// results.

// Samples of each of the two half circles that bound the sunlit polygon.
const OUTLINE_SAMPLES = 48

// Below this sine of the angle between the stretched Sun and Earth directions the phase is taken as full (angle near
// zero) or new (near π), where the two great circles coincide and the points of contact are undefined.
const DEGENERATE_PHASE = 1e-9

// A point on the sky in apparent equatorial radii of the planet: east, then north.
export type PlanetDiskPoint = readonly [number, number]

// The apparent disk of a planet at an observed instant.
export interface PlanetDiskView {
	// The shared system state (TDB observed instant, retarded planet, pole, Sun, outline).
	readonly state: PlanetSystemState
	// The sky basis around the line of sight, on the true equator of date.
	readonly basis: SkyBasis
	// Geocentric distance of the planet's centre, from the Earth at the observed instant to the planet at its emission
	// instant (AU).
	readonly distance: number
	// One-way light time from the planet (days).
	readonly lightTime: number
	// Heliocentric distance of the planet's centre at its emission instant (AU).
	readonly sunDistance: number
	// Vector from the Sun (retarded to the planet) to the planet's centre (AU, ICRF), for photometry.
	readonly sunToPlanet: Vec3
	// Vector from the Earth to the planet's centre (AU, ICRF), for photometry.
	readonly earthToPlanet: Vec3
	// Apparent angular equatorial radius (radians).
	readonly equatorialRadius: Angle
	// Apparent angular semi-minor axis of the outline (radians), along the projected pole.
	readonly polarRadius: Angle
	// Position angle of the projected north pole, from the true celestial north toward the east (radians, (−π, π]).
	readonly polePositionAngle: Angle
	// Sub-Earth point: planetocentric east longitude from the IAU prime meridian and planetocentric latitude.
	readonly subEarth: SurfacePoint
	// Planetographic latitude of the sub-Earth point (radians), the latitude of the surface normal there.
	readonly subEarthGraphicLatitude: Angle
	// Sub-solar point, planetocentric.
	readonly subSolar: SurfacePoint
	// Planetographic latitude of the sub-solar point (radians).
	readonly subSolarGraphicLatitude: Angle
	// Phase angle, Sun-planet-Earth (radians, [0, π]).
	readonly phaseAngle: Angle
	// Illuminated fraction of the disk's area (1 + cos i) / 2, in [0, 1].
	readonly illuminatedFraction: number
	// Position angle of the midpoint of the bright limb, the direction of the Sun on the sky at the planet, from the true
	// celestial north toward the east (radians, (−π, π]).
	readonly brightLimbPositionAngle: Angle
	// Defect of illumination, the angular width of the unlit part along the bright-limb axis, (1 − k) times the
	// apparent equatorial diameter (radians).
	readonly defect: Angle
	// Elongation, the geocentric angle between the Sun and the planet (radians, [0, π]).
	readonly elongation: Angle
	// The sunlit part of the disk as seen from the Earth: a closed polygon (east, north) running along the visible half
	// of the terminator, then back along the sunlit half of the limb; the whole limb at full phase; empty when nothing
	// lit faces the Earth.
	readonly illuminated: readonly PlanetDiskPoint[]
	// The visible half of the terminator, from one point of contact with the limb to the other; empty at full or new
	// phase.
	readonly terminator: readonly PlanetDiskPoint[]
}

// Stretches (factor = a/b) or squeezes (factor = b/a) the component of `v` along the unit pole by `factor`.
function alongPole(v: Vec3, pole: Vec3, factor: number): MutVec3 {
	const k = (factor - 1) * vecDot(v, pole)
	return [v[0] + k * pole[0], v[1] + k * pole[1], v[2] + k * pole[2]]
}

// Planetographic latitude of a planetocentric latitude on a spheroid of polar-to-equatorial ratio `ratio`.
function graphicLatitude(latitude: Angle, ratio: number): Angle {
	return Math.atan2(Math.sin(latitude), ratio * ratio * Math.cos(latitude))
}

// Projects half of a great circle of the unit sphere, cos t·from + sin t·through for t in [0, π], back onto the
// spheroid and onto the sky, appending OUTLINE_SAMPLES + 1 points (or OUTLINE_SAMPLES when `skipFirst`).
function halfCircle(out: PlanetDiskPoint[], from: Vec3, through: Vec3, pole: Vec3, ratio: number, basis: SkyBasis, skipFirst: boolean) {
	for (let k = skipFirst ? 1 : 0; k <= OUTLINE_SAMPLES; k++) {
		const t = (k * Math.PI) / OUTLINE_SAMPLES
		const c = Math.cos(t)
		const s = Math.sin(t)
		const point = alongPole([c * from[0] + s * through[0], c * from[1] + s * through[1], c * from[2] + s * through[2]], pole, ratio)
		out.push([vecDot(point, basis.east), vecDot(point, basis.north)])
	}
}

// Unit vector of the part of `v` perpendicular to the unit vector `axis`.
function perpendicular(v: Vec3, axis: Vec3): MutVec3 {
	const k = vecDot(v, axis)
	return vecNormalize([v[0] - k * axis[0], v[1] - k * axis[1], v[2] - k * axis[2]])
}

// Computes the apparent disk of a planet at an observed instant from a satellite-system ephemeris (moons may be absent;
// only the Sun, the Earth and the planet are evaluated). Evaluates the precession-nutation matrix for the sky basis,
// so it is meant for display rather than for scanning.
export function planetDiskView<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<NoInfer<B> | 'sun' | 'earth', NoInfer<M>, unknown>, time: Time): PlanetDiskView {
	const state = planetSystemState(model, ephemeris, time)
	const basis = skyBasis(state.time, state.lineOfSight)
	const ratio = model.polarRadius / model.equatorialRadius
	const toEarth = vecMinus(state.earth, state.planet)
	const toSun = vecMinus(state.sun, state.planet)
	const subEarth = subObserverPoint(model.rotation, state.time, toEarth)
	const subSolar = subSolarPoint(model.rotation, state.time, toEarth, toSun)
	const phaseAngle = vecAngle(toSun, toEarth)
	const illuminatedFraction = (1 + Math.cos(phaseAngle)) / 2
	const equatorialRadius = Math.atan(model.equatorialRadius / state.distance)
	const sunSeen = retard(ephemeris, 'sun', state.earth, state.time).position

	// The sunlit polygon, in the stretched space where the spheroid is the unit sphere.
	const s = vecNormalize(alongPole(vecNormalize(toSun), state.pole, 1 / ratio))
	const v = vecNormalize(alongPole(vecNormalize(toEarth), state.pole, 1 / ratio))
	const contact = vecCross(s, v)
	const illuminated: PlanetDiskPoint[] = []
	const terminator: PlanetDiskPoint[] = []

	if (vecLength(contact) > DEGENERATE_PHASE) {
		const c = vecNormalize(contact)
		const minus: Vec3 = [-c[0], -c[1], -c[2]]
		// The visible half of the terminator, from one contact through the point nearest the Earth to the other, then the
		// sunlit half of the limb back through the point nearest the Sun.
		halfCircle(terminator, c, perpendicular(v, s), state.pole, ratio, basis, false)
		illuminated.push(...terminator)
		halfCircle(illuminated, minus, perpendicular(s, v), state.pole, ratio, basis, true)
	} else if (vecDot(s, v) > 0) {
		// Full phase: the whole limb, as two half circles of the limb's great circle; any axis across the line of sight
		// serves when the pole points at the Earth.
		const across = vecLength(vecCross(state.pole, v)) > DEGENERATE_PHASE ? state.pole : Math.abs(v[0]) < 0.9 ? ([1, 0, 0] as const) : ([0, 1, 0] as const)
		const a = perpendicular(across, v)
		const b = vecCross(v, a)
		halfCircle(illuminated, a, b, state.pole, ratio, basis, false)
		halfCircle(illuminated, [-a[0], -a[1], -a[2]], [-b[0], -b[1], -b[2]], state.pole, ratio, basis, true)
	}

	return {
		state,
		basis,
		distance: state.distance,
		lightTime: state.distance / SPEED_OF_LIGHT_AU_DAY,
		sunDistance: vecLength(toSun),
		sunToPlanet: vecMinus(state.planet, state.sun),
		earthToPlanet: vecMinus(state.planet, state.earth),
		equatorialRadius,
		polarRadius: equatorialRadius * state.outline.ratio,
		polePositionAngle: skyPositionAngle(basis, state.pole),
		subEarth,
		subEarthGraphicLatitude: graphicLatitude(subEarth.latitude, ratio),
		subSolar,
		subSolarGraphicLatitude: graphicLatitude(subSolar.latitude, ratio),
		phaseAngle,
		illuminatedFraction,
		brightLimbPositionAngle: skyPositionAngle(basis, vecNormalize(toSun)),
		defect: (1 - illuminatedFraction) * 2 * equatorialRadius,
		elongation: vecAngle(vecMinus(sunSeen, state.earth), state.lineOfSight),
		illuminated,
		terminator,
	}
}
