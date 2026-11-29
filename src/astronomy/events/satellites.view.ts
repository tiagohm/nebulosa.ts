import { TAU } from '../../core/constants'
import { type Vec3, vecAngle, vecDot, vecMinus } from '../../math/linear-algebra/vec3'
import type { Angle } from '../../math/units/angle'
import type { SatelliteEphemeris } from '../ephemeris/satellites'
import { type Time, tdb, timeShift, timeSubtract } from '../time/time'
import { type PlanetModel, type PlanetMoonMargins, planetMoonMargins, planetShadowPoint, type PlanetSystemState, planetSystemState, retard, type SatelliteDiskState, satelliteDiskState, type SatelliteEclipseState, satelliteEclipseState, type SkyBasis, skyBasis, skyOffset } from './satellites.geometry'
import { searchExtrema } from './search'

// Planet-agnostic apparent view of a planet's moons for a geocentric observer, layered on satellites.geometry.ts: each
// moon's sky offset from the planet's apparent centre, its depth along the line of sight, its angular separation and
// position angle, its clearance from the oblate disk, its disk and eclipse states and its shadow on the planet; the
// apparent orbit of a moon sampled over one revolution; and the greatest apparent separations of the moons from the
// planet. The Saturnian geometry adds its ring terms on top of these functions.
//
// Conventions are those of satellites.geometry.ts: observed geocentric instants, the planet and each moon light-time
// retarded independently, the true equator of date for the sky basis (east toward increasing right ascension, north
// toward the true celestial pole), aberration neglected. Offsets and depths are in apparent equatorial radii of the
// planet; separations, position angles and clearances are angles in radians. Every function allocates its results.

// Separation search samples per orbit: twelve, three per quarter between a maximum and a minimum.
const SEPARATION_SAMPLES_PER_ORBIT = 12

// Default number of samples of an apparent orbit over one revolution.
const ORBIT_SAMPLES = 48

// The apparent view of a moon's shadow centre on the planet's globe.
export interface SatelliteShadowView {
	// Sky offset of the shadow centre toward the east, in apparent equatorial radii of the planet.
	readonly east: number
	// Sky offset of the shadow centre toward the north, in apparent equatorial radii of the planet.
	readonly north: number
	// Whether the shadow centre lies on the hemisphere facing the Earth.
	readonly visible: boolean
}

// The apparent view of one moon.
export interface SatelliteMoonView<M extends string> {
	readonly moon: M
	// Sky offset of the moon's centre from the planet's apparent centre toward the east, in apparent equatorial radii.
	readonly east: number
	// Sky offset of the moon's centre toward the north, in apparent equatorial radii.
	readonly north: number
	// Line-of-sight distance of the moon in front of the planet's centre, in equatorial radii: positive toward the
	// Earth, negative behind the planet.
	readonly depth: number
	// Apparent radius of the moon, in apparent equatorial radii of the planet.
	readonly radius: number
	// Angular separation of the moon's centre from the planet's apparent centre (radians).
	readonly separation: Angle
	// Position angle of the moon from the planet's centre, from the true celestial north toward the east (radians,
	// (−π, π]).
	readonly positionAngle: Angle
	// Signed angular clearance of the moon's limb from the planet's apparent limb (radians): negative when the disks
	// overlap.
	readonly diskClearance: Angle
	// Whether any part of the moon overlaps the planet's disk, in front (transit) or behind (occulted).
	readonly disk: SatelliteDiskState
	// Whether any part of the moon is in the planet's penumbra or umbra.
	readonly eclipse: SatelliteEclipseState
	// The centre of the moon's shadow on the planet's globe, when the shadow axis meets the planet.
	readonly shadow?: SatelliteShadowView
}

// The view of a moon with the intermediate geometry a planet-specific view builds on.
export interface SatelliteMoonGeometry<M extends string> {
	readonly view: SatelliteMoonView<M>
	// The moon's disk, shadow and eclipse margins.
	readonly margins: PlanetMoonMargins<M>
	// Vector from the Earth to the retarded moon (AU, ICRF).
	readonly direction: Vec3
	// Factor that turns a component of `direction` on the sky into apparent equatorial radii (gnomonic, 1/AU).
	readonly scale: number
}

