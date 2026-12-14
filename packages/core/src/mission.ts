// @bedrock/core: the Crafter. One mission, from scout to proof of work.
//
// scout -> gate -> rounds of 1..N workers -> verify each -> select -> apply.
// At a Git root with a commit, workers branch from a workspace snapshot.
// Local folders use one worker in place. A review draft may reach the user's
// folder, but only independent evidence can authorize publication.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Ai } from "@bedrock/ai";
import type { ArtifactStore, EventLog } from "@bedrock/context";
import {
	changedFiles,
	compileGate,
	type FileSnapshot,
	runGateAsync,
	treeHash,
	validateAcceptanceChecks,
	withLocalChanges,
} from "@bedrock/gate";
import {
	applyCandidate,
	commitAll,
	createWorktree,
	deliverMission,
	diffBetween,
	diffStatBetween,
	headCommit,
	isGitRepo,
	linkDependencyDirs,
	prepareDeliveryBranch,
	removeWorktree,
	snapshotCommit,
	type Worktree,
	workspaceMatchesCommit,
} from "@bedrock/isolation";
import { Kernel } from "@bedrock/kernel";
import {
	type Playbook,
	readCheckpoint,
	recordFailure,
	recordProgress,
	writeCheckpoint,
	writeChest,
} from "@bedrock/memory";
import {
	type BedrockEvent,
	type BudgetPolicy,
	type CandidateView,
	createId,
	type Gate,
	type GateResult,
	type Id,
	isPassing,
	type LedgerEntry,
	type LedgerQuery,
	type LedgerSummary,
	type Mission,
	type MissionPhase,
	type ProofOfWork,
	type RefineBrief,
	type StrategyNode,
	type StrategyTree,
	type WorkerSpec,
} from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import { diffStat, type EditTool, type LedgerSink, LiveSession, type WebToolsOptions } from "@bedrock/tools";
import {
	computeFinalState,
	defaultVerifiers,
	explainFinalState,
	TournamentSelection,
	verifyStack,
} from "@bedrock/verify";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { advise } from "./advisor.ts";
import { CandidateArchive } from "./archive.ts";
import type { AutoImprove } from "./auto-improve.ts";
import { DefaultBudgetPolicy, overBudget, signalsFrom } from "./budget-policy.ts";
import { cheer } from "./cheering.ts";
import type { MissionController } from "./controller.ts";
import { type BedrockExtension, extensionHooks } from "./extensions.ts";
import { draftAcceptanceChecks, filterVacuousDraftedChecks, withDraftedChecks } from "./gate-draft.ts";
import { type Milestone, measureMilestones, milestoneText, planMilestones } from "./milestones.ts";
import { refineBriefText, workerBrief } from "./prompts.ts";
import { writeProof } from "./proof.ts";
import { providerFailureSummary } from "./provider-failure.ts";
import { ParallelDistillRefiner } from "./refiner.ts";
import { reflect, reflectSkill } from "./reflect.ts";
import { canReview, observeChecks } from "./review.ts";
import { discoverProjectSkills, PACKAGE_WARNING, readContextFiles, scout } from "./scout.ts";
import { type Approach, planApproaches } from "./strategist.ts";
import { THINKING_STOP } from "./thinking-loop.ts";
import { toolDescription } from "./tool-display.ts";
import { createChecksTool, createPythonTool } from "./tools.ts";
import { isBillingOrQuotaError, runWorker, type WorkerEvent, type WorkerOutcome } from "./worker.ts";

export type MissionLedger = LedgerSink & {
	refineBrief(missionId: Id<"mission">, failing: Array<{ name: string; reason: string }>): RefineBrief;
	summary?(missionId: Id<"mission">): LedgerSummary;
	query?(query: LedgerQuery): LedgerEntry[];
};

export interface MissionOptions {
	/** Request evidence-based feedback from the advisor after each attempt. */
	cheeringGoal?: boolean;
	extensions?: BedrockExtension[];
	live?: LiveSession;
	delivery?: "commit" | "pr" | "auto-merge";
	mission: Mission;
	ai: Ai;
	sandbox: Sandbox;
	artifacts: ArtifactStore;
	ledger: MissionLedger;
	eventLog?: EventLog;
	/** Every event the mission emits, for the TUI, JSONL mode and tests. */
	onEvent?: (event: BedrockEvent) => void;
	/** Ask the human; undefined for autonomous runs. */
	ask?: (question: string, options?: string[]) => Promise<string | undefined>;
	onPermission?: Parameters<typeof runWorker>[0]["onPermission"];
	/** Validate acceptance checks against the base tree in a throwaway worktree. */
	validateAcceptance?: boolean;
	/** Optional total worker budget across all rounds. */
	maxAttempts?: number;
	/** Optional per-worker turn cap. */
	turnCap?: number;
	/** Called when the gate is compiled, so an interactive surface can approve or edit it. */
	approveGate?: (gate: Gate) => Promise<Gate>;
	controller?: MissionController;
	/** Where the Chest and proof files go (`<workspace>/.bedrock` by default in the CLI). */
	stateDir?: string;
	/** Where worktrees go (default `~/.bedrock/worktrees/<repo>`). Kept outside the repo on purpose. */
	worktreeRoot?: string;
	/** `worktree` isolates every worker; `inplace` edits the workspace directly (no parallelism). */
	isolation?: "worktree" | "inplace";
	maxParallel?: number;
	/** Ask the strategist model for distinct approaches instead of fixed stances. */
	modelPlanning?: boolean;
	/** Asks the human to enable network access after a sandbox network denial. */
	requestNetwork?: (command: string) => Promise<boolean>;
	/** Require executable evidence even for open-ended work. Publication always implies this. */
	strictGate?: boolean;
	/** Explicitly draft checks. By default only strict sessions with model planning do this. */
	draftGate?: boolean;
	/** Plan checkable milestones and continue each round from the furthest candidate (default with modelPlanning). */
	milestones?: boolean;
	/** Long-horizon run (`--hours`): more persistence and rounds continue even without checks. */
	longHorizon?: boolean;
	/** Autonomous never-give-up mode (`--relentless`): never asks human, cross-model rotation, max persistence. */
	relentless?: boolean;
	/** Resume archive, milestones and counters from `<stateDir>/chest/checkpoint.json` when compatible. */
	resume?: boolean;
	/** Without checks, reject finishes before this many turns (default 40, 150 long-horizon; 0 disables). */
	minEffortTurns?: number;
	/** Reject a worker's `finish` while the visible gate fails (default true). */
	guardFinish?: boolean;
	/** Explicit user-supplied guidance, separate from gate and verification rules. */
	workerGuidance?: string;
	/** Run the advisor model every few turns. */
	advisor?: boolean;
	/** Run the L4 red team (and pass diffs to L3) during verification. */
	redTeam?: boolean;
	/** Propose playbook lessons at the end. Needs `playbook`. */
	reflect?: boolean;
	/** Distill a reusable project skill into `.agents/skills/` at the end even if `.agents/` does not yet exist. */
	saveSkills?: boolean;
	playbook?: Playbook;
	/** Give workers the persistent Python kernel as a tool (auto-enabled in `--hours`/`--relentless` when python3 exists). */
	kernel?: boolean;
	contextBudgetTokens?: number;
	/** Budget policy override. */
	policy?: BudgetPolicy;
	/** Edit tools for workers (default hashline). */
	edits?: EditTool[];
	/** Explicit user-selected model lock; prevents silent model changes unless relentless. */
	pinnedModel?: boolean;
	/** Called when the active worker model changes due to recovery or rotation. */
	onModel?: (model: string) => void;
	autoImprove?: AutoImprove;
	web?: WebToolsOptions;
}

export interface MissionResult {
	finalState: ProofOfWork["finalState"];
	proof: ProofOfWork;
	gate: Gate;
	results: GateResult[];
	candidates: CandidateView[];
	winner?: CandidateView;
	turns: number;
	proofPath?: string;
}

