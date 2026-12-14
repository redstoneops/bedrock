// @bedrock/core: keeping long worker contexts usable without losing the record.
//
// Two-tier context hygiene (adapted from Codex auto-compaction and Anthropic
// intentional compaction):
//   Tier 1 — Observation masking: past the soft token budget, old tool outputs
//            are replaced with compact stubs while keeping reasoning & recent turns.
//   Tier 2 — Structured history compaction: past the hard budget (or on reactive
//            context-length overflow), older turns collapse into an artifact-preserving
//            checkpoint (modified files, commands, error signatures, optional summary)
//            while preserving the initial brief and intact recent tool-call pairs.

import type { Ai } from "@bedrock/ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface MaskOptions {
	/** Approximate token budget for the whole transcript. */
	maxTokens: number;
	/** Tool results from this many most recent tool-result messages are never masked. */
	keepRecent?: number;
}

export interface CompactOptions {
	/** Soft token budget triggering Tier-1 observation masking. */
	maxTokens: number;
	/** Hard token budget triggering Tier-2 structured history compaction (default 1.25x maxTokens). */
	hardMaxTokens?: number;
	/** Recent tool results exempt from Tier-1 masking (default 6). */
	keepRecentTools?: number;
	/** Minimum recent messages kept verbatim after Tier-2 compaction (default 8). */
	keepRecentMessages?: number;
	/** Force Tier-2 compaction even below hardMaxTokens (used on reactive overflow recovery). */
	force?: boolean;
	/** Optional AI client to enrich the deterministic checkpoint via the `smol` role. */
	ai?: Ai;
}

export interface CompactedFacts {
	filesTouched: string[];
	filesRead: string[];
	commands: string[];
	errors: string[];
	notes: string[];
	requests: string[];
}

const EDIT_TOOLS = new Set(["code", "edit", "write", "str_replace", "apply_patch"]);

/** True when a provider error indicates the prompt exceeded the model's context window. */
export function isContextOverflowError(message: string): boolean {
	return /context.?length|maximum context|too long|token limit|exceeds.*context|request too large|input is too long|prompt.*too (long|large)|max_tokens/i.test(
		message,
	);
}

/** Cheap token estimate: four characters per token, close enough to budget with. */
export function estimateTokens(messages: readonly AgentMessage[]): number {
	let chars = 0;
	for (const message of messages) chars += JSON.stringify(message).length;
	return Math.ceil(chars / 4);
}

function messageText(message: AgentMessage): string {
	if (!("role" in message)) return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && "text" in part)
		.map((part) => part.text)
		.join("\n");
}

/**
 * Tier 1: masks the oldest tool results until the estimate fits the budget.
 * Returns the original array when nothing needs masking, so callers can detect a no-op.
 */
export function maskOldObservations(messages: AgentMessage[], options: MaskOptions): AgentMessage[] {
	let remaining = estimateTokens(messages);
	if (remaining <= options.maxTokens) return messages;
	const keepRecent = options.keepRecent ?? 6;
	const resultIndexes: number[] = [];
	messages.forEach((message, index) => {
		if ("role" in message && message.role === "toolResult") resultIndexes.push(index);
	});
	const maskable = resultIndexes.slice(0, Math.max(0, resultIndexes.length - keepRecent));
	const next = [...messages];
	for (const index of maskable) {
		const message = next[index];
		if (!("role" in message) || message.role !== "toolResult") continue;
		const text = messageText(message);
		if (text.length < 400) continue;
		const lines = text.split("\n");
		const firstLine = lines[0]?.slice(0, 160) ?? "";
		const lastLine =
			message.isError || message.toolName === "checks"
				? [...lines]
						.reverse()
						.find((line) => line.trim().length > 0)
						?.slice(0, 160)
				: undefined;
		const tailNote = lastLine && lastLine !== firstLine ? ` Last line: ${lastLine}.` : "";
		next[index] = {
			...message,
			content: [
				{
					type: "text",
					text: `[output elided to save context: ${text.length} chars. First line: ${firstLine}.${tailNote} Re-run the command or re-read the file if you need it again.]`,
				},
			],
		};
		remaining -= estimateTokens([message]) - estimateTokens([next[index]]);
		if (remaining <= options.maxTokens) break;
	}
	return next;
}

