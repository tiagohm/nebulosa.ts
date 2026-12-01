import { AU_KM } from '../../core/constants'
import { SATELLITE_OPPOSITION_MAGNITUDES } from '../bodies/photometry'
import { Naif } from './kernels/naif'
import { hasSatelliteTargets, interpolatedSatelliteEphemeris, type SatelliteEphemeris, satelliteEphemeris, type SatelliteSystem, type SpkSatelliteSource } from './satellites'
import type { EphemerisSource } from './source'

// One coherent source of the barycentric positions needed to predict the geometry of Uranus and its five major moons:
// the Sun, the Earth, Uranus's centre (NAIF 799, never its system barycenter 7), and Miranda, Ariel, Umbriel, Titania
// and Oberon, all from one EphemerisSource, so analytical and kernel positions are never mixed. With the analytical
// source the moons are the GUST86 Uranocentric offsets added to the VSOP87E Uranus (within about 1,800 km of JPL's
// ephemerides over 1950-2050, best near 1985); with SPK kernels (such as ura182.bsp) each body resolves through the
// prepared kernel set, and a state the source cannot give throws EphemerisMiss. Positions are AU in ICRF/J2000 axes
// with a barycentric origin; every call returns a freshly allocated vector.

// A major moon of Uranus.
export type UranianMoon = 'miranda' | 'ariel' | 'umbriel' | 'titania' | 'oberon'

// A body of the Uranian prediction system.
export type UranianBody = 'sun' | 'earth' | 'uranus' | UranianMoon

// The major moons of Uranus in orbital order.
export const URANIAN_MOONS: readonly UranianMoon[] = ['miranda', 'ariel', 'umbriel', 'titania', 'oberon']

// Every body a Uranian computation may evaluate, in a stable order.
export const URANIAN_BODIES: readonly UranianBody[] = ['sun', 'earth', 'uranus', ...URANIAN_MOONS]

// NAIF code of each Uranian body: the Sun 10, the Earth 399, Uranus's centre 799, Ariel 701, Umbriel 702, Titania 703,
// Oberon 704 and Miranda 705.
export const URANIAN_NAIF: Readonly<Record<UranianBody, number>> = {
	sun: Naif.SUN,
	earth: Naif.EARTH,
	uranus: Naif.URANUS,
	miranda: Naif.MIRANDA,
	ariel: Naif.ARIEL,
	umbriel: Naif.UMBRIEL,
	titania: Naif.TITANIA,
	oberon: Naif.OBERON,
}

// Mean radius of each moon in km (JPL SSD Planetary Satellite Physical Parameters): Miranda 235.8, Ariel 578.9, Umbriel
// 584.7, Titania 788.9, Oberon 761.4. The moons are modeled as spheres.
export const URANIAN_RADIUS_KM: Readonly<Record<UranianMoon, number>> = { miranda: 235.8, ariel: 578.9, umbriel: 584.7, titania: 788.9, oberon: 761.4 }

// Mean radius of each moon in AU (URANIAN_RADIUS_KM / AU_KM).
export const URANIAN_RADIUS_AU: Readonly<Record<UranianMoon, number>> = {
	miranda: URANIAN_RADIUS_KM.miranda / AU_KM,
	ariel: URANIAN_RADIUS_KM.ariel / AU_KM,
	umbriel: URANIAN_RADIUS_KM.umbriel / AU_KM,
	titania: URANIAN_RADIUS_KM.titania / AU_KM,
	oberon: URANIAN_RADIUS_KM.oberon / AU_KM,
}

// Sidereal orbital period of each moon in days (JPL SSD mean elements).
export const URANIAN_ORBITAL_PERIOD: Readonly<Record<UranianMoon, number>> = { miranda: 1.4135, ariel: 2.5204, umbriel: 4.1442, titania: 8.7059, oberon: 13.4632 }

