import { makeNumberVector, type NewNumberVector } from '../types'
import { type ComponentBus, SimulatorComponent } from './component'
import { SIMULATION } from './constants'
import { applyNumberVectorValues } from './util'
import type { WheelSimulatorConfig } from './wheel.config'

// Focus circuit of the simulated filter wheel: how far the filter of each slot moves the plane of best
// focus, in focuser steps, as filters of different thickness and passband do. A simulated camera that
// snoops the wheel adds the shift of the slot in the light path to its best focus. Slots are numbered
// from 1; the shifts are kept across sessions as a configuration.

// Largest focus shift of a slot, steps, either way: the whole travel of the default simulated focuser.
const MAXIMUM_FOCUS_SHIFT = 100000

// The focus shift of each filter.
export class WheelFocusShifts extends SimulatorComponent {
	readonly #shifts: ReturnType<typeof makeNumberVector>

	readonly properties: readonly ReturnType<typeof makeNumberVector>[]

	// `config` gives the slots and the initial shift of each one; a slot beyond its focus shifts has none.
	constructor(bus: ComponentBus, config: WheelSimulatorConfig) {
		super(bus)
		this.#shifts = makeNumberVector(
			'',
			'SIMULATOR_FOCUS_SHIFT',
			'Focus Shift (steps)',
			SIMULATION,
			'rw',
			...config.slots.map((_, i): [string, string, number, number, number, number, string] => [`FOCUS_SHIFT_${i + 1}`, `Slot ${i + 1}`, config.focusShifts[i] ?? 0, -MAXIMUM_FOCUS_SHIFT, MAXIMUM_FOCUS_SHIFT, 1, '%.0f']),
		)
		this.properties = [this.#shifts]
	}

	// Focus shift of `slot`, from 1, steps; 0 for a slot the wheel does not have.
	shift(slot: number) {
		return this.#shifts.elements[`FOCUS_SHIFT_${slot}`]?.value ?? 0
	}

	// Handles SIMULATOR_FOCUS_SHIFT.
	handleNumber(vector: NewNumberVector) {
		if (vector.name !== this.#shifts.name) return false
		if (applyNumberVectorValues(this.#shifts, vector.elements)) this.bus.notify(this.#shifts)
		return true
	}
}
