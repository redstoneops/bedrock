// @bedrock/core: quick mode. A plain, persistent agent loop with Bedrock's tools.
//
// No gate, no rounds: one conversation the human keeps typing into. It still
// uses hashline edits, the sandbox, evidence-friendly tools and the same event
// stream as missions, so the TUI renders both the same way.

import type { Ai } from "@bedrock/ai";
import type { ArtifactStore } from "@bedrock/context";
import { type BedrockEvent, createId, type Id } from "@bedrock/protocol";
import type { Sandbox } from "@bedrock/sandbox";
import {
	BackgroundTasks,
	closeTools,
	createTools,
	type EditTool,
	LiveSession,
	type ToolContext,
	type WebToolsOptions,
} from "@bedrock/tools";
import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AutoImprove } from "./auto-improve.ts";
import { ChatContext } from "./chat-context.ts";
import { createCheckFeedback } from "./feedback.ts";
import { bindLiveAgent, LIVE_GUIDANCE } from "./live-agent.ts";
import { forwardWorkerEvent } from "./mission.ts";
import { ASYNC_GUIDANCE, CODE_GUIDANCE } from "./prompts.ts";
import { PROJECT_CONTEXT_FILES, readContextFiles } from "./scout.ts";
import { withIdleLimit } from "./stream.ts";
import { createSubagentTool } from "./subagent.ts";
import { THINKING_RETRY, THINKING_STOP, ThinkingLoop } from "./thinking-loop.ts";
import { workerEventStream } from "./worker.ts";

export const QUICK_SYSTEM_PROMPT = [
	"You are Bedrock in quick mode: a careful coding and mathematical reasoning agent working directly in the user's workspace.",
	"Orient fast with `outline` before reading huge files. Make the smallest change that solves the request. Read before you edit: reads return tagged lines and edit patches must carry the tag; a stale tag is rejected, so re-read and retry.",
	CODE_GUIDANCE,
	ASYNC_GUIDANCE,
	LIVE_GUIDANCE,
	"Verify non-trivial arithmetic, combinatorics, recurrences, bigints, and edge cases with `compute` instead of mental math, and adversarially check boundary cases before claiming completion.",
	"After changing code, run the command that proves it (tests, build, or the reproduction) and report its exit code. Never claim a command passed unless you ran it.",
	"Need the user to perform a manual action or pick an option before you continue? Call `ask(question, options)` — execution waits cleanly for their selected choice or custom text reply and continues right after.",
	"Use a feature branch for commits. Never commit to main, master or the default branch.",
	"Check `.agents/skills/` and `.bedrock/skills/` when present for project workflows, and use `save_skill` if you discover a reusable non-obvious technique.",
	"Research when knowledge is the bottleneck: web_search (arxiv, github, stackoverflow, wikipedia, npm) and web_fetch when they are available. Environment problems are yours to solve; a network failure in the shell makes the harness ask the human for access.",
	"Keep answers short. When you are done, say what changed, what you ran, and anything you could not verify.",
].join("\n");

export interface QuickSessionOptions {
	ai: Ai;
	workspace: string;
	sandbox: Sandbox;
	artifacts: ArtifactStore;
	onEvent: (event: BedrockEvent) => void;
	sessionId?: Id<"session">;
	initialMessages?: ReadonlyArray<{ role: string }>;
	compactUntil?: number;
	live?: LiveSession;
	ask?: ToolContext["ask"];
	onPermission?: ToolContext["onPermission"];
	requestNetwork?: ToolContext["requestNetwork"];
	systemPrompt?: string;
	edits?: EditTool[];
	web?: WebToolsOptions;
}

