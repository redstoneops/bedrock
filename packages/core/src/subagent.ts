// A child gets its own agent history and its parent's workspace, sandbox and cost tracker.
// Its report is a claim. Only independent checks can establish a verified result.

import { setTimeout as delay } from "node:timers/promises";
import type { Ai } from "@bedrock/ai";
import { type BedrockEvent, createId, type Id } from "@bedrock/protocol";
import { createTools, type EditTool, failure, type ToolContext, text, type WebToolsOptions } from "@bedrock/tools";
import { Agent, type AgentTool, type AgentToolParams, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { MissionController } from "./controller.ts";
import { withIdleLimit } from "./stream.ts";
import { SubagentPool, type SubagentSlot } from "./subagent-pool.ts";
import { isTransientError, lastProviderError } from "./worker.ts";

const params = obj({
	task: str({
		description:
			"A self-contained side task with a clear deliverable, e.g. 'Find where config is parsed and list every option with file:line' or 'Read arXiv 1001.0186 and summarize the proof technique'.",
	}),
	context: opt(str({ description: "Facts the subagent needs; it does not see your conversation." })),
	maxTurns: opt(int({ description: "Turn cap for the subagent (default 30, max 60).", minimum: 3, maximum: 60 })),
});

const SUBAGENT_PROMPT = `You are a subagent of Bedrock, helping a worker with one side task.
Work in the shared workspace with your tools. Do exactly the task, verify what you claim with real commands or sources, and finish with a concise report: what you found or changed (with file paths), the commands you ran with their results, and anything you could not verify.
Never edit tests or checks to make them pass. Do not fabricate results. Your final message is your report.`;

export interface SubagentOptions {
	ai: Ai;
	context: ToolContext;
	edits?: EditTool[];
	web?: WebToolsOptions;
	/** Inherit the parent worker's selection when delegation has no interactive switch. */
	pinnedModel?: boolean;
	relentless?: boolean;
	/** Standalone tool limits. Missions and Quick sessions supply a shared pool. */
	maxConcurrent?: number;
	maxTotal?: number;
	pool?: SubagentPool;
	controller?: MissionController;
	signal?: () => AbortSignal | undefined;
	onEvent?: (text: string) => void;
	onChild?: (event: SubagentLifecycle) => void;
}

export type SubagentLifecycle = Omit<Extract<BedrockEvent, { type: "subagent" }>, "missionId" | "parentId" | "at">;

interface ChildOutcome {
	report: string;
	reason?: SubagentLifecycle["reason"];
}

interface ChildResult extends ChildOutcome {
	childId: Id<"session">;
	ordinal: number;
	turns: number;
	toolCalls: number;
}

interface Counters {
	turns: number;
	toolCalls: number;
}

type SideTask = AgentToolParams<typeof params>;

const cancelled: ChildOutcome = { reason: "cancelled", report: "cancelled" };

async function runChild(
	options: SubagentOptions,
	args: SideTask,
	slot: SubagentSlot,
	parent?: AbortSignal,
): Promise<ChildResult> {
	const { ordinal } = slot;
	const childId = createId("session");
	const child = new AbortController();
	const stop = parent ? AbortSignal.any([parent, child.signal]) : child.signal;
	const detach = options.controller?.attachSubagent(childId, child);
	const counters = { turns: 0, toolCalls: 0 };
	const emit = (status: SubagentLifecycle["status"], reason?: SubagentLifecycle["reason"]) => {
		options.onChild?.({
			type: "subagent",
			childId,
			ordinal,
			role: "worker",
			brief: args.task.slice(0, 100),
			status,
			reason,
			readOnly: false,
			...counters,
		});
	};
	let outcome: ChildOutcome = { reason: "internal", report: "could not finish the task" };
	try {
		emit("spawned");
		options.onEvent?.(`subagent ${ordinal} started: ${args.task.slice(0, 100)}`);
		outcome = stop.aborted ? cancelled : await askChild(options, args, ordinal, childId, counters, stop);
	} catch (error) {
		outcome = stop.aborted ? cancelled : { reason: "internal", report: `crashed: ${(error as Error).message}` };
	} finally {
		detach?.();
		slot.release();
		emit(outcome.reason ? "failed" : "settled", outcome.reason);
		options.onEvent?.(`subagent ${ordinal} finished after ${counters.turns} turns`);
	}
	return { childId, ordinal, ...counters, ...outcome };
}

async function askChild(
	options: SubagentOptions,
	args: SideTask,
	ordinal: number,
	childId: Id<"session">,
	counters: Counters,
	stop: AbortSignal,
): Promise<ChildOutcome> {
	const turnCap = Math.min(60, args.maxTurns ?? 30);
	const resolved = options.ai.resolve("worker");
	const agent = new Agent({
		initialState: {
			systemPrompt: SUBAGENT_PROMPT,
			model: resolved.model,
			thinkingLevel: resolved.effort as ThinkingLevel,
			tools: createTools(options.context, { edits: options.edits, web: options.web }),
		},
		streamFn: withIdleLimit(options.ai.models.streamSimple.bind(options.ai.models)),
		finishTurn: async () => (counters.turns >= turnCap ? { action: "end" as const } : undefined),
	});
	agent.sessionId = childId;
	const unsubscribe = agent.subscribe((event) => {
		if (event.type === "turn_start") counters.turns += 1;
		if (event.type === "message_end" && event.message.role === "assistant")
			options.ai.cost.add("worker", event.message.usage);
		if (event.type === "tool_execution_start") {
			counters.toolCalls += 1;
			options.onEvent?.(`subagent ${ordinal}: ${event.toolName}`);
		}
	});
	const abort = () => agent.abort();
	stop.addEventListener("abort", abort, { once: true });
	try {
		await agent.prompt(`# Side task\n${args.task}${args.context ? `\n\n## Context\n${args.context}` : ""}`);
		const tried = new Set([`${agent.state.model.provider}/${agent.state.model.id}`]);
		for (let retry = 0; retry < 3; retry++) {
			const err = lastProviderError(agent.state.messages);
			if (!err || counters.turns >= turnCap || stop.aborted) break;
			if (isTransientError(err)) {
				await delay(1000 * (retry + 1), undefined, { signal: stop });
			} else {
				const pinned = options.pinnedModel || options.ai.config.roles.roles.worker?.pinned;
				if (pinned && !(options.relentless ?? options.ai.config.loop.relentless)) break;
				const fallback = options.ai.fallbackModels("worker").find((m) => !tried.has(`${m.provider}/${m.id}`));
				if (!fallback) break;
				tried.add(`${fallback.provider}/${fallback.id}`);
				agent.state.model = fallback;
			}
			if (stop.aborted) return cancelled;
			await agent.prompt("[harness] Previous request failed at the provider; continue the side task.");
		}
		const last = [...agent.state.messages]
			.reverse()
			.find((message): message is AssistantMessage => message.role === "assistant");
		const report = (last?.content ?? [])
			.filter((part): part is Extract<AssistantMessage["content"][number], { type: "text" }> => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();

		if (stop.aborted || last?.stopReason === "aborted") return cancelled;
		if (last?.stopReason === "error")
			return { reason: "provider", report: `failed at the provider: ${last.errorMessage ?? "error"}` };
		if (last?.stopReason === "length") return { reason: "truncated", report: "response truncated by provider" };
		if (last?.content.some((part) => part.type === "toolCall"))
			return { reason: "turn_limit", report: `hit its ${turnCap}-turn cap before a final report` };
		if (!report) return { reason: "empty", report: "returned an empty report" };
		return { report };
	} finally {
		unsubscribe();
		stop.removeEventListener("abort", abort);
	}
}

/** Subagents never receive another subagent tool. */
export function createSubagentTool(options: SubagentOptions): AgentTool<typeof params, JsonValue | undefined> {
	const pool =
		options.pool ?? new SubagentPool({ maxConcurrent: options.maxConcurrent ?? 2, maxTotal: options.maxTotal });
	const { maxTotal, maxConcurrent } = pool;
	return {
		name: "subagent",
		label: "Subagent",
		description: `Delegate a bounded side task to a fresh agent in the same workspace. Limits: ${maxConcurrent} at once, ${maxTotal} total across workers. Pass the context it needs. Its report is unverified until you check it.`,
		parameters: params,
		execute: async (_toolCallId, args, signal) => {
			const signals = [options.controller?.signal, options.signal?.(), signal].filter((s): s is AbortSignal =>
				Boolean(s),
			);
			const stop = AbortSignal.any(signals);
			if (stop.aborted) return failure("subagent cancelled before launch");
			if (!args.task?.trim()) return failure("provide a nonempty subagent task");
			const slot = pool.acquire();
			if (slot === "busy")
				return failure(`${maxConcurrent} subagents are already running; wait for one to finish or do it yourself`);
			if (slot === "limit")
				return failure(`the subagent limit for this run (${maxTotal}) is used up; do it yourself`);
			const { ordinal, childId, turns, toolCalls, report, reason } = await runChild(options, args, slot, stop);
			const details = { subagent: ordinal, childId, turns, toolCalls };
			if (reason) return failure(`subagent ${ordinal} ${report}`, { ...details, reason });
			return text(
				`Subagent ${ordinal} report (${turns} turns; unverified until you check it):\n\n${report.slice(0, 12_000)}`,
				details,
			);
		},
	};
}
