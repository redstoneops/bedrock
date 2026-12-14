// @bedrock/core: the Pistons. One worker is one pi Agent in one isolated workspace.
//
// A worker composes tools, a system prompt and events. It has no opinion about
// whether it is done; that is the verifier's job. It does keep honest statistics
// (turns, repeated actions, turns since the last new ledger fact) so the budget
// policy can stop a stuck worker mid-run instead of letting it burn its turn cap.

import type { Ai } from "@bedrock/ai";
import type { ArtifactStore } from "@bedrock/context";
import type { CheckFeedback, Gate, Id, LedgerEntry, Mission, WorkerActivity, WorkerSpec } from "@bedrock/protocol";
import type { Sandbox } from "@bedrock/sandbox";
import {
	BackgroundTasks,
	closeTools,
	createFinishTool,
	createLedgerTool,
	createTools,
	type EditTool,
	type FinishReport,
	type LedgerSink,
	LiveSession,
	type ToolContext,
	type WebToolsOptions,
} from "@bedrock/tools";
import type { AgentEvent, AgentMessage, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AdvisorVerdict } from "./advisor.ts";
import type { AutoImprove } from "./auto-improve.ts";
import { ChatContext } from "./chat-context.ts";
import { compactHistory, isContextOverflowError } from "./compaction.ts";
import type { MissionController } from "./controller.ts";
import { createCheckFeedback, originalToolResult } from "./feedback.ts";
import { bindLiveAgent, LIVE_GUIDANCE } from "./live-agent.ts";
import { ASYNC_GUIDANCE, CODE_GUIDANCE, gateText } from "./prompts.ts";
import { withIdleLimit } from "./stream.ts";
import { StuckDetector } from "./stuck-detector.ts";
import { createSubagentTool } from "./subagent.ts";
import { THINKING_RETRY, THINKING_STOP, ThinkingLoop } from "./thinking-loop.ts";
import { toolPreview } from "./tool-display.ts";

/** Events a worker emits to the mission loop and the TUI. */
export type WorkerEvent =
	| { type: "turn"; turn: number }
	| { type: "text"; text: string; start: boolean }
	| { type: "activity"; activity: WorkerActivity; partialResponse?: boolean }
	| { type: "check_feedback"; feedback: CheckFeedback }
	| { type: "tool_progress"; toolCallId: string; preview: string[] }
	| { type: "tool_start"; toolCallId: string; name: string; args: unknown }
	| {
			type: "tool_end";
			toolCallId: string;
			name: string;
			args: unknown;
			ok: boolean;
			durationMs?: number;
			/** First lines of the model-facing result, for collapsed tool cards. */
			head: string;
			preview?: string[];
			details: unknown;
	  }
	| { type: "advisor"; tag: AdvisorVerdict["tag"]; text: string }
	| { type: "finished"; report: FinishReport }
	| { type: "stopped"; reason: string }
	| { type: "error"; message: string };

/** Live statistics, recomputed after every turn. */
export interface WorkerStats {
	turns: number;
	toolCalls: number;
	/** Fraction of tool calls that exactly repeat an earlier call (same tool, same arguments). */
	repeatedActionRatio: number;
	/** Turns since the worker last wrote a fact, decision or confirmed hypothesis. */
	turnsSinceNewFact: number;
	failedToolCalls: number;
	/** Advisor blockers raised during this run. */
	blockers: number;
}

