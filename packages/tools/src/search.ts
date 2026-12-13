// @bedrock/tools: grep, find and a tree listing, all workspace-bounded.

import { spawnSync } from "node:child_process";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { truncateOutput } from "@bedrock/context";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, resolveInside, type ToolContext, toDetails } from "./types.ts";

/** Directory names never worth walking. */
const SKIP_DIRS = new Set([
	".bedrock",
	".git",
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	".turbo",
	"__pycache__",
	".venv",
	"target",
]);

// Enumerate only as far as the caller needs. A sparse query must not stop after
// scanning an arbitrary number of unrelated source files.
function* filePaths(root: string, hidden: boolean, skipped: { count: number }): Generator<string> {
	const info = statSync(root);
	if (info.isFile()) {
		yield root;
		return;
	}
	if (!info.isDirectory()) throw new Error("expected a directory or regular file");
	function* visit(dir: string): Generator<string> {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if (dir === root) throw error;
			skipped.count++;
			return;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			if (!hidden && entry.name.startsWith(".")) continue;
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) yield* visit(absolute);
			} else if (entry.isFile()) yield absolute;
		}
	}
	yield* visit(root);
}

/** Collects a bounded sample for callers that need an array. */
export function walkFiles(root: string, options: { limit?: number; includeHidden?: boolean } = {}): string[] {
	const limit = options.limit ?? 20_000;
	const found: string[] = [];
	if (limit <= 0) return found;
	try {
		for (const file of filePaths(root, options.includeHidden ?? false, { count: 0 })) {
			found.push(file);
			if (found.length >= limit) break;
		}
	} catch {
		return found;
	}
	return found;
}

/** Converts a glob to a RegExp (subset: **, *, ?, {}). */
export function globMatch(pattern: string): RegExp {
	let out = "";
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				out += pattern[index + 2] === "/" ? "(?:.*/)?" : ".*";
				index += pattern[index + 2] === "/" ? 2 : 1;
			} else out += "[^/]*";
		} else if (char === "?") out += "[^/]";
		else if (char === "{") {
			const end = pattern.indexOf("}", index);
			if (end < 0) out += "\\{";
			else {
				out += `(${pattern
					.slice(index + 1, end)
					.split(",")
					.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
					.join("|")})`;
				index = end;
			}
		} else out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

const grepParameters = obj({
	pattern: str({ description: "Rust/JavaScript regular expression." }),
	path: opt(str({ description: "File or directory to search, relative to the workspace (default: workspace root)." })),
	glob: opt(str({ description: "Only search files matching this glob, e.g. **/*.ts." })),
	ignoreCase: opt(bool({ description: "Case-insensitive match." })),
	context: opt(int({ description: "Lines of context around each match.", minimum: 0, maximum: 10 })),
	maxResults: opt(int({ description: "Maximum matches to return (default 200).", minimum: 1, maximum: 2000 })),
	filesOnly: opt(bool({ description: "Return only the names of matching files." })),
});

export function createGrepTool(ctx: ToolContext): AgentTool<typeof grepParameters, JsonValue | undefined> {
	return {
		name: "grep",
		label: "Grep",
		description: `Search file contents with a regular expression. Returns path:line:text. Uses ripgrep when available, otherwise a built-in walker. Narrow with glob and path; use context to see surrounding lines.`,
		parameters: grepParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof grepParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const root = resolveInside(ctx.workspace, params.path ?? ".");
			if (!root.ok) return failure(root.error);
			const permission = ctx.sandbox.check({ tool: "grep", paths: [root.absolute] });
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (
				permission.effect === "ask" &&
				!(await ctx.onPermission?.({ tool: "grep", paths: [root.absolute] }, permission))
			)
				return failure(`not approved: ${permission.reason}`);
			const maxResults = params.maxResults ?? 200;
			const rg = spawnSync("rg", ["--version"], { stdio: "ignore" });
			let output: string;
			if (rg.status === 0) {
				const args = ["--line-number", "--no-heading", "--color", "never", "--max-count", "5000"];
				if (params.ignoreCase) args.push("--ignore-case");
				if (params.glob) args.push("--glob", params.glob);
				// A positive rg glob can include hidden or ignored files. Keep generated trees
				// out of broad searches, but honor an explicit search rooted inside one.
				const scope = new Set(root.relative.split("/"));
				for (const dir of SKIP_DIRS) {
					if (!scope.has(dir)) args.push("--glob", `!**/${dir}/**`);
				}
				if (params.filesOnly) args.push("--files-with-matches");
				if (params.context) args.push("--context", String(params.context));
				args.push("--", params.pattern, root.absolute);
				const result = spawnSync("rg", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, cwd: ctx.workspace });
				if (result.status === 2) return failure(`grep failed: ${result.stderr}`);
				output = result.stdout ?? "";
			} else {
				output = fallbackGrep(root.absolute, params);
			}
			if (output.trim().length === 0)
				return { content: [{ type: "text", text: "no matches" }], details: toDetails({ matches: 0 }) };
			const lines = output
				.trimEnd()
				.split("\n")
				.map((line) => line.replaceAll(`${ctx.workspace}/`, ""));
			const limited = lines.slice(0, maxResults);
			const truncated = truncateOutput(limited.join("\n"), { maxLines: 400, maxBytes: 40_000 });
			return {
				content: [{ type: "text", text: truncated.text }],
				details: toDetails({
					matches: lines.length,
					truncated: truncated.truncated || limited.length < lines.length,
				}),
			};
		},
	};
}

function fallbackGrep(
	root: string,
	params: { pattern: string; glob?: string; ignoreCase?: boolean; filesOnly?: boolean },
): string {
	let regex: RegExp;
	try {
		regex = new RegExp(params.pattern, params.ignoreCase ? "gi" : "g");
	} catch (error) {
		return `invalid pattern: ${(error as Error).message}`;
	}
	const files = walkFiles(root);
	const glob = params.glob ? globMatch(params.glob) : undefined;
	const lines: string[] = [];
	for (const file of files) {
		const rel = relative(root, file).split("\\").join("/");
		if (glob && !glob.test(rel)) continue;
		let content: string;
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		if (content.includes("\u0000")) continue;
		content.split("\n").forEach((line, index) => {
			regex.lastIndex = 0;
			if (regex.test(line)) lines.push(params.filesOnly ? file : `${file}:${index + 1}:${line}`);
		});
	}
	return lines.join("\n");
}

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
