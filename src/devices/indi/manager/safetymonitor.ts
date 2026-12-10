import { CLIENT, type Client, DEFAULT_SAFETY_MONITOR, type Device, DeviceInterfaceType, isInterfaceType, type SafetyMonitor, type SubDevice } from '../device'
import type { IndiPropertyRegistry } from '../properties'
import type { DefLightVector, DefSwitchVector, DefTextVector, DelProperty, SetLightVector, SetSwitchVector, SetTextVector } from '../types'
import { DeviceManager, type DeviceProvider, makeDevice, makeDeviceId, proxyDevice } from './device'

// Cached discovery vectors used when a safety property arrives before driver identity or connection.
interface PendingSafetyMonitor {
	// Latest driver metadata used to classify INDI standalone devices and populate identity.
	driverInfo?: DefTextVector | SetTextVector
	// Latest connection vector used to seed standalone connection state.
	connection?: DefSwitchVector | SetSwitchVector
	// Latest safety vector used to seed the fail-closed domain state.
	safetyStatus?: DefLightVector | SetLightVector
	// Whether a native INDI standalone was withdrawn because its driver stayed connected without SAFETY_STATUS;
	// it is materialized again only once the driver publishes SAFETY_STATUS.
	withdrawn?: boolean
}

// Time a connected native INDI standalone may go without SAFETY_STATUS before it is withdrawn, in milliseconds. An
// INDI driver defines its properties right after it connects, so a driver still without the light after this long is
// an auxiliary device of another kind, such as a relay or power box.
export const STANDALONE_GRACE = 5000

// Options of a SafetyMonitorManager.
export interface SafetyMonitorManagerOptions {
	// Time a connected native INDI standalone may go without SAFETY_STATUS before it is withdrawn, in milliseconds;
	// STANDALONE_GRACE when absent.
	readonly standaloneGrace?: number
}

// Withdrawal pending for a connected native INDI standalone without SAFETY_STATUS.
interface StandaloneGrace {
	// Client of the standalone.
	readonly client: Client
	// Timer that withdraws it.
	readonly timer: ReturnType<typeof setTimeout>
}

// Manager for the transversal INDI SAFETY_STATUS light property. Known primary devices are exposed through
// a safety-monitor proxy; a native INDI standalone is created only for an AUXILIARY driver. Since an INDI driver
// defines SAFETY_STATUS only once connected, a disconnected AUXILIARY driver is kept as a candidate that can be
// connected; once connected, one that does not define SAFETY_STATUS within the standalone grace is withdrawn, and
// comes back only if it later publishes SAFETY_STATUS. Alpaca standalones are always safety monitors. hasSafety is true
// while SAFETY_STATUS is defined, and resets with safe once it is deleted. A proxy keeps its `safe` and `hasSafety` to
// itself, so it never writes or notifies the fields of a primary device that has its own, such as the safety judgement
// a weather station derives from WEATHER_STATUS.
export class SafetyMonitorManager extends DeviceManager<SafetyMonitor> {
	// Discovery state is isolated by client and released when that client closes.
	readonly #pendingByClient = new WeakMap<Client, Map<string, PendingSafetyMonitor>>()
	// Withdrawals pending for connected native INDI standalones without SAFETY_STATUS.
	readonly #graces = new Map<SafetyMonitor, StandaloneGrace>()

	// Parent provider must cover the primary device managers and must not resolve this manager itself. properties
	// is the registry shared with the other managers (see DeviceManager), and options sets the standalone grace.
	constructor(
		readonly provider: DeviceProvider<Device>,
		properties?: IndiPropertyRegistry,
		readonly options: SafetyMonitorManagerOptions = {},
	) {
		super(properties)
	}

	// Returns the cached discovery state for one physical device, creating it when requested.
	#pending(client: Client, name: string, create: boolean = true) {
		let devices = this.#pendingByClient.get(client)

		if (devices === undefined) {
			if (!create) return undefined
			devices = new Map()
			this.#pendingByClient.set(client, devices)
		}

		let pending = devices.get(name)

		if (pending === undefined && create) {
			pending = {}
			devices.set(name, pending)
		}

