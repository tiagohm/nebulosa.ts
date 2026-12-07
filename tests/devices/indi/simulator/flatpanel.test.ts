import { describe, expect, test } from 'bun:test'
import { IndiClientHandlerSet } from '../../../../src/devices/indi/client'
import { FlatPanelManager } from '../../../../src/devices/indi/manager/flatpanel'
import { CameraLinks } from '../../../../src/devices/indi/simulator/camera.links'
import { ClientSimulator } from '../../../../src/devices/indi/simulator/client'
import { FlatPanelSimulator } from '../../../../src/devices/indi/simulator/flatpanel'
import { isTimeConsumingTestSkipped, waitUntil } from '../../../util'

// Integration coverage for simulated flat-panel power and intensity.

const SKIP = isTimeConsumingTestSkipped()

describe.skipIf(SKIP)('flat-panel simulator', () => {
	test('integrates light and intensity controls with flat-panel manager', async () => {
		const handler = new IndiClientHandlerSet()
		const manager = new FlatPanelManager()
		handler.add(manager)

		using client = new ClientSimulator('flat-panel', handler)
		using simulator = new FlatPanelSimulator('Light Box Simulator', client)
		const panel = manager.get(client, simulator.name)!

		manager.connect(panel)
		await waitUntil(() => panel.connected)

		expect(manager.properties.length).toBe(1)
		expect(panel.enabled).toBeFalse()
		expect(panel.intensity.max).toBe(255)
		manager.enable(panel)
		await waitUntil(() => panel.enabled)
		manager.intensity(panel, 99)
		await waitUntil(() => panel.intensity.value === 99)
		manager.disable(panel)
		await waitUntil(() => !panel.enabled)

		simulator.dispose()
		expect(manager.has(client, panel.name)).toBeFalse()
		expect(manager.properties.length).toBe(0)
	})
})

test('the brightest lit panel of the client lights the flats of its cameras, and none leaves them as configured', () => {
	const handler = new IndiClientHandlerSet()
	using client = new ClientSimulator('panel-links', handler)
	using panel = new FlatPanelSimulator('Light Box Simulator', client)
	const links = new CameraLinks(
		client,
		() => ({ telescope: '', focuser: '', wheel: '', rotator: '' }),
		{},
		() => 0,
	)
	expect(links.panelIllumination()).toBeUndefined()

	client.sendSwitch({ device: panel.name, name: 'CONNECTION', elements: { CONNECT: true } })
	client.sendNumber({ device: panel.name, name: 'FLAT_LIGHT_INTENSITY', elements: { FLAT_LIGHT_INTENSITY_VALUE: 51 } })
	expect(links.panelIllumination()).toBeUndefined()
	client.sendSwitch({ device: panel.name, name: 'FLAT_LIGHT_CONTROL', elements: { FLAT_LIGHT_ON: true } })
	expect(links.panelIllumination()).toBeCloseTo(0.2, 10)
})
