// Compile once, then evaluate each candidate an external harness produces.
import { realpathSync } from "node:fs";
import { scout } from "@bedrock/core";
import { compileGate, runGateAsync, treeHash } from "@bedrock/gate";
import { headCommit } from "@bedrock/isolation";
import {
	type BudgetLimits,
	createId,
	type FinalState,
	type Gate,
	type GateResult,
	type Mission,
} from "@bedrock/protocol";
import { computeFinalState } from "@bedrock/verify";

export interface Task {
	goal: string;
	/** Additional required commands. The repository's own checks remain in force. */
	gate?: readonly string[];
	budget?: BudgetLimits;
}

export function newMission(workspace: string, task: Task): Mission {
	if (!task.goal?.trim()) throw new Error("A nonempty goal is required");
	if (task.gate?.some((command) => !command.trim())) throw new Error("Gate commands cannot be blank");
	const now = new Date().toISOString();
	return {
		id: createId("mission"),
		spec: {
			goal: task.goal,
			mode: "run",
			isolation: "worktree",
			budget: { ...task.budget },
			gateCommands: [...(task.gate ?? [])],
		},
		workspace,
		status: "running",
		phase: "bootstrap",
		createdAt: now,
		updatedAt: now,
		baseTree: treeHash(workspace),
		baseCommit: headCommit(workspace),
	};
}

export interface VerifierOptions {
	workspace: string;
	gate?: readonly string[];
	holdout?: readonly string[];
}

export interface Verification {
	finalState: FinalState;
	result: GateResult;
}

export interface WorkspaceVerifier {
	/** A copy for inspection. Edits cannot change the checks that run. */
	readonly gate: Gate;
	verify(signal?: AbortSignal): Promise<Verification>;
}

/** Call before the external agent starts. Each verify() inspects the current workspace. */
export function createVerifier(options: VerifierOptions): WorkspaceVerifier {
	const workspace = realpathSync(options.workspace);
	if (options.holdout?.some((command) => !command.trim())) throw new Error("Holdout commands cannot be blank");
	const mission = newMission(workspace, { goal: "Verify workspace", gate: options.gate });
	const gate = compileGate(mission, scout({ workspace, mission, probes: "none" }), {
		extraChecks: options.holdout?.map((command, index) => ({
			id: createId("check"),
			name: `holdout-${index + 1}`,
			kind: "command",
			origin: "holdout",
			visibility: "holdout",
			command,
			expect: { kind: "exit_code", code: 0 },
		})),
	});
	gate.approved = true;
	gate.approvedBy = "policy";
	return {
		get gate() {
			return structuredClone(gate);
		},
		async verify(signal) {
			const result = await runGateAsync({
				gate,
				workspace,
				baseCommit: mission.baseCommit,
				includeHoldout: true,
				signal,
			});
			const finalState = computeFinalState([result], {
				gate,
				treeHash: treeHash(workspace),
				cancelled: signal?.aborted,
			});
			return { finalState, result };
		},
	};
}