/**
 * Deterministically extracts files touched, files inspected, commands run and
 * error lines from older messages so compaction never causes artifact amnesia.
 */
export function extractCompactionFacts(messages: readonly AgentMessage[]): CompactedFacts {
	const filesTouched = new Set<string>();
	const filesRead = new Set<string>();
	const commands: string[] = [];
	const errors = new Set<string>();
	const notes: string[] = [];
	const requests: string[] = [];
	const callById = new Map<string, { name: string; args: Record<string, unknown> }>();

	for (const message of messages) {
		if (!("role" in message)) continue;
		if (message.role === "user") {
			const text = messageText(message).trim();
			if (text) requests.push(text.length <= 480 ? text : `${text.slice(0, 320)} … ${text.slice(-150)}`);
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) {
					notes.push(block.text.trim().replace(/\s+/g, " ").slice(0, 220));
				} else if (block.type === "toolCall") {
					const args = (block.arguments ?? {}) as Record<string, unknown>;
					callById.set(block.id, { name: block.name, args });
					const path =
						typeof args.path === "string" ? args.path : typeof args.file === "string" ? args.file : undefined;
					if (EDIT_TOOLS.has(block.name) && path && args.dryRun !== true) filesTouched.add(path);
					else if (block.name === "read" && path) filesRead.add(path);
					else if (block.name === "apply_patch" && typeof args.patch === "string") {
						for (const match of args.patch.matchAll(
							/^(?:\*\*\* (?:Update|Add|Delete) File:|\+\+\+ b\/)\s*(\S+)/gm,
						)) {
							if (match[1]) filesTouched.add(match[1]);
						}
					}
				}
			}
		} else if (message.role === "toolResult") {
			const call = callById.get(message.toolCallId);
			const text = messageText(message);
			if (message.toolName === "bash" || message.toolName === "checks") {
				const cmd =
					message.toolName === "checks"
						? "checks"
						: typeof call?.args.command === "string"
							? call.args.command.slice(0, 120)
							: "bash";
				commands.push(`${message.isError ? "FAIL" : "OK"}: ${cmd}`);
			}
			if (message.isError && text.trim()) {
				const firstLine =
					text
						.split("\n")
						.map((line) => line.trim())
						.find((line) => line.length > 0)
						?.slice(0, 180) ?? "";
				if (firstLine) errors.add(`${message.toolName}: ${firstLine}`);
			}
		}
	}

	return {
		filesTouched: [...filesTouched].slice(-20),
		filesRead: [...filesRead].slice(-12),
		commands: commands.slice(-10),
		errors: [...errors].slice(-6),
		notes: notes.slice(-4),
		requests: requests.slice(-10),
	};
}

/** Finds a split index near `target` that never orphans a toolResult from its assistant toolCall. */
function safeTailStart(messages: readonly AgentMessage[], minIndex: number, target: number): number {
	let index = Math.max(minIndex, Math.min(target, messages.length));
	// Walk backward while pointing at a toolResult so the paired assistant message stays in the tail.
	while (index > minIndex && "role" in messages[index] && messages[index].role === "toolResult") {
		index -= 1;
	}
	return index;
}

function formatCheckpoint(compactedCount: number, facts: CompactedFacts, modelSummary?: string): string {
	const sections: string[] = [`[harness context checkpoint: ${compactedCount} earlier messages compacted]`];
	if (facts.requests.length)
		sections.push(`## Earlier user requests (in order)\n${facts.requests.map((r) => `- ${r}`).join("\n")}`);
	if (modelSummary) sections.push(`## Summary\n${modelSummary.trim()}`);
	if (facts.filesTouched.length > 0)
		sections.push(`## Files modified\n${facts.filesTouched.map((f) => `- ${f}`).join("\n")}`);
	if (facts.filesRead.length > 0)
		sections.push(`## Files inspected\n${facts.filesRead.map((f) => `- ${f}`).join("\n")}`);
	if (facts.commands.length > 0)
		sections.push(`## Recent commands & checks\n${facts.commands.map((c) => `- ${c}`).join("\n")}`);
	if (facts.errors.length > 0) sections.push(`## Errors encountered\n${facts.errors.map((e) => `- ${e}`).join("\n")}`);
	if (!modelSummary && facts.notes.length > 0)
		sections.push(`## Earlier replies\n${facts.notes.map((n) => `- ${n}`).join("\n")}`);
	sections.push(
		"Continue from the current workspace state. Re-read any file before editing if you need fresh line tags, and check `git diff --stat` or `checks` to verify exact state.",
	);
	return sections.join("\n\n");
}