// Computes the apparent view of one moon and the geometry it comes from, from the shared system state and a sky basis
// around its line of sight. Evaluates the moon's margins (disk, shadow, eclipse); cheap enough to sample a track when
// the basis is reused.
export function satelliteMoonGeometry<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<NoInfer<B> | 'sun' | 'earth', NoInfer<M>, unknown>, state: PlanetSystemState, basis: SkyBasis, moon: M): SatelliteMoonGeometry<M> {
	const a = model.equatorialRadius
	const margins = planetMoonMargins(model, ephemeris, state, moon)
	const direction = vecMinus(margins.disk.position, state.earth)
	const along = vecDot(direction, state.lineOfSight)
	const scale = state.distance / (along * a)
	const east = vecDot(direction, basis.east) * scale
	const north = vecDot(direction, basis.north) * scale
	const radius = margins.disk.radius
	// Angle subtended by one apparent equatorial radius at the planet's distance.
	const unit = Math.atan(a / state.distance)
	const point = planetShadowPoint(model, state, margins.shadow)
	let shadow: SatelliteShadowView | undefined

	if (point !== undefined) {
		const [shadowEast, shadowNorth] = skyOffset(basis, state.earth, state.planet, state.distance, a, point.offset)
		shadow = { east: shadowEast, north: shadowNorth, visible: point.earthCosine > 0 }
	}

	const view: SatelliteMoonView<M> = {
		moon,
		east,
		north,
		depth: (state.distance - along) / a,
		radius,
		separation: vecAngle(direction, state.lineOfSight),
		positionAngle: Math.atan2(east, north),
		diskClearance: (margins.disk.distance - radius) * unit,
		disk: satelliteDiskState(margins.disk),
		eclipse: satelliteEclipseState(margins.eclipse),
		shadow,
	}

	return { view, margins, direction, scale }
}

// Computes the apparent view of one moon from the shared system state and a sky basis around its line of sight.
export function satelliteMoonView<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<NoInfer<B> | 'sun' | 'earth', NoInfer<M>, unknown>, state: PlanetSystemState, basis: SkyBasis, moon: M): SatelliteMoonView<M> {
	return satelliteMoonGeometry(model, ephemeris, state, basis, moon).view
}

// The apparent orbit of a moon over one revolution, one value per sample.
export interface SatelliteOrbitOutline {
	// Sky offsets toward the east, in apparent equatorial radii of the planet.
	readonly east: readonly number[]
	// Sky offsets toward the true celestial north, in apparent equatorial radii of the planet.
	readonly north: readonly number[]
	// Line-of-sight distances in front of the planet's centre, in equatorial radii: positive toward the Earth.
	readonly depth: readonly number[]
}

// The Keplerian spacing of an apparent orbit's samples: the moon's osculating eccentricity and its eccentric anomaly at
// the planet's emission instant.
export interface SatelliteOrbitAnomaly {
	// Eccentricity of the osculating orbit, in [0, 1).
	readonly eccentricity: number
	// Eccentric anomaly at the planet's emission instant (radians).
	readonly eccentricAnomaly: Angle
}

// How an apparent orbit is sampled.
export interface SatelliteOrbitOutlineOptions {
	// Number of samples over one revolution, the first repeated at the end (ORBIT_SAMPLES by default).
	readonly samples?: number
	// Spaces the samples evenly in eccentric anomaly instead of time, so an eccentric orbit keeps its curvature near the
	// periapsis, where evenly timed samples are few and the outline turns into a straight cut.
	readonly anomaly?: SatelliteOrbitAnomaly
	// Offset of the moon from the planet's centre at an instant (AU, ICRF), in place of the ephemeris's, such as an
	// orbit about the system barycentre held at the barycentre's current place.
	readonly offset?: (time: Time) => Vec3
}

// Days from the start of an outline to its sample `k` of `samples` over `period` days: evenly spaced in time, or in
// eccentric anomaly by Kepler's equation (M − M0 = E − e·sin E − (E0 − e·sin E0)), which also ends on one period.
function orbitSampleOffset(k: number, samples: number, period: number, anomaly: SatelliteOrbitAnomaly | undefined) {
	if (!anomaly) return (k * period) / samples
	const { eccentricity: e, eccentricAnomaly: start } = anomaly
	const E = start + (k * TAU) / samples
	return (period * (E - e * Math.sin(E) - (start - e * Math.sin(start)))) / TAU
}