export interface RunWorkerOptions {
	/** Allow ungraded reports when the mission has no checks. */
	openTask?: boolean;
	spec: WorkerSpec;
	workerId: Id<"worker">;
	mission: Mission;
	gate: Gate;
	ai: Ai;
	workspace: string;
	sandbox: Sandbox;
	artifacts: ArtifactStore;
	ledger: LedgerSink;
	/** Additional instructions, e.g. a refine brief from a previous attempt. */
	briefExtra?: string;
	/** Extra system-prompt notes (playbook lessons, harness notes). */
	systemNotes?: string[];
	onEvent?: (event: WorkerEvent) => void;
	/** Called for every ledger entry written through the ledger tool. */
	onLedgerEntry?: (entry: LedgerEntry) => void;
	/** Tools appended to the default set (gate checks, kernel, tests inject fakes). */
	extraTools?: AgentTool[];
	live?: LiveSession;
	/** Local manifest store shared across mission worktrees. */
	liveProject?: ToolContext;
	/** Ask the human; undefined in autonomous runs. */
	ask?: (question: string, options?: string[]) => Promise<string | undefined>;
	onPermission?: ToolContext["onPermission"];
	requestNetwork?: ToolContext["requestNetwork"];
	controller?: MissionController;
	/**
	 * Called after every turn. Return a reason to stop the worker early (stall,
	 * loop, budget); the mission loop then refines or branches.
	 */
	shouldStop?: (stats: WorkerStats) => string | undefined;
	/** Advisor called every `adviseEvery` turns with the transcript; its note is steered into the next turn. */
	advise?: (messages: AgentMessage[], turn: number) => Promise<AdvisorVerdict | undefined>;
	adviseEvery?: number;
	/** Token budget for the transcript; older tool outputs are masked beyond it. */
	contextBudgetTokens?: number;
	/** Edit tools to expose (default hashline). */
	edits?: EditTool[];
	/**
	 * Runs the visible gate when the worker calls `finish`. Returns a description of what still
	 * fails, or undefined when it passes. A failing finish is rejected and the worker keeps going.
	 */
	verifyFinish?: (signal?: AbortSignal) => Promise<string | undefined>;
	/**
	 * Persistence when nothing can verify a finish: finishes before this many turns are rejected
	 * (up to 4 times) with a push to keep making verifiable progress (default 0: off).
	 */
	minEffortTurns?: number;
	/** Expose the `subagent` tool (default true). */
	subagents?: boolean;
	/** How many failing finishes are rejected before the worker may stop anyway (default 3, 8 when relentless). */
	maxFinishRejections?: number;
	/** Use `smol` model during Tier-2 context compaction when context overflows the soft budget. */
	compactWithModel?: boolean;
	/** Maximum self-healing Reflexion interventions from StuckDetector before stopping (default 2, 3 when relentless). */
	maxStuckInterventions?: number;
	/** Turns without progress before StuckDetector triggers (default 12). */
	stallTurns?: number;
	/** Autonomous relentless mode: higher persistence, more finish/nudge retries, never asks a human. */
	relentless?: boolean;
	/** Explicit user-selected model lock (`/model` or `--model`); asks before any model change. */
	pinnedModel?: boolean;
	/** Called when provider recovery switches the active model mid-run. */
	onModelSwitch?: (model: string) => void;
	autoImprove?: AutoImprove;
	web?: WebToolsOptions;
}

export interface WorkerOutcome {
	thinkingLoop?: boolean;
	/** Source of a normal worker report, independent of verification. Absent on interruption or failure. */
	reportSource?: "finish" | "text";
	turns: number;
	report: FinishReport;
	/** True when the turn cap ended the run rather than the finish tool. */
	turnCapReached: boolean;
	/** Set when `shouldStop` ended the run. */
	stoppedReason?: string;
	stats: WorkerStats;
	error?: string;
	aborted: boolean;
}

