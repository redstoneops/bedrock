// One pool per mission. A worker restart cannot replenish its delegation allowance.
// Admission and release are synchronous, inspired by Codex agent/host/admission.rs (Apache-2.0).

export const MAX_SUBAGENTS = 64;
export const DEFAULT_SUBAGENTS = MAX_SUBAGENTS;
export const DEFAULT_SUBAGENT_PARALLEL = 4;

export interface SubagentLimits {
	/** Total launches, including failed or cancelled children. */
	maxTotal?: number;
	/** Maximum children running at any given time across the mission. */
	maxConcurrent?: number;
}

export type SubagentSettings = false | SubagentLimits;

function limit(name: string, value: number): number {
	if (!Number.isInteger(value) || value < 1 || value > MAX_SUBAGENTS)
		throw new RangeError(`${name} must be an integer from 1 to ${MAX_SUBAGENTS}`);
	return value;
}

export interface SubagentSlot {
	ordinal: number;
	release(): void;
}

export class SubagentPool {
	readonly maxTotal: number;
	readonly maxConcurrent: number;
	#active = 0;
	#used = 0;

	constructor(limits: SubagentLimits = {}) {
		this.maxTotal = limit("maxTotal", limits.maxTotal ?? DEFAULT_SUBAGENTS);
		this.maxConcurrent = Math.min(
			this.maxTotal,
			limit("maxConcurrent", limits.maxConcurrent ?? DEFAULT_SUBAGENT_PARALLEL),
		);
	}

	/** No await between testing both limits and charging the launch. */
	acquire(): SubagentSlot | "busy" | "limit" {
		if (this.#used >= this.maxTotal) return "limit";
		if (this.#active >= this.maxConcurrent) return "busy";
		this.#active += 1;
		let released = false;
		return {
			ordinal: ++this.#used,
			release: () => {
				if (released) return;
				released = true;
				this.#active -= 1;
			},
		};
	}
}
