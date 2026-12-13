// @bedrock/tools: grep, find and a tree listing, all workspace-bounded.

import { type Dirent, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, resolveInside, type ToolContext, toDetails } from "./types.ts";
import { filePaths, globMatch } from "./walk.ts";

export { createGrepTool } from "./grep.ts";
export { globMatch, walkFiles } from "./walk.ts";

const findParameters = obj({
	pattern: opt(str({ description: "Filename glob anywhere (e.g. *.test.ts), or path glob (e.g. src/**/*.ts)." })),
	path: opt(str({ description: "File or directory to search relative to the workspace (default: workspace root)." })),
	contains: opt(str({ description: "Only paths containing this substring." })),
	maxResults: opt(int({ description: "Maximum paths to return (default 500).", minimum: 1, maximum: 5000 })),
	offset: opt(int({ description: "Skip this many matching paths (default 0).", minimum: 0 })),
	hidden: opt(bool({ description: "Include hidden project files and directories (default false)." })),
});

export function createFindTool(ctx: ToolContext): AgentTool<typeof findParameters, JsonValue | undefined> {
	return {
		name: "find",
		label: "Find",
		description:
			"Find workspace files by glob and/or path substring. Results are sorted by directory. Use ./ for the current level, offset for the next page. Skips dependencies, build trees and tool state.",
		parameters: findParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof findParameters>,
			signal,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const root = resolveInside(ctx.workspace, params.path ?? ".");
			if (!root.ok) return failure(root.error);
			const request = { tool: "find", paths: [root.absolute] };
			const permission = ctx.sandbox.check(request);
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
				return failure(`not approved: ${permission.reason}`);
			if (signal?.aborted) return failure("find cancelled");
			const maxResults = params.maxResults ?? 500;
			const offset = params.offset ?? 0;
			const matches: string[] = [];
			const skipped = { count: 0 };
			let seen = 0;
			let scanned = 0;
			let bytes = 0;
			let more = false;
			try {
				const glob = params.pattern ? globMatch(params.pattern.replace(/^\.\//, "")) : undefined;
				const filename = !params.pattern?.includes("/");
				for (const file of filePaths(root.absolute, params.hidden ?? false, skipped)) {
					if (++scanned % 256 === 0) await yieldToLoop();
					if (signal?.aborted) return failure("find cancelled");
					const rel = relative(ctx.workspace, file).split(sep).join("/");
					if (glob) {
						const searchable = filename ? basename(file) : relative(root.absolute, file).split(sep).join("/");
						if (!glob.test(searchable) && !glob.test(rel)) continue;
					}
					if (params.contains && !rel.includes(params.contains)) continue;
					if (seen++ < offset) continue;
					bytes += Buffer.byteLength(rel) + 1;
					if (matches.length >= maxResults || bytes > 39_800) {
						more = true;
						break;
					}
					matches.push(rel);
				}
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return failure(`find failed in ${root.relative || "."}: ${code ?? (error as Error).message}`);
			}
			const nextOffset = offset + matches.length;
			const notes: string[] = [];
			if (more) notes.push(`... more files available, continue with offset ${nextOffset}`);
			if (skipped.count) notes.push(`Incomplete scan. Could not list ${skipped.count} directories.`);
			const output = [...matches, ...notes].join("\n");
			return {
				content: [{ type: "text", text: output || (offset > 0 ? "no more files" : "no files matched") }],
				details: toDetails({
					count: matches.length,
					truncated: more || skipped.count > 0,
					...(more ? { nextOffset } : {}),
				}),
			};
		},
	};
}

// A first run creates a ledger even in an empty folder. Keep project-owned
// context and skills discoverable when they share that directory.
const generatedState = new Set([
	"artifacts",
	"audit.jsonl",
	"chest",
	"kernel",
	"lab",
	"ledger.sqlite",
	"ledger.sqlite-shm",
	"ledger.sqlite-wal",
	"missions",
	"playbook",
	"sessions",
	"worktrees",
]);

function onlyRuntimeState(root: string): boolean {
	try {
		const names = readdirSync(join(root, ".bedrock"));
		return names.includes("ledger.sqlite") && names.every((name) => generatedState.has(name));
	} catch {
		return false;
	}
}

/** Directory listing with sizes, for orientation. */
const listParameters = obj({
	path: opt(str({ description: "Directory relative to the workspace (default: workspace root)." })),
});

export function createListTool(ctx: ToolContext): AgentTool<typeof listParameters, JsonValue | undefined> {
	return {
		name: "ls",
		label: "List",
		description:
			"List a directory: names, types and sizes, one per line. Includes hidden files except a runtime-only state directory.",
		parameters: listParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof listParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const dir = resolveInside(ctx.workspace, params.path ?? ".");
			if (!dir.ok) return failure(dir.error);
			let entries: Dirent[];
			try {
				entries = readdirSync(dir.absolute, { withFileTypes: true });
				if (!dir.relative) {
					entries = entries.filter(
						(entry) => entry.name !== ".bedrock" || !entry.isDirectory() || !onlyRuntimeState(dir.absolute),
					);
				}
			} catch {
				return failure(`cannot list ${dir.relative}`);
			}
			const lines = entries
				.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
				.map((entry) => {
					if (entry.isDirectory()) return `${entry.name}/`;
					try {
						return `${entry.name} (${statSync(join(dir.absolute, entry.name)).size} bytes)`;
					} catch {
						return entry.name;
					}
				});
			return {
				content: [{ type: "text", text: lines.join("\n") || "(empty)" }],
				details: toDetails({ count: entries.length }),
			};
		},
	};
}
