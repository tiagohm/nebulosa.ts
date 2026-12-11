import { expect, test } from 'bun:test'
import { type Client, DEFAULT_CAMERA, DEFAULT_FOCUSER, DEFAULT_MOUNT, DEFAULT_WHEEL, type SnoopedDevices } from '../../../../src/devices/indi/device'
import { CameraManager } from '../../../../src/devices/indi/manager/camera'
import type { NewTextVector, PropertyState, SetNumberVector } from '../../../../src/devices/indi/types'
import { client, setupDevice } from './util'

test('resets deleted INDI properties to defaults', () => {
	const manager = new CameraManager()
	const device = setupDevice(structuredClone(DEFAULT_CAMERA))

	manager.add(device)

	device.frameFormats = [{ name: 'FITS', label: 'FITS' }]
	device.frameFormat = 'FITS'
	device.frame.width.max = 1280
	device.gain.max = 300
	device.gain.value = 60
	device.exposure.max = 3600
	device.exposure.value = 10
	device.exposuring = true

	manager.delProperty(client, { device: device.name, name: 'CCD_CAPTURE_FORMAT' })
	manager.delProperty(client, { device: device.name, name: 'CCD_FRAME' })
	manager.delProperty(client, { device: device.name, name: 'CCD_GAIN' })
	manager.delProperty(client, { device: device.name, name: 'CCD_EXPOSURE' })

	expect(device.frameFormats).toEqual(DEFAULT_CAMERA.frameFormats)
	expect(device.frameFormat).toBe(DEFAULT_CAMERA.frameFormat)
	expect(device.frame).toEqual(DEFAULT_CAMERA.frame)
	expect(device.gain).toEqual(DEFAULT_CAMERA.gain)
	expect(device.exposure).toEqual(DEFAULT_CAMERA.exposure)
	expect(device.exposuring).toBe(DEFAULT_CAMERA.exposuring)
})

test('reports the transfer formats the driver defines', () => {
	const manager = new CameraManager()
	const device = setupDevice(structuredClone(DEFAULT_CAMERA))

	manager.add(device)

	manager.switchVector(
		client,
		{
			device: device.name,
			name: 'CCD_TRANSFER_FORMAT',
			label: 'Transfer Format',
			group: 'Main Control',
			state: 'Idle',
			permission: 'rw',
			rule: 'OneOfMany',
			timeout: 0,
			elements: { FORMAT_FITS: { name: 'FORMAT_FITS', value: true }, FORMAT_XISF: { name: 'FORMAT_XISF', value: false }, FORMAT_RAW: { name: 'FORMAT_RAW', value: false } },
		},
		'defSwitchVector',
	)
	expect(device.transferFormats).toEqual(['FITS', 'XISF'])

	manager.delProperty(client, { device: device.name, name: 'CCD_TRANSFER_FORMAT' })
	expect(device.transferFormats).toEqual(DEFAULT_CAMERA.transferFormats)
})

test('ignores a countdown tick published after the exposure ended', () => {
	const manager = new CameraManager()
	const device = setupDevice(structuredClone(DEFAULT_CAMERA))
	manager.add(device)

	const exposure = (state: PropertyState, value: number): SetNumberVector => ({ device: device.name, name: 'CCD_EXPOSURE', state, elements: { CCD_EXPOSURE_VALUE: { name: 'CCD_EXPOSURE_VALUE', value } } })

	manager.startExposure(device, 5)
	manager.numberVector(client, exposure('Busy', 5), 'setNumberVector')
	expect(device.exposuring).toBeTrue()

	manager.stopExposure(device)
	manager.numberVector(client, exposure('Idle', 0), 'setNumberVector')
	manager.numberVector(client, exposure('Busy', 0), 'setNumberVector')
	expect(device.exposuring).toBeFalse()
	expect(device.exposure.state).toBe('Idle')

	// A Busy with time left is an exposure, whoever started it.
	manager.numberVector(client, exposure('Busy', 3), 'setNumberVector')
	expect(device.exposuring).toBeTrue()

	// A Busy with no time left is the readout of the running exposure.
	manager.numberVector(client, exposure('Busy', 0), 'setNumberVector')
	expect(device.exposuring).toBeTrue()
	expect(device.exposure.state).toBe('Busy')
	manager.numberVector(client, exposure('Ok', 0), 'setNumberVector')
	expect(device.exposuring).toBeFalse()
	expect(device.exposure.state).toBe('Ok')
	manager.numberVector(client, exposure('Alert', 0), 'setNumberVector')
	expect(device.exposuring).toBeFalse()
	expect(device.exposure.state).toBe('Alert')
})

