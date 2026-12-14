// @bedrock/memory: lightweight cross-process global session store in ~/.sessions/.
//
// Keep listing independent of the length of each conversation.
// 1. `<root>/projects/<hash>/index.jsonl`: append-only single-line summaries (~250 B each),
//    auto-compacted when redundant updates build up, so `--resume` lists all project
//    sessions without decompressing payloads.
// 2. `<root>/projects/<hash>/data/<sessionId>.json.gz`: complete public history and a bounded preview.

import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createId } from "@bedrock/protocol";

export type GlobalSessionKind = "quick" | "mission";

export type GlobalSessionStatus =
	| "active"
	| "finished"
	| "passed"
	| "failed"
	| "partial"
	| "unverified"
	| "exhausted"
	| "cancelled";

export interface GlobalSessionMeta {
	sessionId: string;
	kind: GlobalSessionKind;
	workspace: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	model?: string;
	turns: number;
	costUsd: number;
	status: GlobalSessionStatus;
	parentSessionId?: string;
	forkedFromMessages?: number;
	missionId?: string;
	stateDir?: string;
	pid?: number;
}

export type StoredMessage = Record<string, unknown> & { role: string };

export interface GlobalSessionPayload {
	version: 1;
	meta: GlobalSessionMeta;
	messages: StoredMessage[];
	/** Bounded display preview for legacy readers and pickers. */
	transcript: string[];
	/** Full display history. Quick sessions derive this from messages when possible. */
	fullTranscript?: string[];
	/** Number of initial messages covered by manual compaction. Original messages remain intact. */
	compactUntil?: number;
	live?: unknown;
	lastGoal?: string;
}

const MAX_TRANSCRIPT_LINES = 60;
const MAX_TRANSCRIPT_LINE_CHARS = 300;

/** Root directory for cross-process agent sessions (`BEDROCK_SESSIONS_DIR` or `$HOME/.sessions`). */
export function defaultSessionsRoot(): string {
	const override = process.env.BEDROCK_SESSIONS_DIR?.trim();
	return override || join(homedir(), ".sessions");
}

/** Resolves symlinks when present so aliases of the same folder map to one project bucket. */
export function canonicalWorkspace(workspace: string): string {
	const resolved = resolve(workspace);
	try {
		return existsSync(resolved) ? realpathSync(resolved) : resolved;
	} catch {
		return resolved;
	}
}

/** Stable short identifier for a workspace directory. */
export function projectSessionKey(workspace: string): string {
	return createHash("sha1").update(canonicalWorkspace(workspace)).digest("hex").slice(0, 12);
}

function projectDir(workspace: string, root = defaultSessionsRoot()): string {
	return join(root, "projects", projectSessionKey(workspace));
}

function publicPart(input: unknown): Record<string, unknown>[] {
	if (!input || typeof input !== "object") return [];
	const part = input as Record<string, unknown>;
	if (part.type === "text" && typeof part.text === "string") return [{ type: "text", text: part.text }];
	if (part.type === "toolCall") {
		return [{ type: "toolCall", id: part.id, name: part.name, arguments: part.arguments ?? {} }];
	}
	if (part.type === "image") return [{ type: "text", text: "[image omitted from session archive]" }];
	return [];
}

/** Strip private provider data while preserving all public turns and tool exchanges. */
export function compactSessionMessages(messages: ReadonlyArray<Record<string, unknown>>): StoredMessage[] {
	const publicMessages = messages.filter(
		(message) => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
	);
	return publicMessages.map((message) => {
		const role = String(message.role);
		const compact: StoredMessage = { role };
		if (typeof message.timestamp === "number") compact.timestamp = message.timestamp;
		if (typeof message.toolCallId === "string") compact.toolCallId = message.toolCallId;
		if (typeof message.toolName === "string") compact.toolName = message.toolName;
		if (typeof message.isError === "boolean") compact.isError = message.isError;
		if (typeof message.api === "string") compact.api = message.api;
		if (typeof message.provider === "string") compact.provider = message.provider;
		if (typeof message.model === "string") compact.model = message.model;
		if (typeof message.stopReason === "string") compact.stopReason = message.stopReason;
		if (typeof message.errorMessage === "string") compact.errorMessage = message.errorMessage;
		if (typeof message.content === "string") compact.content = message.content;
		else if (Array.isArray(message.content)) compact.content = message.content.flatMap(publicPart);
		return compact;
	});
}

/** Keep the preview compact without limiting archived text or the replay window. */
export function compactTranscriptLines(lines: readonly string[]): string[] {
	return lines
		.slice(-MAX_TRANSCRIPT_LINES)
		.map((line) =>
			line.length > MAX_TRANSCRIPT_LINE_CHARS ? `${line.slice(0, MAX_TRANSCRIPT_LINE_CHARS - 1)}…` : line,
		);
}