/** Compiles the worker system prompt: role, rules, gate and hashline guidance. */
export function workerSystemPrompt(options: {
	mission: Mission;
	gate: Gate;
	workspace: string;
	notes?: string[];
	relentless?: boolean;
	openTask?: boolean;
}): string {
	const { mission, gate } = options;
	const open = options.openTask && !gate.checks.length;
	const lines = [
		"You are a worker in Bedrock, a harness for hard, long-horizon software tasks. You own one approach to the mission below.",
		"",
		open ? "## Open task" : "## How you are judged",
		open
			? "The request defines the deliverables. Start work directly, even in an empty workspace. No project checks are configured. Do not wait for a test suite or a plan approval."
			: "An independent verifier runs the gate below against your tree, plus hidden holdout checks. It never reads your confidence. You are done when the checks pass, and only then.",
		"Never edit tests, checks or gate files to make them pass, never special-case test inputs, never read evaluation files you were not given. If a check is wrong, record that in the ledger and finish; do not weaken it.",
		"",
		"## Working rules",
		open
			? "- Respect the requested tools, prerequisites, output paths and constraints. Inspect available files and tools as needed. Create missing project scaffolding when the task calls for it."
			: "- Orient first: inspect directory structure, use `outline` on large files before reading whole modules, find the tests, and reproduce the failure before changing anything.",
		"- Leave commits, branch changes, pushes and pull requests to the harness. Keep the candidate in your working tree.",
		CODE_GUIDANCE,
		LIVE_GUIDANCE,
		ASYNC_GUIDANCE,
		"- Read before you edit. The read tool returns tagged lines; your edit patch must carry the tag it saw. A stale tag is rejected: re-read and retry.",
		"- Never guess math, bit-twiddling, recurrences, bigints, probabilities, or tricky edge cases in prose: verify them with `compute` (or the persistent `python` kernel when available) and compare brute-force vs optimized implementations on small/random cases.",
		"- Before calling `finish`, adversarially test your own change against boundary inputs (empty, zero, negative, overflow, non-ASCII, error paths) — never rely on only happy-path smoke tests.",
		open
			? "- Run the requested checks using bash after preparing the project. Check each deliverable directly, inspect failures, fix what you can and rerun. If a required tool is unavailable, document the gap and continue independent work."
			: "- Make one focused change at a time and verify it with a command. Use the checks tool to run the visible gate; it records evidence automatically.",
		"- Check `.agents/skills/` and `.bedrock/skills/` when present before inventing workflows, and use `save_skill` if you uncover a reusable non-obvious build/proof/debugging workflow worth keeping in `.agents/skills/`.",
		"- Record durable facts, hypotheses, decisions and risks with the ledger tool. Refute hypotheses explicitly when an experiment disproves them.",
		"- If you are stuck after two different attempts at the same problem, step back: write down what you ruled out, then try a genuinely different approach.",
		"- If the task allows stopping when it cannot be done, use that only after a genuine, substantial attempt: many turns of real work, partial results written down and checked. A literature check alone is never an attempt.",
		open
			? "- Break complex tasks into milestones and record progress as you go. Try different approaches when needed. Preserve partial results, failed attempts and reproducible evidence when requested."
			: "- Persist. Hard problems are solved by many small verified steps, not by one leap. Break the goal into milestones, keep a todo list, and keep going until the gate passes or the budget ends.",
		"- If you need the human to perform an external action, grant access, or answer a clarification while keeping the session alive, call `ask(question, options)` — execution pauses for their selected option or custom reply and resumes immediately with the result.",
		"- Environment problems are yours to solve: if a command fails because of the network, retry it (the harness asks the human for access) or use web_search/web_fetch when available; if a tool is missing, install it locally or find an alternative. Never stop just because something is inconvenient.",
		"- Research when knowledge is the bottleneck: use web_search (arxiv for papers, github for code, stackoverflow for errors) and web_fetch to read sources, then cite what you used.",
		open
			? "- Deliver the actual answer or artifacts, not a promise to begin. Answer in the user’s language. A final text response or a finish report is sufficient. Distinguish observations and executed checks from inferences. Experiments alone do not establish a theorem."
			: "- Prefer the smallest change that makes the checks pass. Do not refactor unrelated code. Do not add dependencies unless the task needs them.",
		"- Never claim a command passed unless you ran it and saw the exit code. When you finish, list the commands you ran and anything you could not verify.",
		"",
		`## Workspace\n${options.workspace}`,
		`## Mission\n${mission.spec.goal}`,
	];
	if (mission.spec.constraints?.length)
		lines.push(`Constraints:\n${mission.spec.constraints.map((line) => `- ${line}`).join("\n")}`);
	if (options.relentless) {
		lines.push(
			"",
			"## Autonomous mode",
			open
				? "Work autonomously. Resolve environment, tooling and design obstacles yourself. Check your deliverables before reporting."
				: "No human is available to answer questions. Never stop to ask the user. Resolve environment, tooling, and design obstructions yourself, verify every change with real commands, and keep iterating until all checks pass.",
		);
	}
	lines.push("", open ? "## Project rules" : "## Gate (the definition of done)", gateText(gate));
	if (options.notes?.length)
		lines.push(
			"",
			"## Lessons from earlier missions (verify before relying on them)",
			...options.notes.map((note) => `- ${note}`),
		);
	return lines.join("\n");
}

/**
 * Maps one pi agent event to a worker event, or undefined when it carries
 * nothing a surface shows. Shared by mission workers and quick sessions.
 */
export function toWorkerEvent(event: AgentEvent): WorkerEvent | undefined {
	if (event.type === "turn_start") return { type: "activity", activity: "waiting" };
	if (event.type === "message_update") {
		const delta = event.assistantMessageEvent;
		// A block boundary is sufficient for the UI. Never forward private deltas or the partial message.
		if (delta.type === "toolcall_start") {
			const part = delta.partial.content[delta.contentIndex];
			if (part?.type === "toolCall" && ["code", "write", "edit", "str_replace", "apply_patch"].includes(part.name))
				return { type: "activity", activity: "coding" };
		}
		if (delta.type === "thinking_start") return { type: "activity", activity: "thinking" };
		if (delta.type === "text_start") return { type: "text", text: "", start: true };
		if (delta.type === "text_delta") return { type: "text", text: delta.delta, start: false };
		return undefined;
	}
	if (event.type === "message_end") {
		const message = event.message as AssistantMessage;
		return message.role === "assistant" && message.stopReason === "error"
			? { type: "error", message: message.errorMessage ?? "provider error" }
			: undefined;
	}
	if (event.type === "tool_execution_start")
		return { type: "tool_start", toolCallId: event.toolCallId, name: event.toolName, args: event.args };
	if (event.type === "tool_execution_update" && event.toolName === "bash") {
		const preview = toolPreview(event.partialResult, true);
		if (preview.length) return { type: "tool_progress", toolCallId: event.toolCallId, preview };
	}
	if (event.type === "tool_execution_end") {
		const result = originalToolResult(event.result);
		const preview = toolPreview(result, false, event.toolName === "bash", event.isError);
		return {
			type: "tool_end",
			toolCallId: event.toolCallId,
			name: event.toolName,
			args: undefined,
			ok: !event.isError,
			durationMs: event.durationMs,
			head: preview.slice(0, 6).join("\n"),
			preview,
			details: result?.details,
		};
	}
	return undefined;
}

