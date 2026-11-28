import { expect, test } from 'bun:test'
import { charon, triton } from '../../../../../src/astronomy/ephemeris/models/analytical/synchronous'
import { Timescale, time, timeShift } from '../../../../../src/astronomy/time/time'
import { AU_KM } from '../../../../../src/core/constants'

// JPL Horizons vectors (2026-11-28, VECTORS, ICRF, km, TDB): Triton relative to Neptune's centre (500@899, NEP097/NEP098)
// and Charon relative to Pluto's centre (500@999, PLU060).
const TRITON: readonly (readonly [number, number, number, number])[] = [
	[2433282.5, 2.733018561663168e5, -1.059610519844134e4, -2.260075183758411e5],
	[2451518.5, 2.19380403282231e5, 1.545845836990955e3, -2.788428638766241e5],
	[2469560.5, 1.866296512233136e5, -3.329170473670049e3, -3.017235479723685e5],
]

const CHARON: readonly (readonly [number, number, number, number])[] = [
	[2433282.5, 1.140515353583065e4, 8.633835759390544e3, -1.339131719941742e4],
	[2451518.5, 6.146595637102691e3, 2.98435651589094e3, -1.836621571331519e4],
	[2469560.5, 1.061620201196343e4, 1.16455110599431e4, 1.164266946722867e4],
]

// Distance in km between a theory position (AU) and a Horizons vector (km).
function errorKm(p: readonly number[], [, x, y, z]: readonly [number, number, number, number]) {
	return Math.hypot(p[0] * AU_KM - x, p[1] * AU_KM - y, p[2] * AU_KM - z)
}

test('triton follows JPL within 250 km over 1950-2050', () => {
	for (const row of TRITON) expect(errorKm(triton(time(row[0], 0, Timescale.TDB))[0], row)).toBeLessThan(250)
})

test('charon follows JPL within 35 km over 1950-2050', () => {
	for (const row of CHARON) expect(errorKm(charon(time(row[0], 0, Timescale.TDB))[0], row)).toBeLessThan(35)
})

test('orbits keep their mean radii', () => {
	const t = time(2461372.5, 0, Timescale.TDB)
	const [p] = triton(t)
	const [q] = charon(t)
	expect(Math.hypot(...p) * AU_KM).toBeCloseTo(354759, 3)
	expect(Math.hypot(...q) * AU_KM).toBeCloseTo(19596, 3)
})

test('velocity is the rate of the position', () => {
	const t = time(2461372.5, 0, Timescale.TDB)
	const h = 0.002

	for (const theory of [triton, charon]) {
		const [, v] = theory(t)
		const [q] = theory(timeShift(t, h))
		const [r] = theory(timeShift(t, -h))
		const speed = Math.hypot(...v)
		for (let i = 0; i < 3; i++) expect(Math.abs(v[i] - (q[i] - r[i]) / (2 * h))).toBeLessThan(1e-5 * speed)
	}
})

test('triton and charon orbit retrograde with respect to the J2000 ecliptic', () => {
	const t = time(2461372.5, 0, Timescale.TDB)
	// Angular momentum along the J2000 ecliptic pole (ICRF components).
	const ecliptic = [0, -0.3977771559, 0.9174820621] as const
	const momentum = ([p, v]: readonly (readonly number[])[]) => (p[1] * v[2] - p[2] * v[1]) * ecliptic[0] + (p[2] * v[0] - p[0] * v[2]) * ecliptic[1] + (p[0] * v[1] - p[1] * v[0]) * ecliptic[2]
	expect(momentum(triton(t))).toBeLessThan(0)
	// Charon's orbit, Pluto's equator, is inclined about 113 deg to the ecliptic.
	expect(momentum(charon(t))).toBeLessThan(0)
})
