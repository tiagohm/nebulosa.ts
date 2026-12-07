import { expect, test } from 'bun:test'
import { DEFAULT_CAMERA_SIMULATOR_CONFIG } from '../../../../src/devices/indi/simulator/camera.config'
import { CameraOptics, type CameraOpticsState, opticsWithFocusShift } from '../../../../src/devices/indi/simulator/camera.optics'
import { TestBus } from '../../../util/bus'

const OPTICS = { focalLength: 500, aperture: 100, cameraAngle: 0, mirrored: false, bestFocus: 50000, aberration: { enabled: false } } as unknown as CameraOpticsState

test('a filter shifts the best focus unless the focus model is disabled', () => {
	expect(opticsWithFocusShift(OPTICS, 120).bestFocus).toBe(50120)
	expect(opticsWithFocusShift(OPTICS, -80).bestFocus).toBe(49920)
	expect(opticsWithFocusShift(OPTICS, 0)).toBe(OPTICS)
	expect(opticsWithFocusShift(OPTICS, undefined)).toBe(OPTICS)
	expect(opticsWithFocusShift({ ...OPTICS, bestFocus: 0 }, 120).bestFocus).toBe(0)
})

test('the best focus drifts with the temperature of the focuser probe by the thermal drift, and not without one', () => {
	const optics = new CameraOptics(new TestBus(), DEFAULT_CAMERA_SIMULATOR_CONFIG.optics)
	expect(optics.thermalShift(10)).toBe(0)

	optics.handleNumber({ device: 'Camera', name: 'SIMULATOR_THERMAL_FOCUS', elements: { DRIFT: -120, REFERENCE: 15 } })
	expect(optics.thermalShift(15)).toBeCloseTo(0)
	expect(optics.thermalShift(12)).toBe(360)
	expect(optics.thermalShift(20)).toBe(-600)
	expect(optics.thermalShift(undefined)).toBe(0)
	expect(opticsWithFocusShift(optics.snapshot(), optics.thermalShift(12)).bestFocus).toBe(DEFAULT_CAMERA_SIMULATOR_CONFIG.optics.bestFocus + 360)
})