/** Project a Quick conversation into display lines without copying terminal notices or tool output. */
export function quickTranscript(messages: readonly StoredMessage[]): string[] {
	const lines: string[] = [];
	for (const message of messages) {
		if (message.role === "toolResult" && typeof message.toolName === "string") {
			lines.push(`tool: ${message.toolName} · ${message.isError ? "error" : "returned"}`);
			continue;
		}
		if (message.role !== "user" && message.role !== "assistant") continue;
		const content = message.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.filter((part) => part?.type === "text" && typeof part.text === "string")
							.map((part) => part.text)
							.join("\n")
					: "";
		if (text.trim()) lines.push(`${message.role === "user" ? "you" : "assistant"}: ${text}`);
		if (message.role === "assistant" && message.stopReason === "error" && typeof message.errorMessage === "string") {
			lines.push(`error: ${message.errorMessage}`);
		}
	}
	return lines;
}

function validPrefix(count: number | undefined, length: number): count is number {
	return count !== undefined && Number.isSafeInteger(count) && count >= 0 && count <= length;
}

function readIndexFile(indexPath: string): { entries: Map<string, GlobalSessionMeta>; totalLines: number } {
	const entries = new Map<string, GlobalSessionMeta>();
	if (!existsSync(indexPath)) return { entries, totalLines: 0 };
	let totalLines = 0;
	for (const line of readFileSync(indexPath, "utf8").split("\n")) {
		if (!line.trim()) continue;
		totalLines += 1;
		try {
			const parsed = JSON.parse(line) as GlobalSessionMeta;
			if (parsed && typeof parsed.sessionId === "string" && typeof parsed.workspace === "string") {
				entries.set(parsed.sessionId, parsed);
			}
		} catch {
			// Skip a torn trailing line after an unclean shutdown.
		}
	}
	return { entries, totalLines };
}

