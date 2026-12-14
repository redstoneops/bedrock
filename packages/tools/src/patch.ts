// @bedrock/tools: fallback edit formats, for model families that do better with them.
//
// `str_replace` replaces one exact, unique occurrence. `apply_patch` accepts the
// Codex patch grammar (idea from OpenAI Codex, Apache-2.0; reimplemented):
//
//   *** Begin Patch
//   *** Add File: path        followed by "+" lines
//   *** Delete File: path
//   *** Update File: path     optionally "*** Move to: new/path", then hunks:
//   @@ optional header
//    context line
//   -removed line
//   +added line
//   *** End Patch
//
// Hunks are located by their context and removed lines, trying an exact match,
// then ignoring trailing whitespace, then ignoring all surrounding whitespace.
// Every file is planned before anything is written.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { reviewChange } from "./diff.ts";
import { applyTextSpans } from "./exact.ts";
import { normalize, splitLines } from "./hashline.ts";
import { type FileChange, saveEdits } from "./save-edits.ts";
import { decodeSource, failure, resolveInside, type ToolContext, textPrefix, toDetails } from "./types.ts";

export type PatchOperation =
	| { kind: "add"; path: string; lines: string[] }
	| { kind: "delete"; path: string }
	| { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

export interface Hunk {
	header?: string;
	/** Pairs of unchanged context rows. A relaxed match must not rewrite them. */
	context?: { before: number; after: number }[];
	/** Lines as they are now (context and removed). */
	before: string[];
	/** Lines as they should be (context and added). */
	after: string[];
	/** The hunk is anchored at the end of the file. */
	endOfFile: boolean;
}

/** Parses a Codex-style patch. */
export function parseApplyPatch(
	text: string,
): { ok: true; operations: PatchOperation[] } | { ok: false; error: string } {
	const lines = normalize(text).split("\n");
	let index = lines.findIndex((line) => line.trim().length > 0);
	if (index < 0 || lines[index].trimEnd() !== "*** Begin Patch")
		return { ok: false, error: 'a patch must start with "*** Begin Patch"' };
	index += 1;
	const operations: PatchOperation[] = [];
	while (index < lines.length) {
		const line = lines[index];
		if (line.trimEnd() === "*** End Patch") {
			if (lines.slice(index + 1).some((row) => row.trim().length > 0))
				return { ok: false, error: 'unexpected content after "*** End Patch". Send one patch per call.' };
			return operations.length > 0 ? { ok: true, operations } : { ok: false, error: "the patch has no operations" };
		}
		const add = /^\*\*\* Add File: (.+)$/.exec(line);
		const del = /^\*\*\* Delete File: (.+)$/.exec(line);
		const update = /^\*\*\* Update File: (.+)$/.exec(line);
		const file = add ?? del ?? update;
		if (file && !file[1].trim()) return { ok: false, error: `expected a file path at line ${index + 1}` };
		if (add) {
			const body: string[] = [];
			index += 1;
			while (index < lines.length && !lines[index].startsWith("*** ")) {
				if (!lines[index].startsWith("+"))
					return {
						ok: false,
						error: `added file ${add[1]}: every line must start with "+" (got "${lines[index].slice(0, 40)}")`,
					};
				body.push(lines[index].slice(1));
				index += 1;
			}
			operations.push({ kind: "add", path: add[1].trim(), lines: body });
			continue;
		}
		if (del) {
			operations.push({ kind: "delete", path: del[1].trim() });
			index += 1;
			continue;
		}
		if (update) {
			index += 1;
			let moveTo: string | undefined;
			const move = /^\*\*\* Move to: (.+)$/.exec(lines[index] ?? "");
			if (move) {
				moveTo = move[1].trim();
				if (!moveTo) return { ok: false, error: `update ${update[1]}: expected a destination after Move to` };
				index += 1;
			}
			const hunks: Hunk[] = [];
			let current: Hunk | undefined;
			while (index < lines.length && !/^\*\*\* (Add|Delete|Update) File: |^\*\*\* End Patch/.test(lines[index])) {
				const row = lines[index];
				if (current?.endOfFile) {
					if (row.trim().length > 0)
						return { ok: false, error: `update ${update[1]}: unexpected line after "*** End of File"` };
				} else if (row.startsWith("@@")) {
					current = { header: row.slice(2).trim() || undefined, before: [], after: [], endOfFile: false };
					hunks.push(current);
				} else if (row.trimEnd() === "*** End of File") {
					if (!current || current.before.length + current.after.length === 0)
						return { ok: false, error: `update ${update[1]}: expected hunk lines before "*** End of File"` };
					current.endOfFile = true;
				} else {
					if (!current) {
						current = { before: [], after: [], endOfFile: false };
						hunks.push(current);
					}
					const marker = row[0];
					const body = row.slice(1);
					if (marker === " " || row === "") {
						current.context ??= [];
						current.context.push({ before: current.before.length, after: current.after.length });
						current.before.push(body);
						current.after.push(body);
					} else if (marker === "-") current.before.push(body);
					else if (marker === "+") current.after.push(body);
					else
						return {
							ok: false,
							error: `update ${update[1]}: unexpected line "${row.slice(0, 60)}" (lines start with " ", "-", "+" or "@@")`,
						};
				}
				index += 1;
			}
			if (index === lines.length) break;
			for (const hunk of hunks) {
				const unchanged = hunk.context?.length ?? 0;
				if (hunk.before.length === unchanged && hunk.after.length === unchanged)
					return { ok: false, error: `update ${update[1]}: each hunk must contain an added or removed line` };
			}
			if (hunks.length === 0 && !moveTo) return { ok: false, error: `update ${update[1]} has no hunks` };
			operations.push({ kind: "update", path: update[1].trim(), moveTo, hunks });
			continue;
		}
		if (line.trim().length === 0) {
			index += 1;
			continue;
		}
		return {
			ok: false,
			error: `unexpected line "${line.slice(0, 60)}"; expected "*** Add File:", "*** Update File:", "*** Delete File:" or "*** End Patch"`,
		};
	}
	return { ok: false, error: 'the patch must end with "*** End Patch"' };
}

const LINE_KEYS: Array<(line: string) => string> = [(line) => line, (line) => line.trimEnd(), (line) => line.trim()];

function findSequence(lines: string[], needle: string[], from: number, endOfFile: boolean): number[] {
	if (needle.length === 0) return [endOfFile ? lines.length : from];
	const last = lines.length - needle.length;
	if (last < from) return [];
	for (const key of LINE_KEYS) {
		// Knuth-Morris-Pratt over rows. Reuse matching prefixes after a near miss
		// and detect overlapping occurrences without rescanning the source.
		const pattern = needle.map(key);
		const prefix = new Uint32Array(pattern.length);
		const advance = (size: number, row: string) => {
			while (size && row !== pattern[size]) size = prefix[size - 1];
			return size + Number(row === pattern[size]);
		};
		for (let i = 1; i < pattern.length; i++) prefix[i] = advance(prefix[i - 1], pattern[i]);
		const matches: number[] = [];
		let size = 0;
		for (let row = endOfFile ? last : from; row < lines.length; row++) {
			size = advance(size, key(lines[row]));
			if (size !== pattern.length) continue;
			matches.push(row - size + 1);
			if (matches.length === 2) break;
			size = prefix[size - 1];
		}
		if (matches.length) return matches;
	}
	return [];
}

/** Applies hunks to one file's content, in order. */
export function applyHunks(
	content: string,
	hunks: Hunk[],
	path: string,
): { ok: true; content: string } | { ok: false; error: string } {
	if (!hunks.length) return { ok: true, content };
	const bom = content.startsWith("\ufeff");
	const lines = splitLines(bom ? content.slice(1) : content);
	const terminate = content.endsWith("\n") || !lines.length;
	const endings: string[] = content.match(/\r?\n/g) ?? [];
	if (lines.length > endings.length) endings.push(endings.at(-1) ?? "\n");
	let cursor = 0;
	let shift = 0;
	for (const [number, hunk] of hunks.entries()) {
		let from = cursor;
		if (hunk.header) {
			let anchor = -1;
			for (let index = cursor; index < lines.length; index++) {
				if (!lines[index].includes(hunk.header)) continue;
				if (anchor !== -1)
					return {
						ok: false,
						error: `${path}: hunk ${number + 1} has an ambiguous @@ anchor. Supply a unique source line.`,
					};
				anchor = index;
			}
			if (anchor === -1)
				return {
					ok: false,
					error: `${path}: hunk ${number + 1} has no matching @@ anchor. Copy an existing source line.`,
				};
			from = anchor;
		}
		const [start, other] = findSequence(lines, hunk.before, from, hunk.endOfFile);
		if (other !== undefined) {
			return {
				ok: false,
				error: `${path}: hunk ${number + 1} is ambiguous at lines ${start + shift + 1} and ${other + shift + 1}. Add unchanged context or a unique @@ anchor.`,
			};
		}
		if (start === undefined) {
			const preview = textPrefix(hunk.before.slice(0, 3).join("\\n"), 160);
			return {
				ok: false,
				error: `${path}: hunk ${number + 1} does not match the file (looked for "${preview}"). Read the file again and copy the context exactly.`,
			};
		}
		const replacement = [...hunk.after];
		const local = endings[start] ?? endings[start - 1] ?? "\n";
		const last = Math.max(0, hunk.before.length - 1);
		const breaks = replacement.map((_, index) => endings[start + Math.min(index, last)] ?? local);
		for (const pair of hunk.context ?? []) {
			replacement[pair.after] = lines[start + pair.before];
			breaks[pair.after] = endings[start + pair.before];
		}
		lines.splice(start, hunk.before.length, ...replacement);
		endings.splice(start, hunk.before.length, ...breaks);
		cursor = start + hunk.after.length;
		shift += hunk.before.length - hunk.after.length;
	}
	if (!lines.length) return { ok: true, content: "" };
	if (!terminate && lines.at(-1) !== "") endings[lines.length - 1] = "";
	const prefix = bom && !lines[0].startsWith("\ufeff") ? "\ufeff" : "";
	return { ok: true, content: prefix + lines.map((line, index) => line + endings[index]).join("") };
}

type Location = { absolute: string; relative: string };
type PatchRequest = { operation: PatchOperation; resolved: Location; target?: Location };

function prepareChanges({ operation, resolved, target }: PatchRequest): FileChange[] {
	if (operation.kind === "add") {
		if (existsSync(resolved.absolute)) throw new Error(`${resolved.relative} already exists. Use *** Update File.`);
		return [{ ...resolved, after: operation.lines.length ? `${operation.lines.join("\n")}\n` : "" }];
	}
	const stat = lstatSync(resolved.absolute, { throwIfNoEntry: false });
	if (!stat?.isFile())
		throw new Error(`Cannot ${operation.kind} ${resolved.relative}. Expected an existing regular file.`);
	const source = decodeSource(readFileSync(resolved.absolute), resolved.relative);
	if (!source.ok) throw new Error(source.error);
	const before = source.content;
	if (operation.kind === "delete") return [{ ...resolved, before }];
	const applied = applyHunks(before, operation.hunks, resolved.relative);
	if (!applied.ok) throw new Error(applied.error);
	if (!target) return [{ ...resolved, before, after: applied.content }];
	if (existsSync(target.absolute)) throw new Error(`${target.relative} already exists. Choose a new destination.`);
	return [
		{ ...target, after: applied.content, mode: stat.mode },
		{ ...resolved, before },
	];
}

const applyPatchParameters = obj({
	patch: str({ description: "The full patch text, from *** Begin Patch to *** End Patch." }),
});

export function createApplyPatchTool(ctx: ToolContext): AgentTool<typeof applyPatchParameters, JsonValue | undefined> {
	return {
		name: "apply_patch",
		label: "Apply patch",
		description: `Edit files with a patch. Format:
*** Begin Patch
*** Update File: src/app.ts
@@ function main
 unchanged context line
-old line
+new line
*** Add File: src/new.ts
+file content
*** Delete File: src/old.ts
*** End Patch
Include three lines of context around each change. Use one operation per file and one Update with multiple hunks for separate changes. Move destinations must be new. All files are checked before any is written.`,
		parameters: applyPatchParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof applyPatchParameters>,
			signal,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			if (!params.patch.isWellFormed() || params.patch.includes("\0"))
				return failure("Supply valid Unicode text without NUL.");
			const parsed = parseApplyPatch(params.patch);
			if (!parsed.ok) return failure(parsed.error);
			const requests: PatchRequest[] = [];
			const targets = new Map<string, string>();
			for (const operation of parsed.operations) {
				const resolved = resolveInside(ctx.workspace, operation.path);
				if (!resolved.ok) return failure(resolved.error);
				const target =
					operation.kind === "update" && operation.moveTo
						? resolveInside(ctx.workspace, operation.moveTo)
						: undefined;
				if (target && !target.ok) return failure(target.error);
				for (const path of target ? [resolved, target] : [resolved]) {
					if (targets.has(path.absolute))
						return failure(`Repeated path ${path.relative}. Use one update with multiple hunks.`);
					targets.set(path.absolute, path.relative);
				}
				requests.push({ operation, resolved, target });
			}
			for (const path of targets.keys()) {
				for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
					if (targets.has(parent)) return failure(`${targets.get(parent)} cannot be both a file and a directory.`);
				}
			}
			const request = { tool: "apply_patch", paths: [...targets.keys()] };
			const permission = ctx.sandbox.check(request);
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
				return failure(`not approved: ${permission.reason}`);

			const planned: FileChange[] = [];
			try {
				for (const request of requests) planned.push(...prepareChanges(request));
			} catch (error) {
				return failure(`apply_patch: ${(error as Error).message}`);
			}
			let additions = 0;
			let deletions = 0;
			const report: string[] = [];
			for (const plan of planned) {
				const stat = reviewChange(plan.relative, plan.before ?? "", plan.after ?? "");
				additions += stat.additions;
				deletions += stat.deletions;
				report.push(`${plan.relative}: +${stat.additions} -${stat.deletions}\n${stat.preview}`);
			}
			if (signal?.aborted) return failure("Patch cancelled before saving.");
			try {
				saveEdits(planned);
			} catch (error) {
				return failure(`apply_patch: ${(error as Error).message}`);
			}
			return {
				content: [{ type: "text", text: report.join("\n").trimEnd() }],
				details: toDetails({ files: planned.map((plan) => plan.relative), additions, deletions }),
			};
		},
	};
}

