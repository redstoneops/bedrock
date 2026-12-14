// @bedrock/core: subagents. A worker can delegate a bounded side task to a fresh agent.
//
// Delegation is for parallel investigation (read a large codebase area, research a
// paper, try a risky experiment) while the worker keeps its own context small. It is
// capped: at most `maxConcurrent` subagents run at once per worker, subagents cannot
// spawn subagents, and each has a turn cap. The subagent's report is a claim like any
// other; only the gate decides.

import { setTimeout as delay } from "node:timers/promises";
import type { Ai } from "@bedrock/ai";
import {
	closeTools,
	createTools,
	type EditTool,
	failure,
	LiveSession,
	type ToolContext,
	toDetails,
	type WebToolsOptions,
} from "@bedrock/tools";
import {
	Agent,
	type AgentTool,
	type AgentToolParams,
	type AgentToolResult,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { AssistantMessage, JsonValue } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { bindLiveAgent, LIVE_GUIDANCE } from "./live-agent.ts";
import { withIdleLimit } from "./stream.ts";
import { isTransientError, lastProviderError } from "./worker.ts";

const params = obj({
	task: str({
		description:
			"A self-contained side task with a clear deliverable, e.g. 'Find where config is parsed and list every option with file:line' or 'Read arXiv 1001.0186 and summarize the proof technique'.",
	}),
	background: opt(
		bool({
			description:
				"Return a task ID immediately. Use task wait for the final report. Background agents cannot prompt the human for permission or answers.",
		}),
	),
	context: opt(str({ description: "Facts the subagent needs; it does not see your conversation." })),
	maxTurns: opt(int({ description: "Turn cap for the subagent (default 30, max 60).", minimum: 3, maximum: 60 })),
});

const SUBAGENT_PROMPT = `You are a subagent of Bedrock, helping a worker with one side task.
Work in the shared workspace with your tools. Do exactly the task, verify what you claim with real commands or sources, and finish with a concise report: what you found or changed (with file paths), the commands you ran with their results, and anything you could not verify.
Never edit tests or checks to make them pass. Do not fabricate results. Your final message is your report.`;

export interface SubagentOptions {
	ai: Ai;
	context: ToolContext;
	live?: LiveSession;
	liveProject?: ToolContext;
	edits?: EditTool[];
	web?: WebToolsOptions;
	/** Inherit the parent worker's selection when delegation has no interactive switch. */
	pinnedModel?: boolean;
	relentless?: boolean;
	/** Subagents running at once for this worker (default 2). */
	maxConcurrent?: number;
	/** Total subagents for this worker's whole run (default 8). */
	maxTotal?: number;
	signal?: () => AbortSignal | undefined;
	onEvent?: (text: string) => void;
}

/** The `subagent` tool. Subagents get the normal tool set but no `subagent` tool of their own. */
export function createSubagentTool(options: SubagentOptions): AgentTool<typeof params, JsonValue | undefined> {
	const maxConcurrent = options.maxConcurrent ?? 2;
	const maxTotal = options.maxTotal ?? 16;
	let active = 0;
	let spawned = 0;
	return {
		name: "subagent",
		label: "Subagent",
		description: `Delegate a bounded side task to a fresh agent that works in the same workspace and returns a report. Use it to parallelize investigation or experiments; call it up to ${maxConcurrent} times in one turn to run them concurrently. Limits: ${maxConcurrent} at once, ${maxTotal} per run. It does not see your conversation, so pass the context it needs. Its report is unverified until you check it.`,
		parameters: params,
		execute: async (
			_toolCallId,
			args: AgentToolParams<typeof params>,
			signal,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const parent = options.signal?.();
			const requested = parent && signal ? AbortSignal.any([parent, signal]) : (parent ?? signal);
			if (requested?.aborted) return failure("subagent cancelled before launch");
			if (active >= maxConcurrent)
				return failure(`${maxConcurrent} subagents are already running; wait for one to finish or do it yourself`);
			if (spawned >= maxTotal)
				return failure(`the subagent limit for this run (${maxTotal}) is used up; do it yourself`);
			const run = async (
				stop?: AbortSignal,
				output?: (chunk: string) => void,
			): Promise<AgentToolResult<JsonValue | undefined>> => {
				const turnCap = Math.min(60, args.maxTurns ?? 30);
				// Each delegation owns its browser. A detached agent cannot control other jobs
				// or leave a permission dialog open after the parent stops it.
				const context: ToolContext = {
					...options.context,
					background: undefined,
					browser: undefined,
					...(args.background ? { ask: undefined, onPermission: undefined, requestNetwork: undefined } : {}),
				};
				let turns = 0;
				const resolved = options.ai.resolve("worker");
				const agent = new Agent({
					initialState: {
						systemPrompt: [SUBAGENT_PROMPT, LIVE_GUIDANCE].join("\n"),
						model: resolved.model,
						thinkingLevel: resolved.effort as ThinkingLevel,
						tools: createTools(context, { exclude: ["task"], edits: options.edits, web: options.web }),
					},
					streamFn: withIdleLimit(options.ai.models.streamSimple.bind(options.ai.models)),
					finishTurn: async () => (turns >= turnCap ? { action: "end" as const } : undefined),
				});
				bindLiveAgent(agent, options.live ?? new LiveSession(), context, options.liveProject);
				active += 1;
				const id = ++spawned;
				const cancelled = () => failure(`subagent ${id} cancelled`);
				const unsubscribe = agent.subscribe((event) => {
					if (event.type === "turn_start") turns += 1;
					if (event.type === "message_end" && event.message.role === "assistant")
						options.ai.cost.add("worker", (event.message as AssistantMessage).usage);
					if (event.type === "tool_execution_start") {
						output?.(`${event.toolName}\n`);
						options.onEvent?.(`subagent ${id}: ${event.toolName}`);
					}
				});
				const abort = () => agent.abort();
				stop?.addEventListener("abort", abort, { once: true });
				try {
					options.onEvent?.(`subagent ${id} started: ${args.task.slice(0, 100)}`);
					if (stop?.aborted) return cancelled();
					await agent.prompt(`# Side task\n${args.task}${args.context ? `\n\n## Context\n${args.context}` : ""}`);
					const tried = new Set([`${agent.state.model.provider}/${agent.state.model.id}`]);
					for (let retry = 0; retry < 3; retry++) {
						const err = lastProviderError(agent.state.messages);
						if (!err || turns >= turnCap || stop?.aborted) break;
						if (isTransientError(err)) {
							await delay(1000 * (retry + 1), undefined, { signal: stop });
						} else {
							const pinned = options.pinnedModel || options.ai.config.roles.roles.worker?.pinned;
							if (pinned && !(options.relentless ?? options.ai.config.loop.relentless)) break;
							const fallback = options.ai
								.fallbackModels("worker")
								.find((m) => !tried.has(`${m.provider}/${m.id}`));
							if (!fallback) break;
							tried.add(`${fallback.provider}/${fallback.id}`);
							agent.state.model = fallback;
						}
						if (stop?.aborted) return cancelled();
						await agent.prompt("[harness] Previous request failed at the provider; continue the side task.");
					}
					const last = [...agent.state.messages]
						.reverse()
						.find((message): message is AssistantMessage => message.role === "assistant");
					const report = (last?.content ?? [])
						.filter(
							(part): part is Extract<AssistantMessage["content"][number], { type: "text" }> =>
								part.type === "text",
						)
						.map((part) => part.text)
						.join("\n")
						.trim();
					const capped =
						turns >= turnCap
							? `\n\n[harness] the subagent hit its ${turnCap}-turn cap; the report may be partial.`
							: "";
					if (stop?.aborted || last?.stopReason === "aborted") return cancelled();
					if (last?.stopReason === "error")
						return failure(`subagent ${id} failed at the provider: ${last.errorMessage ?? "error"}`);
					return {
						content: [
							{
								type: "text",
								text: `Subagent ${id} report (${turns} turns; unverified until you check it):\n\n${report.slice(0, 12_000) || "(empty report)"}${capped}`,
							},
						],
						details: toDetails({ subagent: id, turns }),
					};
				} catch (error) {
					if (stop?.aborted) return cancelled();
					return failure(`subagent ${id} crashed: ${(error as Error).message}`);
				} finally {
					unsubscribe();
					stop?.removeEventListener("abort", abort);
					await closeTools(context);
					active -= 1;
					options.onEvent?.(`subagent ${id} finished after ${turns} turns`);
				}
			};
			if (!args.background) return run(requested);
			const jobs = options.context.background;
			if (!jobs) return failure("background tasks are unavailable in this session");
			return jobs.start("subagent", args.task, run, requested);
		},
	};
}
