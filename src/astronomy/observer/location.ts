import { DEG2RAD, ELLIPSOID_PARAMETERS } from '../../core/constants'
import { type Mat3, matFlipX, matMul, matMulVec, matRotX, matRotY, matRotZ } from '../../math/linear-algebra/mat3'
import type { Vec3 } from '../../math/linear-algebra/vec3'
import { type Angle, normalizeAngle, normalizePI } from '../../math/units/angle'
import type { Distance } from '../../math/units/distance'
import { eraGc2Gde, eraSp00 } from '../coordinates/erfa/erfa'
import type { Frame } from '../coordinates/frame'
import { gcrsToItrsRotationMatrix, greenwichApparentSiderealTime, greenwichMeanSiderealTime, instantaneousEarthAngularVelocity, pmAngles, type Time, tt } from '../time/time'

// Observer location on the Earth and the geodetic geometry around it: building a position from geodetic
// (lat/lon/elevation) or geocentric Cartesian coordinates on a reference ellipsoid, the GCRS->altazimuth
// rotation and its rotating-frame velocity operator, local sidereal time, the parallax terms rho·cos φ
// and rho·sin φ, and the sub-point beneath a celestial direction. Angles are radians, distances AU.
// Geometry derived per position (ITRS vector, rotation matrices, parallax terms) is memoized on it.

// An Earth ellipsoid that maps latitudes and longitudes to |xyz| positions.
export enum Ellipsoid {
	// Geodetic Reference System 1980.
	GRS80,
	// World Geodetic System 1972.
	WGS72,
	// World Geodetic System 1984. Used by the GPS system.
	WGS84,
	// International Earth Rotation Service 2010.
	IERS2010,
}

// Geometric parameters of a reference ellipsoid.
export interface EllipsoidParameters {
	// Equatorial radius in AU.
	readonly radius: Distance
	// Flattening f (dimensionless).
	readonly flattening: number
	// Precomputed 1 - f, the recurring factor in geodetic conversions.
	readonly oneMinusFlattening: number
}

// Geodetic coordinates, generic over the angle and distance representations.
export interface GeographicCoordinate<T = Angle, D = Distance> {
	// Geodetic latitude (radians by default), north-positive.
	latitude: T
	// Geodetic longitude (radians by default), east-positive.
	longitude: T
	// Height above the ellipsoid (AU by default).
	elevation: D
}

// A resolved observer position on a specific ellipsoid, with memoized derived geometry.
export interface GeographicPosition extends Readonly<GeographicCoordinate> {
	// Reference ellipsoid the coordinates are defined on.
	readonly ellipsoid?: Ellipsoid

	// Cached geocentric ITRS position vector (AU).
	itrs?: Vec3
	// Cached latitude rotation (ITRS axes to local meridian).
	rLat?: Mat3
	// Cached combined latitude+longitude rotation to the local altazimuth axes.
	rLatLon?: Mat3
	// Cached rho·cos φ parallax term.
	rhoCosPhi?: number
	// Cached rho·sin φ parallax term.
	rhoSinPhi?: number
}

// Creates a geographic position from longitude, latitude, elevation, and ellipsoid.
export function geodeticLocation(longitude: Angle = 0, latitude: Angle = 0, elevation: Distance = 0, ellipsoid: Ellipsoid = Ellipsoid.IERS2010): GeographicPosition {
	return { longitude, latitude, elevation, ellipsoid }
}

