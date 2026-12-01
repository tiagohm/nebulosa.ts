import { AU_KM } from '../../core/constants'
import { SATELLITE_OPPOSITION_MAGNITUDES } from '../bodies/photometry'
import { Naif } from './kernels/naif'
import { hasSatelliteTargets, interpolatedSatelliteEphemeris, type SatelliteEphemeris, satelliteEphemeris, type SatelliteSystem, type SpkSatelliteSource } from './satellites'
import type { EphemerisSource } from './source'

// One coherent source of the barycentric positions needed to predict the geometry of Neptune and Triton: the Sun, the
// Earth, Neptune's centre (NAIF 899, never its system barycenter 8) and Triton (801), all from one EphemerisSource, so
// analytical and kernel positions are never mixed. With the analytical source Triton is the synchronous theory
// (synchronous.ts, within 0.011" of JPL over 1950-2050) added to the VSOP87E Neptune; with SPK kernels (such as
// nep097.bsp) each body resolves through the prepared kernel set, and a state the source cannot give throws
// EphemerisMiss. Positions are AU in ICRF/J2000 axes with a barycentric origin; every call returns a freshly allocated
// vector.

// The major moon of Neptune.
export type NeptunianMoon = 'triton'

// A body of the Neptunian prediction system.
export type NeptunianBody = 'sun' | 'earth' | 'neptune' | NeptunianMoon

// The major moons of Neptune.
export const NEPTUNIAN_MOONS: readonly NeptunianMoon[] = ['triton']

// Every body a Neptunian computation may evaluate, in a stable order.
export const NEPTUNIAN_BODIES: readonly NeptunianBody[] = ['sun', 'earth', 'neptune', ...NEPTUNIAN_MOONS]

// NAIF code of each Neptunian body: the Sun 10, the Earth 399, Neptune's centre 899 and Triton 801.
export const NEPTUNIAN_NAIF: Readonly<Record<NeptunianBody, number>> = { sun: Naif.SUN, earth: Naif.EARTH, neptune: Naif.NEPTUNE, triton: Naif.TRITON }

// Mean radius of Triton in km (JPL SSD Planetary Satellite Physical Parameters), a sphere.
export const NEPTUNIAN_RADIUS_KM: Readonly<Record<NeptunianMoon, number>> = { triton: 1352.6 }

// Mean radius of Triton in AU (NEPTUNIAN_RADIUS_KM / AU_KM).
export const NEPTUNIAN_RADIUS_AU: Readonly<Record<NeptunianMoon, number>> = { triton: NEPTUNIAN_RADIUS_KM.triton / AU_KM }

// Sidereal orbital period of Triton in days (JPL SSD mean elements); the orbit is retrograde.
export const NEPTUNIAN_ORBITAL_PERIOD: Readonly<Record<NeptunianMoon, number>> = { triton: 5.8769 }

// Mean opposition magnitude V0 of Triton (JPL SSD Planetary Satellite Physical Parameters as published to 2020), at
// Neptune's mean opposition distance.
export const NEPTUNIAN_OPPOSITION_MAGNITUDE: Readonly<Record<NeptunianMoon, number>> = { triton: SATELLITE_OPPOSITION_MAGNITUDES[Naif.TRITON][0] }

// Node spacing in days of the interpolated Sun, Earth and Neptune: one day; the Earth's lunar wobble dominates.
const PLANETARY_NODE_STEP = 1

// Node spacing in days of the interpolated Triton: one hour, far below its 5.9-day orbit.
const SATELLITE_NODE_STEP = 1 / 24

// The Neptunian satellite system: bodies, NAIF codes and interpolation node spacing.
export const NEPTUNIAN_SYSTEM: SatelliteSystem<NeptunianBody, NeptunianMoon> = {
	planet: 'neptune',
	bodies: NEPTUNIAN_BODIES,
	moons: NEPTUNIAN_MOONS,
	naif: NEPTUNIAN_NAIF,
	nodeStep: { sun: PLANETARY_NODE_STEP, earth: PLANETARY_NODE_STEP, neptune: PLANETARY_NODE_STEP, triton: SATELLITE_NODE_STEP },
}

// The analytical theories the analytical source uses for the Neptunian system.
export interface AnalyticalNeptunianSource {
	readonly kind: 'analytical'
	// Planetary theory of the Sun, the Earth and Neptune.
	readonly planetary: 'VSOP87E'
	// Theory of Triton, relative to Neptune's centre: the synchronous IAU rotation construction of synchronous.ts.
	readonly satellites: 'synchronous'
}

// Provenance of a Neptunian ephemeris.
export type NeptunianSource = AnalyticalNeptunianSource | SpkSatelliteSource

// A coherent source of Neptunian positions. The optional planetocentric offsets are Neptunecentric.
export type NeptunianEphemeris = SatelliteEphemeris<NeptunianBody, NeptunianMoon, NeptunianSource>

// Provenance of the analytical source.
const ANALYTICAL_SOURCE: AnalyticalNeptunianSource = { kind: 'analytical', planetary: 'VSOP87E', satellites: 'synchronous' }

// Builds a Neptunian ephemeris over a source: each position is the source's state of the body's NAIF code (899 for
// Neptune, never the barycenter), and a state the source cannot give throws EphemerisMiss. A kernel-backed source must
// stay open while the ephemeris is used, so evaluate it synchronously.
export function neptunianEphemeris(source: EphemerisSource): NeptunianEphemeris {
	return satelliteEphemeris(NEPTUNIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Builds a Neptunian ephemeris that interpolates `source` on NEPTUNIAN_SYSTEM's nodes, for searches that sample
// thousands of nearby epochs. See interpolatedEphemerisSource for the caching and miss behavior.
export function interpolatedNeptunianEphemeris(source: EphemerisSource): NeptunianEphemeris {
	return interpolatedSatelliteEphemeris(NEPTUNIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Whether a source has every body of `bodies` (by default every Neptunian body). A necessary condition only.
export function hasNeptunianTargets(source: EphemerisSource, bodies: readonly NeptunianBody[] = NEPTUNIAN_BODIES): boolean {
	return hasSatelliteTargets(NEPTUNIAN_SYSTEM, source, bodies)
}