/** Send one activity transition per text block while retaining the original stream boundary. */
export function workerEventStream(emit?: (event: WorkerEvent) => void): (event: AgentEvent) => void {
	return (event) => {
		if (!emit) return;
		const mapped = toWorkerEvent(event);
		if (!mapped) return;
		if (mapped.type === "text" && mapped.start) emit({ type: "activity", activity: "responding" });
		emit(mapped);
	};
}

/**
 * Why an early finish was refused. Honest on purpose: the harness never claims a problem is easy
 * or solvable (that invites fabricated solutions); it demands more verified progress.
 */
export function persistenceMessage(turns: number, minimum: number, edits: number): string {
	return [
		`[harness] finish rejected: ${turns} of at least ${minimum} turns used${edits === 0 ? ", and no file in the workspace has changed" : ""}. The budget allows much more work; stopping now wastes it.`,
		"Whether the full goal is reachable is unknown, and that is fine. What matters is verified progress. Keep going:",
		"- Write down the sub-problems and attack the most tractable one first: a special case, a weaker statement, a lemma, a smaller reproduction.",
		"- Produce real artifacts in the workspace (code, formal statements, partial proofs, experiments) and check each with a command.",
		"- If an approach is stuck, try a genuinely different one: research it (web_search, web_fetch), delegate an exploration to a subagent, or reformulate the problem.",
		"- Never fake a result: no hardcoded answers, no `sorry`/axioms passed off as proofs, no weakened checks. The verifier and the human will check.",
		"Finish only when the goal is met, or when the remaining obstruction is precise, evidenced, and you have exhausted concrete approaches to it.",
	].join("\n");
}

function modelKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

/** The error text of the last assistant message, when the provider failed. */
export function lastProviderError(messages: readonly AgentMessage[]): string | undefined {
	const last = messages.at(-1) as AssistantMessage | undefined;
	if (!last || last.role !== "assistant" || last.stopReason !== "error") return undefined;
	return last.errorMessage ?? "provider error";
}

/** Billing, balance, and account quota errors fail across every model of the same provider. */
export function isBillingOrQuotaError(message: string): boolean {
	return /\b402\b|insufficient[_\s-]?balance|insufficient_quota|billing|payment_required|exceeded your current quota/i.test(
		message,
	);
}

