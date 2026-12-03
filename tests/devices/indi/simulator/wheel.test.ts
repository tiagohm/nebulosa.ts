import { describe, expect, test } from 'bun:test'
import { IndiClientHandlerSet } from '../../../../src/devices/indi/client'
import { WheelManager } from '../../../../src/devices/indi/manager/wheel'
import { ClientSimulator } from '../../../../src/devices/indi/simulator/client'
import { WheelSimulator } from '../../../../src/devices/indi/simulator/wheel'
import { isTimeConsumingTestSkipped, waitUntil } from '../../../util'

// Integration coverage for simulated filter-wheel slots, labels, and movement.

const SKIP = isTimeConsumingTestSkipped()

describe.skipIf(SKIP)('wheel simulator', () => {
	test('integrates slot movement and names with wheel manager', async () => {
		const handler = new IndiClientHandlerSet()
		const manager = new WheelManager()
		handler.add(manager)

		using client = new ClientSimulator('wheel', handler)
		using simulator = new WheelSimulator('Wheel Simulator', client)
		const wheel = manager.get(client, simulator.name)!

		manager.connect(wheel)
		await waitUntil(() => wheel.connected)

		expect(manager.properties.length).toBe(1)
		expect(wheel.count).toBe(8)
		expect(wheel.position).toBe(0)
		expect(wheel.names).toEqual(['L', 'R', 'G', 'B', 'Ha', 'SII', 'OIII', 'Dark'])
		expect(wheel.canSetNames).toBeTrue()

		manager.moveTo(wheel, 3)
		await waitUntil(() => wheel.moving)
		await waitUntil(() => !wheel.moving, 3000)
		expect(wheel.position).toBe(3)

		manager.slots(wheel, ['Lum', 'Red', 'Green', 'Blue', 'OIII'])
		await waitUntil(() => wheel.names[4] === 'OIII')
		expect(wheel.names).toEqual(['Lum', 'Red', 'Green', 'Blue', 'OIII', 'SII', 'OIII', 'Dark'])

		simulator.dispose()
		expect(manager.has(client, wheel.name)).toBeFalse()
		expect(manager.properties.length).toBe(0)
	})

	test('shifts the focus by the filter in the light path, editable per slot', async () => {
		const handler = new IndiClientHandlerSet()
		const manager = new WheelManager()
		handler.add(manager)

		using client = new ClientSimulator('wheel', handler)
		using simulator = new WheelSimulator('Wheel Simulator', client, { config: { focusShifts: [0, 120, -80] } })
		const wheel = manager.get(client, simulator.name)!

		manager.connect(wheel)
		await waitUntil(() => wheel.connected)
		expect(simulator.focusShift).toBe(0)

		manager.moveTo(wheel, 1)
		await waitUntil(() => !wheel.moving && wheel.position === 1, 3000)
		expect(simulator.focusShift).toBe(120)

		client.sendNumber({ device: simulator.name, name: 'SIMULATOR_FOCUS_SHIFT', elements: { FOCUS_SHIFT_2: 45 } })
		expect(simulator.focusShift).toBe(45)

		manager.moveTo(wheel, 5)
		await waitUntil(() => !wheel.moving && wheel.position === 5, 3000)
		expect(simulator.focusShift).toBe(0)
	})

	test('cancels a pending move when returning to the current slot', async () => {
		const handler = new IndiClientHandlerSet()
		const manager = new WheelManager()
		handler.add(manager)

		using client = new ClientSimulator('wheel', handler)
		using simulator = new WheelSimulator('Wheel Simulator', client)
		const wheel = manager.get(client, simulator.name)!

		manager.connect(wheel)
		await waitUntil(() => wheel.connected)

		manager.moveTo(wheel, 4)
		await waitUntil(() => wheel.moving)
		expect(wheel.position).toBe(0)

		manager.moveTo(wheel, 0)
		await waitUntil(() => !wheel.moving)
		expect(wheel.position).toBe(0)
	})
})