const strReplaceParameters = obj({
	path: str({ description: "File to edit, relative to the workspace." }),
	old: str({ description: "Exact text to replace; must occur exactly once. Include enough context to be unique." }),
	new: str({ description: "Replacement text." }),
});

export function createStrReplaceTool(ctx: ToolContext): AgentTool<typeof strReplaceParameters, JsonValue | undefined> {
	return {
		name: "str_replace",
		label: "Replace",
		description:
			"Replace one exact, unique occurrence of text in a file. Fails when the text is missing or appears more than once; add surrounding lines to make it unique.",
		parameters: strReplaceParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof strReplaceParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const resolved = resolveInside(ctx.workspace, params.path);
			if (!resolved.ok) return failure(resolved.error);
			const request = { tool: "edit", paths: [resolved.absolute] };
			const permission = ctx.sandbox.check(request);
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
				return failure(`not approved: ${permission.reason}`);
			if (!params.old.isWellFormed() || !params.new.isWellFormed() || params.new.includes("\0"))
				return failure("Supply valid Unicode text without NUL.");
			if (!existsSync(resolved.absolute)) return failure(`file not found: ${resolved.relative}`);
			const decoded = decodeSource(readFileSync(resolved.absolute), resolved.relative);
			if (!decoded.ok) return failure(decoded.error);
			const source = decoded.content;
			const before = normalize(source);
			const old = normalize(params.old);
			if (old.length === 0) return failure("old text is empty");
			const first = before.indexOf(old);
			if (first < 0) {
				const hint = closestMatchHint(before, old);
				return failure(
					`the text was not found in ${resolved.relative}; read the file and copy it exactly${hint ? `\nClosest lines:\n${hint}` : ""}`,
				);
			}
			if (before.indexOf(old, first + 1) >= 0) {
				const lineNumbers = occurrenceLines(before, old);
				return failure(
					`the text occurs ${lineNumbers.length} times in ${resolved.relative} (at lines ${lineNumbers.slice(0, 8).join(", ")}); include more surrounding context`,
				);
			}
			const after = applyTextSpans(source, [
				{ start: first, end: first + old.length, replacement: normalize(params.new) },
			]);
			const { preview, ...stat } = reviewChange(resolved.relative, source, after);
			try {
				saveEdits([{ absolute: resolved.absolute, relative: resolved.relative, before: source, after }]);
			} catch (error) {
				return failure(`str_replace: ${(error as Error).message}`);
			}
			return {
				content: [
					{
						type: "text",
						text: `${resolved.relative}: +${stat.additions} -${stat.deletions}\n${preview}`,
					},
				],
				details: toDetails({ path: resolved.relative, ...stat }),
			};
		},
	};
}

