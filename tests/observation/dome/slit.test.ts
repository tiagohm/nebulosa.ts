import { expect, test } from 'bun:test'
import { equatorialToHorizontal } from '../../../src/astronomy/coordinates/coordinate'
import { enuVectorToHorizontal, horizontalToEnuVector } from '../../../src/astronomy/coordinates/frame.local'
import { PI, PIOVERTWO } from '../../../src/core/constants'
import { matMulVec, matRodriguesRotation } from '../../../src/math/linear-algebra/mat3'
import { vecX, vecY, vecZero } from '../../../src/math/linear-algebra/vec3'
import { deg } from '../../../src/math/units/angle'
import { domeAzimuthError, domeSlitForEquatorialMount, intersectRaySphere, isDomeMoveRequired, mountPoseToOpticalRay, solveDomeSlit, solveDomeSlitFromMount } from '../../../src/observation/dome/slit'
import { applyDirectionAlignment, fitMountAlignment } from '../../../src/observation/mount/alignment'
import { createIdealAltAzGeometry, mountDirectionFromEncoders, mountPoseFromEncoders, solveMountEncoders } from '../../../src/observation/mount/kinematics'

// Tests first-forward sphere intersections, dome conventions, and complete mount/alignment flows.

// Compares one three-component vector at the requested decimal precision.
function expectVectorClose(actual: readonly number[], expected: readonly number[], precision: number = 12): void {
	for (let i = 0; i < 3; i++) expect(actual[i]).toBeCloseTo(expected[i], precision)
}

test('inside rays exit the sphere and retain metric distance after normalization', () => {
	const intersection = intersectRaySphere({ origin: vecZero(), direction: vecX(2) }, vecZero(), 5)!
	expect(intersection.distance).toBeCloseTo(5, 12)
	expectVectorClose(intersection.point, vecX(5))
	const slit = solveDomeSlit({ origin: vecZero(), direction: vecX(2) }, { center: vecZero(), radius: 5 })!
	expect(slit.azimuth).toBeCloseTo(PIOVERTWO, 12)
	expect(slit.altitude).toBeCloseTo(0, 12)
})

test('outside entering rays choose the near root rather than the opposite exit', () => {
	const intersection = intersectRaySphere({ origin: vecX(-10), direction: vecX() }, vecZero(), 5)!
	expect(intersection.distance).toBeCloseTo(5, 12)
	expectVectorClose(intersection.point, vecX(-5))
	expect(intersectRaySphere({ origin: vecX(-10), direction: vecX(-1) }, vecZero(), 5)).toBeUndefined()
})

test('near-surface entering rays preserve the nearest strictly positive root', () => {
	const intersection = intersectRaySphere({ origin: [5 + 5e-14, 0, 0], direction: vecX(-1) }, vecZero(), 5)!

	expect(intersection.distance).toBeGreaterThan(0)
	expect(intersection.distance).toBeLessThan(1e-12)
	expectVectorClose(intersection.point, vecX(5))
})

test('tangent, surface, and invalid rays follow strict forward semantics', () => {
	const tangent = intersectRaySphere({ origin: [-10, 5, 0], direction: vecX() }, vecZero(), 5)!
	expectVectorClose(tangent.point, vecY(5))
	expect(tangent.distance).toBeCloseTo(10, 12)
	expect(intersectRaySphere({ origin: vecX(5), direction: vecX() }, vecZero(), 5)).toBeUndefined()
	expectVectorClose(intersectRaySphere({ origin: vecX(5), direction: vecX(-1) }, vecZero(), 5)!.point, vecX(-5))
	expect(() => intersectRaySphere({ origin: vecZero(), direction: vecZero() }, vecZero(), 5)).toThrow()
	expect(intersectRaySphere({ origin: vecZero(), direction: vecX() }, vecZero(), 0)).toBeUndefined()
})

test('command offset, reversed direction, and north-wrap errors are explicit', () => {
	const slit = solveDomeSlit({ origin: vecZero(), direction: vecX() }, { center: vecZero(), radius: 5, azimuthOffset: deg(10), azimuthDirection: -1 })!
	expect(slit.commandAzimuth).toBeCloseTo(deg(280), 12)
	expect(domeAzimuthError(deg(359), deg(1))).toBeCloseTo(deg(2), 12)
	expect(domeAzimuthError(deg(1), deg(359))).toBeCloseTo(deg(-2), 12)
	expect(isDomeMoveRequired(deg(359), deg(1), deg(1))).toBeTrue()
	expect(isDomeMoveRequired(deg(359), deg(1), deg(2))).toBeFalse()
})

