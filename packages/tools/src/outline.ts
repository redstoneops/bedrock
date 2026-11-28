// @bedrock/tools: structural symbol outline for fast orientation in large files.
//
// Extracts declarations (functions, classes, interfaces, types, structs, impls,
// Python defs, Lean theorems/lemmas/defs) with 1-based line numbers and the
// file's ¶path#TAG hashline header so workers locate symbols without reading whole files.

import { truncateOutput } from "@bedrock/context";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { contentTag, normalize, sectionHeader, splitLines } from "./hashline.ts";
import { failure, readTextFile, type ToolContext, toDetails } from "./types.ts";

export interface SymbolItem {
	line: number;
	text: string;
}

const SYMBOL_PATTERNS: RegExp[] = [
	// TS / JS
	/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\b/,
	/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\b/,
	/^\s*(?:export\s+)?(?:interface|type|enum)\s+[A-Za-z_]/,
	/^\s*(?:export\s+)?(?:const|let)\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_][A-Za-z0-9_]*)\s*=>/,
	/^\s*(?:public|private|protected|static|async|override|\*)*(?:[A-Za-z_#][A-Za-z0-9_]*)\s*\([^;{}]*\)\s*(?::\s*[^=;{]+)?\{/,
	// Python
	/^\s*(?:async\s+)?def\s+[A-Za-z_]/,
	/^\s*class\s+[A-Za-z_]/,
	// Rust / Go
	/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|mod|type)\s+[A-Za-z_]/,
	/^\s*func\s+(?:\([^)]+\)\s*)?[A-Za-z_]/,
	// Lean / Coq / Theorem provers
	/^\s*(?:private\s+|protected\s+)?(?:noncomputable\s+)?(?:theorem|lemma|def|abbrev|inductive|structure|class|instance|axiom|example)\s+[^\s:]+/,
	// Markdown headings (for specs / docs / skills)
	/^#{1,3}\s+\S/,
];

/** Extracts structural outline lines with 1-based line numbers. */
export function extractSymbols(content: string, maxSymbols = 250): SymbolItem[] {
	const lines = splitLines(normalize(content));
	const out: SymbolItem[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i] ?? "";
		if (raw.length > 300) continue;
		if (SYMBOL_PATTERNS.some((pattern) => pattern.test(raw))) {
			out.push({ line: i + 1, text: raw.trimEnd().slice(0, 140) });
			if (out.length >= maxSymbols) break;
		}
	}
	return out;
}

const OUTLINE_DESCRIPTION = `List the structural symbols (functions, classes, types, methods, theorems, headings) in a file with 1-based line numbers and the file's ¶path#TAG header.
Use this to orient inside large files cheaply before calling \`read\` on specific line ranges or \`edit\`.`;

const outlineParameters = obj({
	path: str({ description: "File path relative to the workspace, or absolute inside it." }),
	maxSymbols: opt(int({ description: "Maximum symbols to return (default 200).", minimum: 1, maximum: 1000 })),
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
			const file = readTextFile(ctx.workspace, params.path, ctx.maxReadChars ?? 600_000);
			if (!file.ok) return failure(file.error);
			const normalized = normalize(file.content);
			const totalLines = splitLines(normalized).length;
			const tag = contentTag(normalized);
			const header = sectionHeader(file.relative, tag);
			const symbols = extractSymbols(normalized, params.maxSymbols ?? 200);
			const body =
				symbols.length > 0
					? symbols.map((item) => `${item.line}:${item.text}`).join("\n")
					: "(no structural symbols detected; use read with offset/limit)";
			const truncated = truncateOutput(`${header} (${totalLines} lines)\n${body}`, {
				maxLines: 300,
				maxBytes: 24_000,
			});
			return {
				content: [{ type: "text", text: truncated.text }],
				details: toDetails({ path: file.relative, tag, lines: totalLines, symbols: symbols.length }),
			};
		},
	};
}