/** Plan one checkpoint for both interactive previews and provider requests. */
function planCompaction(messages: AgentMessage[], options: CompactOptions) {
	const masked = maskOldObservations(messages, {
		maxTokens: options.maxTokens,
		keepRecent: options.keepRecentTools ?? 6,
	});
	const hardLimit = options.hardMaxTokens ?? Math.floor(options.maxTokens * 1.25);
	if (!options.force && estimateTokens(masked) <= hardLimit) return { masked };

	// The opening task follows pi's system prompt and tool declarations.
	const firstUser = masked.findIndex((message) => message.role === "user");
	const keepHead =
		1 +
		Math.max(
			firstUser,
			masked.findLastIndex((message) => message.role === "system"),
		);
	const keepRecent = Math.max(2, options.keepRecentMessages ?? 8);
	const rawTailStart = Math.max(keepHead, masked.length - keepRecent);
	const tailStart = safeTailStart(masked, keepHead, rawTailStart);
	const middle = masked.slice(keepHead, tailStart);
	if (middle.length === 0) return { masked };

	const facts = extractCompactionFacts(middle);
	return { masked, facts, keepHead, tailStart, count: middle.length };
}

function applyPlan(plan: ReturnType<typeof planCompaction>, modelSummary?: string): AgentMessage[] {
	const { masked, facts, keepHead, tailStart, count } = plan;
	if (!facts) return masked;
	const checkpoint: AgentMessage = {
		role: "user",
		content: formatCheckpoint(count, facts, modelSummary),
		timestamp: masked[keepHead].timestamp,
	};
	return [...masked.slice(0, keepHead), checkpoint, ...masked.slice(tailStart)];
}

/** The local path never needs credentials or an extra model call. */
export function compactLocally(messages: AgentMessage[], options: CompactOptions): AgentMessage[] {
	const plan = planCompaction(messages, options);
	const result = applyPlan(plan);
	return plan.facts && estimateTokens(result) >= estimateTokens(plan.masked) ? plan.masked : result;
}

export async function compactHistory(messages: AgentMessage[], options: CompactOptions): Promise<AgentMessage[]> {
	const plan = planCompaction(messages, options);
	const { facts } = plan;
	if (!facts) return plan.masked;
	let modelSummary: string | undefined;
	if (options.ai) {
		try {
			const digest = [
				facts.filesTouched.length ? `Modified: ${facts.filesTouched.join(", ")}` : "",
				facts.commands.length ? `Commands: ${facts.commands.join("; ")}` : "",
				facts.errors.length ? `Errors: ${facts.errors.join("; ")}` : "",
				facts.notes.length ? `Notes: ${facts.notes.join(" | ")}` : "",
			]
				.filter(Boolean)
				.join("\n");
			const answer = await options.ai.call(
				"smol",
				`Summarize this coding agent's progress in 3-5 concise bullet points (what was tried, what worked, what failed, what remains). Be concrete and cite file names.\n\n${digest}`,
				{ maxTokens: 350 },
			);
			if (answer.text.trim().length > 20) modelSummary = answer.text.trim().slice(0, 1200);
		} catch {
			// Deterministic facts already carry everything needed; never fail compaction.
		}
	}

	return applyPlan(plan, modelSummary);
}

/** Convenience entry point for worker `transformContext`: Tier 1 masking, then Tier 2 compaction if still over budget. */
export async function compactContext(messages: AgentMessage[], options: CompactOptions): Promise<AgentMessage[]> {
	return compactHistory(messages, options);
}
