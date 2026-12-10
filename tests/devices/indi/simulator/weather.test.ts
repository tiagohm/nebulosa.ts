import { describe, expect, test } from 'bun:test'
import { DEG2RAD } from '../../../../src/core/constants'
import { IndiClientHandlerSet } from '../../../../src/devices/indi/client'
import { SafetyMonitorManager } from '../../../../src/devices/indi/manager/safetymonitor'
import { WeatherManager } from '../../../../src/devices/indi/manager/weather'
import type { IndiProperty } from '../../../../src/devices/indi/properties'
import { ClientSimulator } from '../../../../src/devices/indi/simulator/client'
import type { SimulatorProperty } from '../../../../src/devices/indi/simulator/types'
import { WeatherSimulator } from '../../../../src/devices/indi/simulator/weather'
import { makeNumberVector } from '../../../../src/devices/indi/types'
import { waitUntil } from '../../../util'

function permissionOf(property: IndiProperty) {
	return property.type === 'LIGHT' ? undefined : property.permission
}

function setup(name: string = 'Weather Simulator') {
	const handler = new IndiClientHandlerSet()
	const manager = new WeatherManager()
	const safety = new SafetyMonitorManager(manager)
	handler.add(manager)
	handler.add(safety)
	const client = new ClientSimulator('weather', handler)
	const simulator = new WeatherSimulator(name, client)
	return { handler, manager, safety, client, simulator }
}

