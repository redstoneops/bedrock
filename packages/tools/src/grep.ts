import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { grepResults, type SearchLine } from "./grep-results.ts";
import { failure, resolveInside, type ToolContext, toDetails } from "./types.ts";
import { filePaths, globMatch, SKIP_DIRS } from "./walk.ts";

const grepParameters = obj({
	pattern: str({ description: "Rust/JavaScript regular expression." }),
	path: opt(str({ description: "File or directory to search, relative to the workspace (default: workspace root)." })),
	glob: opt(str({ description: "Only search files matching this glob, e.g. **/*.ts." })),
	ignoreCase: opt(bool({ description: "Case-insensitive match." })),
	context: opt(int({ description: "Lines of context around each match.", minimum: 0, maximum: 10 })),
	maxResults: opt(int({ description: "Maximum matches to return (default 200).", minimum: 1, maximum: 2000 })),
	filesOnly: opt(bool({ description: "Return only the names of matching files." })),
});

type Params = AgentToolParams<typeof grepParameters>;
interface Search {
	params: Params;
	workspace: string;
	root: string;
	signal?: AbortSignal;
	add: (line: SearchLine) => boolean;
}

interface Encoded {
	text?: string;
	bytes?: string;
}

function decode(value: Encoded): string {
	return value.text ?? Buffer.from(value.bytes ?? "", "base64").toString("utf8");
}

/** Read structured events so colons, dashes and workspace paths in code remain untouched. */
function acceptEvent(input: string, search: Search): boolean {
	const event = JSON.parse(input) as {
		type: string;
		data: { path: Encoded; lines: Encoded; line_number: number; submatches: { start: number }[] };
	};
	if (event.type !== "match" && event.type !== "context") return true;
	const { path, lines, line_number, submatches } = event.data;
	const file = relative(search.workspace, resolve(search.workspace, decode(path)))
		.split(sep)
		.join("/");
	const text = decode(lines).replace(/\r?\n$/, "");
	const start = submatches[0]?.start ?? 0;
	// ripgrep offsets count UTF-8 bytes. JavaScript slices strings by UTF-16 units.
	const column = start ? Buffer.from(text).subarray(0, start).toString("utf8").length : 0;
	return search.add({ file, number: line_number, text, column: event.type === "match" ? column : undefined });
}

/** Stop reading as soon as the result budget is full. Only a missing executable selects the fallback. */
async function ripgrep(search: Search): Promise<boolean> {
	const { params, workspace, root, signal } = search;
	const target = relative(workspace, root) || ".";
	const args = ["--no-config", "--json", "--sort", "path", "--line-number"];
	if (params.ignoreCase) args.push("--ignore-case");
	if (params.glob) args.push("--glob", params.glob);
	// Positive ripgrep globs can otherwise re-include generated files and hidden state.
	const scope = new Set(target.split(sep));
	for (const dir of SKIP_DIRS) {
		if (!scope.has(dir)) args.push("--glob", `!**/${dir}/**`);
	}
	if (params.filesOnly) args.push("--max-count", "1");
	else if (params.context) args.push("--context", String(params.context));
	args.push("--", params.pattern, target);
	const child = spawn("rg", args, { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], signal, timeout: 30_000 });
	let error: NodeJS.ErrnoException | undefined;
	child.on("error", (err) => {
		error = err;
	});
	const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		if (stderr.length < 2048) stderr += (chunk as string).slice(0, 2048);
	});
	child.stdout.setEncoding("utf8");
	let pending = "";
	try {
		for await (const chunk of child.stdout) {
			const batch = (pending + chunk).split("\n");
			pending = batch.pop() ?? "";
			if (pending.length > 8 * 1024 * 1024) throw new Error("ripgrep record too long. Narrow the file or pattern.");
			for (const record of batch) if (record && !acceptEvent(record, search)) return true;
		}
		if (pending) acceptEvent(pending, search);
		const code = await closed;
		if (error?.code === "ENOENT") return false;
		if (error) throw error;
		if (code !== 0 && code !== 1) throw new Error(stderr.trim() || "ripgrep stopped before the search completed");
		return true;
	} finally {
		if (child.exitCode === null && child.pid) child.kill();
		await closed;
	}
}

async function fallback(search: Search): Promise<number> {
	const { params, root, signal, workspace, add } = search;
	const regex = new RegExp(params.pattern, params.ignoreCase ? "i" : "");
	const glob = params.glob ? globMatch(params.glob.replace(/^\.\//, "")) : undefined;
	const skipped = { count: 0 };
	const context = params.filesOnly ? 0 : (params.context ?? 0);
	let scanned = 0;
	for (const path of filePaths(root, false, skipped)) {
		if (++scanned % 256 === 0) await yieldToLoop();
		signal?.throwIfAborted();
		const file = relative(workspace, path).split(sep).join("/");
		if (glob && !glob.test(params.glob?.includes("/") ? file : basename(path))) continue;
		let content: string;
		try {
			if ((await stat(path)).size > 10 * 1024 * 1024) {
				skipped.count++;
				continue;
			}
			content = await readFile(path, { encoding: "utf8", signal });
		} catch {
			signal?.throwIfAborted();
			skipped.count++;
			continue;
		}
		if (content.includes("\0")) continue;
		const lines = content.split(/\r?\n/);
		if (lines.at(-1) === "") lines.pop();
		let last = -1;
		let through = -1;
		for (let index = 0; index < lines.length; index++) {
			if (index > 0 && index % 4096 === 0) {
				await yieldToLoop();
				signal?.throwIfAborted();
			}
			const column = lines[index].search(regex);
			if (column < 0 && index > through) continue;
			if (column >= 0) {
				for (let before = Math.max(last + 1, index - context); before < index; before++) {
					if (!add({ file, number: before + 1, text: lines[before] })) return skipped.count;
				}
				through = index + context;
			}
			if (!add({ file, number: index + 1, text: lines[index], column: column < 0 ? undefined : column }))
				return skipped.count;
			last = index;
			if (params.filesOnly) break;
		}
	}
	return skipped.count;
}

export function createGrepTool(ctx: ToolContext): AgentTool<typeof grepParameters, JsonValue | undefined> {
	return {
		name: "grep",
		label: "Grep",
		description:
			"Search file contents by regex. Results show path:line:text and optional nearby lines. Long lines show a window around the first match. Narrow with glob or path. Uses ripgrep when available.",
		parameters: grepParameters,
		execute: async (_toolCallId, params: Params, signal): Promise<AgentToolResult<JsonValue | undefined>> => {
			const root = resolveInside(ctx.workspace, params.path ?? ".");
			if (!root.ok) return failure(root.error);
			const request = { tool: "grep", paths: [root.absolute] };
			const permission = ctx.sandbox.check(request);
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
				return failure(`not approved: ${permission.reason}`);
			const results = grepResults(params.maxResults ?? 200, params.context ?? 0, params.filesOnly ?? false);
			const search = { params, workspace: ctx.workspace, root: root.absolute, signal, add: results.add };
			try {
				if (signal?.aborted) return failure("grep cancelled");
				const skipped = (await ripgrep(search)) ? 0 : await fallback(search);
				if (signal?.aborted) return failure("grep cancelled");
				const { output, ...details } = results.finish(skipped);
				return { content: [{ type: "text", text: output }], details: toDetails(details) };
			} catch (error) {
				if (signal?.aborted) return failure("grep cancelled");
				const cause = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
				return failure(`grep failed in ${root.relative || "."}: ${cause}`);
			}
		},
	};
}