// Mean opposition magnitude V0 of each moon (JPL SSD Planetary Satellite Physical Parameters as published to 2020), at
// Uranus's mean opposition distance.
export const URANIAN_OPPOSITION_MAGNITUDE: Readonly<Record<UranianMoon, number>> = {
	miranda: SATELLITE_OPPOSITION_MAGNITUDES[Naif.MIRANDA][0],
	ariel: SATELLITE_OPPOSITION_MAGNITUDES[Naif.ARIEL][0],
	umbriel: SATELLITE_OPPOSITION_MAGNITUDES[Naif.UMBRIEL][0],
	titania: SATELLITE_OPPOSITION_MAGNITUDES[Naif.TITANIA][0],
	oberon: SATELLITE_OPPOSITION_MAGNITUDES[Naif.OBERON][0],
}

// Node spacing in days of the interpolated Sun, Earth and Uranus: one day; the Earth's lunar wobble dominates.
const PLANETARY_NODE_STEP = 1

// Node spacing in days of the interpolated moons: one hour. Miranda, the fastest (a·n⁶ ≈ 129,900 km × (4.45 rad/day)⁶
// ≈ 1e9 km/day⁶), keeps the six-point error below 0.03 km.
const SATELLITE_NODE_STEP = 1 / 24

// The Uranian satellite system: bodies, NAIF codes and interpolation node spacing.
export const URANIAN_SYSTEM: SatelliteSystem<UranianBody, UranianMoon> = {
	planet: 'uranus',
	bodies: URANIAN_BODIES,
	moons: URANIAN_MOONS,
	naif: URANIAN_NAIF,
	nodeStep: {
		sun: PLANETARY_NODE_STEP,
		earth: PLANETARY_NODE_STEP,
		uranus: PLANETARY_NODE_STEP,
		miranda: SATELLITE_NODE_STEP,
		ariel: SATELLITE_NODE_STEP,
		umbriel: SATELLITE_NODE_STEP,
		titania: SATELLITE_NODE_STEP,
		oberon: SATELLITE_NODE_STEP,
	},
}

// The analytical theories the analytical source uses for the Uranian system.
export interface AnalyticalUranianSource {
	readonly kind: 'analytical'
	// Planetary theory of the Sun, the Earth and Uranus.
	readonly planetary: 'VSOP87E'
	// Satellite theory of the major moons, relative to Uranus's centre.
	readonly satellites: 'GUST86'
}

// Provenance of a Uranian ephemeris.
export type UranianSource = AnalyticalUranianSource | SpkSatelliteSource

// A coherent source of Uranian positions. The optional planetocentric offsets are Uranocentric.
export type UranianEphemeris = SatelliteEphemeris<UranianBody, UranianMoon, UranianSource>

// Provenance of the analytical source.
const ANALYTICAL_SOURCE: AnalyticalUranianSource = { kind: 'analytical', planetary: 'VSOP87E', satellites: 'GUST86' }

// Builds a Uranian ephemeris over a source: each position is the source's state of the body's NAIF code (799 for
// Uranus, never the barycenter), and a state the source cannot give throws EphemerisMiss. A kernel-backed source must
// stay open while the ephemeris is used, so evaluate it synchronously.
export function uranianEphemeris(source: EphemerisSource): UranianEphemeris {
	return satelliteEphemeris(URANIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Builds a Uranian ephemeris that interpolates `source` on URANIAN_SYSTEM's nodes, for searches that sample thousands
// of nearby epochs; the error stays below 0.1 km. See interpolatedEphemerisSource for the caching and miss behavior.
export function interpolatedUranianEphemeris(source: EphemerisSource): UranianEphemeris {
	return interpolatedSatelliteEphemeris(URANIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Whether a source has every body of `bodies` (by default every Uranian body). A necessary condition only.
export function hasUranianTargets(source: EphemerisSource, bodies: readonly UranianBody[] = URANIAN_BODIES): boolean {
	return hasSatelliteTargets(URANIAN_SYSTEM, source, bodies)
}
