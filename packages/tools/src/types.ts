// @bedrock/tools: shared context and helpers for every tool.

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ArtifactStore } from "@bedrock/context";
import type { PermissionDecision, PermissionRequest } from "@bedrock/protocol";
import type { Sandbox, WrappedCommand } from "@bedrock/sandbox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";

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
	const buffer = readFileSync(resolved.absolute);
	const sniff = buffer.subarray(0, 4096);
	if (sniff.includes(0))
		return {
			ok: false,
			error: `${resolved.relative} looks binary; use bash with an appropriate viewer`,
			absolute: resolved.absolute,
		};
	const content = buffer.toString("utf8");
	const lines = content.split("\n").length;
	return {
		ok: true,
		absolute: resolved.absolute,
		relative: resolved.relative,
		content: content.slice(0, maxBytes),
		bytes: stats.size,
		lines,
	};
}

/** Runs a command through the sandbox only when the permission decision allows it. */
export async function runSandboxed(
	ctx: ToolContext,
	command: string,
	options: { timeoutMs?: number; cwd?: string; signal?: AbortSignal; onOutput?: (chunk: string) => void } = {},
): Promise<
	| { ok: true; outcome: ReturnType<Sandbox["run"]>; wrapped: WrappedCommand }
	| { ok: false; error: string; decision: PermissionDecision }
> {
	const request: PermissionRequest = { tool: "bash", command, cwd: options.cwd ?? ctx.workspace };
	const decision = ctx.sandbox.check(request);
	if (decision.effect === "deny") return { ok: false, error: `denied: ${decision.reason}`, decision };
	if (decision.effect === "ask") {
		const approved = ctx.onPermission ? await ctx.onPermission(request, decision) : false;
		if (!approved) return { ok: false, error: `not approved: ${decision.reason}`, decision };
	}
	const wrapped = ctx.sandbox.wrap(command);
	const outcome = await ctx.sandbox.runAsync(command, options);
	return { ok: true, outcome, wrapped };
}