function occurrenceLines(text: string, needle: string): number[] {
	const lines: number[] = [];
	let offset = 0;
	let line = 1;
	while (true) {
		const found = text.indexOf(needle, offset);
		if (found < 0) break;
		for (let i = offset; i < found; i++) if (text.charCodeAt(i) === 10) line += 1;
		lines.push(line);
		offset = found + 1;
	}
	return lines;
}

function closestMatchHint(text: string, needle: string): string {
	const targetLine = needle
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!targetLine) return "";
	const tokens = targetLine
		.split(/[^A-Za-z0-9_]+/)
		.filter((token) => token.length >= 2)
		.slice(0, 8);
	const fileLines = text.split("\n");
	let bestIndex = -1;
	let bestScore = 0;
	for (let i = 0; i < fileLines.length; i++) {
		const trimmed = fileLines[i].trim();
		if (!trimmed) continue;
		if (trimmed === targetLine) {
			bestIndex = i;
			bestScore = 1000;
			break;
		}
		let score = 0;
		for (const token of tokens) if (trimmed.includes(token)) score += 1;
		if (score > bestScore) {
			bestScore = score;
			bestIndex = i;
		}
	}
	if (bestIndex < 0 || bestScore === 0) return "";
	const start = Math.max(0, bestIndex - 1);
	const end = Math.min(fileLines.length, bestIndex + 3);
	return fileLines
		.slice(start, end)
		.map((line, idx) => `  L${start + idx + 1}: ${line}`)
		.join("\n");
}