test('inverse to forward to physical ray preserves offsets and hits the dome sphere', () => {
	const geometry = createIdealAltAzGeometry({ opticalOrigin: [0.8, -0.3, 0.4] })
	const expectedEncoders = { primary: deg(65), secondary: deg(32) }
	const target = mountDirectionFromEncoders(geometry, expectedEncoders)
	const encoders = solveMountEncoders(geometry, target, {
		initial: { primary: deg(60), secondary: deg(30) },
		primaryRange: [0, PI],
		secondaryRange: [0, PIOVERTWO],
		tolerance: 1e-12,
	})
	expect(encoders.converged).toBeTrue()
	const pose = mountPoseFromEncoders(geometry, encoders)
	const ray = mountPoseToOpticalRay(pose)
	const dome = { center: vecZero(), radius: 5 }
	const slit = solveDomeSlit(ray, dome)!
	const direct = solveDomeSlitFromMount(geometry, encoders, dome)!

	expectVectorClose(pose.direction, target)
	expectVectorClose(ray.origin, pose.origin)
	expectVectorClose(direct.point, slit.point)
	expect(Math.hypot(slit.point[0], slit.point[1], slit.point[2])).toBeCloseTo(5, 12)
	const targetAzimuth = enuVectorToHorizontal(target).azimuth
	expect(Math.abs(domeAzimuthError(targetAzimuth, slit.azimuth))).toBeGreaterThan(1e-3)
})

test('recovered alignment is materialized once in the end-to-end dome solution', () => {
	const trueRotation = matRodriguesRotation([0.3, -0.1, 0.7], deg(9))
	const nominal = createIdealAltAzGeometry({ opticalOrigin: [0.5, 0.2, -0.1] })
	const calibrationPositions = [
		{ primary: deg(15), secondary: deg(20) },
		{ primary: deg(110), secondary: deg(40) },
		{ primary: deg(230), secondary: deg(55) },
		{ primary: deg(320), secondary: deg(25) },
	]
	const observations = calibrationPositions.map((encoders) => {
		const world = matMulVec(trueRotation, mountDirectionFromEncoders(nominal, encoders))
		const horizontal = enuVectorToHorizontal(world)
		return { encoders, azimuth: horizontal.azimuth, altitude: horizontal.altitude }
	})
	const alignment = fitMountAlignment(nominal, observations)
	const aligned = applyDirectionAlignment(nominal, alignment)
	const requestedHorizontal = { azimuth: deg(140), altitude: deg(38) }
	const target = horizontalToEnuVector(requestedHorizontal.azimuth, requestedHorizontal.altitude)
	const encoders = solveMountEncoders(aligned, target, { initial: { primary: deg(130), secondary: deg(35) }, tolerance: 1e-11 })
	const slit = solveDomeSlitFromMount(aligned, encoders, { center: vecZero(), radius: 4 })!

	expect(encoders.converged).toBeTrue()
	expectVectorClose(mountDirectionFromEncoders(aligned, encoders), target, 10)
	expect(Math.hypot(slit.point[0], slit.point[1], slit.point[2])).toBeCloseTo(4, 11)
	for (let i = 0; i < 9; i++) expect(aligned.baseToWorld.rotation[i]).toBeCloseTo(trueRotation[i], 10)
})

test('a German equatorial mount at the centre of a dome looks out at the azimuth of its target on either side', () => {
	const latitude = deg(-23.5)
	const localSiderealTime = deg(100)
	const rightAscension = deg(70)
	const declination = deg(-10)
	const [azimuth] = equatorialToHorizontal(rightAscension, declination, latitude, localSiderealTime)
	const centred = { radius: 2.5, northDisplacement: 0, eastDisplacement: 0, upDisplacement: 0, otaOffset: 0 }

	const west = domeSlitForEquatorialMount({ rightAscension, declination, latitude, localSiderealTime, side: 'WEST' }, centred)!
	const east = domeSlitForEquatorialMount({ rightAscension, declination, latitude, localSiderealTime, side: 'EAST' }, centred)!
	expect(west.azimuth).toBeCloseTo(azimuth, 9)
	expect(east.azimuth).toBeCloseTo(azimuth, 9)
})

test('the offset of the tube moves the slit to opposite sides of the target on the two sides of the pier', () => {
	const position = { rightAscension: deg(70), declination: deg(-10), latitude: deg(-23.5), localSiderealTime: deg(100) }
	const [azimuth] = equatorialToHorizontal(position.rightAscension, position.declination, position.latitude, position.localSiderealTime)
	const displaced = { radius: 2.5, northDisplacement: 0.2, eastDisplacement: -0.1, upDisplacement: 0.3, otaOffset: 0.4 }

	const west = domeSlitForEquatorialMount({ ...position, side: 'WEST' }, displaced)!
	const east = domeSlitForEquatorialMount({ ...position, side: 'EAST' }, displaced)!
	expect(Math.abs(domeAzimuthError(west.azimuth, east.azimuth))).toBeGreaterThan(deg(5))
	expect(Math.sign(domeAzimuthError(azimuth, west.azimuth))).toBe(-Math.sign(domeAzimuthError(azimuth, east.azimuth)))
	// A mount far outside the dome, looking away from it, finds no slit.
	expect(domeSlitForEquatorialMount({ ...position, side: 'WEST' }, { ...displaced, northDisplacement: 10 })).toBeUndefined()
})
