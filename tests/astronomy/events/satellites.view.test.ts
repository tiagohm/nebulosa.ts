import { expect, test } from 'bun:test'
import { NEPTUNIAN_ORBITAL_PERIOD, neptunianEphemeris, interpolatedNeptunianEphemeris } from '../../../src/astronomy/ephemeris/neptunian'
import { interpolatedSaturnianEphemeris, SATURNIAN_MOONS } from '../../../src/astronomy/ephemeris/saturnian'
import { analyticalEphemerisSource } from '../../../src/astronomy/ephemeris/source'
import { URANIAN_ORBITAL_PERIOD, uranianEphemeris } from '../../../src/astronomy/ephemeris/uranian'
import { NEPTUNE_MODEL, URANUS_MODEL } from '../../../src/astronomy/events/planet.models'
import { planetSystemState, skyBasis } from '../../../src/astronomy/events/satellites.geometry'
import { satelliteMoonView, satelliteOrbitOutline, satelliteSeparationMaxima } from '../../../src/astronomy/events/satellites.view'
import { saturnianSeparationMaxima } from '../../../src/astronomy/events/saturn.geometry'
import { SATURN_MODEL } from '../../../src/astronomy/events/saturn.rings'
import { time, Timescale } from '../../../src/astronomy/time/time'

const START = time(2461372.5, 0, Timescale.TDB)
const STOP = time(2461392.5, 0, Timescale.TDB)

test('saturn delegates its separation maxima to the generic search', () => {
	const ephemeris = interpolatedSaturnianEphemeris(analyticalEphemerisSource)
	const generic = satelliteSeparationMaxima(SATURN_MODEL, ephemeris, START, STOP, SATURNIAN_MOONS, { mimas: 0.942, enceladus: 1.37, tethys: 1.888, dione: 2.737, rhea: 4.518, titan: 15.945, iapetus: 79.331 })
	expect(saturnianSeparationMaxima(ephemeris, START, STOP)).toEqual(generic)
})

test('triton reaches its greatest separation at its orbital radius over the distance', () => {
	const ephemeris = interpolatedNeptunianEphemeris(analyticalEphemerisSource)
	const maxima = satelliteSeparationMaxima(NEPTUNE_MODEL, ephemeris, START, STOP, ['triton'], NEPTUNIAN_ORBITAL_PERIOD)
	// Two maxima per 5.88-day orbit.
	expect(maxima.length).toBeGreaterThanOrEqual(6)
	expect(maxima.length).toBeLessThanOrEqual(7)

	for (const maximum of maxima) {
		const state = planetSystemState(NEPTUNE_MODEL, ephemeris, maximum.time)
		// The orbit is inclined to the sky, so the greatest separation is at most a / Δ.
		expect(maximum.separation).toBeLessThanOrEqual((354759 / 149597870.7 / state.distance) * 1.0001)
		expect(maximum.separation).toBeGreaterThan((354759 / 149597870.7 / state.distance) * 0.9)
	}
})

test('the orbit outline of a moon closes and holds the moon', () => {
	const ephemeris = uranianEphemeris(analyticalEphemerisSource)
	const state = planetSystemState(URANUS_MODEL, ephemeris, START)
	const basis = skyBasis(state.time, state.lineOfSight)
	const outline = satelliteOrbitOutline(URANUS_MODEL, ephemeris, state, basis, 'titania', URANIAN_ORBITAL_PERIOD.titania)
	expect(outline.east.length).toBe(49)
	expect(outline.east[48]).toBeCloseTo(outline.east[0], 1)
	expect(outline.north[48]).toBeCloseTo(outline.north[0], 1)
	// The first sample is the moon near the emission instant, where its view puts it.
	const view = satelliteMoonView(URANUS_MODEL, ephemeris, state, basis, 'titania')
	expect(outline.east[0]).toBeCloseTo(view.east, 1)
	expect(outline.north[0]).toBeCloseTo(view.north, 1)
	expect(Math.sign(outline.depth[0])).toBe(Math.sign(view.depth))
})

test('a moon view of a planet without rings is consistent', () => {
	const ephemeris = neptunianEphemeris(analyticalEphemerisSource)
	const state = planetSystemState(NEPTUNE_MODEL, ephemeris, START)
	const view = satelliteMoonView(NEPTUNE_MODEL, ephemeris, state, skyBasis(state.time, state.lineOfSight), 'triton')
	expect(view.positionAngle).toBeCloseTo(Math.atan2(view.east, view.north), 12)
	expect(view.separation).toBeCloseTo(Math.hypot(view.east, view.north) * Math.atan(NEPTUNE_MODEL.equatorialRadius / state.distance), 9)
	expect(view.disk).toBe(view.diskClearance > 0 ? 'clear' : view.disk)
})
