import { expect, test } from 'bun:test'
import { eraS2c } from '../../../src/astronomy/coordinates/erfa/erfa'
import { itrs } from '../../../src/astronomy/coordinates/itrs'
import { Ellipsoid, gcrs, gcrsRotationAt, geocentricLocation, geodesicDistance, geodeticLocation, localSiderealTime, polarRadius, rhoCosPhi, rhoSinPhi, sameSite, siteDistance, subpoint } from '../../../src/astronomy/observer/location'
import { gcrsToItrsRotationMatrix, Timescale, timeYMDHMS } from '../../../src/astronomy/time/time'
import { ONE_SECOND, TAU } from '../../../src/core/constants'
import { matMinus, matMulScalar, matMulTranspose, matTransposeMul, matTransposeMulVec } from '../../../src/math/linear-algebra/mat3'
import { deg, formatDEC, hour, toHour } from '../../../src/math/units/angle'
import { meter, toKilometer, toMeter } from '../../../src/math/units/distance'
import { downloadPerTag } from '../../download'

await downloadPerTag('location')

test('lst', () => {
	const t = timeYMDHMS(2020, 10, 7, 12, 0, 0, Timescale.UTC)
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	expect(toHour(localSiderealTime(t, p, false, false))).toBeCloseTo(10.106038262872143463, 14)
	expect(toHour(localSiderealTime(t, p, true, false))).toBeCloseTo(10.106345240224239745, 14)
	expect(toHour(localSiderealTime(t, p, false, 'sp'))).toBeCloseTo(10.106038262691395602, 14)
	expect(toHour(localSiderealTime(t, p, true, 'sp'))).toBeCloseTo(10.10634524004349899, 13)
	expect(toHour(localSiderealTime(t, p, false, true))).toBeCloseTo(10.106038262690191232, 15)
	expect(toHour(localSiderealTime(t, p, true, true))).toBeCloseTo(10.106345240042289291, 14)
})

test('lst with tio correction is normalized', () => {
	const t = timeYMDHMS(2020, 1, 1, 0, 0, 0, Timescale.UTC)
	const p = geodeticLocation(3, 0, 0)
	const lst = localSiderealTime(t, p, false, true)

	expect(lst).toBeGreaterThanOrEqual(0)
	expect(lst).toBeLessThan(TAU)
	expect(lst).toBeCloseTo(localSiderealTime(t, p, false, 'sp'), 10)
})

test('geocentric', () => {
	const p = geocentricLocation(meter(4154201.0724025597), meter(-4154201.072402559), meter(-2477066.8839821406))
	expect(p.longitude).toBeCloseTo(deg(-45), 22)
	expect(p.latitude).toBeCloseTo(deg(-23), 22)
	expect(p.elevation).toBeCloseTo(meter(890), 20)
})

test('geodetic and geocentric locations are inverses', () => {
	const p = geodeticLocation(deg(151.2093), deg(-33.8688), meter(58))
	const [x, y, z] = itrs(p)
	const q = geocentricLocation(x, y, z)

	expect(q.longitude).toBeCloseTo(p.longitude, 15)
	expect(q.latitude).toBeCloseTo(p.latitude, 15)
	expect(q.elevation).toBeCloseTo(p.elevation, 16)
})

test('geocentric location preserves the selected ellipsoid', () => {
	const p = geodeticLocation(deg(-70.6693), deg(-33.4489), meter(520), Ellipsoid.WGS84)
	const [x, y, z] = itrs(p)
	const q = geocentricLocation(x, y, z, Ellipsoid.WGS84)

	expect(q.ellipsoid).toBe(Ellipsoid.WGS84)
	expect(q.longitude).toBeCloseTo(p.longitude, 15)
	expect(q.latitude).toBeCloseTo(p.latitude, 15)
	expect(q.elevation).toBeCloseTo(p.elevation, 16)
})

test('polar radius', () => {
	expect(polarRadius(Ellipsoid.IERS2010)).toBeCloseTo(0.000042492261609253282, 20)
	expect(polarRadius(Ellipsoid.WGS84)).toBeCloseTo(0.000042492264659253469, 20)
})

test('rhoCosPhi', () => {
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	expect(rhoCosPhi(p)).toBeCloseTo(0.9211040554231795, 8)
})

test('rhoSinPhi', () => {
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	expect(rhoSinPhi(p)).toBeCloseTo(-0.3883684278543266, 12)
})

