// @bedrock/tools: structural symbol outline for fast orientation in large files.
//
// Extracts declarations (functions, classes, interfaces, types, structs, impls,
// Python defs, Lean theorems/lemmas/defs) with 1-based line numbers and the
// file's ¶path#TAG hashline header so workers locate symbols without reading whole files.

import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { contentTag, normalize, sectionHeader, splitLines } from "./hashline.ts";
import { failure, readTextFile, type ToolContext, toDetails } from "./types.ts";

export interface SymbolItem {
	line: number;
	text: string;
}

// A method can span multiple lines, but a bare call such as invoke( is not a
// declaration. Look ahead only as far as a short parameter list and its body.
function methodAt(lines: string[], index: number): boolean {
	const raw = lines[index].trimStart();
	if (/^(?:if|for|while|switch|catch|with|return|throw|new|await)\b/.test(raw)) return false;
	const signature =
		/^(?:(?:public|private|protected|static|async|override|get|set)\s+)*\*?\s*#?[A-Za-z_$][\w$]*(?:<[^;{}()]+>)?\s*\(/.exec(
			raw,
		);
	if (!signature) return false;
	let depth = 1;
	for (let i = index; i < Math.min(index + 10, lines.length); i++) {
		const line = i === index ? raw.slice(signature[0].length) : lines[i];
		if (line.length > 300) return false;
		for (let cursor = 0; cursor < line.length; cursor++) {
			if (line[cursor] === "(") depth++;
			if (line[cursor] === ")" && --depth === 0) return /^\s*(?::\s*[^=;{]+)?\s*\{/.test(line.slice(cursor + 1));
		}
	}
	return false;
}

const SYMBOL_PATTERNS: RegExp[] = [
	// TS / JS
	/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\b/,
	/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\b/,
	/^\s*(?:export\s+)?(?:interface|enum)\s+[A-Za-z_]/,
	/^\s*(?:export\s+)?(?:const|let)\s+[A-Za-z_$][\w$]*\s*(?::[^;]+?)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>/,
	/^\s*(?:(?:export|pub(?:\([^)]*\))?)\s+)?type\s+[A-Za-z_$][\w$]*(?![\w$]|\s*(?:,|\bas\b))/,
	// Python
	/^\s*(?:async\s+)?def\s+[A-Za-z_]/,
	/^\s*class\s+[A-Za-z_]/,
	// Rust / Go
	/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)\s+[A-Za-z_]/,
	/^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]/,
	// Lean / Coq / Theorem provers
	/^\s*(?:private\s+|protected\s+)?(?:noncomputable\s+)?(?:theorem|lemma|def|abbrev|inductive|structure|class|instance|axiom|example)\s+[^\s:]+/,
	// Markdown headings (for specs / docs / skills)
	/^#{1,3}\s+\S/,
];

// Keep the public helper and the paged tool on the same symbol detector.
function* symbolsFrom(lines: string[], offset: number, query?: string): Generator<SymbolItem> {
	const needle = query?.trim().toLowerCase();
	for (let i = offset; i < lines.length; i++) {
		const raw = lines[i] ?? "";
		if (raw.length > 300 || (needle && !raw.toLowerCase().includes(needle))) continue;
		if (SYMBOL_PATTERNS.some((pattern) => pattern.test(raw)) || methodAt(lines, i))
			yield { line: i + 1, text: raw.trimEnd().slice(0, 140) };
	}
}

/** Extracts structural outline lines with 1-based line numbers. */
export function extractSymbols(content: string, maxSymbols = 250): SymbolItem[] {
	const out: SymbolItem[] = [];
	for (const item of symbolsFrom(splitLines(normalize(content)), 0)) {
		if (out.length >= maxSymbols) break;
		out.push(item);
	}
	return out;
}

const OUTLINE_DESCRIPTION = `List declarations and headings with 1-based line numbers and a whole-file ¶path#TAG header. Filter by query, page with offset or read a specific range after locating a symbol. This is a line-based heuristic.`;

const outlineParameters = obj({
	path: str({ description: "File path relative to the workspace, or absolute inside it." }),
	maxSymbols: opt(int({ description: "Maximum symbols to return (default 200).", minimum: 1, maximum: 1000 })),
	query: opt(str({ description: "Case-insensitive substring in a declaration or heading." })),
	offset: opt(int({ description: "0-based line to start from, as in read.", minimum: 0 })),
});

export function createOutlineTool(ctx: ToolContext): AgentTool<typeof outlineParameters, JsonValue | undefined> {
	return {
		name: "outline",
		label: "Outline",
		description: OUTLINE_DESCRIPTION,
		parameters: outlineParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof outlineParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			// Bound the result, not the input used to validate future edits.
			const file = readTextFile(ctx.workspace, params.path, Number.POSITIVE_INFINITY);
			if (!file.ok) return failure(file.error);
			const normalized = normalize(file.content);
			const lines = splitLines(normalized);
			const tag = contentTag(normalized);
			const header = `${sectionHeader(file.relative, tag)} (${lines.length} lines)`;
			const result: string[] = [];
			let bytes = Buffer.byteLength(header);
			let nextOffset: number | undefined;
			for (const item of symbolsFrom(lines, params.offset ?? 0, params.query)) {
				const row = `${item.line}:${item.text}`;
				bytes += Buffer.byteLength(row) + 1;
				if (result.length >= Math.min(params.maxSymbols ?? 200, 298) || bytes > 23900) {
					nextOffset = item.line - 1;
					break;
				}
				result.push(row);
			}
			const symbols = result.length;
			if (nextOffset !== undefined) result.push(`... more symbols available, continue with offset ${nextOffset}`);
			if (!result.length) result.push("(no matching symbols detected in this range, try grep or read)");
			return {
				content: [{ type: "text", text: [header, ...result].join("\n") }],
				details: toDetails({
					path: file.relative,
					tag,
					lines: lines.length,
					symbols,
					truncated: nextOffset !== undefined,
					...(nextOffset !== undefined ? { nextOffset } : {}),
				}),
			};
		},
	};
}
