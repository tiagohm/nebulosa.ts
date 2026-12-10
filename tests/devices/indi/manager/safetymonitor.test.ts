import { expect, test } from 'bun:test'
import { DEFAULT_SAFETY_MONITOR, DEFAULT_THERMOMETER, DEFAULT_WEATHER, DeviceInterfaceType, isSafetyJudge, isSafetyMonitor, type SafetyMonitor } from '../../../../src/devices/indi/device'
import { CameraManager } from '../../../../src/devices/indi/manager/camera'
import type { DeviceHandler } from '../../../../src/devices/indi/manager/device'
import { SafetyMonitorManager } from '../../../../src/devices/indi/manager/safetymonitor'
import { WeatherManager } from '../../../../src/devices/indi/manager/weather'
import type { DefLightVector, DefSwitchVector, SetLightVector } from '../../../../src/devices/indi/types'
import { client, createRecordingClient, defSwitch, driverInfo } from './util'

function safetyStatus(device: string, state: DefLightVector['state']): DefLightVector {
	return { device, name: 'SAFETY_STATUS', state, elements: { SAFETY: { name: 'SAFETY', value: state } } }
}

function connection(device: string, connected: boolean): DefSwitchVector {
	return {
		device,
		name: 'CONNECTION',
		state: 'Ok',
		permission: 'rw',
		rule: 'OneOfMany',
		elements: {
			CONNECT: defSwitch('CONNECT', connected),
			DISCONNECT: defSwitch('DISCONNECT', !connected),
		},
	}
}

for (const clientType of ['INDI', 'ALPACA'] as const) {
	test(`keeps a standalone ${clientType} monitor connectable before SAFETY_STATUS`, () => {
		const { recordingClient, switchCommands } = createRecordingClient(clientType)
		const manager = new SafetyMonitorManager({ get: () => undefined })
		const testClient = { ...recordingClient, type: clientType }

		manager.textVector(testClient, driverInfo('Safety', DeviceInterfaceType.AUXILIARY), 'defTextVector')
		const safety = manager.get(testClient, 'Safety')!
		expect(safety).toBeDefined()
		expect(safety.connected).toBeFalse()
		expect(safety.hasSafety).toBeFalse()
		expect(safety.safe).toBeFalse()

		manager.connect(safety)
		expect(switchCommands.at(-1)).toEqual({ device: 'Safety', name: 'CONNECTION', elements: { CONNECT: true } })

		manager.switchVector(testClient, connection('Safety', true), 'setSwitchVector')
		expect(safety.connected).toBeTrue()
		expect(safety.hasSafety).toBeFalse()
		manager.lightVector(testClient, safetyStatus('Safety', 'Ok'), 'defLightVector')
		expect(safety.hasSafety).toBeTrue()
		expect(safety.safe).toBeTrue()

		manager.switchVector(testClient, connection('Safety', false), 'setSwitchVector')
		manager.delProperty(testClient, { device: 'Safety', name: 'SAFETY_STATUS' })
		expect(manager.get(testClient, 'Safety')).toBe(safety)
		expect(safety.hasSafety).toBeFalse()
		expect(safety.safe).toBeFalse()

		manager.connect(safety)
		expect(switchCommands.at(-1)).toEqual({ device: 'Safety', name: 'CONNECTION', elements: { CONNECT: true } })
	})
}

test('creates only AUXILIARY native INDI standalones', () => {
	const manager = new SafetyMonitorManager({ get: () => undefined })

	manager.lightVector(client, safetyStatus('Safety', 'Ok'), 'defLightVector')
	expect(manager.get(client, 'Safety')).toBeUndefined()

	manager.textVector(client, driverInfo('Safety', DeviceInterfaceType.AUXILIARY), 'defTextVector')
	expect(manager.get(client, 'Safety')).toBeDefined()

	manager.textVector(client, driverInfo('Not Auxiliary', DeviceInterfaceType.CCD), 'defTextVector')
	manager.lightVector(client, safetyStatus('Not Auxiliary', 'Ok'), 'defLightVector')
	expect(manager.get(client, 'Not Auxiliary')).toBeUndefined()
})

test('withdraws a connected native INDI standalone that does not publish SAFETY_STATUS within its grace', async () => {
	const removed: string[] = []
	const manager = new SafetyMonitorManager({ get: () => undefined }, undefined, { standaloneGrace: 20 })
	manager.addHandler({ added: () => {}, updated: () => {}, removed: (device) => removed.push(device.name) })

	// A disconnected candidate stays, so it can be connected.
	manager.textVector(client, driverInfo('Relay', DeviceInterfaceType.AUXILIARY), 'defTextVector')
	manager.switchVector(client, connection('Relay', false), 'defSwitchVector')
	await Bun.sleep(40)
	expect(manager.get(client, 'Relay')).toBeDefined()

	// Connected without SAFETY_STATUS, it is withdrawn once the grace ends, and a connection vector does not bring it back.
	manager.switchVector(client, connection('Relay', true), 'setSwitchVector')
	expect(manager.get(client, 'Relay')).toBeDefined()
	await Bun.sleep(40)
	expect(manager.get(client, 'Relay')).toBeUndefined()
	expect(removed).toEqual(['Relay'])
	manager.switchVector(client, connection('Relay', true), 'setSwitchVector')
	expect(manager.get(client, 'Relay')).toBeUndefined()

	// Publishing SAFETY_STATUS later makes it a safety monitor again.
	manager.lightVector(client, safetyStatus('Relay', 'Ok'), 'defLightVector')
	expect(manager.get(client, 'Relay')?.safe).toBeTrue()
})