describe('weather simulator', () => {
	test('advertises the weather interface before publishing any parameter', async () => {
		const { manager, client, simulator } = setup()

		await waitUntil(() => manager.has(client, simulator.name))

		const weather = manager.get(client, simulator.name)!
		expect(weather.type).toBe('weather')
		expect(weather.interfaces).toEqual(['weather'])
		expect(weather.driver.executable).toBe('weather.simulator')
		expect(weather.connected).toBeFalse()

		// Sensors only exist once WEATHER_PARAMETERS arrives, which needs a connection.
		expect(manager.properties.get(weather)?.WEATHER_PARAMETERS).toBeUndefined()
		expect(weather.temperature).toBe(0)
		expect(weather.hasThermometer).toBeFalse()

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('publishes every sensor and the status lights on connect', async () => {
		const { manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		expect(weather.cloudCover).toBe(15)
		expect(weather.dewPoint).toBe(6.9)
		expect(weather.humidity).toBe(52)
		expect(weather.pressure).toBe(1013.2)
		expect(weather.rainRate).toBe(0)
		expect(weather.skyBrightness).toBe(0.002)
		expect(weather.skyQuality).toBe(21.3)
		expect(weather.skyTemperature).toBe(-22.4)
		expect(weather.starFWHM).toBe(2.4)
		expect(weather.temperature).toBe(16.8)
		expect(weather.hasThermometer).toBeTrue()
		expect(weather.windDirection).toBeCloseTo(135 * DEG2RAD, 12)
		expect(weather.windGust).toBe(4.2)
		expect(weather.windSpeed).toBe(2.6)
		expect(weather.updatePeriod?.value).toBe(60)

		const properties = manager.properties.get(weather)!
		expect(properties.SAFETY_STATUS.type).toBe('LIGHT')
		expect(properties.WEATHER_STATUS.type).toBe('LIGHT')
		expect(permissionOf(properties.WEATHER_PARAMETERS)).toBe('ro')
		expect(permissionOf(properties.SIMULATOR_WEATHER)).toBe('rw')

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('propagates each simulator control to the public parameters', async () => {
		const { manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!

		expect(simulator.setParameter('WEATHER_CLOUD_COVER', 87.5)).toBeTrue()
		expect(simulator.setParameter('WEATHER_WIND_DIRECTION', 270)).toBeTrue()
		expect(simulator.setParameter('WEATHER_TEMPERATURE', -3.5)).toBeTrue()
		expect(simulator.setParameter('WEATHER_UNKNOWN', 1)).toBeFalse()

		await waitUntil(() => weather.cloudCover === 87.5)
		expect(weather.windDirection).toBeCloseTo(270 * DEG2RAD, 12)
		expect(weather.temperature).toBe(-3.5)

		// A control write must reach WEATHER_PARAMETERS without a refresh.
		expect(manager.properties.get(weather)!.WEATHER_PARAMETERS.elements.WEATHER_CLOUD_COVER.value).toBe(87.5)

		// Out-of-range writes are clamped to the advertised range.
		client.sendNumber({ device: simulator.name, name: 'SIMULATOR_WEATHER', elements: { WEATHER_HUMIDITY: 250 } })
		await waitUntil(() => weather.humidity === 100)

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('refresh re-emits the parameters and returns the switch to off', async () => {
		const { manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		const before = manager.lastUpdatedAt(weather)!
		expect(before).toBeGreaterThan(0)

		await Bun.sleep(5)
		client.sendSwitch({ device: simulator.name, name: 'WEATHER_REFRESH', elements: { REFRESH: true } })

		// No value moved, yet freshness advanced.
		expect(weather.cloudCover).toBe(15)
		expect(manager.lastUpdatedAt(weather)!).toBeGreaterThan(before)
		expect(manager.properties.get(weather)!.WEATHER_REFRESH.elements.REFRESH.value).toBeFalse()

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('emits no reading while the device is disconnected', async () => {
		const { handler, manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		expect(weather.temperature).toBe(16.8)

		simulator.disconnect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === false)

		expect(manager.properties.get(weather)?.WEATHER_PARAMETERS).toBeUndefined()
		expect(manager.lastUpdatedAt(weather)).toBeUndefined()

		// The properties went away with the connection. A forced refresh or a control write must not
		// repopulate the sensors and their freshness for a station reporting itself disconnected.
		simulator.setParameter('WEATHER_TEMPERATURE', 21.5)
		simulator.refresh()
		client.sendNumber({ device: simulator.name, name: 'SIMULATOR_WEATHER', elements: { WEATHER_HUMIDITY: 61 } })

		expect(manager.properties.get(weather)?.WEATHER_PARAMETERS).toBeUndefined()
		expect(manager.lastUpdatedAt(weather)).toBeUndefined()
		expect(weather.hasThermometer).toBeFalse()
		expect(weather.humidity).toBeUndefined()

		// The common controls are not deleted with the connection, so they must keep acknowledging their
		// writes: a client that mutates one and never sees the resulting state has no way to read it back.
		const emitted: string[] = []
		handler.add({ setTextVector: (_, message) => void emitted.push(message.name) })
		client.sendText({ device: simulator.name, name: 'ACTIVE_DEVICES', elements: { ACTIVE_TELESCOPE: 'Mount Simulator' } })

		expect(emitted).toContain('ACTIVE_DEVICES')

		// The controls kept the values, which is what the next connection publishes.
		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		expect(weather.temperature).toBe(21.5)
		expect(weather.humidity).toBe(61)
		expect(manager.lastUpdatedAt(weather)!).toBeGreaterThan(0)

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('does not publish a load that completes after disconnect', async () => {
		let finishLoad!: (properties: readonly SimulatorProperty[]) => void
		const handler = new IndiClientHandlerSet()
		const manager = new WeatherManager()
		handler.add(manager)

		using client = new ClientSimulator('weather-late-load', handler)
		using simulator = new WeatherSimulator('Weather Simulator', client, {
			load: () =>
				new Promise<readonly SimulatorProperty[]>((resolve) => {
					finishLoad = resolve
				}),
		})

		const emitted: string[] = []
		handler.add({ setNumberVector: (_, message) => emitted.push(message.name) })

		simulator.connect()
		const weather = manager.get(client, simulator.name)!
		emitted.length = 0
		simulator.disconnect()
		finishLoad([makeNumberVector('', 'SIMULATOR_WEATHER', '', '', 'rw', ['WEATHER_TEMPERATURE', '', 21.5, -60, 60, 0.1, '%.1f'])])
		await Promise.resolve()
		await Promise.resolve()

		expect(manager.properties.get(weather)?.WEATHER_PARAMETERS).toBeUndefined()
		expect(emitted).toEqual([])
	})

	test('re-reads its sensors once every update period', async () => {
		const handler = new IndiClientHandlerSet()
		const manager = new WeatherManager()
		handler.add(manager)
		let now = 1000
		using client = new ClientSimulator('weather-period', handler)
		using simulator = new WeatherSimulator('Weather Simulator', client, { now: () => now })

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		expect(manager.setUpdatePeriod(weather, 15)).toBeTrue()
		await waitUntil(() => weather.updatePeriod?.value === 15)
		expect(weather.updatePeriod!.min).toBe(1)
		expect(weather.updatePeriod!.max).toBe(3600)

		simulator.tick()
		const readings = manager.lastUpdatedAt(weather)!

		// Nothing moves before the period has passed.
		now += 14999
		simulator.tick()
		expect(manager.lastUpdatedAt(weather)).toBe(readings)

		// A real driver re-reads its sensors on that period, republishing readings that did not move.
		await Bun.sleep(5)
		now += 1
		simulator.tick()
		expect(manager.lastUpdatedAt(weather)!).toBeGreaterThan(readings)
		expect(weather.temperature).toBe(16.8)
	})

	test('rebuilds the public parameters from the persisted controls', async () => {
		const saved: SimulatorProperty[] = []
		const handler = new IndiClientHandlerSet()
		const manager = new WeatherManager()
		handler.add(manager)
		const configStates: string[] = []
		handler.add({
			setSwitchVector: (_, message) => {
				if (message.name === 'CONFIG' && message.state !== undefined) configStates.push(message.state)
			},
		})

		using client = new ClientSimulator('weather-persistence', handler)
		using simulator = new WeatherSimulator('Weather Simulator', client, {
			save: (_, properties) => {
				saved.length = 0
				for (const property of properties) saved.push(structuredClone(property))
			},
			load: () => saved,
		})

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		simulator.setParameter('WEATHER_PRESSURE', 990.5)
		client.sendSwitch({ device: simulator.name, name: 'CONFIG', elements: { SAVE: true } })

		expect(configStates).toEqual(['Ok'])
		expect(saved.some((e) => e.name === 'SIMULATOR_WEATHER')).toBeTrue()
		expect(saved.some((e) => e.name === 'WEATHER_UPDATE')).toBeTrue()
		// Derived properties are excluded from persistence.
		expect(saved.some((e) => e.name === 'WEATHER_PARAMETERS')).toBeFalse()
		expect(saved.some((e) => e.name === 'WEATHER_STATUS')).toBeFalse()

		simulator.setParameter('WEATHER_PRESSURE', 1030)
		await waitUntil(() => weather.pressure === 1030)

		client.sendSwitch({ device: simulator.name, name: 'CONFIG', elements: { LOAD: true } })
		await waitUntil(() => weather.pressure === 990.5)
		expect(configStates.slice(-2)).toEqual(['Busy', 'Ok'])
		expect(manager.properties.get(weather)!.WEATHER_PARAMETERS.elements.WEATHER_PRESSURE.value).toBe(990.5)
	})

	test('reports a failed config load', async () => {
		const handler = new IndiClientHandlerSet()
		const configStates: string[] = []
		handler.add({
			setSwitchVector: (_, message) => {
				if (message.name === 'CONFIG' && message.state !== undefined) configStates.push(message.state)
			},
		})

		using client = new ClientSimulator('weather-config-error', handler)
		using simulator = new WeatherSimulator('Weather Simulator', client, {
			load: () => Promise.reject(new Error('load failed')),
		})

		client.sendSwitch({ device: simulator.name, name: 'CONFIG', elements: { LOAD: true } })

		expect(configStates).toEqual(['Busy'])
		await waitUntil(() => configStates.at(-1) === 'Alert')
		expect(configStates).toEqual(['Busy', 'Alert'])
	})

	test('judges the critical sensors in the weather status', async () => {
		const { manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.safe === true)

		const weather = manager.get(client, simulator.name)!
		expect(weather.hasSafety).toBeTrue()

		simulator.setParameter('WEATHER_WIND_SPEED', 9)
		await waitUntil(() => !weather.safe)
		simulator.setParameter('WEATHER_WIND_SPEED', 2.6)
		await waitUntil(() => weather.safe)

		simulator.disconnect()
		await waitUntil(() => !weather.connected)
		expect(weather.hasSafety).toBeFalse()
		expect(weather.safe).toBeFalse()

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('is a safety monitor that reads safe only while every critical sensor is Ok', async () => {
		const { manager, safety, client, simulator } = setup()

		// No SAFETY_STATUS before the connection, so no safety monitor either.
		await waitUntil(() => manager.has(client, simulator.name))
		expect(safety.get(client, simulator.name)).toBeUndefined()

		simulator.connect()
		await waitUntil(() => safety.get(client, simulator.name)?.safe === true)

		const weather = manager.get(client, simulator.name)!
		const monitor = safety.get(client, simulator.name)!
		expect(monitor.parentId).toBe(weather.id)

		// A warning is not safe.
		simulator.setParameter('WEATHER_HUMIDITY', 87)
		await waitUntil(() => !monitor.safe)

		simulator.setParameter('WEATHER_HUMIDITY', 52)
		await waitUntil(() => monitor.safe)

		simulator.setParameter('WEATHER_RAIN_HOUR', 0.5)
		await waitUntil(() => !monitor.safe)

		simulator.setParameter('WEATHER_RAIN_HOUR', 0)
		await waitUntil(() => monitor.safe)

		// Disconnecting deletes SAFETY_STATUS, which fails closed.
		simulator.disconnect()
		await waitUntil(() => !weather.connected)
		expect(monitor.safe).toBeFalse()

		simulator.dispose()
		client[Symbol.dispose]()
	})

	test('removes every property on disconnect and the device on dispose', async () => {
		const { manager, client, simulator } = setup()

		simulator.connect()
		await waitUntil(() => manager.get(client, simulator.name)?.connected === true)

		const weather = manager.get(client, simulator.name)!
		simulator.disconnect()
		await waitUntil(() => !weather.connected)

		const properties = manager.properties.get(weather)
		expect(properties?.WEATHER_PARAMETERS).toBeUndefined()
		expect(weather.cloudCover).toBeUndefined()
		expect(weather.hasThermometer).toBeFalse()
		expect(weather.updatePeriod).toBeUndefined()

		simulator.dispose()
		expect(manager.has(client, weather.name)).toBeFalse()
		client[Symbol.dispose]()
	})
})
