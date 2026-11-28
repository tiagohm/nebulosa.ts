import { MARS_EQUATORIAL_RADIUS_AU, MARS_POLAR_RADIUS_AU, MERCURY_EQUATORIAL_RADIUS_AU, MERCURY_POLAR_RADIUS_AU, NEPTUNE_EQUATORIAL_RADIUS_AU, NEPTUNE_POLAR_RADIUS_AU, PLUTO_RADIUS_AU, URANUS_EQUATORIAL_RADIUS_AU, URANUS_POLAR_RADIUS_AU, VENUS_RADIUS_AU } from '../../core/constants'
import { MARS_ROTATION, MERCURY_ROTATION, NEPTUNE_ROTATION, PLUTO_ROTATION, URANUS_ROTATION, VENUS_ROTATION } from '../bodies/orientation'
import { MARTIAN_RADIUS_AU, type MartianBody, type MartianMoon } from '../ephemeris/martian'
import { NEPTUNIAN_RADIUS_AU, type NeptunianBody, type NeptunianMoon } from '../ephemeris/neptunian'
import { PLUTONIAN_RADIUS_AU, type PlutonianBody, type PlutonianMoon } from '../ephemeris/plutonian'
import { URANIAN_RADIUS_AU, type UranianBody, type UranianMoon } from '../ephemeris/uranian'
import type { PlanetModel } from './satellites.geometry'

// Physical models of Mercury, Venus, Mars, Uranus, Neptune and Pluto for the apparent-geometry functions of
// satellites.geometry.ts, satellites.view.ts and planet.disk.ts: each planet's IAU WGCCRE 2015 radii (the 1-bar
// spheroid for the giants, the solid surface for Venus, spheres for Venus and Pluto), its IAU rotation elements (pole
// and prime meridian), and the mean radii of its major moons, all in AU. Mercury and Venus have no moons. The keys are
// those of the matching satellite systems of the ephemeris modules.

// Mercury, an oblate spheroid without moons.
export const MERCURY_MODEL: PlanetModel<'mercury', never> = { planet: 'mercury', equatorialRadius: MERCURY_EQUATORIAL_RADIUS_AU, polarRadius: MERCURY_POLAR_RADIUS_AU, rotation: MERCURY_ROTATION, moonRadius: {} }

// Venus, a sphere of its solid-surface radius without moons; its pole is the IAU one of the slow retrograde rotation
// of the surface, not of the clouds.
export const VENUS_MODEL: PlanetModel<'venus', never> = { planet: 'venus', equatorialRadius: VENUS_RADIUS_AU, polarRadius: VENUS_RADIUS_AU, rotation: VENUS_ROTATION, moonRadius: {} }

// Mars, an oblate spheroid, with Phobos and Deimos.
export const MARS_MODEL: PlanetModel<MartianBody, MartianMoon> = { planet: 'mars', equatorialRadius: MARS_EQUATORIAL_RADIUS_AU, polarRadius: MARS_POLAR_RADIUS_AU, rotation: MARS_ROTATION, moonRadius: MARTIAN_RADIUS_AU }

// Uranus, the 1-bar spheroid with the IAU (retrograde) pole, with its five major moons.
export const URANUS_MODEL: PlanetModel<UranianBody, UranianMoon> = { planet: 'uranus', equatorialRadius: URANUS_EQUATORIAL_RADIUS_AU, polarRadius: URANUS_POLAR_RADIUS_AU, rotation: URANUS_ROTATION, moonRadius: URANIAN_RADIUS_AU }

// Neptune, the 1-bar spheroid, with Triton.
export const NEPTUNE_MODEL: PlanetModel<NeptunianBody, NeptunianMoon> = { planet: 'neptune', equatorialRadius: NEPTUNE_EQUATORIAL_RADIUS_AU, polarRadius: NEPTUNE_POLAR_RADIUS_AU, rotation: NEPTUNE_ROTATION, moonRadius: NEPTUNIAN_RADIUS_AU }

// Pluto, a sphere with the right-hand-rule pole, with Charon.
export const PLUTO_MODEL: PlanetModel<PlutonianBody, PlutonianMoon> = { planet: 'pluto', equatorialRadius: PLUTO_RADIUS_AU, polarRadius: PLUTO_RADIUS_AU, rotation: PLUTO_ROTATION, moonRadius: PLUTONIAN_RADIUS_AU }