test('keeps a connected native INDI standalone that publishes SAFETY_STATUS within its grace', async () => {
	const manager = new SafetyMonitorManager({ get: () => undefined }, undefined, { standaloneGrace: 20 })

	manager.textVector(client, driverInfo('Safety', DeviceInterfaceType.AUXILIARY), 'defTextVector')
	manager.switchVector(client, connection('Safety', true), 'defSwitchVector')
	manager.lightVector(client, safetyStatus('Safety', 'Alert'), 'defLightVector')
	await Bun.sleep(40)
	expect(manager.get(client, 'Safety')).toMatchObject({ connected: true, safe: false })
})

test('never withdraws an Alpaca standalone, and closing a client cancels its pending withdrawals', async () => {
	const { recordingClient } = createRecordingClient('ALPACA')
	const alpaca = { ...recordingClient, type: 'ALPACA' as const }
	const manager = new SafetyMonitorManager({ get: () => undefined }, undefined, { standaloneGrace: 20 })

	manager.textVector(alpaca, driverInfo('Alpaca Safety', DeviceInterfaceType.AUXILIARY), 'defTextVector')
	manager.switchVector(alpaca, connection('Alpaca Safety', true), 'setSwitchVector')
	await Bun.sleep(40)
	expect(manager.get(alpaca, 'Alpaca Safety')).toBeDefined()

	const removed: string[] = []
	manager.addHandler({ added: () => {}, updated: () => {}, removed: (device) => removed.push(device.name) })
	manager.textVector(client, driverInfo('Relay', DeviceInterfaceType.AUXILIARY), 'defTextVector')
	manager.switchVector(client, connection('Relay', true), 'setSwitchVector')
	manager.close(client, false)
	await Bun.sleep(40)
	expect(removed).toEqual(['Relay'])
})

test('creates a proxy without replacing parent interfaces', () => {
	let cameraUpdated = 0

	const handler: DeviceHandler<SafetyMonitor> = {
		added: function (device: SafetyMonitor) {},
		updated: function (device: SafetyMonitor, property: string) {
			if (property === 'safe' && device.type === 'camera') cameraUpdated++
		},
		removed: function (device: SafetyMonitor) {},
	}

	const cameraManager = new CameraManager()
	cameraManager.textVector(client, driverInfo('Camera', DeviceInterfaceType.CCD), 'defTextVector')
	const camera = cameraManager.get(client, 'Camera')!
	const manager = new SafetyMonitorManager(cameraManager)
	manager.addHandler(handler)

	manager.lightVector(client, safetyStatus('Camera', 'Ok'), 'defLightVector')
	const safety = manager.get(client, 'Camera')!
	expect(safety).toBeDefined()
	expect(safety.safe).toBeTrue()

	expect(camera).not.toContainKey('safe')

	const partial: SetLightVector = { device: 'Camera', name: 'SAFETY_STATUS', elements: { SAFETY: { name: 'SAFETY', value: 'Alert' } } }
	manager.lightVector(client, partial, 'setLightVector')
	expect(safety.safe).toBeTrue()

	manager.lightVector(client, { ...partial, state: 'Alert' }, 'setLightVector')
	expect(safety.safe).toBeFalse()

	manager.delProperty(client, { device: 'Camera', name: 'SAFETY_STATUS' })
	expect(manager.get(client, 'Camera')).toBeUndefined()
	expect(camera).not.toContainKey('safe')

	expect(cameraUpdated).toBe(0)
})

test('a proxy keeps its own judgement apart from a weather station that judges its readings', () => {
	const weatherManager = new WeatherManager()
	weatherManager.textVector(client, driverInfo('Station', DeviceInterfaceType.WEATHER), 'defTextVector')
	const station = weatherManager.get(client, 'Station')!
	const manager = new SafetyMonitorManager(weatherManager)

	manager.lightVector(client, safetyStatus('Station', 'Ok'), 'defLightVector')
	const safety = manager.get(client, 'Station')!
	expect(safety.hasSafety).toBeTrue()
	expect(safety.safe).toBeTrue()
	expect(station.hasSafety).toBeFalse()
	expect(station.safe).toBeFalse()
})

test('tells a safety monitor from a weather station that judges safety', () => {
	expect(isSafetyMonitor(DEFAULT_SAFETY_MONITOR)).toBeTrue()
	expect(isSafetyMonitor(DEFAULT_WEATHER)).toBeFalse()
	expect(isSafetyJudge(DEFAULT_SAFETY_MONITOR)).toBeTrue()
	expect(isSafetyJudge(DEFAULT_WEATHER)).toBeTrue()
	expect(isSafetyJudge(DEFAULT_THERMOMETER)).toBeFalse()
})
