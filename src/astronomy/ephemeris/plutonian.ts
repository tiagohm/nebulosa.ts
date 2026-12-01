import { AU_KM } from '../../core/constants'
import { SATELLITE_OPPOSITION_MAGNITUDES } from '../bodies/photometry'
import { Naif } from './kernels/naif'
import { hasSatelliteTargets, interpolatedSatelliteEphemeris, type SatelliteEphemeris, satelliteEphemeris, type SatelliteSystem, type SpkSatelliteSource } from './satellites'
import type { EphemerisSource } from './source'

// One coherent source of the barycentric positions needed to predict the geometry of Pluto and Charon: the Sun, the
// Earth, Pluto's centre (NAIF 999, never the Pluto-Charon barycenter 9) and Charon (901), all from one
// EphemerisSource, so analytical and kernel positions are never mixed. With the analytical source the barycenter is
// the Meeus Pluto theory (1885-2099), Pluto's centre is moved from it by Charon's reflex, and Charon is the synchronous
// theory (synchronous.ts, within 0.002" of JPL over 1950-2050) relative to that centre; with SPK kernels (such as
// plu060.bsp) each body resolves through the prepared kernel set, and a state the source cannot give throws
// EphemerisMiss. Positions are AU in ICRF/J2000 axes with a barycentric origin; every call returns a freshly allocated
// vector.

// The major moon of Pluto.
export type PlutonianMoon = 'charon'

// A body of the Plutonian prediction system.
export type PlutonianBody = 'sun' | 'earth' | 'pluto' | PlutonianMoon

// The major moons of Pluto.
export const PLUTONIAN_MOONS: readonly PlutonianMoon[] = ['charon']

// Every body a Plutonian computation may evaluate, in a stable order.
export const PLUTONIAN_BODIES: readonly PlutonianBody[] = ['sun', 'earth', 'pluto', ...PLUTONIAN_MOONS]

// NAIF code of each Plutonian body: the Sun 10, the Earth 399, Pluto's centre 999 and Charon 901.
export const PLUTONIAN_NAIF: Readonly<Record<PlutonianBody, number>> = { sun: Naif.SUN, earth: Naif.EARTH, pluto: Naif.PLUTO, charon: Naif.CHARON }

// Mean radius of Charon in km (JPL SSD Planetary Satellite Physical Parameters, from New Horizons), a sphere.
export const PLUTONIAN_RADIUS_KM: Readonly<Record<PlutonianMoon, number>> = { charon: 606 }

// Mean radius of Charon in AU (PLUTONIAN_RADIUS_KM / AU_KM).
export const PLUTONIAN_RADIUS_AU: Readonly<Record<PlutonianMoon, number>> = { charon: PLUTONIAN_RADIUS_KM.charon / AU_KM }

// Sidereal orbital period of Charon in days (JPL SSD mean elements), equal to Pluto's rotation.
export const PLUTONIAN_ORBITAL_PERIOD: Readonly<Record<PlutonianMoon, number>> = { charon: 6.3872 }

// Mean opposition magnitude V0 of Charon (JPL SSD Planetary Satellite Physical Parameters as published to 2020), at
// Pluto's mean opposition distance.
export const PLUTONIAN_OPPOSITION_MAGNITUDE: Readonly<Record<PlutonianMoon, number>> = { charon: SATELLITE_OPPOSITION_MAGNITUDES[Naif.CHARON][0] }

// Node spacing in days of the interpolated Sun and Earth: one day; the Earth's lunar wobble dominates.
const PLANETARY_NODE_STEP = 1

// Node spacing in days of the interpolated Pluto: six hours, since its centre circles the barycenter at 2,130 km in
// 6.4 days (a·n⁶ ≈ 2,130 km × (0.98 rad/day)⁶ keeps the six-point error below 0.1 km).
const PLUTO_NODE_STEP = 0.25

// Node spacing in days of the interpolated Charon: one hour.
const SATELLITE_NODE_STEP = 1 / 24

// The Plutonian satellite system: bodies, NAIF codes and interpolation node spacing.
export const PLUTONIAN_SYSTEM: SatelliteSystem<PlutonianBody, PlutonianMoon> = {
	planet: 'pluto',
	bodies: PLUTONIAN_BODIES,
	moons: PLUTONIAN_MOONS,
	naif: PLUTONIAN_NAIF,
	nodeStep: { sun: PLANETARY_NODE_STEP, earth: PLANETARY_NODE_STEP, pluto: PLUTO_NODE_STEP, charon: SATELLITE_NODE_STEP },
}

// The analytical theories the analytical source uses for the Plutonian system.
export interface AnalyticalPlutonianSource {
	readonly kind: 'analytical'
	// Theory of the Sun and the Earth (VSOP87E) and of the Pluto-Charon barycenter (the Meeus Pluto theory).
	readonly planetary: 'VSOP87E+Meeus'
	// Theory of Charon, relative to Pluto's centre: the synchronous IAU rotation construction of synchronous.ts.
	readonly satellites: 'synchronous'
}

// Provenance of a Plutonian ephemeris.
export type PlutonianSource = AnalyticalPlutonianSource | SpkSatelliteSource

// A coherent source of Plutonian positions. The optional planetocentric offsets are relative to Pluto's centre.
export type PlutonianEphemeris = SatelliteEphemeris<PlutonianBody, PlutonianMoon, PlutonianSource>

// Provenance of the analytical source.
const ANALYTICAL_SOURCE: AnalyticalPlutonianSource = { kind: 'analytical', planetary: 'VSOP87E+Meeus', satellites: 'synchronous' }

// Builds a Plutonian ephemeris over a source: each position is the source's state of the body's NAIF code (999 for
// Pluto, never the barycenter), and a state the source cannot give throws EphemerisMiss. A kernel-backed source must
// stay open while the ephemeris is used, so evaluate it synchronously.
export function plutonianEphemeris(source: EphemerisSource): PlutonianEphemeris {
	return satelliteEphemeris(PLUTONIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Builds a Plutonian ephemeris that interpolates `source` on PLUTONIAN_SYSTEM's nodes, for searches that sample
// thousands of nearby epochs. See interpolatedEphemerisSource for the caching and miss behavior.
export function interpolatedPlutonianEphemeris(source: EphemerisSource): PlutonianEphemeris {
	return interpolatedSatelliteEphemeris(PLUTONIAN_SYSTEM, source, ANALYTICAL_SOURCE)
}

// Whether a source has every body of `bodies` (by default every Plutonian body). A necessary condition only.
export function hasPlutonianTargets(source: EphemerisSource, bodies: readonly PlutonianBody[] = PLUTONIAN_BODIES): boolean {
	return hasSatelliteTargets(PLUTONIAN_SYSTEM, source, bodies)
}
