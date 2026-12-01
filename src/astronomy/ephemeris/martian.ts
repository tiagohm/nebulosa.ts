import { AU_KM } from '../../core/constants'
import { SATELLITE_OPPOSITION_MAGNITUDES } from '../bodies/photometry'
import { Naif } from './kernels/naif'
import { hasSatelliteTargets, interpolatedSatelliteEphemeris, type SatelliteEphemeris, satelliteEphemeris, type SatelliteSystem, type SpkSatelliteSource } from './satellites'
import type { EphemerisSource } from './source'

// One coherent source of the barycentric positions needed to predict the geometry of Mars and its two moons: the
// Sun, the Earth, Mars's centre (NAIF 499, never its system barycenter 4), Phobos and Deimos, all from one
// EphemerisSource, so analytical and kernel positions are never mixed. With the analytical source the moons are the
// MARSSAT Marscentric offsets added to the VSOP87E Mars; with SPK kernels (such as mar099s.bsp) each body resolves
// through the prepared kernel set, and a state the source cannot give throws EphemerisMiss. Positions are AU in
// ICRF/J2000 axes with a barycentric origin; every call returns a freshly allocated vector. The machinery is the
// generic satellite-system ephemeris of satellites.ts instantiated with MARTIAN_SYSTEM.

// A moon of Mars.
export type MartianMoon = 'phobos' | 'deimos'

// A body of the Martian prediction system.
export type MartianBody = 'sun' | 'earth' | 'mars' | MartianMoon

// The moons of Mars in orbital order.
export const MARTIAN_MOONS: readonly MartianMoon[] = ['phobos', 'deimos']

// Every body a Martian computation may evaluate, in a stable order.
export const MARTIAN_BODIES: readonly MartianBody[] = ['sun', 'earth', 'mars', ...MARTIAN_MOONS]

// NAIF code of each Martian body: the Sun 10, the Earth 399, Mars's centre 499, Phobos 401 and Deimos 402.
export const MARTIAN_NAIF: Readonly<Record<MartianBody, number>> = {
	sun: Naif.SUN,
	earth: Naif.EARTH,
	mars: Naif.MARS,
	phobos: Naif.PHOBOS,
	deimos: Naif.DEIMOS,
}

// Mean radius of each moon in km (JPL SSD Planetary Satellite Physical Parameters): Phobos 11.08, Deimos 6.2. Both
// are irregular; they are modeled as spheres of these radii, a few milliarcseconds seen from the Earth.
export const MARTIAN_RADIUS_KM: Readonly<Record<MartianMoon, number>> = { phobos: 11.08, deimos: 6.2 }

// Mean radius of each moon in AU (MARTIAN_RADIUS_KM / AU_KM).
export const MARTIAN_RADIUS_AU: Readonly<Record<MartianMoon, number>> = { phobos: MARTIAN_RADIUS_KM.phobos / AU_KM, deimos: MARTIAN_RADIUS_KM.deimos / AU_KM }

// Sidereal orbital period of each moon in days (JPL SSD mean elements): Phobos 0.3189, Deimos 1.2624.
export const MARTIAN_ORBITAL_PERIOD: Readonly<Record<MartianMoon, number>> = { phobos: 0.3189, deimos: 1.2624 }

// Mean opposition magnitude V0 of each moon (JPL SSD Planetary Satellite Physical Parameters as published to 2020):
// Phobos 11.4, Deimos 12.45, at Mars's mean opposition distance.
export const MARTIAN_OPPOSITION_MAGNITUDE: Readonly<Record<MartianMoon, number>> = { phobos: SATELLITE_OPPOSITION_MAGNITUDES[Naif.PHOBOS][0], deimos: SATELLITE_OPPOSITION_MAGNITUDES[Naif.DEIMOS][0] }

// Node spacing in days of the interpolated Sun, Earth and Mars: one day, as for the other systems; the Earth's lunar
// wobble dominates and keeps the six-point error at a few tens of metres.
const PLANETARY_NODE_STEP = 1

// Node spacing in days of the interpolated Phobos: fifteen minutes for its 7.65-hour orbit (a·n⁶ ≈ 9,380 km ×
// (19.7 rad/day)⁶ ≈ 5.5e11 km/day⁶ keeps the six-point error below 0.01 km), as defaultEphemerisNodeStep gives it.
const PHOBOS_NODE_STEP = 1 / 96

// Node spacing in days of the interpolated Deimos: one hour, far below its 30-hour orbit.
const DEIMOS_NODE_STEP = 1 / 24

// The Martian satellite system: bodies, NAIF codes and interpolation node spacing.
export const MARTIAN_SYSTEM: SatelliteSystem<MartianBody, MartianMoon> = {
	planet: 'mars',
	bodies: MARTIAN_BODIES,
	moons: MARTIAN_MOONS,
	naif: MARTIAN_NAIF,
	nodeStep: { sun: PLANETARY_NODE_STEP, earth: PLANETARY_NODE_STEP, mars: PLANETARY_NODE_STEP, phobos: PHOBOS_NODE_STEP, deimos: DEIMOS_NODE_STEP },
}

// The analytical theories the analytical source uses for the Martian system.
export interface AnalyticalMartianSource {
	readonly kind: 'analytical'
	// Planetary theory of the Sun, the Earth and Mars.
	readonly planetary: 'VSOP87E'
	// Satellite theory of Phobos and Deimos, relative to Mars's centre.
	readonly satellites: 'MARSSAT'
}

// Provenance of a Martian ephemeris.
export type MartianSource = AnalyticalMartianSource | SpkSatelliteSource

// A coherent source of Martian positions. The optional planetocentric offsets are Marscentric.
export type MartianEphemeris = SatelliteEphemeris<MartianBody, MartianMoon, MartianSource>

// Provenance of the analytical source.
const ANALYTICAL_SOURCE: AnalyticalMartianSource = { kind: 'analytical', planetary: 'VSOP87E', satellites: 'MARSSAT' }

// Builds a Martian ephemeris over a source: each position is the source's state of the body's NAIF code (499 for
// Mars, never the barycenter), and a state the source cannot give throws EphemerisMiss. A kernel-backed source must
// stay open while the ephemeris is used, so evaluate it synchronously.
export function martianEphemeris(source: EphemerisSource): MartianEphemeris {
	return satelliteEphemeris(MARTIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Builds a Martian ephemeris that interpolates `source` on MARTIAN_SYSTEM's nodes, for searches that sample thousands
// of nearby epochs; the error stays below 0.1 km. See interpolatedEphemerisSource for the caching and miss behavior.
export function interpolatedMartianEphemeris(source: EphemerisSource): MartianEphemeris {
	return interpolatedSatelliteEphemeris(MARTIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Whether a source has every body of `bodies` (by default every Martian body). A necessary condition only.
export function hasMartianTargets(source: EphemerisSource, bodies: readonly MartianBody[] = MARTIAN_BODIES): boolean {
	return hasSatelliteTargets(MARTIAN_SYSTEM, source, bodies)
}
