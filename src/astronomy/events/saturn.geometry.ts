import { SATURN_EQUATORIAL_RADIUS_AU, SATURN_EQUATORIAL_RADIUS_KM } from '../../core/constants'
import { type Vec3, vecDot, vecMinus } from '../../math/linear-algebra/vec3'
import { signedDistanceToEllipse } from '../../math/numerical/geometry'
import type { Angle } from '../../math/units/angle'
import { SATURNIAN_MOONS, type SaturnianEphemeris, type SaturnianMoon } from '../ephemeris/saturnian'
import type { Time } from '../time/time'
import { type PlanetSystemState, type SkyBasis, skyBasis } from './satellites.geometry'
import { type SatelliteMoonView, satelliteMoonGeometry, type SatelliteSeparationMaximum, satelliteSeparationMaxima, type SatelliteShadowView } from './satellites.view'
import { SATURN_MODEL, SATURN_RING_MODEL, type SaturnRingGeometry, saturnRingGeometryOf, saturnRingOpenings } from './saturn.rings'

// Apparent geometry of Saturn's seven major satellites for a geocentric observer: each moon's sky offset
// from Saturn's apparent centre, its depth along the line of sight, its angular separation and position
// angle, its clearance from the oblate disk and from the outer edge of the rings, whether it overlaps the
// projected ring annulus in front of or behind the rings, its disk and eclipse states and its shadow on
// the globe, together with the ring geometry of saturn.rings.ts from the same state. It also finds the
// greatest apparent separations of each moon from Saturn. The ring-independent part of a moon's view and the
// separation search are the generic ones of satellites.view.ts; this module adds the ring terms.
//
// Conventions are those of satellites.geometry.ts: observed geocentric instants, each moon and Saturn
// light-time retarded independently, the true equator of date for the sky basis (east toward increasing
// right ascension, north toward the true celestial pole), aberration neglected. Offsets and depths are in
// apparent equatorial radii of Saturn (IAU 1-bar, 60,268 km); separations, position angles and clearances
// are angles in radians. A ring overlap is geometric only: the rings are an infinitely thin annulus of the
// SATURN_RING_MODEL radii with no optical depth, so an overlap means the moon's visibility is uncertain,
// not that it is hidden. Ring shadows and the satellites' shadows on the rings are not modeled.

// Below this ratio of the projected outer-ring semi-minor to semi-major axis the ring outline is treated as
// a segment, so the distance to a nearly edge-on ellipse stays finite.
const EDGE_ON_RATIO = 1e-9

// Inner radius of the C ring, the innermost modeled annulus, in Saturn equatorial radii.
const RING_INNER = SATURN_RING_MODEL.annuli[0].inner / SATURN_EQUATORIAL_RADIUS_KM

// Outer radius of the A ring, the outer edge of the modeled rings, in Saturn equatorial radii.
const RING_OUTER = SATURN_RING_MODEL.outerRadius / SATURN_EQUATORIAL_RADIUS_KM

// Sidereal orbital period of each major moon in days (JPL mean elements), which sets the separation
// search step: two maxima and two minima per orbit.
const ORBITAL_PERIOD: Readonly<Record<SaturnianMoon, number>> = {
	mimas: 0.942,
	enceladus: 1.37,
	tethys: 1.888,
	dione: 2.737,
	rhea: 4.518,
	titan: 15.945,
	iapetus: 79.331,
}

// Whether a moon's apparent disk overlaps the projected ring annulus, and on which side of the rings it is.
export type SaturnRingOverlap =
	// No part of the moon's disk is over the projected annulus.
	| 'none'
	// The moon is over the annulus and nearer the Earth than the ring plane at that point: it is in front.
	| 'front'
	// The moon is over the annulus and farther than the ring plane at that point: the rings may hide it.
	| 'behind'

// The apparent view of a moon's shadow centre on Saturn's globe, in apparent equatorial radii of Saturn.
export type SaturnianShadowView = SatelliteShadowView

// The apparent view of one moon: the generic view of satellites.view.ts (offsets and depth in apparent equatorial
// radii of Saturn) with the moon's relation to the rings.
export interface SaturnianMoonView extends SatelliteMoonView<SaturnianMoon> {
	// Signed angular clearance of the moon's limb from the projected outer edge of the A ring (radians): negative when
	// the moon's disk reaches inside the ring outline. Geometric only.
	readonly ringClearance: Angle
	// Whether the moon overlaps the projected ring annulus, in front or behind.
	readonly ringOverlap: SaturnRingOverlap
}