interface RoundWorker {
	approach: Approach;
	node: StrategyNode;
	workerId: Id<"worker">;
	workspace: string;
	parentCommit: string;
	complementary?: { commit: string; title: string; extraChecks: string[] };
	worktree?: Worktree;
	outcome?: WorkerOutcome;
	kernel?: Kernel;
}

const MAX_DIFF_CHARS = 60_000;

/** Runs one mission to a verified conclusion, or to an honest stop. */
export async function runMission(options: MissionOptions): Promise<MissionResult> {
	const { mission, ai, artifacts, ledger, controller } = options;
	const startedAt = Date.now();
	const primary = mission.workspace;
	const live = options.live ?? new LiveSession();
	// Extension manifests are project-local runtime state like the session index.
	// Source edits and project skills still go through the candidate worktree.
	const liveProject = { workspace: primary, sandbox: options.sandbox, artifacts, onPermission: options.onPermission };
	const hooks = extensionHooks(options.extensions ?? []);
	const emit = (event: BedrockEvent) => {
		options.onEvent?.(event);
		// Intermediate shell frames are transient. Persist only the final result card.
		if (event.type !== "tool_progress") options.eventLog?.append(event);
		hooks.emit(event);
	};
	const now = () => new Date().toISOString();
	const phase = (next: MissionPhase) => {
		mission.phase = next;
		emit({ type: "mission_phase", missionId: mission.id, phase: next, at: now() });
	};
	const notice = (text: string, level: "info" | "warning" | "error" = "info") =>
		emit({ type: "notice", missionId: mission.id, level, text, at: now() });
	const progress = (line: string) => {
		if (options.stateDir) recordProgress(options.stateDir, line);
	};
	const evidenceIds: Id<"entry">[] = [];
	const appendEntry = (entry: LedgerEntry) => {
		ledger.append(entry);
		if (entry.kind === "evidence") evidenceIds.push(entry.id);
		emit({ type: "ledger_entry", missionId: mission.id, entry, at: now() });
	};
	const emitSummary = () => {
		if (ledger.summary)
			emit({ type: "ledger_summary", missionId: mission.id, summary: ledger.summary(mission.id), at: now() });
	};

	emit({
		type: "mission_start",
		missionId: mission.id,
		goal: mission.spec.goal,
		workspace: primary,
		at: mission.createdAt,
	});

	// 1. Scout: cheap, deterministic, no model calls.
	phase("scout");
	const strict = Boolean(options.strictGate || options.delivery || options.validateAcceptance);
	const mayDraft = options.draftGate ?? (strict && options.modelPlanning);
	const autoKernel = options.kernel === undefined && Boolean(options.relentless || options.longHorizon);
	const report = scout({ workspace: primary, mission, probes: mayDraft ? "all" : autoKernel ? "python" : "none" });
	report.missionId = mission.id;
	if (report.notes.includes(PACKAGE_WARNING)) notice(PACKAGE_WARNING, "warning");
	emit({ type: "scout_report", missionId: mission.id, report, at: report.createdAt });

	// 2. Isolation base: a snapshot of the user's working tree, dirty changes included.
	const git = isGitRepo(primary);
	const head = git ? headCommit(primary) : undefined;
	// Starting a worktree at its root would move subdirectory tasks to the wrong folder.
	const prefix = head
		? spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: primary, encoding: "utf8" })
		: undefined;
	const useWorktrees =
		(options.isolation ?? (mission.spec.isolation === "worktree" ? "worktree" : "inplace")) === "worktree" &&
		prefix?.status === 0 &&
		prefix.stdout === "\n";
	if (options.delivery !== undefined && !["commit", "pr", "auto-merge"].includes(options.delivery))
		throw new Error("Unknown delivery mode");
	if (options.delivery && !useWorktrees)
		throw new Error("Git delivery requires worktree isolation at the root of a Git repository with a commit");
	const initialFiles: FileSnapshot | undefined = useWorktrees ? undefined : new Map();
	const initialTree = treeHash(primary, initialFiles);
	let base = head ? (mission.baseCommit ?? head) : "";
	if (useWorktrees) {
		try {
			base = snapshotCommit(primary);
		} catch (error) {
			notice(
				`could not snapshot the working tree (${(error as Error).message}); workers branch from HEAD`,
				"warning",
			);
		}
	} else {
		notice("Working in this folder. Changes stay on disk.");
	}

	// 3. Gate: the definition of done, compiled before any solving.
	phase("gate");
	let gate = compileGate(mission, report, { userCommands: mission.spec.gateCommands, extraChecks: hooks.checks });
	// An install command prepares dependencies. Alone it cannot verify work.
	if (gate.checks.length === 1 && gate.checks[0].origin === "existing" && gate.checks[0].name === "install")
		gate = { ...gate, checks: [], integrity: { ...gate.integrity, scriptInputs: undefined } };
	if (gate.checks.length === 0 && mayDraft) {
		notice("no project checks found; drafting acceptance checks from the goal");
		const drafted = await draftAcceptanceChecks({
			ai,
			goal: mission.spec.goal,
			scout: report,
			signal: controller?.signal,
		});
		if (drafted.checks.length > 0) {
			// A drafted gate that already passes on the unsolved tree proves nothing.
			const baseline = await runGateAsync({
				gate: { ...gate, checks: drafted.checks },
				workspace: primary,
				includeHoldout: false,
				defaultTimeoutMs: 60_000,
				signal: controller?.signal,
			});
			const { kept, dropped } = filterVacuousDraftedChecks(drafted.checks, baseline);
			if (kept.length === 0) {
				notice("the drafted checks showed no baseline failure and were discarded", "warning");
				drafted.checks = [];
			} else if (dropped.length > 0) {
				notice(
					`dropped ${dropped.length} drafted check(s) without a baseline failure; keeping ${kept.length}`,
					"warning",
				);
				drafted.checks = kept;
			}
		}
		if (strict && drafted.checks.length === 0 && drafted.error)
			notice(`could not draft acceptance checks: ${drafted.error}`, "warning");
		gate = withDraftedChecks(gate, drafted);
		if (drafted.checks.length > 0)
			notice(
				`drafted ${drafted.checks.length} acceptance check(s): ${drafted.checks.map((check) => check.command).join(" · ")}`,
			);
	}
	if (options.validateAcceptance && gate.checks.some((check) => check.origin !== "existing")) {
		if (!git || !base) throw new Error("acceptance validation requires a Git baseline");
		const outcomes = validateAcceptanceChecks(gate.checks, { workspace: primary, baseCommit: base });
		if (outcomes.some((outcome) => !outcome.valid))
			throw new Error("could not establish a stable acceptance baseline");
	}
	const allowReview = !strict && gate.checks.length === 0;
	if (allowReview) gate.rationale = "Open task. Return the work for review with any checks the worker ran.";
	const required = gate.checks.filter((check) => check.origin !== "existing");
	gate = options.approveGate
		? structuredClone(await options.approveGate(structuredClone(gate)))
		: { ...gate, approved: true, approvedBy: "policy" };
	if (!gate.approved) throw new Error("gate was declined, no workers started");
	if (
		gate.missionId !== mission.id ||
		required.some(
			(check) =>
				!gate.checks.some(
					(item) =>
						item.id === check.id &&
						item.command === check.command &&
						item.visibility === check.visibility &&
						item.expect.kind === "exit_code" &&
						item.expect.code === 0 &&
						item.cwd === check.cwd &&
						!item.env,
				),
		)
	)
		throw new Error("approved gate must retain every user command unchanged");
	emit({
		type: "gate_compiled",
		missionId: mission.id,
		gateId: gate.id,
		version: gate.version,
		checks: gate.checks.length,
		checkList: gate.checks.map((check) => ({
			name: check.name,
			command: check.visibility === "holdout" ? "(hidden)" : check.command,
			holdout: check.visibility === "holdout",
		})),
		at: now(),
	});
	const openTask = allowReview && gate.checks.length === 0;
	if (!openTask && gate.checks.length === 0)
		notice(
			"the gate has no checks: nothing can be verified, so the best possible outcome is UNVERIFIED. Pass --gate.",
			"warning",
		);

	// 4. Plan: one root; each round adds distinct approaches as children.
	phase("plan");
	const rootId = createId("strategy");
	const root: StrategyNode = {
		id: rootId,
		title: "mission",
		hypothesis: mission.spec.goal,
		risks: [],
		status: "running",
		children: [],
	};
	const tree: StrategyTree = {
		id: rootId,
		missionId: mission.id,
		rootId,
		nodes: { [rootId]: root },
		createdAt: now(),
		rationale: openTask
			? "Work directly on the request and return the result for review."
			: "Start with one worker and add parallel approaches when the budget policy calls for them.",
	};
	emit({ type: "strategy_tree", missionId: mission.id, tree, at: tree.createdAt });
	const milestones: Milestone[] =
		!openTask && (options.milestones ?? options.modelPlanning ?? false)
			? await planMilestones({ ai, goal: mission.spec.goal, gate, scout: report })
			: [];
	const milestoneNodes = milestones.map((milestone) => {
		const node: StrategyNode = {
			id: createId("strategy"),
			parentId: rootId,
			title: `M${milestone.index} ${milestone.title}`,
			hypothesis: milestone.detail,
			risks: [],
			status: "planned",
			children: [],
		};
		root.children.push(node.id);
		tree.nodes[node.id] = node;
		emit({ type: "strategy_node", missionId: mission.id, node, at: now() });
		return node;
	});
	if (milestones.length > 0)
		notice(`planned ${milestones.length} milestones; each round continues from the furthest candidate`);
	if (options.stateDir) writeChest(options.stateDir, { mission, gate, strategy: tree });
	progress(`gate compiled with ${gate.checks.length} checks`);

	const workerModel = ai.resolve("worker").model;
	const pinnedModel = options.pinnedModel || ai.config.roles.roles.worker?.pinned;
	const contextBudget =
		options.contextBudgetTokens ??
		(workerModel.contextWindow ? Math.floor(workerModel.contextWindow * 0.6) : 120_000);
	const playbookNotes =
		options.playbook
			?.recall({ text: mission.spec.goal, limit: 6 })
			.map((entry) => `${entry.trigger}: ${entry.content}`) ?? [];
	const contextFiles = readContextFiles(primary, report.contextFiles);
	const pythonReachable = report.services.find((service) => service.name === "python3")?.reachable ?? false;
	const enableKernel = options.kernel ?? (Boolean(options.relentless || options.longHorizon) && pythonReachable);
	const projectSkills = discoverProjectSkills(primary);
	const projectSkillsSection =
		projectSkills.length > 0
			? `## Project skills (.agents/skills/ and .bedrock/skills/)\nRead any relevant skill before inventing a workflow; use \`save_skill\` to record new reusable workflows/tactics:\n${projectSkills.map((skill) => `- ${skill.name} (\`${skill.path}\`): ${skill.description || "project skill"}`).join("\n")}`
			: "";
	const policy =
		options.policy ??
		new DefaultBudgetPolicy({
			turnCap: options.turnCap ?? Infinity,
			maxParallelWorkers: options.maxParallel ?? mission.spec.budget.maxParallelWorkers ?? 4,
		});
	// A single trajectory keeps every improvement on the same tree with one final delivery.
	const maxWorkers = options.autoImprove ? 1 : Math.max(1, options.maxAttempts ?? Infinity);
	const maxParallel =
		useWorktrees && !openTask ? Math.max(1, options.maxParallel ?? mission.spec.budget.maxParallelWorkers ?? 4) : 1;
	const worktreeRoot =
		options.worktreeRoot ??
		join(
			homedir(),
			".bedrock",
			"worktrees",
			`${basename(primary)}-${createHash("sha1").update(primary).digest("hex").slice(0, 8)}`,
		);

	// One question per mission, shared by parallel workers; a yes widens every later sandbox too.
	let networkAnswer: Promise<boolean> | undefined;
	const requestNetwork = options.requestNetwork
		? (command: string) => {
				networkAnswer ??= (options.requestNetwork as (command: string) => Promise<boolean>)(command).then(
					(granted) => {
						if (granted) {
							options.sandbox.setNetwork("all");
							notice("network access enabled for this mission by the human");
						}
						return granted;
					},
				);
				return networkAnswer;
			}
		: undefined;
	const results: GateResult[] = [];
	const candidates: CandidateView[] = [];
	const briefs: RefineBrief[] = [];
	const coaching: string[] = [];
	const summaries: string[] = [];
	const unverifiedByWorker = new Map<string, string[]>();
	const allWorktrees: Array<{ worktree: Worktree; candidate?: CandidateView }> = [];
	let winner: CandidateView | undefined;
	let draft: CandidateView | undefined;
	let openOutcome: WorkerOutcome | undefined;
	const observations = observeChecks();
	let refine: RefineBrief | undefined;
	let parallelism = 1;
	let workersUsed = 0;
	let turns = 0;
	let round = 0;
	let bestPrevious = 0;
	let exhausted = false;
	let appliedRisk: string | undefined;
	let delivery: ProofOfWork["delivery"];
	// Random execution IDs change between sessions. Inputs that affect solving and verification must not.
	const resumeKey = createHash("sha256")
		.update(
			JSON.stringify({
				initialTree,
				workspace: primary,
				goal: mission.spec.goal,
				openTask,
				checks: gate.checks.map(({ id: _id, ...check }) => check),
				invariants: gate.invariants,
				integrity: gate.integrity,
				rubric: gate.rubric,
				guidance: [contextFiles, options.workerGuidance, hooks.context],
			}),
		)
		.digest("hex");
	// Evolutionary archive of all verified non-empty candidates across rounds.
	let archive = new CandidateArchive(base);
	let furthest: { commit: string; score: number; title: string } | undefined;
	let bestMilestones = 0;

	if (options.resume && options.stateDir) {
		const saved = readCheckpoint(options.stateDir);
		const commitsValid =
			saved !== undefined &&
			saved.goal === mission.spec.goal &&
			saved.resumeKey === resumeKey &&
			Boolean(initialTree) &&
			(!git ||
				saved.archive.every(
					(entry) =>
						spawnSync("git", ["cat-file", "-e", `${entry.commit}^{commit}`], { cwd: primary }).status === 0,
				));
		if (saved && commitsValid) {
			archive = CandidateArchive.fromSnapshots(base || saved.baseCommit, saved.archive);
			archive.setStagnantRounds(saved.stagnantRounds);
			round = saved.round;
			refine = saved.brief;
			if (refine) briefs.push(refine);
			workersUsed = saved.workersUsed;
			turns = saved.turns;
			parallelism = Math.max(1, Math.min(maxParallel, saved.parallelism));
			bestPrevious = saved.bestPassRatio;
			if (milestones.length === 0 && saved.milestones.length > 0) {
				milestones.push(...saved.milestones);
			}
			notice(`resumed from checkpoint at round ${round} (${archive.entries.length} archived candidate(s))`);
		} else if (saved)
			notice("checkpoint does not match this checkout, gate or context. Starting a fresh mission.", "warning");
	}

	while (!winner && workersUsed < maxWorkers && !controller?.cancelled) {
		round += 1;
		const count = Math.max(1, Math.min(parallelism, maxWorkers - workersUsed, maxParallel));
		phase("execute");
		const parents = archive.selectParents(count);
		const archiveHints =
			archive.entries.length > 0
				? [
						`Covered checks so far: ${archive.coveredChecks().join(", ") || "none"}`,
						`Best pass ratio: ${Math.round(archive.bestPassRatio * 100)}%, stagnant rounds: ${archive.stagnantRounds}`,
						...parents
							.filter((parent) => parent.complementary)
							.map(
								(parent) =>
									`Complementary pair: "${parent.title}" + "${parent.complementary?.title}" (${parent.complementary?.extraChecks.join(", ")})`,
							),
					].join("\n")
				: undefined;
		const plan = await planApproaches({
			openTask,
			ai: options.modelPlanning ? ai : undefined,
			mission,
			gate,
			scout: report,
			count,
			round,
			brief: refine,
			archiveHints,
		});

		const workers: RoundWorker[] = plan.approaches.map((approach, index) => {
			const node: StrategyNode = {
				id: createId("strategy"),
				parentId: rootId,
				title: `${round}.${index + 1} ${approach.title}`,
				hypothesis: approach.hypothesis,
				risks: approach.risks,
				status: "running",
				children: [],
			};
			root.children.push(node.id);
			tree.nodes[node.id] = node;
			emit({ type: "strategy_node", missionId: mission.id, node, at: now() });
			const selectedParent = parents[index] ?? { commit: base, title: "base", score: 0, reason: "" };
			const parentCommit = selectedParent.commit || base;
			const continues = Boolean(parentCommit && parentCommit !== base);
			let workspace = primary;
			let worktree: Worktree | undefined;
			if (continues)
				node.hypothesis = `${node.hypothesis} (continues from "${selectedParent.title}": ${selectedParent.reason})`;
			if (useWorktrees) {
				worktree = createWorktree({
					repo: primary,
					root: worktreeRoot,
					label: `${mission.id.slice(4, 12)}-r${round}-w${index + 1}`,
					base: parentCommit,
				});
				linkDependencyDirs(primary, worktree.path);
				workspace = worktree.path;
				allWorktrees.push({ worktree });
			}
			return {
				approach,
				node,
				workerId: createId("worker"),
				workspace,
				parentCommit,
				complementary: selectedParent.complementary,
				worktree,
			};
		});

		const outcomes = await Promise.all(
			workers.map(async (worker) => {
				const sandbox =
					worker.workspace === primary
						? options.sandbox
						: new Sandbox({
								...options.sandbox.config,
								workspace: worker.workspace,
								hostWorkspace: worker.workspace,
							});
				const spec: WorkerSpec = {
					missionId: mission.id,
					strategyId: worker.node.id,
					role: "worker",
					brief: workerBrief({
						openTask,
						mission,
						gate,
						title: worker.approach.title,
						hypothesis: worker.approach.hypothesis,
						risks: worker.approach.risks,
					}),
					workspace: worker.workspace,
					branch: worker.worktree?.branch,
					baseCommit: base,
					turnCap: options.turnCap,
					kernel: enableKernel,
				};
				emit({ type: "worker_spawned", missionId: mission.id, workerId: worker.workerId, spec, at: now() });
				emit({
					type: "worker_status",
					missionId: mission.id,
					workerId: worker.workerId,
					status: "running",
					at: now(),
				});
				const extraTools: AgentTool[] = openTask
					? []
					: [
							createChecksTool({
								gate,
								workspace: worker.workspace,
								missionId: mission.id,
								ledger,
								artifacts,
								baseCommit: base || undefined,
								onEvidence: (entry) => {
									evidenceIds.push(entry.id);
									emit({ type: "ledger_entry", missionId: mission.id, entry, at: now() });
								},
							}) as AgentTool,
						];
				if (enableKernel) {
					worker.kernel = new Kernel({
						workspace: worker.workspace,
						stateDir: options.stateDir ? join(options.stateDir, "kernel", worker.workerId) : undefined,
					});
					extraTools.push(createPythonTool(worker.kernel) as AgentTool);
				}
				const pendingArgs = new Map<string, unknown>();
				const pendingCommands = new Map<string, string>();
				const outcome = await runWorker({
					live,
					liveProject,
					openTask,
					spec,
					workerId: worker.workerId,
					mission,
					gate,
					ai,
					workspace: worker.workspace,
					sandbox,
					artifacts,
					ledger,
					briefExtra: [
						refine ? refineBriefText(refine) : "",
						coaching.length
							? `## Advisor suggestion from the previous round (not evidence)\n${coaching.at(-1)}`
							: "",
						projectSkillsSection,
						contextFiles ? `## Repository instructions\n${contextFiles}` : "",
						options.workerGuidance ?? "",
						hooks.context,
						milestoneText(milestones),
						worker.worktree && worker.parentCommit && worker.parentCommit !== base
							? `## Continuing\nThis workspace starts from "${worker.node.title}" parent (${worker.parentCommit.slice(0, 10)}). Inspect its state (\`git log -n 3\`, \`git diff ${base.slice(0, 10)}..HEAD\`) and build on what already works rather than starting over.`
							: "",
						worker.complementary && base
							? `## Complementary branch\nCandidate "${worker.complementary.title}" (${worker.complementary.commit.slice(0, 10)}) already passes: ${worker.complementary.extraChecks.join(", ")}. Inspect its diff with \`git diff ${base.slice(0, 10)}..${worker.complementary.commit.slice(0, 10)}\` if you want to synthesize both solutions.`
							: "",
					]
						.filter((part) => part.length > 0)
						.join("\n\n"),
					systemNotes: playbookNotes,
					extraTools,
					ask: options.relentless ? undefined : options.ask,
					onPermission: options.onPermission,
					requestNetwork,
					controller,
					contextBudgetTokens: contextBudget,
					compactWithModel: Boolean(options.modelPlanning),
					relentless: options.relentless,
					pinnedModel,
					onModelSwitch: (nextModel) => {
						options.onModel?.(nextModel);
						notice(`switched active worker model to ${nextModel}`, "warning");
					},
					edits: options.edits,
					autoImprove: options.autoImprove,
					web: options.web,
					minEffortTurns:
						options.minEffortTurns ?? (openTask ? 0 : options.longHorizon || options.relentless ? 150 : 40),
					verifyFinish:
						options.guardFinish !== false && gate.checks.some((check) => check.visibility === "visible")
							? async (signal) => {
									const result = await runGateAsync({
										gate,
										workspace: worker.workspace,
										includeHoldout: false,
										baseCommit: base || undefined,
										artifacts,
										defaultTimeoutMs: 300_000,
										signal,
									});
									if (result.passed) return undefined;
									return describeFailures(result);
								}
							: undefined,
					advise: options.advisor
						? (messages) => advise({ ai, goal: mission.spec.goal, gate, messages })
						: undefined,
					shouldStop: (stats) => {
						if (
							overBudget({
								mission,
								signals: signalsFrom({
									turns: 0,
									turnsSinceNewFact: 0,
									gatePassRatio: 0,
									costUsd: ai.cost.usd,
									tokens: ai.cost.tokens,
									wallClockMs: Date.now() - startedAt,
									attempts: 0,
								}),
								workers: [],
								limits: { ...mission.spec.budget, turns: undefined, maxParallelWorkers: maxParallel },
							})
						) {
							return "the mission budget is exhausted";
						}
						if (stats.turns >= 12 && stats.turnsSinceNewFact >= 15)
							return `${stats.turnsSinceNewFact} turns without progress (no edit, check run or new fact)`;
						if (stats.toolCalls >= 10 && stats.repeatedActionRatio >= 0.5)
							return "the worker is repeating the same tool calls";
						return undefined;
					},
					onLedgerEntry: (entry) => emit({ type: "ledger_entry", missionId: mission.id, entry, at: now() }),
					onEvent: (event) => {
						if (event.type === "tool_start") pendingArgs.set(event.toolCallId, event.args);
						if (event.type === "turn") turns += 1;
						forwardWorkerEvent(event, worker.workerId, pendingArgs, emit, mission.id);
						if (openTask && event.type === "check_feedback" && event.feedback.status !== "recheck")
							observations.record(event.feedback.command, event.feedback.exitCode);
						if (event.type !== "tool_end") return;
						const args = pendingArgs.get(event.toolCallId) as { command?: string } | undefined;
						pendingArgs.delete(event.toolCallId);
						const details = event.details as
							| { id?: string; exitCode?: number; durationMs?: number; background?: boolean }
							| undefined;
						if (event.name === "bash" && details?.background && details.id && args?.command) {
							pendingCommands.set(details.id, args.command);
							return;
						}
						const command =
							event.name === "bash"
								? args?.command
								: event.name === "task" && details?.id
									? pendingCommands.get(details.id)
									: undefined;
						if (command && typeof details?.exitCode === "number") {
							if (details.id) pendingCommands.delete(details.id);
							appendEntry({
								id: createId("entry"),
								missionId: mission.id,
								kind: "evidence",
								author: "harness",
								createdAt: now(),
								command,
								exitCode: details?.exitCode,
								durationMs: details?.durationMs,
								outputHash: createHash("sha256").update(event.head).digest("hex"),
								summary: event.head.split("\n").slice(0, 2).join(" ").slice(0, 200) || "(no output)",
								tags: ["bash"],
							});
						}
					},
				});
				await worker.kernel?.stop();
				worker.outcome = outcome;
				unverifiedByWorker.set(worker.workerId, outcome.report.unverified);
				return outcome;
			}),
		);
		workersUsed += workers.length;
		for (const outcome of outcomes) summaries.push(outcome.report.summary);
		if (openTask) openOutcome = outcomes[0];
		if (controller?.cancelled) break;
		const allFatalProviderError =
			outcomes.length > 0 &&
			outcomes.every(
				(outcome) =>
					outcome.error !== undefined &&
					(isBillingOrQuotaError(outcome.error) || /invalid_api_key|unauthori[sz]ed|\b401\b/i.test(outcome.error)),
			);
		if (allFatalProviderError && pinnedModel && !options.relentless) {
			notice("stopping mission: pinned model provider returned a fatal billing/auth error", "warning");
			break;
		}

		// 5. Verify each candidate in its own tree, sequentially (suites share ports and caches).
		phase("verify");
		const roundCandidates: CandidateView[] = [];
		for (const worker of workers) {
			const commit = worker.worktree
				? commitAll(worker.worktree.path, `bedrock candidate ${worker.workerId}: ${worker.approach.title}`)
				: (headCommit(primary) ?? "");
			const diff = worker.worktree ? diffBetween(primary, base, commit) : workingTreeDiff(primary, base);
			const currentFiles: FileSnapshot | undefined = initialFiles ? new Map() : undefined;
			const candidateHash = treeHash(worker.workspace, currentFiles);
			const local =
				initialFiles && currentFiles && candidateHash && initialTree
					? fileChanges(initialFiles, currentFiles)
					: undefined;
			const candidate: CandidateView = {
				id: createId("entry"),
				missionId: mission.id,
				kind: "candidate",
				author: "harness",
				createdAt: now(),
				workerId: worker.workerId,
				branch: worker.worktree?.branch ?? "workspace",
				commit,
				treeHash: candidateHash,
				diffStat: local?.stat ?? (worker.worktree ? diffStatBetween(primary, base, commit) : diffStatOf(diff)),
				summary: worker.outcome?.report.summary ?? "",
				diff: diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated] ...` : diff,
				gate: placeholderResult(gate),
			};
			const stack = await verifyStack(candidate, gate, defaultVerifiers(options.redTeam ? ai : undefined), {
				workspace: worker.workspace,
				baseCommit: base || undefined,
				artifacts,
				ai,
				signal: controller?.signal,
			});
			if (worker.worktree) stack.result.commit = commit;
			if (local && candidateHash === stack.result.treeHash) {
				stack.result.integrity = withLocalChanges(gate, stack.result.integrity, local.paths);
				if (!stack.result.integrity.clean) stack.result.passed = false;
				if (local.fileOnly) {
					unverifiedByWorker.set(worker.workerId, [
						...(unverifiedByWorker.get(worker.workerId) ?? []),
						`line counts omitted for ${local.fileOnly} changed file(s) outside the bounded text comparison`,
					]);
				}
				if (candidateHash.startsWith("nogit_") === git || (git && headCommit(primary) !== head)) {
					stack.result.passed = false;
					stack.result.unverifiedReason = "Workspace changed version control during verification.";
				}
			}
			if (
				stack.result.passed &&
				(worker.worktree ? candidate.diffStat.files === 0 : !initialTree || initialTree === candidate.treeHash)
			) {
				stack.result.passed = false;
				stack.result.unverifiedReason = "Checks passed on an unchanged workspace. No implementation was verified.";
			}
			candidate.gate = stack.result;
			candidate.rubricScore = stack.result.rubricScore;
			roundCandidates.push(candidate);
			candidates.push(candidate);
			results.push(stack.result);
			const entry = allWorktrees.find((item) => item.worktree === worker.worktree);
			if (entry) entry.candidate = candidate;
			const passed = isPassing(stack.result, gate, candidate.treeHash);
			if (openTask && initialTree && worker.outcome?.reportSource && canReview(candidate, gate)) draft = candidate;
			const status = passed ? "passed" : draft === candidate ? "review" : "failed";
			worker.node.status = status;
			emit({ type: "strategy_node", missionId: mission.id, node: worker.node, at: now() });
			if (!openTask)
				emit({
					type: "verification",
					missionId: mission.id,
					workerId: worker.workerId,
					level: 2,
					result: stack.result,
					at: now(),
				});
			if (options.cheeringGoal && !controller?.cancelled) {
				const text = await cheer(
					ai,
					stack.result,
					passed,
					controller?.signal,
					draft === candidate ? observations.review(candidate) : undefined,
				);
				if (!controller?.cancelled) {
					coaching.push(text);
					const at = now();
					emit({
						type: "advisor_note",
						missionId: mission.id,
						note: { id: createId("entry"), workerId: worker.workerId, tag: "aside", text, createdAt: at },
						at,
					});
				}
			}
			for (const suspicion of stack.result.integrity.suspicious)
				emit({ type: "suspicion", missionId: mission.id, workerId: worker.workerId, suspicion, at: now() });
			emit({
				type: "worker_status",
				missionId: mission.id,
				workerId: worker.workerId,
				status,
				at: now(),
			});
			if (openTask) continue;
			appendEntry({
				id: createId("entry"),
				missionId: mission.id,
				kind: "evidence",
				author: "verifier",
				createdAt: now(),
				command: "gate (visible + holdout)",
				exitCode: passed ? 0 : 1,
				treeHash: stack.result.treeHash,
				summary: `${worker.approach.title}: ${Math.round(stack.result.passRatio * 100)}% of checks passed${stack.result.integrity.clean ? "" : ", integrity findings"}`,
				tags: ["verification"],
			});
		}
		emitSummary();

		// A normal open response is ready to read. Replaying the same request without a
		// test signal cannot improve the verdict or authorize a publication.
		if (openTask || outcomes.some((outcome) => outcome.thinkingLoop)) break;
		// A new round cannot repair an unavailable provider once recovery is exhausted.
		if (options.maxAttempts === undefined && outcomes.every((outcome) => outcome.error || outcome.aborted)) {
			notice("No worker received a usable provider response after recovery. Stopping.", "warning");
			break;
		}

		// Progress beyond pass/fail: milestones reached and archive coverage decide parent selection.
		let roundMilestones = 0;
		const milestoneCounts: number[] = [];
		for (const [index, worker] of workers.entries()) {
			const candidate = roundCandidates[index];
			if (!candidate) {
				milestoneCounts.push(0);
				continue;
			}
			const reached = milestones.length
				? await measureMilestones(milestones, worker.workspace, gate, controller?.signal)
				: [];
			const count = reached.filter(Boolean).length;
			milestoneCounts.push(count);
			roundMilestones = Math.max(roundMilestones, count);
			const score = candidate.gate.passRatio * 100 + count;
			if (candidate.diffStat.files > 0 && worker.worktree && (!furthest || score > furthest.score)) {
				furthest = { commit: candidate.commit, score, title: worker.approach.title };
				reached.forEach((ok, at) => {
					milestones[at].status = ok ? "passed" : "pending";
				});
			}
		}
		const roundProgress = archive.recordRound(
			workers
				.map((worker, index) => {
					const candidate = roundCandidates[index];
					if (!candidate) return undefined;
					return {
						candidate,
						parentCommit: worker.parentCommit,
						round,
						title: worker.approach.title,
						milestoneCount: milestoneCounts[index] ?? 0,
					};
				})
				.filter((item): item is NonNullable<typeof item> => item !== undefined),
		);
		if (milestones.length) {
			milestones.forEach((milestone, at) => {
				const node = milestoneNodes[at];
				const status = milestone.status === "passed" ? "passed" : "planned";
				if (node.status !== status) {
					node.status = status;
					emit({ type: "strategy_node", missionId: mission.id, node, at: now() });
				}
			});
			const done = milestones.filter((milestone) => milestone.status === "passed").length;
			notice(`milestones: ${done}/${milestones.length} reached on the furthest tree`);
			progress(`round ${round}: milestones ${done}/${milestones.length}`);
		}
		const milestoneGain = roundMilestones > bestMilestones;
		bestMilestones = Math.max(bestMilestones, roundMilestones);

		// 6. Select among passing candidates. A pass needs at least one executed check.
		const passing = roundCandidates.filter((candidate) => isPassing(candidate.gate, gate, candidate.treeHash));
		if (passing.length > 0) {
			phase("select");
			const selection = await new TournamentSelection(
				passing.length > 1 && options.modelPlanning ? ai : undefined,
			).select(passing, gate);
			winner = selection.winner;
			if (passing.length > 1)
				notice(`selected ${winner?.branch ?? "a candidate"} of ${passing.length} passing: ${selection.rationale}`);
			break;
		}

		// Without checks more rounds cannot change the verdict; stop honestly instead of burning budget.
		if (gate.checks.length === 0 && !options.longHorizon && !options.relentless) {
			notice("no checks to verify against: stopping after one round, result UNVERIFIED", "warning");
			break;
		}

		// 7. Distill parallel attempts (PDR) and decide what to buy next.
		const best = roundCandidates.reduce((max, candidate) => Math.max(max, candidate.gate.passRatio), 0);
		const bestCandidate =
			roundCandidates.find((candidate) => candidate.gate.passRatio === best) ?? roundCandidates[0];
		const failing = bestCandidate
			? [
					...bestCandidate.gate.visible,
					...bestCandidate.gate.holdout.map((run) => ({
						...run,
						name: "a holdout check",
						failureReason: "holdout check did not pass",
					})),
				]
					.filter((run) => run.status !== "passed")
					.map((run) => ({ name: run.name, reason: run.failureReason ?? run.status }))
			: [];
		phase("refine");
		const ledgerBrief = ledger.refineBrief(mission.id, failing);
		const refiner = new ParallelDistillRefiner({
			ai: options.modelPlanning ? ai : undefined,
			baseBrief: ledgerBrief,
		});
		const ledgerEntries = ledger.query ? ledger.query({ missionId: mission.id, order: "asc" }) : [];
		refine = await refiner.distill(roundCandidates, gate, ledgerEntries, now());
		for (const worker of workers) {
			const line = `approach "${worker.approach.title}" (${worker.outcome?.report.summary ?? "no report"})`;
			if (!refine.ruledOut.includes(line)) refine.ruledOut.push(line);
		}
		briefs.push(refine);
		if (options.stateDir) {
			recordFailure(options.stateDir, refine);
			writeCheckpoint(options.stateDir, {
				version: 1,
				resumeKey,
				brief: refine,
				missionId: mission.id,
				goal: mission.spec.goal,
				baseCommit: base,
				round,
				workersUsed,
				turns,
				parallelism,
				stagnantRounds: roundProgress.stagnantRounds,
				bestPassRatio: roundProgress.bestPassRatio,
				archive: archive.toSnapshots(),
				milestones,
				updatedAt: now(),
			});
		}
		progress(`round ${round}: ${workers.length} worker(s), best ${Math.round(best * 100)}% of checks`);
		const diffHashes = new Set(
			roundCandidates.map((candidate) =>
				createHash("sha1")
					.update(candidate.diff ?? "")
					.digest("hex"),
			),
		);
		const snapshot = {
			mission,
			autonomous: Boolean(options.relentless || !options.ask),
			signals: signalsFrom({
				turns,
				turnsSinceNewFact: Math.min(...outcomes.map((outcome) => outcome.stats.turnsSinceNewFact)),
				gatePassRatio: best,
				gateTrend: best - bestPrevious + (milestoneGain ? 0.01 : 0),
				verifierDisagreement:
					roundCandidates.filter((candidate) => candidate.gate.passed && !candidate.gate.integrity.clean).length /
					roundCandidates.length,
				repeatedActionRatio: Math.max(...outcomes.map((outcome) => outcome.stats.repeatedActionRatio)),
				candidateCount: roundCandidates.length,
				candidateDiversity: roundCandidates.length > 1 ? diffHashes.size / roundCandidates.length : 1,
				blockerCount: outcomes.reduce((sum, outcome) => sum + outcome.stats.blockers, 0),
				costUsd: ai.cost.usd,
				tokens: ai.cost.tokens,
				wallClockMs: Date.now() - startedAt,
				attempts: workersUsed,
				stagnantRounds: roundProgress.stagnantRounds,
			}),
			workers: [],
			limits: { ...mission.spec.budget, maxParallelWorkers: maxParallel },
		};
		bestPrevious = Math.max(bestPrevious, best);
		const decision = await policy.decide(snapshot);
		emit({
			type: "budget_decision",
			missionId: mission.id,
			decision: {
				id: createId("entry"),
				action: decision.action,
				reason: decision.reason,
				signals: { ...snapshot.signals },
				createdAt: now(),
			},
			at: now(),
		});
		if (decision.action === "stop") {
			exhausted = overBudget(snapshot);
			break;
		}
		if (decision.action === "ask_human") {
			// Without a human, asking means stopping; prefer a different approach and keep going.
			if (options.ask && !options.relentless) {
				const answer = await options.ask(decision.question ?? "Continue?", ["continue", "stop"]);
				if (answer?.toLowerCase().startsWith("stop")) break;
			} else notice(`${decision.reason}; no human available, branching to a different approach instead of stopping`);
		}
		if (decision.action === "widen")
			parallelism = Math.max(1, Math.min(maxParallel, decision.parallelism ?? parallelism + 1));
		if (decision.action === "escalate") {
			const nextEffort = ai.escalateEffort("worker");
			notice(`escalated worker effort to ${nextEffort}`);
			if (
				(!pinnedModel || options.relentless) &&
				(roundProgress.stagnantRounds >= 2 || nextEffort === "xhigh" || nextEffort === "max")
			) {
				const rotated = ai.rotateModel("worker");
				if (rotated) notice(`rotated worker model to ${rotated.provider}/${rotated.id} to escape stagnation`);
			}
		}
	}

	// 8. Both verified patches and review drafts must survive the same workspace comparisons.
	const output = winner ?? draft;
	if (output && !controller?.cancelled) {
		const workspace = allWorktrees.find((item) => item.candidate === output)?.worktree.path ?? primary;
		if (treeHash(workspace) !== output.treeHash || (useWorktrees && !matchesCandidate(workspace, output.commit))) {
			appliedRisk = "the candidate changed after inspection";
		} else if (useWorktrees && output.diffStat.files > 0 && !workspaceMatchesCommit(primary, base)) {
			appliedRisk = "the checkout changed during the mission, so Bedrock left it untouched";
		} else if (useWorktrees && output.diffStat.files > 0) {
			try {
				const branch = prepareDeliveryBranch(primary, mission.id);
				const applied = applyCandidate(primary, base, output.commit);
				if (!applied.ok) appliedRisk = applied.detail;
				else if (!workspaceMatchesCommit(primary, output.commit))
					appliedRisk = "the applied workspace differs from the candidate";
				else {
					const detail = `applied ${applied.files.length} ${draft ? "draft" : "verified"} file(s) on ${branch.branch}`;
					notice(detail);
					delivery = { branch: branch.branch, ok: true, detail };
					if (winner && options.delivery) {
						const outcome = deliverMission({
							repo: primary,
							branch,
							baseCommit: base,
							winnerCommit: output.commit,
							pullRequest: options.delivery === "pr" || options.delivery === "auto-merge",
							autoMerge: options.delivery === "auto-merge",
						});
						delivery = { branch: branch.branch, ...outcome };
						if (!outcome.ok) appliedRisk = outcome.detail;
						else notice(outcome.prUrl ?? outcome.detail);
					}
				}
			} catch (error) {
				appliedRisk = `could not deliver the change: ${(error as Error).message}`;
			}
		}
		if (appliedRisk) {
			if (useWorktrees && output.diffStat.files > 0)
				appliedRisk += `. Inspect branch ${output.branch} and run the gate again.`;
			notice(appliedRisk, "error");
		}
		appendEntry({
			id: createId("entry"),
			missionId: mission.id,
			kind: "evidence",
			author: "harness",
			createdAt: now(),
			command: useWorktrees ? "compare workspace tree with candidate commit" : "compare workspace tree hash",
			exitCode: appliedRisk ? 1 : 0,
			treeHash: output.treeHash,
			summary: appliedRisk ?? "the checkout matches the candidate",
			tags: ["apply"],
		});
	}

	// 9. Clean up worktrees. Keep the winner's branch when it could not be applied,
	// and the best failed candidate's branch so a human can inspect it.
	const bestFailed = !output
		? candidates.reduce<CandidateView | undefined>(
				(max, candidate) => (!max || candidate.gate.passRatio > max.gate.passRatio ? candidate : max),
				undefined,
			)
		: undefined;
	const kept: Array<{ label: string; commit: string }> = [];
	for (const { worktree, candidate } of allWorktrees) {
		// Cancellation or a provider failure can stop the round before commitAll.
		// Keep the checkout itself, including ignored outputs a branch cannot recover.
		if (!candidate) {
			const revision = headCommit(worktree.path);
			const status = spawnSync(
				"git",
				[
					"status",
					"--porcelain",
					"--untracked-files=normal",
					"--ignored=matching",
					"--",
					".",
					...["node_modules", ".venv", "venv"].map((dir) => `:(exclude,glob)**/${dir}`),
				],
				{ cwd: worktree.path, encoding: "utf8" },
			);
			if (revision !== worktree.base || status.status !== 0 || status.stdout.length > 0) {
				const label = `${worktree.branch} (unfinished checkout at ${worktree.path})`;
				kept.push({ label, commit: revision ?? worktree.base });
				notice(`Work stopped before inspection. Kept ${label}. Changes remain local.`, "warning");
				continue;
			}
		}
		const keep =
			(candidate && candidate === bestFailed && candidate.diffStat.files > 0) ||
			(candidate === output &&
				(appliedRisk !== undefined || Boolean(controller?.cancelled)) &&
				Boolean(candidate?.diffStat.files));
		removeWorktree(worktree, true, keep);
		if (keep && candidate) kept.push({ label: worktree.branch, commit: candidate.commit });
	}

	// 10. Reflect, then prove.
	if (!openTask) phase("reflect");
	const finalState = computeFinalState(winner ? [winner.gate] : results, {
		gate,
		treeHash: winner?.treeHash,
		deliveryFailed: Boolean(appliedRisk),
		cancelled: controller?.cancelled,
		exhausted: exhausted && !winner,
	});
	if (!openTask && options.reflect && options.playbook && !controller?.cancelled) {
		const deltas = await reflect({
			ai,
			goal: mission.spec.goal,
			finalState,
			scope: basename(primary),
			missionId: mission.id,
			briefs,
			workerSummaries: summaries,
		});
		options.playbook.applyAll(deltas);
		if (deltas.length > 0) notice(`playbook: ${deltas.length} lesson(s) recorded for future missions`);
	}
	let postVerificationSkill: string | undefined;
	if (!openTask && (options.reflect || options.saveSkills) && !controller?.cancelled) {
		const skillPath = await reflectSkill({
			ai,
			workspace: primary,
			goal: mission.spec.goal,
			finalState,
			workerSummaries: summaries,
			briefs,
			force: options.saveSkills,
		});
		postVerificationSkill = skillPath;
		if (skillPath) notice(`saved reusable project skill to ${skillPath}`);
	}
	const shown =
		winner?.gate ??
		results.reduce<GateResult | undefined>(
			(max, result) => (!max || result.passRatio > max.passRatio ? result : max),
			undefined,
		);
	const review = draft && !appliedRisk && !controller?.cancelled ? observations.review(draft) : undefined;
	// An open task has one worker. Cancellation can bypass candidate creation.
	// Count only changes we can actually observe, including removals and reversions.
	let partial: ProofOfWork["partial"];
	let unfinishedStat: ProofOfWork["diffStat"] | undefined;
	if (openTask && !output && openOutcome) {
		const reason = controller?.cancelled
			? "cancelled"
			: openOutcome.error
				? "provider"
				: openOutcome.turnCapReached
					? "turn-limit"
					: openOutcome.report.blocked
						? "blocked"
						: "interrupted";
		if (initialFiles && initialTree) {
			const after: FileSnapshot = new Map();
			if (treeHash(primary, after)) {
				const observed = fileChanges(initialFiles, after);
				unfinishedStat = observed.stat;
				partial = { reason, turns: openOutcome.turns, location: "workspace", files: observed.paths };
			}
		} else if (
			bestFailed &&
			kept.some((item) => item.commit === bestFailed.commit && item.label === bestFailed.branch)
		) {
			unfinishedStat = bestFailed.diffStat;
			partial = {
				reason,
				turns: openOutcome.turns,
				location: "branch",
				branch: bestFailed.branch,
				files: [...bestFailed.gate.integrity.changedPaths],
			};
		}
	}
	const proof: ProofOfWork = {
		...(review ? { review } : {}),
		...(partial ? { partial } : {}),
		...(coaching.length ? { coaching } : {}),
		missionId: mission.id,
		finalState,
		summary:
			appliedRisk ??
			(review
				? "For review. No independent checks were configured."
				: openTask && !controller?.cancelled
					? incompleteSummary(openOutcome)
					: explainFinalState(finalState, winner ? [winner.gate] : results)),
		diffStat: output?.diffStat ?? unfinishedStat ?? { files: 0, additions: 0, deletions: 0 },
		gate: shown,
		delivery,
		evidence: [...evidenceIds].reverse(),
		unverified: [
			...(review?.commands ?? [])
				.filter((item) => item.exitCode !== 0)
				.map(
					(item) => `${item.command} last exited with code ${item.exitCode}. Rerun it after fixing the failure.`,
				),
			...(postVerificationSkill ? [`saved after verification: ${postVerificationSkill}`] : []),
			...new Set(winner ? (unverifiedByWorker.get(winner.workerId) ?? []) : [...unverifiedByWorker.values()].flat()),
		],
		risks: [
			...hooks.warnings,
			...(shown?.integrity.suspicious.map((finding) => finding.detail) ?? []),
			...(appliedRisk ? [appliedRisk] : []),
			...(!openTask && gate.checks.length === 0 ? ["no checks were run"] : []),
			...(gate.checks.length > 0 && gate.checks.every((check) => check.visibility === "visible")
				? ["no holdout checks: the pass rests on checks the worker could see"]
				: []),
		],
		checkpoints: kept,
		cost: { usd: ai.cost.usd, tokens: ai.cost.tokens, wallClockMs: Date.now() - startedAt },
		createdAt: now(),
	};
	mission.finalState = finalState;
	mission.proof = proof;
	mission.status = "finished";
	mission.updatedAt = proof.createdAt;
	mission.finishedAt = proof.createdAt;
	const proofPath = options.stateDir ? writeProof(options.stateDir, proof, mission.spec.goal) : undefined;
	progress(`finished: ${finalState}`);
	phase("done");
	emit({ type: "mission_finish", missionId: mission.id, finalState, proof, at: proof.createdAt });
	return { finalState, proof, gate, results, candidates, winner, turns, proofPath };
}

/** Maps worker events onto the protocol stream every surface understands. */
export function forwardWorkerEvent(
	event: WorkerEvent,
	workerId: Id<"worker">,
	args: Map<string, unknown>,
	emit: (event: BedrockEvent) => void,
	missionId: Id<"mission">,
): void {
	const at = new Date().toISOString();
	switch (event.type) {
		case "activity":
			if (event.activity === "retrying" && event.partialResponse) {
				emit({
					type: "notice",
					missionId,
					level: "warning",
					text: "Response interrupted. The preceding text is incomplete. Retrying the model request.",
					at,
				});
			}
			emit({ type: "worker_activity", missionId, workerId, activity: event.activity, at });
			break;
		case "turn":
			emit({ type: "worker_turn", missionId, workerId, turn: event.turn, at });
			break;
		case "text":
			emit({ type: "assistant_delta", missionId, workerId, text: event.text, append: !event.start, at });
			break;
		case "check_feedback":
			emit({ type: "check_feedback", missionId, workerId, feedback: event.feedback, at });
			break;
		case "tool_progress":
			emit({ type: "tool_progress", missionId, workerId, toolCallId: event.toolCallId, preview: event.preview, at });
			break;
		case "tool_start":
			emit({
				type: "tool_call",
				missionId,
				at,
				card: {
					toolCallId: event.toolCallId,
					workerId,
					name: event.name,
					...toolDescription(event.name, event.args),
					status: "running",
					startedAt: at,
				},
			});
			break;
		case "tool_end": {
			const details = (event.details ?? {}) as { exitCode?: number; additions?: number; deletions?: number };
			const callArgs = args.get(event.toolCallId);
			emit({
				type: "tool_call",
				missionId,
				at,
				card: {
					toolCallId: event.toolCallId,
					workerId,
					name: event.name,
					...toolDescription(event.name, callArgs),
					status: event.ok ? "ok" : "error",
					startedAt:
						event.durationMs === undefined ? at : new Date(Date.parse(at) - event.durationMs).toISOString(),
					finishedAt: at,
					durationMs: event.durationMs,
					exitCode: details.exitCode,
					diffStat:
						details.additions !== undefined
							? { additions: details.additions, deletions: details.deletions ?? 0 }
							: undefined,
					head: event.head,
					preview: event.preview,
				},
			});
			break;
		}
		case "advisor":
			emit({
				type: "advisor_note",
				missionId,
				at,
				note: { id: createId("entry"), workerId, tag: event.tag, text: event.text, createdAt: at },
			});
			break;
		case "stopped":
			emit({ type: "notice", missionId, level: "warning", text: `worker stopped early: ${event.reason}`, at });
			break;
		case "error":
			emit({ type: "notice", missionId, level: "error", text: event.message, at });
			break;
		default:
			break;
	}
}

/** A compact, model-readable list of what failed, for rejected finishes. */
export function describeFailures(result: GateResult): string {
	const lines: string[] = [];
	for (const run of result.visible.filter((item) => item.status !== "passed")) {
		lines.push(
			`- ${run.name}: ${run.failureReason ?? run.status}${run.exitCode !== undefined ? ` (exit ${run.exitCode})` : ""}`,
		);
		const output = [run.outputHead, run.outputTail].filter(Boolean).join("\n...\n").trim();
		if (output)
			lines.push(
				output
					.split("\n")
					.slice(-25)
					.map((line) => `    ${line}`)
					.join("\n"),
			);
	}
	for (const finding of result.integrity.suspicious)
		if (finding.severity === "critical") lines.push(`- integrity: ${finding.detail}`);
	for (const violation of result.invariantViolations) lines.push(`- invariant: ${JSON.stringify(violation)}`);
	return lines.join("\n").slice(0, 6000) || "the gate failed without output";
}

function matchesCandidate(workspace: string, commit: string): boolean {
	try {
		return headCommit(workspace) === commit && changedFiles(workspace, commit).length === 0;
	} catch {
		return false;
	}
}

// Compare the same bytes that were hashed. Binary and large files contribute to
// the file count only. Each fingerprint already encodes its original line ending.
function fileChanges(before: FileSnapshot, after: FileSnapshot) {
	const paths: string[] = [];
	let fileOnly = 0;
	const stat = { files: 0, additions: 0, deletions: 0 };
	for (const path of new Set([...before.keys(), ...after.keys()])) {
		const oldFile = before.get(path);
		const newFile = after.get(path);
		if (oldFile?.digest === newFile?.digest) continue;
		paths.push(path);
		stat.files++;
		if ((oldFile && !oldFile.lines) || (newFile && !newFile.lines)) {
			fileOnly++;
			continue;
		}
		const oldLines = oldFile?.lines ?? [];
		const newLines = newFile?.lines ?? [];
		if (!oldLines.length) stat.additions += newLines.length;
		else if (!newLines.length) stat.deletions += oldLines.length;
		else {
			// Terminate every key equally. An append must not also modify the previous key.
			const counts = diffStat(`${oldLines.join("\n")}\n`, `${newLines.join("\n")}\n`);
			stat.additions += counts.additions;
			stat.deletions += counts.deletions;
		}
	}
	return { stat, paths: paths.sort(), fileOnly };
}

function incompleteSummary(outcome: WorkerOutcome | undefined): string {
	if (outcome?.thinkingLoop) return THINKING_STOP;
	if (outcome?.error) return providerFailureSummary(outcome.error);
	if (outcome?.turnCapReached)
		return `Turn limit reached after ${outcome.turns} ${outcome.turns === 1 ? "turn" : "turns"}. No final response.`;
	if (outcome?.report.blocked) return "The worker reported a blocker before finishing.";
	return "The worker did not return a complete, reviewable response.";
}

function workingTreeDiff(workspace: string, base: string): string {
	if (!base) return "";
	const result = spawnSync("git", ["diff", "--relative", base, "--", "."], {
		cwd: workspace,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return result.status === 0 ? result.stdout : "";
}

function diffStatOf(diff: string): { files: number; additions: number; deletions: number } {
	let files = 0;
	let additions = 0;
	let deletions = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git")) files += 1;
		else if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
		else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
	}
	return { files, additions, deletions };
}

function placeholderResult(gate: Gate): GateResult {
	return {
		gateId: gate.id,
		gateVersion: gate.version,
		treeHash: "",
		startedAt: "",
		finishedAt: "",
		visible: [],
		holdout: [],
		invariantViolations: [],
		integrity: { changedPaths: [], protectedTouched: [], unjustified: [], suspicious: [], clean: true },
		passed: false,
		passRatio: 0,
	};
}

/** Convenience: a gate check appended by callers (evals, tests). */
export function appendCheck(gate: Gate, name: string, command: string): Gate {
	return {
		...gate,
		checks: [
			...gate.checks,
			{
				id: createId("check"),
				name,
				kind: "command",
				command,
				expect: { kind: "exit_code", code: 0 },
				origin: "acceptance",
				visibility: "visible",
			},
		],
	};
}