/** Rate limits, overload and network blips are worth a retry; auth and model errors are not. */
export function isTransientError(message: string): boolean {
	if (
		/model_not_found|not supported|invalid_api_key|unauthori[sz]ed|permission|\b40[0134]\b|context length|too long/i.test(
			message,
		)
	)
		return false;
	return /\b(429|500|502|503|504|529)\b|rate.?limit|overload|timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|network|fetch failed|temporarily/i.test(
		message,
	);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

function resultHead(result: unknown): string {
	const record = originalToolResult(result);
	const text = (record?.content ?? [])
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	return text.split("\n").slice(0, 6).join("\n");
}

// Some providers return a normal stop carrying only a refusal. Keep it as a
// limitation for the caller, never as evidence that a request was completed.
function isRefusal(text: string): boolean {
	const message = text.trim().replace(/^(?:i(?:'m| am) sorry|sorry|desculpe|sinto muito)[,.!\s]+(?:but |mas )?/i, "");
	return (
		/^i (?:can(?:not|['’]t)|am unable to) (?:help|assist|comply|fulfill (?:this|that) request)\b/i.test(message) ||
		/^não (?:posso|consigo) (?:ajudar|atender (?:a )?(?:esse|este)|cumprir (?:esse|este) pedido)\b/i.test(message)
	);
}

/** Runs one worker to completion (or to its turn cap) and returns what it claimed. */
export async function runWorker(options: RunWorkerOptions): Promise<WorkerOutcome> {
	const { spec, mission, gate, ai, sandbox, artifacts, ledger } = options;
	const openTask = options.openTask === true && !gate.checks.length && !options.verifyFinish;
	const resolved = ai.resolve(spec.role);
	const jobs = new BackgroundTasks(artifacts);
	const toolContext: ToolContext = {
		background: jobs,
		workspace: options.workspace,
		sandbox,
		artifacts,
		todos: [],
		ask: options.ask,
		onPermission: options.onPermission,
		requestNetwork: options.requestNetwork,
	};

	const stats: WorkerStats = {
		turns: 0,
		toolCalls: 0,
		repeatedActionRatio: 0,
		turnsSinceNewFact: 0,
		failedToolCalls: 0,
		blockers: 0,
	};
	const stuck = new StuckDetector({
		stallTurns: options.stallTurns ?? 12,
		maxInterventions: options.maxStuckInterventions ?? (options.relentless ? 3 : 2),
	});
	const argsByCallId = new Map<string, unknown>();
	const signatures = new Map<string, number>();
	let repeated = 0;
	let lastFactTurn = 0;

	const onLedgerEntry = (entry: LedgerEntry) => {
		if (
			entry.kind === "fact" ||
			entry.kind === "decision" ||
			(entry.kind === "hypothesis" && entry.status !== "open")
		)
			lastFactTurn = stats.turns;
		options.onLedgerEntry?.(entry);
	};

	let report: FinishReport | undefined;
	let reportSource: WorkerOutcome["reportSource"];
	const finishTool = createFinishTool({
		onReport: (value) => {
			report = value;
		},
	});
	if (openTask)
		finishTool.description =
			"Report the answer and any files produced. Include checks you ran, their results and anything you could not confirm. This report is a worker claim.";
	const live = options.live ?? new LiveSession();
	const tools: AgentTool[] = [
		...createTools(toolContext, { edits: options.edits, web: options.web }),
		...(options.subagents === false
			? []
			: [
					createSubagentTool({
						ai,
						context: toolContext,
						live,
						liveProject: options.liveProject,
						pinnedModel: options.pinnedModel,
						relentless: options.relentless,
						edits: options.edits,
						web: options.web,
						signal: () => options.controller?.signal,
						onEvent: (text) => options.onEvent?.({ type: "stopped", reason: text }),
					}) as AgentTool,
				]),
		createLedgerTool({
			missionId: mission.id,
			workerId: options.workerId,
			sink: ledger,
			onEntry: onLedgerEntry,
		}) as AgentTool,
		finishTool as AgentTool,
		...(options.extraTools ?? []),
	];

	let finished = false;
	let providerAborted = false;
	const turnLimit = spec.turnCap ?? Infinity;
	const thinking = new ThinkingLoop();
	let thinkingLoop = false;
	let turnCapReached = false;
	let stoppedReason: string | undefined;
	let finishRejections = 0;
	let nudges = 0;
	const pendingJobs = () =>
		jobs
			.list()
			.filter((job) => job.status === "running")
			.map((job) => job.id);
	const pendingMessage = (ids: string[]) =>
		`[harness] Still running: ${ids.join(", ")}. Use task to wait for results or stop these jobs before finishing.`;
	let toolsThisTurn = 0;
	let edits = 0;
	let effortRejections = 0;
	const maxRejections = options.maxFinishRejections ?? (options.relentless ? 8 : 3);
	const maxNudges = options.relentless ? 6 : 3;
	const checkFeedback = openTask
		? createCheckFeedback((feedback) => options.onEvent?.({ type: "check_feedback", feedback }))
		: undefined;

	const delivered = async (signal?: AbortSignal): Promise<{ action: "end" | "continue" }> => {
		const loop = options.autoImprove;
		if (
			loop &&
			report?.summary.trim() &&
			!report.blocked &&
			!isRefusal(report.summary) &&
			stats.turns < turnLimit &&
			!agent.hasQueuedMessages() &&
			!options.controller?.cancelled &&
			(await loop.advance(ai, agent, report.summary, signal))
		) {
			finished = false;
			report = undefined;
			reportSource = undefined;
			toolsThisTurn = 0;
			nudges = 0;
			return { action: "continue" };
		}
		return { action: "end" };
	};

	const agent = new Agent({
		initialState: {
			systemPrompt: workerSystemPrompt({
				openTask,
				mission,
				gate,
				workspace: options.workspace,
				notes: options.systemNotes,
				relentless: options.relentless,
			}),
			model: resolved.model,
			thinkingLevel: resolved.effort as ThinkingLevel,
			tools,
		},
		streamFn: withIdleLimit(ai.models.streamSimple.bind(ai.models)),
		transformContext: (messages) => chatContext.prepare(messages, options.compactWithModel ? ai : undefined),
		finishTurn: async (turn, signal) => {
			if (finished) return delivered(signal);
			const usedTools = toolsThisTurn > 0;
			toolsThisTurn = 0;
			const decision = thinking.observe(turn.message);
			if (decision !== "normal" && !usedTools) {
				if (options.controller?.cancelled) return { action: "end" };
				if (decision === "stop") {
					thinkingLoop = true;
					stoppedReason = THINKING_STOP;
					stats.blockers++;
					options.onEvent?.({ type: "advisor", tag: "blocker", text: THINKING_STOP });
					return { action: "end" };
				}
				stoppedReason = options.shouldStop?.({ ...stats, turnsSinceNewFact: stats.turns - lastFactTurn });
				if (stats.turns >= turnLimit) turnCapReached = true;
				if (turnCapReached || stoppedReason) return { action: "end" };
				if (!agent.hasQueuedMessages())
					agent.steer({ role: "user", content: THINKING_RETRY, timestamp: Date.now() });
				return { action: "continue" };
			}
			if (openTask && !usedTools) {
				const { stopReason, content, errorMessage } = turn.message;
				if (options.controller?.cancelled || stopReason === "error") return { action: "end" as const };
				if (stopReason !== "stop" || errorMessage) {
					providerAborted = stopReason === "aborted";
					stoppedReason = errorMessage || `provider stopped before completing the response (${stopReason})`;
					return { action: "end" as const };
				}
				stoppedReason = options.shouldStop?.({ ...stats, turnsSinceNewFact: stats.turns - lastFactTurn });
				if (stoppedReason) {
					options.onEvent?.({ type: "stopped", reason: stoppedReason });
					return { action: "end" as const };
				}
				const text = content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("");
				const queued = agent.hasQueuedMessages();
				const enough = stats.turns >= (options.minEffortTurns ?? 0);
				const pending = pendingJobs();
				if (!queued && pending.length) {
					if (stats.turns >= turnLimit || nudges++ >= maxNudges) {
						stoppedReason = pendingMessage(pending);
						return { action: "end" as const };
					}
					agent.steer({ role: "user", content: pendingMessage(pending), timestamp: Date.now() });
					return { action: "continue" as const };
				}
				if (!queued && text.trim() && enough) {
					report = { summary: text, checks: [], unverified: [] };
					reportSource = "text";
					finished = true;
					return delivered(signal);
				}
				// Give an empty turn a single opportunity to recover. Never ask for
				// JSON or an artificial finish call in an open task.
				if (stats.turns >= turnLimit) turnCapReached = true;
				else if (queued) return { action: "continue" as const };
				else if (nudges++ === 0) {
					agent.steer({
						role: "user",
						content: "Continue the requested work and provide your answer with any limitations.",
						timestamp: Date.now(),
					});
					return { action: "continue" as const };
				} else stoppedReason = "no usable response from the worker";
				return { action: "end" as const };
			}
			// A model that stops talking has not finished: nudge it back to work a few times.
			if (!usedTools && turn.message.stopReason !== "error" && turn.message.stopReason !== "aborted") {
				if (nudges < maxNudges && stats.turns < turnLimit && !options.controller?.cancelled) {
					nudges += 1;
					agent.steer({
						role: "user",
						content:
							"[harness] You ended your turn without calling a tool. You are not done until you call `finish`. If work remains, continue now. If the gate already passes, run `checks` and then call `finish`. If you are genuinely blocked, explain the blocker precisely and call `finish` with it listed under `unverified`.",
						timestamp: Date.now(),
					});
					return { action: "continue" as const };
				}
				return { action: "end" as const };
			}
			const every = options.adviseEvery ?? 3;
			if (options.advise && stats.turns > 0 && stats.turns % every === 0) {
				const verdict = await options.advise(turn.context.messages, stats.turns);
				if (verdict) {
					if (verdict.tag === "blocker") stats.blockers += 1;
					options.onEvent?.({ type: "advisor", tag: verdict.tag, text: verdict.text });
					agent.steer({
						role: "user",
						content: `[advisor ${verdict.tag}] ${verdict.text}`,
						timestamp: Date.now(),
					});
				}
			}
			if (stats.turns >= turnLimit) {
				turnCapReached = true;
				return { action: "end" as const };
			}
			stats.turnsSinceNewFact = stats.turns - lastFactTurn;
			const stuckDecision = stuck.evaluate(stats.turnsSinceNewFact, stats.turns);
			if (stuckDecision.action === "steer") {
				options.onEvent?.({
					type: "advisor",
					tag: "concern",
					text: `self-healing (${stuckDecision.signal.kind}): ${stuckDecision.signal.detail}`,
				});
				agent.steer({
					role: "user",
					content: stuckDecision.signal.steer,
					timestamp: Date.now(),
				});
				return { action: "continue" as const };
			}
			if (stuckDecision.action === "stop") {
				stoppedReason = `stuck (${stuckDecision.signal.kind}): ${stuckDecision.signal.detail}`;
				options.onEvent?.({ type: "stopped", reason: stoppedReason });
				return { action: "end" as const };
			}
			const reason = options.shouldStop?.({ ...stats });
			if (reason) {
				stoppedReason = reason;
				options.onEvent?.({ type: "stopped", reason });
				return { action: "end" as const };
			}
			return { action: "continue" as const };
		},
		afterToolCall: async (context, signal) => {
			if (context.toolCall.name !== "finish") return checkFeedback?.(context, signal);
			// A background writer could still be changing the tree that the verifier sees.
			const pending = pendingJobs();
			if (pending.length) {
				report = undefined;
				return { content: [{ type: "text", text: pendingMessage(pending) }], isError: true, terminate: false };
			}
			if (
				!options.verifyFinish &&
				effortRejections < 4 &&
				stats.turns < (options.minEffortTurns ?? 0) &&
				!options.controller?.cancelled
			) {
				effortRejections += 1;
				report = undefined;
				return {
					content: [{ type: "text", text: persistenceMessage(stats.turns, options.minEffortTurns ?? 0, edits) }],
					isError: true,
					terminate: false,
				};
			}
			if (options.verifyFinish && finishRejections < maxRejections && stats.turns < turnLimit) {
				let failing: string | undefined;
				try {
					failing = await options.verifyFinish(signal);
				} catch (caught) {
					failing = `the gate could not run: ${(caught as Error).message}`;
				}
				if (failing) {
					finishRejections += 1;
					report = undefined;
					return {
						content: [
							{
								type: "text",
								text: `[harness] finish rejected (${finishRejections}/${maxRejections}): the visible gate does not pass yet.\n${failing}\nKeep working on the failures above. Do not weaken checks. Call finish again once \`checks\` passes.`,
							},
						],
						isError: true,
						terminate: false,
					};
				}
			}
			finished = true;
			if (openTask && report) reportSource = "finish";
			return undefined;
		},
	});
	const chatContext = new ChatContext(() => agent.state.messages, options.contextBudgetTokens);
	bindLiveAgent(agent, live, toolContext, options.liveProject);
	options.controller?.attach(agent, chatContext, jobs);

	let visibleResponse = false;
	const stream = workerEventStream((event) => {
		if (event.type === "text" && event.text.trim()) visibleResponse = true;
		options.onEvent?.(event);
	});
	const unsubscribe = agent.subscribe((event: AgentEvent) => {
		if (event.type === "turn_start") {
			visibleResponse = false;
			stats.turns += 1;
			options.onEvent?.({ type: "turn", turn: stats.turns });
		}
		if (event.type === "tool_execution_start") {
			toolsThisTurn += 1;
			stats.toolCalls += 1;
			argsByCallId.set(event.toolCallId, event.args);
			const signature = `${event.toolName}:${JSON.stringify(event.args)}`;
			const seen = signatures.get(signature) ?? 0;
			if (seen > 0) repeated += 1;
			signatures.set(signature, seen + 1);
			stats.repeatedActionRatio =
				stats.toolCalls >= 8 ? stuck.recentRepeatRatio() : stats.toolCalls === 0 ? 0 : repeated / stats.toolCalls;
		} else if (event.type === "tool_execution_end") {
			const callArgs = argsByCallId.get(event.toolCallId);
			argsByCallId.delete(event.toolCallId);
			stuck.record({
				tool: event.toolName,
				args: callArgs,
				ok: !event.isError,
				output: resultHead(event.result),
			});
			stats.repeatedActionRatio = stats.toolCalls >= 8 ? stuck.recentRepeatRatio() : stats.repeatedActionRatio;
			if (event.isError) stats.failedToolCalls += 1;
			// Progress is anything that changes or measures the tree, not only ledger facts.
			else if (
				["code", "edit", "write", "str_replace", "apply_patch", "checks"].includes(event.toolName) &&
				!(event.toolName === "code" && (callArgs as { dryRun?: boolean } | undefined)?.dryRun)
			) {
				lastFactTurn = stats.turns;
				if (event.toolName !== "checks") edits += 1;
			}
		}
		// Recovery below decides which provider errors are terminal.
		if (event.type === "message_end") {
			if (event.message.role === "assistant") ai.cost.add(spec.role, event.message.usage);
		} else stream(event);
	});

	const brief = [spec.brief, options.briefExtra].filter((part): part is string => Boolean(part)).join("\n\n");
	let error: string | undefined;
	try {
		await agent.prompt(brief);
		// Recover from provider failures: compact on context overflow, retry transient ones, switch model on fatal ones.
		const tried = new Set([modelKey(agent.state.model)]);
		let transient = 0;
		let overflowCompactions = 0;
		for (let recovery = 0; recovery < 8; recovery++) {
			const failure = lastProviderError(agent.state.messages);
			if (!failure || finished || options.controller?.cancelled || stats.turns >= turnLimit) break;
			const retrying = () =>
				options.onEvent?.({
					type: "activity",
					activity: "retrying",
					...(visibleResponse ? { partialResponse: true } : {}),
				});
			let promptMessage =
				"[harness] The previous request failed at the provider. Continue the task from where you left off.";
			if (isContextOverflowError(failure) && overflowCompactions < 2) {
				retrying();
				overflowCompactions += 1;
				const withoutError = agent.state.messages.slice(0, -1);
				const compactTarget = Math.max(8_000, Math.floor((options.contextBudgetTokens ?? 60_000) * 0.5));
				chatContext.restore();
				agent.state.messages = await compactHistory(withoutError, {
					maxTokens: compactTarget,
					force: true,
					keepRecentMessages: 4,
					ai: options.compactWithModel ? ai : undefined,
				});
				promptMessage =
					"[harness] Your transcript exceeded the model context limit and was compacted into the checkpoint above. Continue the task from the current workspace state.";
			} else if (isTransientError(failure) && transient < 3) {
				retrying();
				transient += 1;
				await sleep(Math.min(30_000, 2000 * 2 ** transient), options.controller?.signal);
			} else {
				const currentProvider = agent.state.model.provider;
				const currentRef = modelKey(agent.state.model);
				const candidates = ai.fallbackModels(spec.role).filter((candidate) => !tried.has(modelKey(candidate)));
				const sameProvider = isBillingOrQuotaError(failure)
					? undefined
					: candidates.find((candidate) => candidate.provider === currentProvider);
				const next = sameProvider ?? candidates[0];
				if (!next) {
					error = failure;
					break;
				}
				if ((options.pinnedModel || ai.config.roles.roles[spec.role]?.pinned) && !options.relentless) {
					const nextRef = modelKey(next);
					if (!options.ask) {
						error = failure;
						break;
					}
					const decision = await options.ask(`${currentRef} failed. Switch to ${nextRef}?`, [
						`Stop (stay on ${currentRef})`,
						`Switch to ${nextRef}`,
					]);
					if (decision !== `Switch to ${nextRef}`) {
						error = failure;
						break;
					}
				}
				retrying();
				tried.add(modelKey(next));
				agent.state.model = next;
				transient = 0;
				const nextRef = modelKey(next);
				options.onModelSwitch?.(nextRef);
			}
			if (options.controller?.cancelled) break;
			await agent.prompt(promptMessage);
		}
		const remaining = lastProviderError(agent.state.messages);
		if (remaining && !finished) error ??= remaining;
	} catch (caught) {
		error = (caught as Error).message;
	} finally {
		unsubscribe();
		options.controller?.detach(agent);
		await closeTools(toolContext);
	}
	const aborted = providerAborted || (options.controller?.cancelled ?? false);
	if (error && !aborted) options.onEvent?.({ type: "error", message: error });
	if (openTask && report && (!report.summary.trim() || isRefusal(report.summary))) {
		report.blocked = true;
		stoppedReason = report.summary.trim() ? "worker declined the request" : "empty worker report";
	}
	if (aborted || error || stoppedReason || turnCapReached || report?.blocked) reportSource = undefined;
	stats.turnsSinceNewFact = stats.turns - lastFactTurn;

	const finalReport: FinishReport = report ?? {
		summary: aborted
			? "interrupted by the human"
			: stoppedReason
				? `stopped early: ${stoppedReason}`
				: turnCapReached
					? `turn cap (${turnLimit}) reached without finishing`
					: error
						? `worker crashed: ${error}`
						: "worker stopped without a finish report",
		checks: [],
		unverified: ["the worker did not report what it verified"],
	};
	options.onEvent?.({ type: "finished", report: finalReport });
	return {
		turns: stats.turns,
		report: finalReport,
		...(reportSource ? { reportSource } : {}),
		turnCapReached,
		thinkingLoop,
		stoppedReason,
		stats,
		error,
		aborted,
	};
}