test('reports every answer to the cooling target with the reading published with it', () => {
	const manager = new CameraManager()
	const device = setupDevice(structuredClone(DEFAULT_CAMERA))
	manager.add(device)
	const answers: [string, PropertyState, number | undefined][] = []
	manager.addHandler({ added() {}, removed() {}, vectorState: (_, vector) => answers.push([vector.name, vector.state, (vector as SetNumberVector).elements.CCD_TEMPERATURE_VALUE?.value]) })

	const temperature = (state: PropertyState, value: number): SetNumberVector => ({ device: device.name, name: 'CCD_TEMPERATURE', state, elements: { CCD_TEMPERATURE_VALUE: { name: 'CCD_TEMPERATURE_VALUE', value } } })
	manager.numberVector(client, temperature('Busy', 12.5), 'setNumberVector')
	manager.numberVector(client, temperature('Busy', 12.5), 'setNumberVector')
	manager.numberVector(client, temperature('Ok', -10), 'setNumberVector')

	expect(answers).toEqual([
		['CCD_TEMPERATURE', 'Busy', 12.5],
		['CCD_TEMPERATURE', 'Busy', 12.5],
		['CCD_TEMPERATURE', 'Ok', -10],
	])
})

test('snoops by name only the devices of the camera client', () => {
	const sent: NewTextVector[] = []
	const owner: Client = { ...client, sendText: (vector) => sent.push(vector) }
	const other: Client = { ...client, id: 'other' }
	const manager = new CameraManager()
	const camera = setupDevice(structuredClone(DEFAULT_CAMERA), owner)
	const mount = setupDevice(structuredClone(DEFAULT_MOUNT), other)
	const focuser = setupDevice(structuredClone(DEFAULT_FOCUSER), owner)

	manager.snoop(camera, mount, focuser)

	// An INDI driver can only snoop devices of its own server, so the mount of another client is cleared.
	expect(sent).toEqual([{ device: camera.name, name: 'ACTIVE_DEVICES', elements: { ACTIVE_TELESCOPE: '', ACTIVE_ROTATOR: '', ACTIVE_FOCUSER: focuser.name, ACTIVE_FILTER: '' } }])
})

test('hands the snooped devices themselves to a client that reads them', () => {
	const snooped: [string, SnoopedDevices][] = []
	const owner: Client = { ...client, type: 'ALPACA', sendText: () => expect.unreachable(), snoop: (device, devices) => snooped.push([device, devices]) }
	const other: Client = { ...client, id: 'other' }
	const manager = new CameraManager()
	const camera = setupDevice(structuredClone(DEFAULT_CAMERA), owner)
	const mount = setupDevice(structuredClone(DEFAULT_MOUNT), other)
	const wheel = setupDevice(structuredClone(DEFAULT_WHEEL), owner)

	manager.snoop(camera, mount, undefined, wheel)

	expect(snooped).toHaveLength(1)
	expect(snooped[0][0]).toBe(camera.name)
	expect(snooped[0][1].mount).toBe(mount)
	expect(snooped[0][1].wheel).toBe(wheel)
	expect(snooped[0][1].focuser).toBeUndefined()
	expect(snooped[0][1].rotator).toBeUndefined()
})
