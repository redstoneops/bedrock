// @bedrock/core: multi-pattern stuck detector with graduated Reflexion recovery.
//
// Idea from OpenHands StuckDetector (MIT); reimplemented in Bedrock's types with
// two-stage self-healing: the first detections steer the worker with a targeted
// diagnostic prompt before the harness ever stops it.

export type StuckKind = "exact_repeat" | "repeated_error" | "oscillation" | "file_thrash" | "no_progress";

export interface StuckSignal {
	kind: StuckKind;
	detail: string;
	/** Concrete Reflexion nudge injected into the worker's next turn. */
	steer: string;
}

export interface StuckDetectorOptions {
	/** Sliding window of recent tool steps (default 24). */
	windowSize?: number;
	/** Consecutive identical tool+arg calls before firing (default 3). */
	repeatThreshold?: number;
	/** Consecutive matching error outputs before firing (default 3). */
	errorThreshold?: number;
	/** Edits to the same file inside the window without a passing check (default 5). */
	thrashThreshold?: number;
	/** Turns without an edit, check run or ledger fact (default 12). */
	stallTurns?: number;
	/** Self-healing interventions allowed before recommending a worker stop (default 2). */
	maxInterventions?: number;
}

interface StepRecord {
	tool: string;
	signature: string;
	ok: boolean;
	errorSignature?: string;
	editedPath?: string;
	checkPassed?: boolean;
}

const EDIT_TOOLS = new Set(["code", "edit", "write", "str_replace", "apply_patch"]);

/** Normalizes volatile numbers/hashes/paths out of an error line so repeated failures match. */
export function normalizeError(output: string): string {
	const firstMeaningful =
		output
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0 && !line.startsWith("[")) ?? output.trim();
	return firstMeaningful
		.toLowerCase()
		.replace(/0x[0-9a-f]+/g, "<hex>")
		.replace(/\b[0-9a-f]{7,40}\b/g, "<hash>")
		.replace(/\b\d+\b/g, "<n>")
		.replace(/\s+/g, " ")
		.slice(0, 180);
}

/** Extracts the edited file path from tool arguments when present. */
function extractEditedPath(tool: string, args: unknown): string | undefined {
	if (!EDIT_TOOLS.has(tool) || !args || typeof args !== "object") return undefined;
	const record = args as Record<string, unknown>;
	if (tool === "code" && record.dryRun === true) return undefined;
	if (typeof record.path === "string" && record.path.length > 0) return record.path;
	if (typeof record.file === "string" && record.file.length > 0) return record.file;
	if (typeof record.patch === "string") {
		const match = record.patch.match(/^(?:\*\*\* Update File:|--- a\/|\+\+\+ b\/)\s*(\S+)/m);
		if (match?.[1]) return match[1];
	}
	return undefined;
}

/**
 * Monitors a worker's sliding window of tool calls and outcomes.
 * Detects exact loops, repeating errors, A-B-A-B / A-B-C oscillations,
 * single-file edit thrashing, and no-progress stalls.
 */
export class StuckDetector {
	readonly #windowSize: number;
	readonly #repeatThreshold: number;
	readonly #errorThreshold: number;
	readonly #thrashThreshold: number;
	readonly #stallTurns: number;
	readonly #maxInterventions: number;
	#steps: StepRecord[] = [];
	#interventions = 0;
	#lastInterventionTurn = -1;

	constructor(options: StuckDetectorOptions = {}) {
		this.#windowSize = Math.max(8, options.windowSize ?? 24);
		this.#repeatThreshold = Math.max(2, options.repeatThreshold ?? 3);
		this.#errorThreshold = Math.max(2, options.errorThreshold ?? 3);
		this.#thrashThreshold = Math.max(3, options.thrashThreshold ?? 5);
		this.#stallTurns = Math.max(4, options.stallTurns ?? 12);
		this.#maxInterventions = Math.max(0, options.maxInterventions ?? 2);
	}

	get interventions(): number {
		return this.#interventions;
	}

	get maxInterventions(): number {
		return this.#maxInterventions;
	}