// Creates a geographic position from a geocentric (Cartesian) coordinate.
export function geocentricLocation(x: number, y: number, z: number, ellipsoid: Ellipsoid = Ellipsoid.IERS2010): GeographicPosition {
	const { radius, flattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	const [longitude, latitude, elevation] = eraGc2Gde(radius, flattening, x, y, z)
	return { longitude, latitude, elevation, ellipsoid }
}

// Latitude rotation taking ITRS axes to a meridian-aligned frame; memoized on the location.
function rLat(location: GeographicPosition) {
	if (location.rLat) return location.rLat
	const m = matRotY(-location.latitude)
	location.rLat = matFlipX(m, m)
	return location.rLat
}

// Combined longitude-then-latitude rotation to the local altazimuth axes; memoized on the location.
function rLatLon(location: GeographicPosition) {
	if (location.rLatLon) return location.rLatLon
	const m = matRotZ(location.longitude)
	location.rLatLon = matMul(rLat(location), m, m)
	return location.rLatLon
}

// Local Sidereal Time at location and time.
export function localSiderealTime(time: Time, location: GeographicCoordinate | Angle = time.location!, mean: boolean = false, tio: boolean | 'sp' = false) {
	const theta = mean ? greenwichMeanSiderealTime(time) : greenwichApparentSiderealTime(time)
	const longitude = typeof location === 'number' ? location : location.longitude

	if (tio === true) {
		const [sprime, xp, yp] = pmAngles(time)
		// The order of operation must be reversed in relation to astropy?
		const r = matRotZ(longitude, matRotX(-yp, matRotY(-xp, matRotZ(theta + sprime))))
		return normalizeAngle(Math.atan2(r[1], r[0]))
	} else if (tio === 'sp') {
		const t = tt(time)
		const sprime = eraSp00(t.day, t.fraction)
		return normalizeAngle(theta + longitude + sprime)
	} else {
		// NOTE: astropy don't apply sprime (edit code to apply it)
		return normalizeAngle(theta + longitude)
	}
}

// Computes rotation from GCRS to this location's altazimuth system.
export function gcrsRotationAt(location: GeographicPosition, time: Time) {
	// gcrsToItrsRotationMatrix returns a matrix cached on `time`; multiply into a
	// fresh matrix instead of in place so the shared GCRS->ITRS cache is preserved
	// (instantaneousEarthAngularVelocity and other consumers read it afterwards).
	const m = gcrsToItrsRotationMatrix(time)
	return matMul(rLatLon(location), m)
}

// The Geocentric Celestial Reference System (GCRS) at location.
export function gcrs(location: GeographicPosition): Frame {
	return {
		rotationAt: (time) => gcrsRotationAt(location, time),
		dRdtTimesRtAt: (time) => {
			const [x, y, z] = matMulVec(rLatLon(location), instantaneousEarthAngularVelocity(time))
			return [0, -z, y, z, 0, -x, -y, x, 0]
		},
	}
}

// The Earth's polar radius.
export function polarRadius(ellipsoid: Ellipsoid): Distance {
	const { radius, oneMinusFlattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	return radius * oneMinusFlattening
}

// Term needed for calculation of parallax effect.
// Taken from from PAWC, p.66.
export function rhoCosPhi(location: GeographicPosition) {
	const cached = location.rhoCosPhi
	if (cached !== undefined) return cached
	const { latitude, elevation, ellipsoid = 3 } = location
	const { radius, oneMinusFlattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	const u = Math.atan(oneMinusFlattening * Math.tan(latitude))
	location.rhoCosPhi = Math.cos(u) + (elevation / radius) * Math.cos(latitude)
	return location.rhoCosPhi
}

// Term needed for calculation of parallax effect.
// Taken from from PAWC, p.66.
export function rhoSinPhi(location: GeographicPosition) {
	const cached = location.rhoSinPhi
	if (cached !== undefined) return cached
	const { latitude, elevation, ellipsoid = 3 } = location
	const { radius, oneMinusFlattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	const u = Math.atan(oneMinusFlattening * Math.tan(latitude))
	location.rhoSinPhi = oneMinusFlattening * Math.sin(u) + (elevation / radius) * Math.sin(latitude)
	return location.rhoSinPhi
}

// Computes Earth latitude and longitude beneath a celestial position at time.
export function subpoint(geocentric: Vec3, time: Time, ellipsoid: Ellipsoid = Ellipsoid.IERS2010): GeographicPosition {
	const itrs = matMulVec(gcrsToItrsRotationMatrix(time), geocentric)
	const { radius, flattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	const [longitude, latitude, elevation] = eraGc2Gde(radius, flattening, ...itrs)
	return { longitude: normalizePI(longitude), latitude, elevation, ellipsoid, itrs }
}

// Tolerance of the iteration of the longitude on the auxiliary sphere in geodesicDistance, in radians: about 6 µm on the
// ground, well inside the 0.1 mm the inverse solution is accurate to.
const GEODESIC_TOLERANCE = 1e-12

// Most iterations of the longitude on the auxiliary sphere in geodesicDistance; every pair of points that is not
// nearly antipodal converges in a handful.
const GEODESIC_ITERATIONS = 200

// Length of the shortest path on the surface of an ellipsoid between two geodetic positions (latitude and longitude in
// radians; elevations are ignored), in AU. Solved with Vincenty's inverse formula (Survey Review 23(176), 1975), accurate
// to about 0.1 mm for every pair of points except nearly antipodal ones, where the iteration does not converge: those
// fall back to the great-circle distance on a sphere of the mean radius (2a + b) / 3, within about 0.6% of the geodesic.
// Coincident points are 0, longitudes are compared through the antimeridian, and the result is symmetric.
export function geodesicDistance(a: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>, b: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>, ellipsoid: Ellipsoid = Ellipsoid.IERS2010): Distance {
	const { radius, flattening, oneMinusFlattening } = ELLIPSOID_PARAMETERS[ellipsoid]
	const polar = radius * oneMinusFlattening
	const L = normalizePI(b.longitude - a.longitude)
	// Reduced latitudes on the auxiliary sphere.
	const U1 = Math.atan(oneMinusFlattening * Math.tan(a.latitude))
	const U2 = Math.atan(oneMinusFlattening * Math.tan(b.latitude))
	const sinU1 = Math.sin(U1)
	const cosU1 = Math.cos(U1)
	const sinU2 = Math.sin(U2)
	const cosU2 = Math.cos(U2)

	let lambda = L
	let sinSigma = 0
	let cosSigma = 0
	let sigma = 0
	let cos2Alpha = 0
	let cos2SigmaM = 0
	let converged = false

	for (let i = 0; i < GEODESIC_ITERATIONS; i++) {
		const sinLambda = Math.sin(lambda)
		const cosLambda = Math.cos(lambda)
		const p = cosU2 * sinLambda
		const q = cosU1 * sinU2 - sinU1 * cosU2 * cosLambda
		sinSigma = Math.sqrt(p * p + q * q)
		if (sinSigma === 0) return 0
		cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda
		sigma = Math.atan2(sinSigma, cosSigma)
		const sinAlpha = (cosU1 * cosU2 * sinLambda) / sinSigma
		cos2Alpha = 1 - sinAlpha * sinAlpha
		// On the equator cos²α is zero and the midpoint term vanishes.
		cos2SigmaM = cos2Alpha === 0 ? 0 : cosSigma - (2 * sinU1 * sinU2) / cos2Alpha
		const C = (flattening / 16) * cos2Alpha * (4 + flattening * (4 - 3 * cos2Alpha))
		const previous = lambda
		lambda = L + (1 - C) * flattening * sinAlpha * (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)))

		if (!(Math.abs(lambda) <= Math.PI)) break

		if (Math.abs(lambda - previous) < GEODESIC_TOLERANCE) {
			converged = true
			break
		}
	}

	if (!converged) {
		// Nearly antipodal: the great-circle distance of the geodetic positions on the mean sphere.
		const s = Math.sin((b.latitude - a.latitude) / 2) ** 2 + Math.cos(a.latitude) * Math.cos(b.latitude) * Math.sin(L / 2) ** 2
		return ((2 * radius + polar) / 3) * 2 * Math.asin(Math.min(1, Math.sqrt(s)))
	}

	const u2 = (cos2Alpha * (radius * radius - polar * polar)) / (polar * polar)
	const A = 1 + (u2 / 16384) * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)))
	const B = (u2 / 1024) * (256 + u2 * (-128 + u2 * (74 - 47 * u2)))
	const deltaSigma = B * sinSigma * (cos2SigmaM + (B / 4) * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) - (B / 6) * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)))
	return polar * A * (sigma - deltaSigma)
}

// Largest difference of latitude or longitude, in radians (0.01°, about 1 km on the ground), still read as the same
// site; above the rounding drivers apply when they store a site, below any distance that changes where the sky is.
export const SITE_TOLERANCE = 0.01 * DEG2RAD

// Returns whether two geodetic positions (latitude and longitude in radians) are the same observing site: neither the
// latitude nor the longitude differ by more than SITE_TOLERANCE, the longitude difference taken across the
// antimeridian. Elevations are ignored.
export function sameSite(a: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>, b: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>): boolean {
	return Math.abs(a.latitude - b.latitude) <= SITE_TOLERANCE && Math.abs(normalizePI(b.longitude - a.longitude)) <= SITE_TOLERANCE
}

// Returns the distance along the ground between two observing sites (latitude and longitude in radians), in AU, on the
// IERS 2010 ellipsoid (geodesicDistance); elevations are ignored.
export function siteDistance(a: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>, b: Readonly<Pick<GeographicCoordinate, 'latitude' | 'longitude'>>): Distance {
	return geodesicDistance(a, b)
}