function restoreMessage(input: { role: string }): AgentMessage {
	const message = input as AgentMessage;
	if (message.role !== "assistant" || message.usage) return message;
	// Compact archives omit usage. Zero asks pi-ai to estimate the restored context from its text.
	return {
		...message,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** Inspect or compact a saved chat before a provider is available. */
export function restoredChatContext(
	messages: NonNullable<QuickSessionOptions["initialMessages"]>,
	compactUntil?: number,
	budget?: number,
): ChatContext {
	const restored = messages.map(restoreMessage);
	return new ChatContext(() => restored, budget, compactUntil);
}

/** A multi-turn quick-mode conversation. */
export class QuickSession {
	autoImprove?: AutoImprove;
	readonly agent: Agent;
	readonly context: ChatContext;
	readonly jobs: BackgroundTasks;
	#tools: ToolContext;
	#closed = false;
	readonly live: LiveSession;
	readonly missionId: Id<"mission"> = createId("mission");
	readonly workerId: Id<"worker"> = createId("worker");
	sessionId: Id<"session">;
	#args = new Map<string, unknown>();
	#options: QuickSessionOptions;
	#thinking = new ThinkingLoop();
	#turnFailed = false;

	constructor(options: QuickSessionOptions) {
		this.#options = options;
		this.live = options.live ?? new LiveSession();
		this.sessionId = options.sessionId ?? createId("session");
		const resolved = options.ai.resolve("worker");
		this.jobs = new BackgroundTasks(options.artifacts, (job) => {
			if (this.#closed) return;
			const exit = job.exitCode === undefined ? "" : ` · exit ${job.exitCode}`;
			options.onEvent({
				type: "notice",
				level: job.status === "failed" ? "warning" : "info",
				missionId: this.missionId,
				text: `${job.id} · ${job.kind} ${job.status}${exit} · /jobs ${job.id}`,
				at: new Date().toISOString(),
			});
		});
		const context: ToolContext = {
			background: this.jobs,
			workspace: options.workspace,
			sandbox: options.sandbox,
			artifacts: options.artifacts,
			todos: [],
			ask: options.ask,
			onPermission: options.onPermission,
			requestNetwork: options.requestNetwork,
		};
		this.#tools = context;
		const tools = [
			...createTools(context, { edits: options.edits, web: options.web }),
			createSubagentTool({
				ai: options.ai,
				context,
				live: this.live,
				edits: options.edits,
				web: options.web,
			}) as AgentTool,
		];
		const contextFiles = readContextFiles(options.workspace, PROJECT_CONTEXT_FILES);
		this.agent = new Agent({
			initialState: {
				systemPrompt: [
					options.systemPrompt ?? QUICK_SYSTEM_PROMPT,
					contextFiles ? `## Repository instructions\n${contextFiles}` : "",
				]
					.filter(Boolean)
					.join("\n\n"),
				model: resolved.model,
				thinkingLevel: resolved.effort === "off" ? "off" : (resolved.effort as "low" | "medium" | "high"),
				tools,
				...(options.initialMessages?.length ? { messages: options.initialMessages.map(restoreMessage) } : {}),
			},
			streamFn: withIdleLimit(options.ai.models.streamSimple.bind(options.ai.models)),
			transformContext: (messages) => this.context.prepare(messages),
			finishTurn: async ({ message }, signal) => {
				const result = this.#thinking.observe(message);
				if (signal?.aborted) return;
				if (result === "normal") {
					if (
						this.autoImprove &&
						message.stopReason === "stop" &&
						!message.errorMessage &&
						!message.content.some((part) => part.type === "toolCall") &&
						!this.agent.hasQueuedMessages()
					) {
						const summary = message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n")
							.trim();
						if (summary && (await this.autoImprove.advance(options.ai, this.agent, summary, signal)))
							return { action: "continue" };
					}
					return;
				}
				if (result === "stop") {
					this.#turnFailed = true;
					forwardWorkerEvent(
						{ type: "advisor", tag: "blocker", text: THINKING_STOP },
						this.workerId,
						this.#args,
						options.onEvent,
						this.missionId,
					);
					return { action: "end" };
				}
				if (!this.agent.hasQueuedMessages())
					this.agent.steer({ role: "user", content: THINKING_RETRY, timestamp: Date.now() });
				return { action: "continue" };
			},
		});
		this.context = new ChatContext(
			() => this.agent.state.messages,
			Math.floor((resolved.model.contextWindow || 200000) * 0.6),
			options.compactUntil,
		);
		bindLiveAgent(this.agent, this.live, context);
		this.agent.sessionId = this.sessionId;
		const stream = workerEventStream((mapped) => {
			if (mapped.type === "tool_start") this.#args.set(mapped.toolCallId, mapped.args);
			forwardWorkerEvent(mapped, this.workerId, this.#args, options.onEvent, this.missionId);
			if (mapped.type === "tool_end") this.#args.delete(mapped.toolCallId);
		});
		this.agent.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant")
				options.ai.cost.add("worker", event.message.usage);
			stream(event);
		});
	}

	get busy(): boolean {
		return this.agent.state.isStreaming;
	}

	/** pi-agent-core resolves the prompt even when the provider returned a terminal error. */
	get lastTurnStatus(): "failed" | "cancelled" | "finished" {
		if (this.#turnFailed) return "failed";
		const last = this.agent.state.messages.at(-1);
		if (last?.role === "assistant") {
			if (last.stopReason === "error") return "failed";
			if (last.stopReason === "aborted") return "cancelled";
		}
		return "finished";
	}

	/** Sends a message: a new prompt when idle, steering when a turn is running. */
	async send(text: string): Promise<void> {
		if (this.#closed) throw new Error("Quick session closed");
		this.#thinking.reset();
		this.#turnFailed = false;
		if (this.busy) {
			this.agent.steer({ role: "user", content: text, timestamp: Date.now() });
			return;
		}
		// Steering belongs to the current run. A new prompt gets its own check history.
		this.agent.afterToolCall = createCheckFeedback((feedback) =>
			this.#options.onEvent({
				type: "check_feedback",
				missionId: this.missionId,
				workerId: this.workerId,
				feedback,
				at: new Date().toISOString(),
			}),
		);
		this.#options.onEvent({
			type: "notice",
			missionId: this.missionId,
			level: "info",
			text: `you: ${text}`,
			at: new Date().toISOString(),
		});
		await this.agent.prompt(text);
		// Assess only the terminal answer. A truncated tool call can be recovered
		// by pi in the same prompt, and thinking-only turns have their own policy.
		const last = this.agent.state.messages.at(-1);
		if (
			this.#turnFailed ||
			last?.role !== "assistant" ||
			last.stopReason === "error" ||
			last.stopReason === "aborted"
		)
			return;
		let problem: string | undefined;
		if (last.stopReason === "length")
			problem = "The response hit the token limit and is incomplete. Ask the model to continue.";
		else if (last.stopReason === "toolUse" && !last.content.some((part) => part.type === "toolCall"))
			problem = "The model requested a tool but sent no tool call. Try again.";
		else if (last.errorMessage) problem = "The provider interrupted the response. Try again.";
		else if (!last.content.some((part) => part.type === "toolCall" || (part.type === "text" && part.text.trim())))
			problem = "The model returned an empty response. Try again or choose another model.";
		if (problem) {
			this.#turnFailed = true;
			forwardWorkerEvent(
				{ type: "error", message: problem },
				this.workerId,
				this.#args,
				this.#options.onEvent,
				this.missionId,
			);
		}
	}

	abort(): void {
		this.agent.abort();
		this.jobs.cancelAll();
	}

	/** A chat can keep jobs and a page between prompts, but never beyond its lifetime. */
	async close(): Promise<void> {
		this.#closed = true;
		this.agent.abort();
		await closeTools(this.#tools);
	}

	/** Non-system messages from this session for lightweight persistence and forking. */
	exportMessages(): AgentMessage[] {
		return this.agent.state.messages.filter((message) => message.role !== "system");
	}

	/** Rebinds this conversation onto a forked session ID without losing context. */
	rebindSession(nextSessionId: Id<"session">): void {
		this.sessionId = nextSessionId;
		this.agent.sessionId = nextSessionId;
	}
}