	/** Records one completed tool call. */
	record(input: { tool: string; args: unknown; ok: boolean; output?: string }): void {
		const signature = `${input.tool}:${stableStringify(input.args)}`;
		const errorSignature = !input.ok && input.output ? normalizeError(input.output) : undefined;
		const editedPath = input.ok ? extractEditedPath(input.tool, input.args) : undefined;
		const checkPassed = input.tool === "checks" && input.ok;
		this.#steps.push({
			tool: input.tool,
			signature,
			ok: input.ok,
			errorSignature,
			editedPath,
			checkPassed,
		});
		if (this.#steps.length > this.#windowSize) {
			this.#steps = this.#steps.slice(-this.#windowSize);
		}
	}

	/** Fraction of repeated signatures inside the recent sliding window (0..1). */
	recentRepeatRatio(): number {
		if (this.#steps.length < 2) return 0;
		const seen = new Set<string>();
		let repeats = 0;
		for (const step of this.#steps) {
			if (seen.has(step.signature)) repeats += 1;
			else seen.add(step.signature);
		}
		return repeats / this.#steps.length;
	}

	/** Inspects the sliding window and returns the strongest active stuck pattern, if any. */
	detect(turnsSinceProgress: number): StuckSignal | undefined {
		return (
			this.#detectExactRepeat() ??
			this.#detectRepeatedError() ??
			this.#detectOscillation() ??
			this.#detectFileThrash() ??
			this.#detectNoProgress(turnsSinceProgress)
		);
	}

	/**
	 * Decides between a self-healing Reflexion steer and stopping the worker so
	 * the outer mission loop can distill and try a fresh context/strategy.
	 */
	evaluate(
		turnsSinceProgress: number,
		currentTurn: number,
	): { action: "ok" } | { action: "steer"; signal: StuckSignal } | { action: "stop"; signal: StuckSignal } {
		const signal = this.detect(turnsSinceProgress);
		if (!signal) return { action: "ok" };
		// Avoid firing twice on the exact same turn.
		if (currentTurn === this.#lastInterventionTurn) return { action: "ok" };
		if (this.#interventions < this.#maxInterventions) {
			this.#interventions += 1;
			this.#lastInterventionTurn = currentTurn;
			// Clear recent tail so the worker gets a clean slate to respond to the steer.
			this.#steps = [];
			return { action: "steer", signal };
		}
		return { action: "stop", signal };
	}

	#detectExactRepeat(): StuckSignal | undefined {
		if (this.#steps.length < this.#repeatThreshold) return undefined;
		const tail = this.#steps.slice(-this.#repeatThreshold);
		const target = tail[0]?.signature;
		if (target && tail.every((step) => step.signature === target)) {
			const tool = tail[0].tool;
			return {
				kind: "exact_repeat",
				detail: `called ${tool} with identical arguments ${this.#repeatThreshold} times in a row`,
				steer: `[harness stuck: exact_repeat] You called \`${tool}\` with identical arguments ${this.#repeatThreshold} times in a row. Stop repeating it. Record what you learned or ruled out with \`ledger\`, inspect the root cause differently, and take a genuinely different next step.`,
			};
		}
		return undefined;
	}

	#detectRepeatedError(): StuckSignal | undefined {
		if (this.#steps.length < this.#errorThreshold) return undefined;
		const tail = this.#steps.slice(-this.#errorThreshold);
		if (tail.every((step) => !step.ok && step.errorSignature && step.errorSignature === tail[0]?.errorSignature)) {
			const sig = tail[0].errorSignature ?? "error";
			return {
				kind: "repeated_error",
				detail: `hit the same error ${this.#errorThreshold} times in a row: ${sig}`,
				steer: `[harness stuck: repeated_error] Your last ${this.#errorThreshold} tool calls failed with the same error ("${sig}"). Pause and diagnose WHY this error happens instead of retrying variations. Read the exact code or error source, record a refuted hypothesis in \`ledger\`, and pivot your approach.`,
			};
		}
		const consecutiveErrors = this.#errorThreshold + 2;
		if (this.#steps.length >= consecutiveErrors && this.#steps.slice(-consecutiveErrors).every((step) => !step.ok)) {
			return {
				kind: "repeated_error",
				detail: `${consecutiveErrors} consecutive tool calls failed`,
				steer: `[harness stuck: repeated_error] Your last ${consecutiveErrors} tool calls all returned errors. Step back: check your assumptions, inspect the actual workspace state (\`ls\`, \`read\`, \`git status\`), and verify a single small step before editing further.`,
			};
		}
		return undefined;
	}

	#detectOscillation(): StuckSignal | undefined {
		// Detect A-B-A-B (period 2 repeated twice) or A-B-C-A-B-C (period 3 repeated twice).
		for (const period of [2, 3]) {
			if (this.#steps.length < period * 2) continue;
			const second = this.#steps.slice(-period);
			const first = this.#steps.slice(-period * 2, -period);
			const allSame = new Set(second.map((step) => step.signature)).size === 1;
			if (allSame) continue;
			const matches = first.every((step, index) => step.signature === second[index]?.signature);
			if (matches) {
				const names = second.map((step) => step.tool).join(" -> ");
				return {
					kind: "oscillation",
					detail: `oscillating in a ${period}-step loop (${names})`,
					steer: `[harness stuck: oscillation] You are cycling in a repeating loop (${names}). Break the cycle: state explicitly what hypothesis failed in \`ledger\`, zoom out to read the surrounding design or callers, and try a structurally different solution.`,
				};
			}
		}
		return undefined;
	}

	#detectFileThrash(): StuckSignal | undefined {
		const counts = new Map<string, number>();
		// Only count edits since the last passing `checks` run.
		let start = 0;
		for (let i = this.#steps.length - 1; i >= 0; i--) {
			if (this.#steps[i]?.checkPassed) {
				start = i + 1;
				break;
			}
		}
		for (const step of this.#steps.slice(start)) {
			if (!step.editedPath) continue;
			const next = (counts.get(step.editedPath) ?? 0) + 1;
			counts.set(step.editedPath, next);
			if (next >= this.#thrashThreshold) {
				return {
					kind: "file_thrash",
					detail: `edited ${step.editedPath} ${next} times without a passing check`,
					steer: `[harness stuck: file_thrash] You have edited \`${step.editedPath}\` ${next} times without getting checks to pass. Stop making incremental guesses in this file. Run a minimal isolated reproduction or read the failing test and callers end-to-end to find the real root cause.`,
				};
			}
		}
		return undefined;
	}

	#detectNoProgress(turnsSinceProgress: number): StuckSignal | undefined {
		if (turnsSinceProgress < this.#stallTurns) return undefined;
		return {
			kind: "no_progress",
			detail: `${turnsSinceProgress} turns without an edit, check run or new ledger fact`,
			steer: `[harness stuck: no_progress] ${turnsSinceProgress} turns have passed without an edit, check run, or recorded ledger fact. Synthesize what you know into \`ledger\` right now, pick the smallest testable hypothesis, and execute or edit immediately.`,
		};
	}
}

function stableStringify(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