test('subpoint', () => {
	const t = timeYMDHMS(2020, 1, 3, 12, 45, 0, Timescale.UTC)
	const p = subpoint(eraS2c(hour(3.79), deg(24.1167)), t)

	expect(formatDEC(p.latitude)).toBe('+24 10 33.80')
	expect(formatDEC(p.longitude)).toBe('+123 16 53.90')
})

test('subpoint preserves geodetic elevation for finite vectors', () => {
	const t = timeYMDHMS(2020, 1, 3, 12, 45, 0, Timescale.UTC)
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	const geocentric = matTransposeMulVec(gcrsToItrsRotationMatrix(t), itrs(p))
	const q = subpoint(geocentric, t)

	expect(q.longitude).toBeCloseTo(p.longitude, 14)
	expect(q.latitude).toBeCloseTo(p.latitude, 14)
	expect(q.elevation).toBeCloseTo(p.elevation, 19)
})

test('gcrs dRdtTimesRtAt is skew-symmetric', () => {
	const t = timeYMDHMS(2020, 10, 7, 12, 0, 0, Timescale.UTC)
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	const m = gcrs(p).dRdtTimesRtAt!(t)

	expect(m[0]).toBeCloseTo(0, 15)
	expect(m[4]).toBeCloseTo(0, 15)
	expect(m[8]).toBeCloseTo(0, 15)
	expect(m[1]).toBeCloseTo(-m[3], 15)
	expect(m[2]).toBeCloseTo(-m[6], 15)
	expect(m[5]).toBeCloseTo(-m[7], 15)
})

test('gcrs dRdtTimesRtAt varies with time', () => {
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	const a = gcrs(p).dRdtTimesRtAt!(timeYMDHMS(2020, 1, 1, 0, 0, 0, Timescale.UTC))
	const b = gcrs(p).dRdtTimesRtAt!(timeYMDHMS(2020, 7, 1, 0, 0, 0, Timescale.UTC))

	expect(a).not.toEqual(b)
})

test('gcrs dRdtTimesRtAt matches finite difference of rotationAt', () => {
	const p = geodeticLocation(1, 0.5, 0)
	const t = timeYMDHMS(2020, 1, 1, 0, 0, 0, Timescale.UTC)
	const frame = gcrs(p)
	const actual = frame.dRdtTimesRtAt!(t)
	const r = gcrsRotationAt(p, t)
	const rp = gcrsRotationAt(p, { day: t.day, fraction: t.fraction + ONE_SECOND, scale: t.scale })
	const rm = gcrsRotationAt(p, { day: t.day, fraction: t.fraction - ONE_SECOND, scale: t.scale })
	const expected = matMulTranspose(matMulScalar(matMinus(rp, rm), 0.5 / ONE_SECOND), r)

	for (let i = 0; i < 9; i++) expect(actual[i]).toBeCloseTo(expected[i], 8)
})

test('gcrsRotationAt does not corrupt the cached GCRS-to-ITRS matrix', () => {
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	const t = timeYMDHMS(2020, 10, 7, 12, 0, 0, Timescale.UTC)

	const before = Array.from(gcrsToItrsRotationMatrix(t))
	gcrsRotationAt(p, t)
	const after = gcrsToItrsRotationMatrix(t)

	for (let i = 0; i < 9; i++) expect(after[i]).toBe(before[i])
})

test('gcrs dRdtTimesRtAt stays correct after rotationAt (frameAt order)', () => {
	const p = geodeticLocation(1, 0.5, 0)
	const t = timeYMDHMS(2020, 1, 1, 0, 0, 0, Timescale.UTC)
	const frame = gcrs(p)

	// frameAt calls rotationAt before dRdtTimesRtAt; the latter must not read a
	// matrix that the former corrupted in the shared time cache.
	frame.rotationAt(t)
	const actual = frame.dRdtTimesRtAt!(t)

	// Independent finite difference using fresh time objects (clean caches).
	const r = gcrsRotationAt(p, { day: t.day, fraction: t.fraction, scale: t.scale })
	const rp = gcrsRotationAt(p, { day: t.day, fraction: t.fraction + ONE_SECOND, scale: t.scale })
	const rm = gcrsRotationAt(p, { day: t.day, fraction: t.fraction - ONE_SECOND, scale: t.scale })
	const expected = matMulTranspose(matMulScalar(matMinus(rp, rm), 0.5 / ONE_SECOND), r)

	for (let i = 0; i < 9; i++) expect(actual[i]).toBeCloseTo(expected[i], 8)
})