		return pending
	}

	// Whether the cached driver identity authorizes a parentless standalone for this backend: an Alpaca safety monitor,
	// or an AUXILIARY INDI driver that was not withdrawn, unless it published SAFETY_STATUS since.
	#canCreateStandalone(client: Client, pending: PendingSafetyMonitor) {
		if (client.type === 'ALPACA') return true
		if (pending.withdrawn && pending.safetyStatus === undefined) return false
		const value = pending.driverInfo?.elements.DRIVER_INTERFACE?.value
		return value !== undefined && isInterfaceType(+value, DeviceInterfaceType.AUXILIARY)
	}

	// Creates a proxy only after its primary has reported SAFETY_STATUS, or an authorized standalone from
	// driver identity and connection state before the safety property exists.
	#materialize(client: Client, name: string) {
		const parent = this.provider.get(client, name)
		let device = this.get(client, name)

		if (device !== undefined && parent !== undefined && device.parentId === undefined) {
			this.remove(device)
			device = undefined
		}

		if (device !== undefined) return device

		const pending = this.#pending(client, name)!

		if (parent !== undefined) {
			if (pending.safetyStatus === undefined) return undefined

			const id = makeDeviceId(client, 'safetyMonitor', parent.name)
			device = proxyDevice(parent, id, 'safetyMonitor', ['safe', 'hasSafety']) as SubDevice<SafetyMonitor, Device>
			device.hasSafety = true
			device.safe = pending.safetyStatus.state === 'Ok'
			this.add(device, client)
			return device
		}

		if (!this.#canCreateStandalone(client, pending)) return undefined

		const standalone = makeDevice(DEFAULT_SAFETY_MONITOR, client, name, pending.driverInfo?.elements)
		standalone.hasSafety = pending.safetyStatus !== undefined
		standalone.safe = standalone.hasSafety && pending.safetyStatus?.state === 'Ok'
		this.add(standalone, client)
		return standalone
	}

	// Caches driver identity, materializes pending devices, and refreshes standalone driver metadata.
	textVector(client: Client, message: DefTextVector | SetTextVector, tag: string) {
		if (message.name !== 'DRIVER_INFO') return

		const pending = this.#pending(client, message.device)!
		pending.driverInfo = message
		const device = this.#materialize(client, message.device)

		// A connection vector may precede DRIVER_INFO. Replay it after the standalone exists so the base
		// manager can emit the connection transition and request properties for a connected device.
		if (device !== undefined && pending.connection !== undefined) {
			super.switchVector(client, pending.connection, tag)
		}
	}

	// Caches and applies the common CONNECTION switch after a safety device can be materialized.
	switchVector(client: Client, message: DefSwitchVector | SetSwitchVector, tag: string) {
		if (message.name !== 'CONNECTION') return

		this.#pending(client, message.device)!.connection = message
		const device = this.#materialize(client, message.device)

		if (device !== undefined) {
			super.switchVector(client, message, tag)
			this.#watch(client, device)
		}
	}

	// Starts the standalone grace of a connected native INDI standalone that has no SAFETY_STATUS yet, and cancels it
	// for one that disconnected or published it.
	#watch(client: Client, device: SafetyMonitor) {
		if (device.parentId !== undefined || client.type === 'ALPACA') return

		if (!device.connected || this.#pending(client, device.name, false)?.safetyStatus !== undefined) {
			this.#cancelGrace(device)
			return
		}

		if (this.#graces.has(device)) return

		const timer = setTimeout(() => this.#withdraw(client, device), this.options.standaloneGrace ?? STANDALONE_GRACE)
		// A pending withdrawal must not keep the process alive on its own.
		if (typeof timer === 'object') timer.unref()
		this.#graces.set(device, { client, timer })
	}

	// Withdraws a standalone whose grace ended while it was still connected without SAFETY_STATUS.
	#withdraw(client: Client, device: SafetyMonitor) {
		this.#graces.delete(device)
		const pending = this.#pending(client, device.name, false)
		if (pending === undefined || pending.safetyStatus !== undefined || !device.connected || this.get(client, device.name) !== device) return
		pending.withdrawn = true
		this.remove(device)
	}

	// Cancels the standalone grace of a device, if any.
	#cancelGrace(device: SafetyMonitor) {
		const grace = this.#graces.get(device)
		if (grace === undefined) return
		clearTimeout(grace.timer)
		this.#graces.delete(device)
	}

	// Applies the aggregate SAFETY_STATUS state; omitted set-vector states preserve the previous value.
	lightVector(client: Client, message: DefLightVector | SetLightVector, tag: string) {
		if (message.name !== 'SAFETY_STATUS') return

		this.#pending(client, message.device)!.safetyStatus = message
		const device = this.#materialize(client, message.device)

		if (device === undefined) return
		this.#cancelGrace(device)

		if (!device.hasSafety) {
			device.hasSafety = true
			this.updated(device, 'hasSafety', message.state)
		}

		if (message.state !== undefined) {
			const safe = message.state === 'Ok'

			if (device.safe !== safe) {
				device.safe = safe
				this.updated(device, 'safe', message.state)
			}
		}
	}

	// Removes a safety capability fail-closed while retaining driver metadata for a later redefinition.
	delProperty(client: Client, message: DelProperty) {
		if (message.name && message.name !== 'SAFETY_STATUS') {
			super.delProperty(client, message)
			return
		}

		const device = this.get(client, message.device)

		if (device !== undefined) {
			if (!message.name) this.#cancelGrace(device)
			device.hasSafety = false
			device.safe = false
			this.updated(device, 'hasSafety', 'Idle')
			this.updated(device, 'safe', 'Idle')

			if (message.name && device.parentId === undefined) super.delProperty(client, message)
			else super.delProperty(client, message.name ? { ...message, name: undefined } : message)
		}

		const devices = this.#pendingByClient.get(client)

		if (message.name) {
			const pending = devices?.get(message.device)
			if (pending !== undefined) pending.safetyStatus = undefined
		} else {
			devices?.delete(message.device)
		}
	}

	// Drops all managed devices, raw properties, discovery vectors, and pending withdrawals belonging to a closed client.
	close(client: Client, server: boolean) {
		for (const [device, grace] of this.#graces) {
			if (grace.client !== client) continue
			clearTimeout(grace.timer)
			this.#graces.delete(device)
		}

		super.close(client, server)
		this.#pendingByClient.delete(client)
	}
}
