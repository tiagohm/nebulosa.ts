import { takiToEnuMatrix } from '../../astronomy/coordinates/frame.local'
import { PI } from '../../core/constants'
import { type Vec3, vecDot, vecLength, vecMinus, vecNormalize, vecPlus, vecMulScalar } from '../../math/linear-algebra/vec3'
import { normalizeAngle, normalizePI, type Angle } from '../../math/units/angle'
import { createCanonicalEquatorialGeometry, mountPoseFromEncoders, type MountEncoderPosition, type MountPose, type TwoAxisMountGeometry } from '../mount/kinematics'

// Pure spherical-dome geometry driven by a physical optical ray. Points and distances are metres;
// azimuth is north through east in ENU and rotations contain no device or timing state.

// Forward optical ray in a shared Cartesian frame.
export interface OpticalRay {
	// Ray origin in metres.
	readonly origin: Vec3
	// Non-zero forward direction; magnitude is ignored.
	readonly direction: Vec3
}

// Spherical enclosure and its azimuth-command convention.
export interface SphericalDomeGeometry {
	// Sphere center in the optical ray frame, in metres.
	readonly center: Vec3
	// Positive sphere radius in metres.
	readonly radius: number
	// Command value corresponding to geometric azimuth zero, in radians.
	readonly azimuthOffset?: Angle
	// Sign mapping geometric azimuth to command azimuth; defaults to +1.
	readonly azimuthDirection?: 1 | -1
}

// First strictly forward ray intersection with a sphere.
export interface RaySphereIntersection {
	// Intersection point in the ray frame, in metres.
	readonly point: Vec3
	// Distance from ray origin along the normalized direction, in metres.
	readonly distance: number
}

// Dome slit position and corresponding controller azimuth.
export interface DomeSlitSolution extends RaySphereIntersection {
	// Geometric azimuth north through east around the dome center, in radians.
	readonly azimuth: Angle
	// Geometric altitude above the dome-center horizon, in radians.
	readonly altitude: Angle
	// Offset- and direction-adjusted command azimuth normalized to 0..TAU, in radians.
	readonly commandAzimuth: Angle
}

// Where a German equatorial mount points, as the slit of a dome around it has to follow it.
export interface EquatorialMountPosition {
	// Right ascension and declination of date the mount points at, in radians.
	readonly rightAscension: Angle
	readonly declination: Angle
	// Geodetic latitude of the site, in radians, north positive.
	readonly latitude: Angle
	// Local sidereal time at the site, in radians.
	readonly localSiderealTime: Angle
	// Side of the pier the tube is on: WEST looks east of the meridian with the tube west of the pier, EAST the other way.
	readonly side: 'EAST' | 'WEST'
}

// Measurements of a dome and of the German equatorial mount inside it, in metres, as INDI's DOME_MEASUREMENTS states
// them: the dome a sphere of the radius centred on the dome, the intersection of the mount's axes displaced from that
// centre, and the optical axis offset from that intersection along the declination axis.
export interface DomeMountGeometry {
	// Radius of the dome, positive.
	readonly radius: number
	// Displacement of the intersection of the axes from the centre of the dome, north, east, and up positive.
	readonly northDisplacement: number
	readonly eastDisplacement: number
	readonly upDisplacement: number
	// Offset of the optical axis from the intersection of the axes along the declination axis, towards the west of the
	// pier with the tube on the west side.
	readonly otaOffset: number
}

// Returns where the slit of a dome has to be for a German equatorial mount to look out through it, or undefined when its
// optical ray never leaves the dome (a mount outside it). The mount's Taki frame is put at the displaced intersection of
// its axes in the dome's ENU frame, its hour angle and declination become encoder angles, the east side of the pier
// reaching the same direction through the pole, and the ray is intersected with the dome's sphere. With every
// displacement and offset zero the slit is at the azimuth of the target itself, on either side.
export function domeSlitForEquatorialMount(mount: Readonly<EquatorialMountPosition>, dome: Readonly<DomeMountGeometry>): DomeSlitSolution | undefined {
	const hourAngle = normalizePI(mount.localSiderealTime - mount.rightAscension)
	const geometry = createCanonicalEquatorialGeometry({
		baseToWorld: { rotation: takiToEnuMatrix(mount.latitude), translation: [dome.eastDisplacement, dome.northDisplacement, dome.upDisplacement] },
		opticalOrigin: [0, -dome.otaOffset, 0],
	})
	const encoders = mount.side === 'EAST' ? { primary: hourAngle + PI, secondary: PI - mount.declination } : { primary: hourAngle, secondary: mount.declination }
	return solveDomeSlitFromMount(geometry, encoders, { center: [0, 0, 0], radius: dome.radius })
}

