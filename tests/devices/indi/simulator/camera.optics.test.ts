import { expect, test } from 'bun:test'
import { type CameraOpticsState, opticsWithFocusShift } from '../../../../src/devices/indi/simulator/camera.optics'

const OPTICS = { focalLength: 500, aperture: 100, cameraAngle: 0, mirrored: false, bestFocus: 50000, aberration: { enabled: false } } as unknown as CameraOpticsState

test('a filter shifts the best focus unless the focus model is disabled', () => {
	expect(opticsWithFocusShift(OPTICS, 120).bestFocus).toBe(50120)
	expect(opticsWithFocusShift(OPTICS, -80).bestFocus).toBe(49920)
	expect(opticsWithFocusShift(OPTICS, 0)).toBe(OPTICS)
	expect(opticsWithFocusShift(OPTICS, undefined)).toBe(OPTICS)
	expect(opticsWithFocusShift({ ...OPTICS, bestFocus: 0 }, 120).bestFocus).toBe(0)
})