// Samples the apparent orbit of a moon over one revolution of `period` days from the planet's emission instant of
// `state`: `options.samples` offsets (48 by default, the first repeated at the end so the outline closes), evenly
// spaced in time or, with `options.anomaly`, in eccentric anomaly. Each sample is the moon's planetocentric offset at
// its instant (or `options.offset`'s) projected on the sky of `state` and `basis`, so the outline is the path the moon
// would trace on the current sky, the planet held at its current place; the light time across the system is
// neglected. Uses the ephemeris's planetocentric offsets when it has them, which needs no planetary evaluation.
export function satelliteOrbitOutline<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<NoInfer<B> | 'sun' | 'earth', NoInfer<M>, unknown>, state: PlanetSystemState, basis: SkyBasis, moon: M, period: number, options: SatelliteOrbitOutlineOptions = {}): SatelliteOrbitOutline {
	const a = model.equatorialRadius
	const samples = options.samples ?? ORBIT_SAMPLES
	const east: number[] = []
	const north: number[] = []
	const depth: number[] = []

	for (let k = 0; k <= samples; k++) {
		const time = timeShift(state.emissionTime, orbitSampleOffset(k, samples, period, options.anomaly))
		const offset = options.offset?.(time) ?? ephemeris.planetocentric?.(moon, time) ?? vecMinus(ephemeris.position(moon, time), ephemeris.position(model.planet, time))
		const [x, y] = skyOffset(basis, state.earth, state.planet, state.distance, a, offset)
		east.push(x)
		north.push(y)
		depth.push(-vecDot(offset, state.lineOfSight) / a)
	}

	return { east, north, depth }
}

// A greatest apparent separation of a moon from its planet.
export interface SatelliteSeparationMaximum<M extends string> {
	readonly moon: M
	// Observed geocentric instant of the maximum.
	readonly time: Time
	// Angular separation of the moon's centre from the planet's apparent centre at the maximum (radians).
	readonly separation: Angle
	// Position angle of the moon from the planet's centre at the maximum, from the true celestial north toward the east
	// (radians, (−π, π]).
	readonly positionAngle: Angle
}

// Angular separation of a moon's apparent centre from the planet's apparent centre (radians), each body retarded for
// its own light time.
function apparentSeparation<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<B | 'sun' | 'earth', M, unknown>, moon: M, time: Time): Angle {
	time = tdb(time)
	const earth = ephemeris.position('earth', time)
	const planet = retard(ephemeris, model.planet, earth, time).position
	const satellite = retard(ephemeris, moon, earth, time).position
	return vecAngle(vecMinus(planet, earth), vecMinus(satellite, earth))
}

// Finds the local maxima of each moon's apparent angular separation from the planet whose instant lies in [start,
// stop), chronologically. These are the true maxima of the separation magnitude, not the extrema of an east-west
// coordinate, so an inclined or nearly face-on orbit (Iapetus, the Uranian moons, Charon) is handled correctly; there
// are two per orbit. A window shorter than about half an orbit may hold none for a slow moon, and none is reported: a
// window edge is never taken as a maximum. Each moon is scanned at a twelfth of its sidereal `period` (days) and
// refined with Brent's method; a kernel-backed source propagates its miss.
export function satelliteSeparationMaxima<B extends string, M extends B>(model: PlanetModel<B, M>, ephemeris: SatelliteEphemeris<NoInfer<B> | 'sun' | 'earth', NoInfer<M>, unknown>, start: Time, stop: Time, moons: readonly M[], period: Readonly<Record<M, number>>): SatelliteSeparationMaximum<M>[] {
	const maxima: SatelliteSeparationMaximum<M>[] = []

	for (const moon of moons) {
		const step = period[moon] / SEPARATION_SAMPLES_PER_ORBIT
		const from = timeShift(start, -2 * step)
		const to = timeShift(stop, 2 * step)

		for (const extremum of searchExtrema((time) => apparentSeparation(model, ephemeris, moon, time), from, to, { step })) {
			if (extremum.kind !== 'maximum' || timeSubtract(extremum.time, start) < 0 || timeSubtract(extremum.time, stop) >= 0) continue
			const state = planetSystemState(model, ephemeris, extremum.time)
			const view = satelliteMoonView(model, ephemeris, state, skyBasis(extremum.time, state.lineOfSight), moon)
			maxima.push({ moon, time: extremum.time, separation: extremum.value, positionAngle: view.positionAngle })
		}
	}

	maxima.sort((a, b) => timeSubtract(a.time, b.time))
	return maxima
}
