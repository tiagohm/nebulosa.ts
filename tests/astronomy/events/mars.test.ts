import { expect, test } from 'bun:test'
import { analyticalEphemerisSource } from '../../../src/astronomy/ephemeris/source'
import { marsCentralMeridian, marsSolarLongitude, marsYear } from '../../../src/astronomy/events/mars'
import { type Time, time, Timescale, timeYMD, tt } from '../../../src/astronomy/time/time'
import { DEG2RAD, RAD2DEG, SPEED_OF_LIGHT_AU_DAY } from '../../../src/core/constants'
import { vecLength, vecMinus } from '../../../src/math/linear-algebra/vec3'

// Areocentric solar longitude from the analytical Mars and Sun.
function solarLongitude(t: Time) {
	const sun = analyticalEphemerisSource.state(10, t)
	const mars = analyticalEphemerisSource.state(499, t)
	return marsSolarLongitude(t, vecMinus(mars[0], sun[0]), vecMinus(mars[1], sun[1]))
}

// Allison & McEwen (2000) analytic Ls in degrees (Mars24 algorithm, about 0.01 deg), from the TT Julian date.
function allisonMcEwen(jd: number) {
	const dt = jd - 2451545
	const m = (19.3871 + 0.52402073 * dt) * DEG2RAD
	const fictitious = 270.3871 + 0.524038496 * dt
	const amplitude = [0.0071, 0.0057, 0.0039, 0.0037, 0.0021, 0.002, 0.0018]
	const period = [2.2353, 2.7543, 1.1177, 15.7866, 2.1354, 2.4694, 32.8493]
	const phase = [49.409, 168.173, 191.837, 21.736, 15.704, 95.528, 49.095]
	let perturbations = 0
	for (let i = 0; i < 7; i++) perturbations += amplitude[i] * Math.cos(((0.985626 * dt) / period[i] + phase[i]) * DEG2RAD)
	const center = (10.691 + 3e-7 * dt) * Math.sin(m) + 0.623 * Math.sin(2 * m) + 0.05 * Math.sin(3 * m) + 0.005 * Math.sin(4 * m) + 0.0005 * Math.sin(5 * m) + perturbations
	return (((fictitious + center) % 360) + 360) % 360
}

test('the geometric Ls follows Allison & McEwen within 0.05 deg over 1950-2050', () => {
	for (let jd = 2433282.5; jd < 2469807.5; jd += 211.7) {
		const difference = ((solarLongitude(time(jd, 0, Timescale.TT)) * RAD2DEG - allisonMcEwen(jd) + 540) % 360) - 180
		expect(Math.abs(difference)).toBeLessThan(0.05)
	}
})

test('the central meridian matches JPL Horizons', () => {
	// JPL Horizons sub-observer west longitude of Mars (mar099, geocentric, TT): 266.660933 on 2026-08-01 and 163.093252
	// on 2027-02-19.
	for (const [jd, expected] of [
		[2461253.5, 266.660933],
		[2461455.5, 163.093252],
	]) {
		const t = time(jd, 0, Timescale.TT)
		const earth = analyticalEphemerisSource.state(399, t)[0]
		let mars = analyticalEphemerisSource.state(499, t)[0]
		mars = analyticalEphemerisSource.state(499, time(jd - vecLength(vecMinus(mars, earth)) / SPEED_OF_LIGHT_AU_DAY, 0, Timescale.TT))[0]
		expect(Math.abs(marsCentralMeridian(t, vecMinus(earth, mars)) * RAD2DEG - expected)).toBeLessThan(0.05)
	}
})

test('Mars Years begin on the Mars24 dates', () => {
	// Mars Year 37 began on 2022 December 26 and Mars Year 38 on 2024 November 12 (Mars24).
	const thirtySeven = marsYear(timeYMD(2023, 6, 1, 0, Timescale.TT), solarLongitude)!
	expect(thirtySeven.year).toBe(37)
	expect(tt(thirtySeven.start).day + tt(thirtySeven.start).fraction).toBeCloseTo(2459939.9, 0)
	const thirtyEight = marsYear(timeYMD(2024, 11, 13, 0, Timescale.TT), solarLongitude)!
	expect(thirtyEight.year).toBe(38)
	expect(marsYear(timeYMD(2024, 11, 12, 0, Timescale.TT), solarLongitude)!.year).toBe(37)
	expect(marsYear(timeYMD(1955, 4, 12, 0, Timescale.TT), solarLongitude)!.year).toBe(1)
})
