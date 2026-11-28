import { expect, test } from 'bun:test'
import { MARTIAN_SYSTEM } from '../../../src/astronomy/ephemeris/martian'
import { PLUTONIAN_SYSTEM } from '../../../src/astronomy/ephemeris/plutonian'
import { satelliteEphemeris, type SatelliteSystem } from '../../../src/astronomy/ephemeris/satellites'
import { analyticalEphemerisSource } from '../../../src/astronomy/ephemeris/source'
import { URANIAN_SYSTEM } from '../../../src/astronomy/ephemeris/uranian'
import { planetDiskView } from '../../../src/astronomy/events/planet.disk'
import { MARS_MODEL, MERCURY_MODEL, PLUTO_MODEL, URANUS_MODEL, VENUS_MODEL } from '../../../src/astronomy/events/planet.models'
import type { PlanetModel } from '../../../src/astronomy/events/satellites.geometry'
import { time, Timescale } from '../../../src/astronomy/time/time'
import { RAD2DEG } from '../../../src/core/constants'

// The Sun, the Earth and a planet as a system without moons.
function planetOnly<P extends string>(planet: P, naif: number): SatelliteSystem<P | 'sun' | 'earth', never> {
	return { planet, bodies: ['sun', 'earth', planet], moons: [], naif: { sun: 10, earth: 399, [planet]: naif } as Record<P | 'sun' | 'earth', number>, nodeStep: { sun: 1, earth: 1, [planet]: 1 } as Record<P | 'sun' | 'earth', number> }
}

// Degrees in [0, 360).
function degrees(angle: number) {
	return (((angle * RAD2DEG) % 360) + 360) % 360
}

// JPL Horizons observer quantities (2026-11-28, geocentric, TT, quantities 10, 13, 14, 15, 16, 17 and 24): illuminated
// percentage, angular diameter (arcsec), planetodetic sub-observer latitude, north-pole position angle, sub-solar
// position angle (the bright limb, where the sub-solar point is far from the centre) and phase angle (deg).
interface Reference {
	readonly name: string
	readonly model: PlanetModel<string, string>
	readonly system: SatelliteSystem<string, string>
	readonly jd: number
	readonly illuminated: number
	readonly diameter: number
	readonly latitude: number
	readonly pole: number
	readonly limb?: number
	readonly phase: number
}

const REFERENCES: readonly Reference[] = [
	{ name: 'Mercury', model: MERCURY_MODEL, system: planetOnly('mercury', 199), jd: 2461210.5, illuminated: 32.36169, diameter: 8.747568, latitude: 5.876718, pole: 6.0836, limb: 278.29, phase: 110.6617 },
	{ name: 'Venus', model: VENUS_MODEL, system: planetOnly('venus', 299), jd: 2461284.5, illuminated: 38.79424, diameter: 30.1024, latitude: 4.615212, pole: 21.8089, limb: 295.4, phase: 102.9549 },
	{ name: 'Mars', model: MARS_MODEL, system: MARTIAN_SYSTEM, jd: 2461253.5, illuminated: 93.55287, diameter: 4.688474, latitude: -0.151745, pole: 330.2836, limb: 87.09, phase: 29.4144 },
	{ name: 'Mars at opposition', model: MARS_MODEL, system: MARTIAN_SYSTEM, jd: 2461455.5, illuminated: 99.94426, diameter: 13.81245, latitude: 20.429455, pole: 10.7173, phase: 2.7068 },
	{ name: 'Uranus', model: URANUS_MODEL, system: URANIAN_SYSTEM, jd: 2461372.5, illuminated: 99.99991, diameter: 3.821206, latitude: 74.434865, pole: 287.1823, phase: 0.1037 },
	{ name: 'Pluto', model: PLUTO_MODEL, system: PLUTONIAN_SYSTEM, jd: 2461222.5, illuminated: 99.99606, diameter: 0.094625, latitude: 60.190395, pole: 190.0283, phase: 0.7239 },
]

for (const reference of REFERENCES) {
	test(`the disk of ${reference.name} matches JPL Horizons`, () => {
		const ephemeris = satelliteEphemeris(reference.system, analyticalEphemerisSource, undefined)
		const view = planetDiskView(reference.model, ephemeris, time(reference.jd, 0, Timescale.TT))
		expect(Math.abs(view.illuminatedFraction * 100 - reference.illuminated)).toBeLessThan(0.01)
		expect(Math.abs(view.equatorialRadius * 2 * RAD2DEG * 3600 - reference.diameter)).toBeLessThan(0.001)
		expect(Math.abs(view.subEarthGraphicLatitude * RAD2DEG - reference.latitude)).toBeLessThan(0.01)
		expect(Math.abs(degrees(view.polePositionAngle) - reference.pole)).toBeLessThan(0.02)
		expect(Math.abs(view.phaseAngle * RAD2DEG - reference.phase)).toBeLessThan(0.01)
		if (reference.limb !== undefined) expect(Math.abs(degrees(view.brightLimbPositionAngle) - reference.limb)).toBeLessThan(0.1)
	})
}

test('the sunlit polygon is the lit part of the disk', () => {
	const ephemeris = satelliteEphemeris(planetOnly('venus', 299), analyticalEphemerisSource, undefined)
	const view = planetDiskView(VENUS_MODEL, ephemeris, time(2461284.5, 0, Timescale.TT))
	// Shoelace area of the polygon over the area of the unit disk is the illuminated fraction.
	let area = 0
	const points = view.illuminated

	for (let i = 0; i < points.length; i++) {
		const [x1, y1] = points[i]
		const [x2, y2] = points[(i + 1) % points.length]
		area += x1 * y2 - x2 * y1
	}

	expect(Math.abs(area) / 2 / Math.PI).toBeCloseTo(view.illuminatedFraction, 2)
	// Every point lies on or inside the unit disk, and the terminator ends on the limb.
	for (const [x, y] of points) expect(Math.hypot(x, y)).toBeLessThan(1 + 1e-9)
	const [first, last] = [view.terminator[0], view.terminator.at(-1)!]
	expect(Math.hypot(...first)).toBeCloseTo(1, 9)
	expect(Math.hypot(...last)).toBeCloseTo(1, 9)
	// The middle of the lit limb points toward the Sun.
	const middle = points.at(-25)!
	expect(Math.atan2(middle[0], middle[1])).toBeCloseTo(view.brightLimbPositionAngle, 1)
})

test('a planet nearly at full phase is lit over its whole outline', () => {
	const ephemeris = satelliteEphemeris(MARTIAN_SYSTEM, analyticalEphemerisSource, undefined)
	const view = planetDiskView(MARS_MODEL, ephemeris, time(2461455.5, 0, Timescale.TT))
	expect(view.illuminated.length).toBe(97)
	expect(view.defect).toBeLessThan((0.001 / 3600 / RAD2DEG) * 20)
})
