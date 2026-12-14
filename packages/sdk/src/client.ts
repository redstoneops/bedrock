// Headless missions use the same worktrees, controller and proof writer as the CLI.
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defaultAuthPath } from "@bedrock/ai";
import { ArtifactStore, EventLog } from "@bedrock/context";
import {
	type BedrockExtension,
	loadExtensions,
	MissionController,
	type MissionOptions,
	type MissionResult,
	runMission,
} from "@bedrock/core";
import { Ledger } from "@bedrock/ledger";
import { readCheckpoint } from "@bedrock/memory";
import { type BedrockEvent, createId, defaultConfig, type Id, type PermissionPreset } from "@bedrock/protocol";
import { FileAuditLog, Sandbox } from "@bedrock/sandbox";
import { type AiFactory, providerModel } from "./models.ts";
import { newMission, type Task } from "./verifier.ts";

type ModelSource = { model: string; createAi?: never } | { createAi: AiFactory; model?: never };

export type BedrockOptions = ModelSource & {
	workspace: string;
	worktreeRoot?: string;
	extensions?: readonly (string | BedrockExtension)[];
	permissions?: PermissionPreset;
};

export interface RunOptions
	extends Task,
		Pick<
			MissionOptions,
			| "policy"
			| "ask"
			| "onPermission"
			| "maxAttempts"
			| "maxParallel"
			| "turnCap"
			| "workerGuidance"
			| "modelPlanning"
			| "strictGate"
			| "draftGate"
			| "advisor"
			| "cheeringGoal"
			| "delivery"
			| "redTeam"
		> {
	signal?: AbortSignal;
	onEvent?: (event: BedrockEvent) => void;
	resume?: boolean;
}

export interface MissionHandle {
	readonly id: Id<"mission">;
	readonly result: Promise<MissionResult>;
	cancel(): void;
	steer(text: string): void;
}

export interface Bedrock {
	start(input: RunOptions): MissionHandle;
	run(input: RunOptions): Promise<MissionResult>;
	resume(input: RunOptions): Promise<MissionResult>;
}

function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function canonical(path: string): string {
	if (existsSync(path)) return realpathSync(path);
	const parent = dirname(path);
	return parent === path ? path : resolve(canonical(parent), relative(parent, path));
}

export function createBedrock(options: BedrockOptions): Bedrock {
	const workspace = realpathSync(options.workspace);
	const stateDir = join(workspace, ".bedrock");
	const authPath = defaultAuthPath();
	if ([authPath, canonical(authPath), canonical(dirname(authPath))].some((path) => inside(workspace, path)))
		throw new Error("Keep BEDROCK_HOME outside the project");
	if (!existsSync(join(workspace, ".git"))) throw new Error("Pass a Git repository root to createBedrock");
	if ((options.model !== undefined) === (options.createAi !== undefined))
		throw new Error("Supply exactly one of model or createAi");
	const worktreeRoot = options.worktreeRoot === undefined ? undefined : resolve(options.worktreeRoot);
	if (worktreeRoot && (inside(workspace, worktreeRoot) || inside(workspace, canonical(worktreeRoot))))
		throw new Error("Keep worktrees outside the project");
	const defaults = defaultConfig();
	const preset = options.permissions ?? defaults.permissions;
	if (!["yolo", "standard", "strict"].includes(preset)) throw new Error("Unknown permissions preset");
	const createAi = options.createAi ?? providerModel(options.model);
	let busy = false;

	function start(request: RunOptions): MissionHandle {
		if (busy) throw new Error("A mission is already running on this client");
		// Capture delivery before any asynchronous setup. Only the caller can request publication.
		const input = { ...request };
		if (input.delivery !== undefined && !["commit", "pr", "auto-merge"].includes(input.delivery))
			throw new Error("Expected delivery to be commit, pr or auto-merge");
		const mission = newMission(workspace, { ...input, budget: { ...defaults.budget, ...input.budget } });
		if (!mission.baseCommit) throw new Error("Commit the initial workspace before starting a mission");
		const controller = new MissionController();
		const cancel = () => controller.cancel();
		if (input.signal?.aborted) cancel();
		else input.signal?.addEventListener("abort", cancel, { once: true });
		busy = true;
		const result = execute(input, mission, controller).finally(() => {
			input.signal?.removeEventListener("abort", cancel);
			busy = false;
		});
		return { id: mission.id, result, cancel, steer: (text) => controller.steer(text) };
	}

	async function execute(input: RunOptions, mission: MissionOptions["mission"], controller: MissionController) {
		if (input.resume) {
			const saved = readCheckpoint(stateDir);
			if (!saved || saved.goal !== mission.spec.goal) throw new Error("No matching checkpoint for this goal");
			if (input.maxAttempts !== undefined && saved.workersUsed >= input.maxAttempts)
				throw new Error("Increase maxAttempts to continue this checkpoint");
		}
		const extensions: BedrockExtension[] = [];
		for (const extension of options.extensions ?? []) {
			if (typeof extension === "string") extensions.push(...(await loadExtensions([extension], workspace)));
			else extensions.push(extension);
		}
		// Reuse the core's cloned events and hook error handling for SDK subscribers.
		if (input.onEvent) {
			let name = "sdk.events";
			for (let n = 1; extensions.some((e) => e.name === name); n++) name = `sdk.events.${n}`;
			extensions.push({ name, onEvent: input.onEvent });
		}
		const ai = await createAi(controller.signal);
		mkdirSync(stateDir, { recursive: true });
		const ledger = new Ledger({ path: join(stateDir, "ledger.sqlite") });
		try {
			const sessionId = createId("session");
			const eventLog = new EventLog({ sessionId, path: join(stateDir, "sessions", `${sessionId}.jsonl`) });
			const artifacts = new ArtifactStore({ kind: "file", root: join(stateDir, "artifacts") });
			const sandbox = new Sandbox({
				workspace,
				preset,
				network: preset === "yolo" ? "all" : "none",
				autonomous: preset === "yolo" && !input.ask && !input.onPermission,
				privatePaths: [authPath, `${authPath}.lock`],
				audit: new FileAuditLog(join(stateDir, "audit.jsonl")),
			});
			return await runMission({
				mission,
				ai,
				sandbox,
				artifacts,
				ledger,
				eventLog,
				controller,
				extensions,
				stateDir,
				worktreeRoot,
				isolation: "worktree",
				pinnedModel: true,
				ask: input.ask,
				onPermission: input.onPermission,
				policy: input.policy,
				maxAttempts: input.maxAttempts,
				maxParallel: input.maxParallel,
				turnCap: input.turnCap,
				workerGuidance: input.workerGuidance,
				modelPlanning: input.modelPlanning,
				strictGate: input.strictGate,
				draftGate: input.draftGate,
				advisor: input.advisor,
				cheeringGoal: input.cheeringGoal,
				delivery: input.delivery,
				redTeam: input.redTeam,
				resume: input.resume,
			});
		} finally {
			ledger.close();
		}
	}

	return {
		start,
		run: async (input) => start(input).result,
		resume: async (input) => start({ ...input, resume: true }).result,
	};
}