function sortedSessions(entries: Iterable<GlobalSessionMeta>): GlobalSessionMeta[] {
	return [...entries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function atomicWrite(path: string, content: Buffer | string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, content, { mode });
	renameSync(tmp, path);
}

/**
 * Persists a session snapshot atomically under `$HOME/.sessions/projects/<hash>/` and updates
 * the fast single-file index.
 */
export function saveGlobalSession(
	input: {
		meta: Omit<GlobalSessionMeta, "workspace"> & { workspace: string };
		messages?: ReadonlyArray<Record<string, unknown>>;
		transcript?: readonly string[];
		lastGoal?: string;
		compactUntil?: number;
		live?: unknown;
		maxSessionsPerProject?: number;
	},
	root = defaultSessionsRoot(),
): GlobalSessionPayload {
	const workspace = canonicalWorkspace(input.meta.workspace);
	const meta: GlobalSessionMeta = {
		...input.meta,
		workspace,
		title: input.meta.title.replace(/\s+/g, " ").trim().slice(0, 120) || basename(workspace) || "session",
		pid: input.meta.pid ?? process.pid,
	};
	const messages = compactSessionMessages(input.messages ?? []);
	const derived = meta.kind === "quick" ? quickTranscript(messages) : [];
	const fullTranscript = input.transcript ? [...input.transcript] : derived;
	const storeTranscript =
		input.transcript &&
		(fullTranscript.length !== derived.length || fullTranscript.some((line, i) => line !== derived[i]));
	const until = input.compactUntil;
	const payload: GlobalSessionPayload = {
		version: 1,
		meta,
		messages,
		transcript: compactTranscriptLines(fullTranscript),
		...(storeTranscript ? { fullTranscript } : {}),
		...(input.live ? { live: input.live } : {}),
		...(validPrefix(until, messages.length) ? { compactUntil: until } : {}),
		// The editor submits this text again. Keep every requirement, even when the previews are shorter.
		...(input.lastGoal ? { lastGoal: input.lastGoal } : {}),
	};

	const dir = projectDir(workspace, root);
	const dataDir = join(dir, "data");
	const payloadPath = join(dataDir, `${meta.sessionId}.json.gz`);
	const indexPath = join(dir, "index.jsonl");
	mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	atomicWrite(payloadPath, gzipSync(JSON.stringify(payload), { level: 6 }));

	const { entries, totalLines } = readIndexFile(indexPath);
	entries.set(meta.sessionId, meta);
	const cap = input.maxSessionsPerProject ?? Number.POSITIVE_INFINITY;

	if (entries.size > cap || (totalLines > 100 && totalLines > entries.size * 2)) {
		const ordered = sortedSessions(entries.values());
		const kept = ordered.slice(0, cap);
		const dropped = ordered.slice(cap);
		for (const stale of dropped) rmSync(join(dataDir, `${stale.sessionId}.json.gz`), { force: true });
		atomicWrite(indexPath, `${kept.map((item) => JSON.stringify(item)).join("\n")}\n`);
	} else {
		appendFileSync(indexPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
	}
	return { ...payload, fullTranscript };
}

/** Lists all sessions recorded for `workspace` directly from the lightweight index, newest first. */
export function listProjectSessions(workspace: string, root = defaultSessionsRoot()): GlobalSessionMeta[] {
	const indexPath = join(projectDir(workspace, root), "index.jsonl");
	const { entries } = readIndexFile(indexPath);
	return sortedSessions(entries.values());
}

/** Lists recent sessions across every project directory under `$HOME/.sessions/`. */
export function listAllGlobalSessions(root = defaultSessionsRoot()): GlobalSessionMeta[] {
	const projectsRoot = join(root, "projects");
	if (!existsSync(projectsRoot)) return [];
	const all: GlobalSessionMeta[] = [];
	for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		const { entries } = readIndexFile(join(projectsRoot, entry.name, "index.jsonl"));
		all.push(...entries.values());
	}
	return sortedSessions(all);
}

/** Resolves a session ID (exact or unique prefix) in `workspace` and loads its gzipped payload. */
export function loadGlobalSession(
	workspace: string,
	sessionIdOrPrefix: string,
	root = defaultSessionsRoot(),
): GlobalSessionPayload | undefined {
	const query = sessionIdOrPrefix.trim();
	if (!query) return undefined;
	const sessions = listProjectSessions(workspace, root);
	const exact = sessions.find((session) => session.sessionId === query);
	const match =
		exact ??
		(() => {
			const prefixed = sessions.filter((session) => session.sessionId.startsWith(query));
			return prefixed.length === 1 ? prefixed[0] : undefined;
		})();
	const targetId = match?.sessionId ?? query;
	if (/[\\/]/.test(targetId) || targetId.includes("..")) return undefined;
	const payloadPath = join(projectDir(workspace, root), "data", `${targetId}.json.gz`);
	if (!existsSync(payloadPath)) return undefined;
	try {
		const parsed = JSON.parse(gunzipSync(readFileSync(payloadPath)).toString("utf8")) as GlobalSessionPayload;
		if (parsed?.version !== 1 || !parsed.meta) return undefined;
		// Older snapshots may include thinking blocks and a preview with only user prompts.
		parsed.messages = compactSessionMessages(parsed.messages ?? []);
		if (!validPrefix(parsed.compactUntil, parsed.messages.length)) delete parsed.compactUntil;
		if (!parsed.fullTranscript) {
			const lines = parsed.meta.kind === "quick" ? quickTranscript(parsed.messages) : [];
			// Some older archives only stored replies in the rendered transcript.
			const hasReplies = parsed.messages.some((message) => message.role === "assistant");
			parsed.fullTranscript =
				lines.length && (hasReplies || lines.length >= parsed.transcript.length) ? lines : parsed.transcript;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Forks an existing session into a brand-new session ID while linking `parentSessionId`
 * and preserving public history up to `upToMessages` (defaults to all messages).
 */
export function forkGlobalSession(
	workspace: string,
	sourceIdOrPrefix: string,
	options: { title?: string; newSessionId?: string; upToMessages?: number } = {},
	root = defaultSessionsRoot(),
): GlobalSessionPayload | undefined {
	const source = loadGlobalSession(workspace, sourceIdOrPrefix, root);
	if (!source) return undefined;
	const sliceEnd =
		options.upToMessages !== undefined
			? Math.max(0, Math.min(source.messages.length, options.upToMessages))
			: undefined;
	const messages = sliceEnd !== undefined ? source.messages.slice(0, sliceEnd) : source.messages;
	const partial =
		source.meta.kind === "quick" &&
		sliceEnd !== undefined &&
		(sliceEnd === 0 || messages.length < source.messages.length);
	const now = new Date().toISOString();
	const defaultTitle = source.meta.title.startsWith("fork: ") ? source.meta.title : `fork: ${source.meta.title}`;
	const newMeta: GlobalSessionMeta = {
		...source.meta,
		sessionId: options.newSessionId ?? createId("session"),
		title: options.title?.trim() || defaultTitle,
		createdAt: now,
		updatedAt: now,
		status: "active",
		costUsd: 0,
		parentSessionId: source.meta.sessionId,
		turns: partial ? messages.filter((message) => message.role === "user").length : source.meta.turns,
		forkedFromMessages: messages.length,
		pid: process.pid,
	};
	return saveGlobalSession(
		{
			meta: newMeta,
			messages,
			transcript: partial ? undefined : (source.fullTranscript ?? source.transcript),
			compactUntil: source.compactUntil,
			live: partial ? undefined : source.live,
			lastGoal: partial ? undefined : source.lastGoal,
		},
		root,
	);
}

/** Compact age label for session pickers and tables. */
export function formatSessionAge(iso: string, nowMs = Date.now()): string {
	const ts = Date.parse(iso);
	if (!Number.isFinite(ts)) return iso;
	const seconds = Math.max(0, Math.floor((nowMs - ts) / 1000));
	if (seconds < 60) return "just now";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ago`;
	const days = Math.floor(hours / 24);
	return `${days}d ago`;
}