// The apparent view of Saturn, its rings and its major satellites at an observed instant.
export interface SaturnianView extends SaturnRingGeometry {
	// The requested moons, in orbital order.
	readonly moons: readonly SaturnianMoonView[]
	// Barycentric position of the Earth at the observed instant (AU, ICRF).
	readonly earth: Vec3
	// Barycentric position of Saturn's centre at its emission instant (AU, ICRF).
	readonly saturn: Vec3
}

// Distance from (x, y) to an ellipse of semi-axes a ≥ b ≥ 0, signed negative inside; a nearly flat
// ellipse (b/a below EDGE_ON_RATIO) is the segment |x| ≤ a, whose distance is never negative.
function ellipseDistance(x: number, y: number, a: number, b: number): number {
	if (b > a * EDGE_ON_RATIO) return signedDistanceToEllipse(x, y, a, b)
	const along = Math.abs(x) - a
	return along <= 0 ? Math.abs(y) : Math.hypot(along, y)
}

// Computes the apparent view of one moon from the shared system state and a sky basis around its line of
// sight: the generic view of satelliteMoonGeometry and the moon's relation to the rings. Cheap enough to sample a
// track when the basis is reused.
export function saturnianMoonView(ephemeris: SaturnianEphemeris, state: PlanetSystemState, basis: SkyBasis, moon: SaturnianMoon): SaturnianMoonView {
	const { view, margins, direction, scale } = satelliteMoonGeometry(SATURN_MODEL, ephemeris, state, basis, moon)
	const radius = view.radius
	// Angle subtended by one apparent equatorial radius at Saturn's distance.
	const unit = Math.atan(SATURN_EQUATORIAL_RADIUS_AU / state.distance)

	// The ring outline in the coordinates of Saturn's apparent outline: semi-major axis perpendicular to the
	// projected pole, semi-minor axis toward it, foreshortened by |sin B|.
	const x = vecDot(direction, state.outline.major) * scale
	const y = vecDot(direction, state.outline.minor) * scale
	const sinB = Math.abs(vecDot(state.pole, state.lineOfSight))
	const outer = ellipseDistance(x, y, RING_OUTER, RING_OUTER * sinB)
	const inner = ellipseDistance(x, y, RING_INNER, RING_INNER * sinB)
	let ringOverlap: SaturnRingOverlap = 'none'

	if (outer < radius && inner > -radius) {
		// Where the line of sight through the moon meets the ring plane, relative to the moon: beyond it
		// (positive) when the moon is in front of the rings. A moon that reaches the ring plane, or a plane
		// seen edge-on, is taken as possibly hidden.
		const offset = vecMinus(margins.disk.position, state.planet)
		const height = vecDot(state.pole, offset)
		const normal = vecDot(state.pole, state.lineOfSight)
		const front = Math.abs(height) > SATURN_MODEL.moonRadius[moon] && Math.abs(normal) > 1e-12 && -height / normal > 0
		ringOverlap = front ? 'front' : 'behind'
	}

	return { ...view, ringClearance: (outer - radius) * unit, ringOverlap }
}

// Computes the apparent view of Saturn, its rings and the requested major moons (all seven by default) at
// an observed instant, from one system state. Evaluates the precession-nutation matrix for the sky basis,
// so it is meant for display rather than for scanning.
export function saturnianView(ephemeris: SaturnianEphemeris, time: Time, moons: readonly SaturnianMoon[] = SATURNIAN_MOONS): SaturnianView {
	const openings = saturnRingOpenings(ephemeris, time)
	const { state } = openings
	const basis = skyBasis(time, state.lineOfSight)
	const rings = saturnRingGeometryOf(openings, basis)
	return { ...rings, moons: moons.map((moon) => saturnianMoonView(ephemeris, state, basis, moon)), earth: state.earth, saturn: state.planet }
}

// A greatest apparent separation of a moon from Saturn.
export type SaturnianSeparationMaximum = SatelliteSeparationMaximum<SaturnianMoon>

// Finds the local maxima of each moon's apparent angular separation from Saturn whose instant lies in
// [start, stop), chronologically, with satelliteSeparationMaxima: the true maxima of the separation magnitude, two
// per orbit, so an inclined orbit (Iapetus) is handled correctly. A window shorter than about half an orbit may hold
// none for a slow moon; a window edge is never taken as a maximum. Each moon is scanned at a twelfth of its orbital
// period and refined with Brent's method; a kernel-backed source propagates its miss.
export function saturnianSeparationMaxima(ephemeris: SaturnianEphemeris, start: Time, stop: Time, moons: readonly SaturnianMoon[] = SATURNIAN_MOONS): SaturnianSeparationMaximum[] {
	return satelliteSeparationMaxima(SATURN_MODEL, ephemeris, start, stop, moons, ORBITAL_PERIOD)
}