// Relative tolerance used only to clamp a slightly negative tangency discriminant to zero.
const DISCRIMINANT_RELATIVE_EPSILON = 64 * Number.EPSILON

// Returns the nearest strictly forward intersection of a ray with a sphere, or undefined when the
// line misses or both roots are non-forward. Direction is normalized so distance remains metres.
export function intersectRaySphere(ray: Readonly<OpticalRay>, center: Vec3, radius: number): RaySphereIntersection | undefined {
	if (vecLength(ray.direction) === 0) throw new RangeError('ray.direction must be non-zero')
	const direction = vecNormalize(ray.direction)
	const relative = vecMinus(ray.origin, center)
	const b = vecDot(relative, direction)
	const c = vecDot(relative, relative) - radius * radius
	let discriminant = b * b - c
	const discriminantScale = Math.max(b * b, Math.abs(c), radius * radius)
	if (discriminant < -DISCRIMINANT_RELATIVE_EPSILON * discriminantScale) return undefined
	if (discriminant < 0) discriminant = 0
	const root = Math.sqrt(discriminant)
	const near = -b - root
	const far = -b + root
	let distance: number
	if (near > 0) distance = near
	else if (far > 0) distance = far
	else return undefined
	return { point: vecPlus(ray.origin, vecMulScalar(direction, distance)), distance }
}

// Solves the physical slit position from an optical ray and spherical dome geometry.
export function solveDomeSlit(ray: Readonly<OpticalRay>, dome: Readonly<SphericalDomeGeometry>): DomeSlitSolution | undefined {
	validateDome(dome)
	const intersection = intersectRaySphere(ray, dome.center, dome.radius)
	if (!intersection) return undefined
	const relative = vecMinus(intersection.point, dome.center)
	const azimuth = normalizeAngle(Math.atan2(relative[0], relative[1]))
	const altitude = Math.atan2(relative[2], Math.hypot(relative[0], relative[1]))
	const commandAzimuth = normalizeAngle((dome.azimuthDirection ?? 1) * azimuth + (dome.azimuthOffset ?? 0))
	return { ...intersection, azimuth, altitude, commandAzimuth }
}

// Exposes a mount pose's physical optical origin and direction as a ray without copying them.
export function mountPoseToOpticalRay(pose: Readonly<MountPose>): OpticalRay {
	return { origin: pose.origin, direction: pose.direction }
}

// Computes a mount pose and solves its physical optical ray against a spherical dome.
export function solveDomeSlitFromMount(geometry: Readonly<TwoAxisMountGeometry>, encoders: Readonly<MountEncoderPosition>, dome: Readonly<SphericalDomeGeometry>): DomeSlitSolution | undefined {
	return solveDomeSlit(mountPoseToOpticalRay(mountPoseFromEncoders(geometry, encoders)), dome)
}

// Returns the shortest signed command correction target-current in [-PI,PI] radians.
export function domeAzimuthError(current: Angle, target: Angle): Angle {
	return normalizePI(target - current)
}

// Returns whether the shortest command correction strictly exceeds a non-negative tolerance.
export function isDomeMoveRequired(current: Angle, target: Angle, tolerance: Angle): boolean {
	if (!(tolerance >= 0)) throw new RangeError('tolerance must be non-negative')
	return Math.abs(domeAzimuthError(current, target)) > tolerance
}

// Rejects azimuth-direction values other than the documented ±1 convention.
function validateDome(dome: Readonly<SphericalDomeGeometry>): void {
	if (dome.azimuthDirection !== undefined && dome.azimuthDirection !== 1 && dome.azimuthDirection !== -1) throw new RangeError('azimuthDirection must be 1 or -1')
}
