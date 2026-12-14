// @bedrock/tools: shared context and helpers for every tool.

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ArtifactStore } from "@bedrock/context";
import type { PermissionDecision, PermissionRequest } from "@bedrock/protocol";
import type { Sandbox, WrappedCommand } from "@bedrock/sandbox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { BackgroundTasks } from "./background.ts";
import type { BrowserSession } from "./browser.ts";

export interface ToolContext {
	/** Absolute workspace root. Paths outside it are refused by the sandbox. */
	workspace: string;
	/** Max characters of a file read in one call. */
	maxReadChars?: number;
	sandbox: Sandbox;
	artifacts: ArtifactStore;
	/** Asks the human a question; returns the answer, or undefined when nobody can answer. */
	ask?: (question: string, options?: string[]) => Promise<string | undefined>;
	/** Called before a tool is blocked so the TUI can show an approval prompt. */
	onPermission?: (request: PermissionRequest, decision: PermissionDecision) => Promise<boolean>;
	/**
	 * Asks the human to enable network access for the rest of the session after a command
	 * failed because the sandbox blocks the network. Undefined in non-interactive runs.
	 */
	requestNetwork?: (command: string) => Promise<boolean>;
	/** Per-session todo list, owned by the todo tool. */
	todos?: TodoItem[];
	/** Session-owned resources, closed by the host before disposing the workspace. */
	background?: BackgroundTasks;
	browser?: BrowserSession;
	/** Background processes started by the bash tool. */
	processes?: Map<string, { command: string; startedAt: number; kill: () => void }>;
}

export interface TodoItem {
	id: number;
	text: string;
	status: "pending" | "in_progress" | "completed" | "cancelled";
}

/** Tool details must be JSON; this narrows our richer detail objects at the boundary. */
export function toDetails(value: Record<string, unknown>): JsonValue {
	return value as unknown as JsonValue;
}

export function text(value: string, details?: Record<string, unknown>): AgentToolResult<JsonValue | undefined> {
	return { content: [{ type: "text", text: value }], details: details ? toDetails(details) : undefined };
}

export function failure(value: string, details?: Record<string, unknown>): AgentToolResult<JsonValue | undefined> {
	return {
		content: [{ type: "text", text: value }],
		details: details ? toDetails(details) : undefined,
		isError: true,
	};
}

/** Resolves a user-supplied path against the workspace and refuses escapes. */
export function resolveInside(
	workspace: string,
	path: string,
): { ok: true; absolute: string; relative: string } | { ok: false; error: string } {
	const absolute = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
	const rel = relative(workspace, absolute);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		return { ok: false, error: `path "${path}" is outside the workspace (${workspace})` };
	}
	return { ok: true, absolute, relative: rel.split(sep).join("/") };
}

/** Never use a lossy UTF-8 decoding to produce a tag or replace source text. */
export function decodeSource(buffer: Buffer, path: string) {
	if (buffer.includes(0)) return { ok: false as const, error: `${path} looks binary. Use an appropriate viewer.` };
	try {
		const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
		return { ok: true as const, content };
	} catch {
		return { ok: false as const, error: `${path} is not valid UTF-8. Check its encoding before editing.` };
	}
}

/** Keep a pair of UTF-16 code units together at a display boundary. */
export function textPrefix(value: string, limit: number): string {
	const prefix = value.slice(0, limit);
	const last = prefix.charCodeAt(prefix.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix;
}

/** Reads at most `maxBytes` of a file, refusing binary files with a clear message. */
export function readTextFile(
	workspace: string,
	path: string,
	maxBytes: number,
):
	| { ok: true; absolute: string; relative: string; content: string; bytes: number; lines: number }
	| { ok: false; error: string; absolute?: string } {
	const resolved = resolveInside(workspace, path);
	if (!resolved.ok) return resolved;
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(resolved.absolute);
	} catch {
		return { ok: false, error: `file not found: ${resolved.relative}` };
	}
	if (stats.isDirectory()) return { ok: false, error: `${resolved.relative} is a directory; use find or ls` };
	if (stats.size > 10 * 1024 * 1024)
		return {
			ok: false,
			error: `${resolved.relative} is ${stats.size} bytes; read a window with offset/limit or grep it`,
		};
	const source = decodeSource(readFileSync(resolved.absolute), resolved.relative);
	if (!source.ok) return { ...source, absolute: resolved.absolute };
	const { content } = source;
	const lines = content.split("\n").length;
	return {
		ok: true,
		absolute: resolved.absolute,
		relative: resolved.relative,
		content: textPrefix(content, maxBytes),
		bytes: stats.size,
		lines,
	};
}

type ShellOptions = { timeoutMs?: number; signal?: AbortSignal; onOutput?: (chunk: string) => void };
type ShellOutcome = { ok: true; outcome: ReturnType<Sandbox["run"]>; wrapped: WrappedCommand };
type ShellRefusal = { ok: false; error: string; decision: PermissionDecision };

/** Ask before advertising a launch. The returned function is bound to the exact
 * command and directory that were approved, and still uses Sandbox.runAsync. */
export async function prepareSandboxed(
	ctx: ToolContext,
	command: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<ShellRefusal | { ok: true; run: (options: ShellOptions) => Promise<ShellOutcome> }> {
	const request: PermissionRequest = { tool: "bash", command, cwd };
	const decision = ctx.sandbox.check(request);
	if (decision.effect === "deny") return { ok: false, error: `denied: ${decision.reason}`, decision };
	if (decision.effect === "ask") {
		const approved = ctx.onPermission && !signal?.aborted ? await ctx.onPermission(request, decision) : false;
		if (!approved) return { ok: false, error: `not approved: ${decision.reason}`, decision };
	}
	return {
		ok: true,
		run: async (options) => {
			const wrapped = ctx.sandbox.wrap(command);
			const outcome = await ctx.sandbox.runAsync(command, { ...options, cwd });
			return { ok: true, outcome, wrapped };
		},
	};
}

/** Runs a command through the sandbox only when the permission decision allows it. */
export async function runSandboxed(
	ctx: ToolContext,
	command: string,
	options: ShellOptions & { cwd?: string } = {},
): Promise<ShellRefusal | ShellOutcome> {
	const ready = await prepareSandboxed(ctx, command, options.cwd ?? ctx.workspace, options.signal);
	return ready.ok ? ready.run(options) : ready;
}