test('gcrs rotationAt is orthonormal', () => {
	const p = geodeticLocation(deg(-45), deg(-23), meter(890))
	const t = timeYMDHMS(2020, 10, 7, 12, 0, 0, Timescale.UTC)
	const m = gcrs(p).rotationAt(t)
	const mtm = matTransposeMul(m, m)

	expect(mtm[0]).toBeCloseTo(1, 14)
	expect(mtm[4]).toBeCloseTo(1, 14)
	expect(mtm[8]).toBeCloseTo(1, 14)
	expect(mtm[1]).toBeCloseTo(0, 14)
	expect(mtm[2]).toBeCloseTo(0, 14)
	expect(mtm[3]).toBeCloseTo(0, 14)
	expect(mtm[5]).toBeCloseTo(0, 14)
	expect(mtm[6]).toBeCloseTo(0, 14)
	expect(mtm[7]).toBeCloseTo(0, 14)
})

test('geodesic distance', () => {
	const at = (latitude: number, longitude: number) => ({ latitude: deg(latitude), longitude: deg(longitude) })
	const meters = (a: ReturnType<typeof at>, b: ReturnType<typeof at>, ellipsoid = Ellipsoid.WGS84) => toMeter(geodesicDistance(a, b, ellipsoid))

	// Worked example of Vincenty's inverse by Geoscience Australia (GDA Technical Manual): Flinders Peak to Buninyong, GRS80.
	const flinders = at(-(37 + 57 / 60 + 3.7203 / 3600), 144 + 25 / 60 + 29.5244 / 3600)
	const buninyong = at(-(37 + 39 / 60 + 10.1561 / 3600), 143 + 55 / 60 + 35.3839 / 3600)
	expect(meters(flinders, buninyong, Ellipsoid.GRS80)).toBeCloseTo(54972.271, 2)
	expect(meters(buninyong, flinders, Ellipsoid.GRS80)).toBeCloseTo(meters(flinders, buninyong, Ellipsoid.GRS80), 6)

	// Along the equator the geodesic is the equator itself; the meridian quadrant of WGS84 is 10001965.7293 m (GeographicLib 2.3).
	expect(meters(at(0, 0), at(0, 90))).toBeCloseTo(6378137 * (Math.PI / 2), 3)
	expect(meters(at(0, 0), at(90, 0))).toBeCloseTo(10001965.7293, 2)
	// Through the antimeridian, and between coincident points.
	expect(meters(at(0, 179.9), at(0, -179.9))).toBeCloseTo(6378137 * deg(0.2), 3)
	expect(meters(at(-22.5, -45.5), at(-22.5, -45.5))).toBe(0)

	// Antipodal points, where the iteration does not converge, stay finite and near the geodesic over the pole (20003931.4586 m).
	const antipodal = meters(at(0, 0), at(0, 180))
	expect(Number.isFinite(antipodal)).toBeTrue()
	expect(Math.abs(antipodal - 20003931.4586) / 20003931.4586).toBeLessThan(0.006)
})

test('same site within the tolerance of latitude and longitude', () => {
	const site = { latitude: deg(-22.5), longitude: deg(-45.25) }

	expect(sameSite(site, site)).toBeTrue()
	expect(sameSite(site, { latitude: deg(-22.5099), longitude: deg(-45.2401) })).toBeTrue()
	expect(sameSite(site, { latitude: deg(-22.5101), longitude: deg(-45.25) })).toBeFalse()
	expect(sameSite(site, { latitude: deg(-22.5), longitude: deg(-45.2399) })).toBeFalse()
})

test('same site across the antimeridian', () => {
	expect(sameSite({ latitude: deg(10), longitude: deg(179.996) }, { latitude: deg(10), longitude: deg(-179.996) })).toBeTrue()
	expect(sameSite({ latitude: deg(10), longitude: deg(179.99) }, { latitude: deg(10), longitude: deg(-179.99) })).toBeFalse()
})

test('site distance along the ground', () => {
	const site = { latitude: deg(-22.5), longitude: deg(-45.25) }

	expect(siteDistance(site, site)).toBe(0)
	// 0.01° of latitude is about 1.1 km.
	expect(toKilometer(siteDistance(site, { latitude: deg(-22.51), longitude: deg(-45.25) }))).toBeCloseTo(1.107, 2)
	expect(toKilometer(siteDistance({ latitude: deg(0), longitude: deg(179.995) }, { latitude: deg(0), longitude: deg(-179.995) }))).toBeCloseTo(1.113, 2)
})
