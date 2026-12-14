// @bedrock/tools: read, write and hashline edit.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { reviewChange } from "./diff.ts";
import {
	applySection,
	contentTag,
	MAX_TAGGED_LINES,
	normalize,
	parsePatch,
	parseSectionHeader,
	renderTaggedFile,
	sectionHeader,
} from "./hashline.ts";
import { type FileEdit, saveEdits } from "./save-edits.ts";
import {
	decodeSource,
	failure,
	readTextFile,
	resolveInside,
	type ToolContext,
	textPrefix,
	toDetails,
} from "./types.ts";

const READ_DESCRIPTION = `Read a text file. Lines are numbered and the first line is a section header with a content tag, for example:

¶src/app.ts#A3F1
1:const x = 1;

The numbers and colons mark positions. Omit them from replacement text. Use the tag when editing. After a change, read again or use the latest saved tag. Use offset and limit for large files. The tag covers the whole file.`;

const readParameters = obj({
	path: str({ description: "Path relative to the workspace, or absolute inside it." }),
	offset: opt(int({ description: "0-based line to start from.", minimum: 0 })),
	limit: opt(int({ description: `Maximum lines to return (default and max ${MAX_TAGGED_LINES}).`, minimum: 1 })),
});

export function createReadTool(ctx: ToolContext): AgentTool<typeof readParameters, JsonValue | undefined> {
	return {
		name: "read",
		label: "Read",
		description: READ_DESCRIPTION,
		parameters: readParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof readParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			// Compute the tag and line window before applying the model's output limit.
			const file = readTextFile(ctx.workspace, params.path, Number.POSITIVE_INFINITY);
			if (!file.ok) return failure(file.error);
			const rendered = renderTaggedFile(file.relative, file.content, { offset: params.offset, limit: params.limit });
			const limit = rendered.text.indexOf("\n") + 1 + (ctx.maxReadChars ?? 400_000);
			const clipped = rendered.text.length > limit;
			const output = clipped
				? `${textPrefix(rendered.text, limit)}\n... (output clipped, read with offset) ...`
				: rendered.text;
			return {
				content: [{ type: "text", text: output }],
				details: toDetails({
					path: file.relative,
					tag: rendered.tag,
					lines: rendered.totalLines,
					truncated: rendered.truncated || clipped,
				}),
			};
		},
	};
}

const WRITE_DESCRIPTION = `Write a whole file. Replacing an existing file requires ¶path#TAG as the first line of content. Copy the exact header from read or the latest successful write, edit or code. Example for an existing file:

¶src/app.ts#A3F1
export const x = 1;

For a new file, send plain content or a ¶path header without a tag. Omit line numbers. Terminate a header with a newline. An empty body clears the file. Prefer edit or code for partial changes. Returns the saved header.`;

const writeParameters = obj({
	path: str({ description: "Path relative to the workspace." }),
	content: str({ description: "Existing file requires ¶path#TAG, a newline, then the complete unnumbered body." }),
});

export function createWriteTool(ctx: ToolContext): AgentTool<typeof writeParameters, JsonValue | undefined> {
	return {
		name: "write",
		label: "Write",
		description: WRITE_DESCRIPTION,
		parameters: writeParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof writeParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const resolved = resolveInside(ctx.workspace, params.path);
			if (!resolved.ok) return failure(resolved.error);
			const permission = ctx.sandbox.check({ tool: "write", paths: [resolved.absolute] });
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (
				permission.effect === "ask" &&
				!(ctx.onPermission && (await ctx.onPermission({ tool: "write", paths: [resolved.absolute] }, permission)))
			) {
				return failure(`not approved: ${permission.reason}`);
			}

			// The patch body is the header line plus unnumbered content.
			if (!params.content.isWellFormed() || params.content.includes("\0"))
				return failure("Supply valid Unicode text without NUL.");
			const normalized = normalize(params.content);
			const header = parseSectionHeader(normalized.split("\n")[0] ?? "");
			let body = normalized;
			let tag: string | undefined;
			if (header && (header.path === params.path || header.path === resolved.relative)) {
				const separator = normalized.indexOf("\n");
				if (separator < 0) return failure("Missing body. End the header with a newline before the file content.");
				body = normalized.slice(separator + 1);
				tag = header.tag;
			}
			let oldText = "";
			const created = !existsSync(resolved.absolute);
			if (!created) {
				const source = decodeSource(readFileSync(resolved.absolute), resolved.relative);
				if (!source.ok) return failure(source.error);
				oldText = normalize(source.content);
				if (!tag)
					return failure(
						`${resolved.relative} exists. Read it first and copy ¶${resolved.relative}#TAG as the first line of content. Use edit for partial changes.`,
					);
				const current = contentTag(oldText);
				if (tag !== current)
					return failure(
						`${resolved.relative} changed since it was read (expected #${tag}, current #${current}). Re-read and retry.`,
					);
			}
			const next = !body || body.endsWith("\n") ? body : `${body}\n`;
			mkdirSync(dirname(resolved.absolute), { recursive: true });
			writeFileSync(resolved.absolute, next, "utf8");
			// Reusable post-write headers follow the idea in oh-my-pi tools/write.ts (MIT).
			const savedTag = contentTag(next);
			const { preview, ...stat } = reviewChange(resolved.relative, oldText, next);
			return {
				content: [
					{
						type: "text",
						text: `${sectionHeader(resolved.relative, savedTag)}\nwrote ${resolved.relative} (+${stat.additions} -${stat.deletions})\n${preview}`,
					},
				],
				details: toDetails({ path: resolved.relative, tag: savedTag, ...stat, created }),
			};
		},
	};
}

const EDIT_DESCRIPTION = `Edit files with hashline operations. Start with a section header carrying the tag from read or your latest saved change, then operations against the original line numbers:

¶src/app.ts#A3F1
PUT 12.=14
  const renamed = 1;
CUT 20*=24*
PUT 30.<
  // inserted before line 30

Operations:
- PUT N replaces one line. PUT 12.=14 replaces lines 12 through 14 with the following text
- PUT N.< and PUT N.> insert before or after line N (also .<M / .>M for a range)
- PUT .> appends to the end of the file
- CUT N deletes one line. CUT 20*=24* deletes lines 20 through 24. No text follows CUT
- INS.PRE N / INS.POST N insert before or after line N

All line numbers refer to the file as you read it; operations do not shift each other. Use one section per file. Keep insertions on the outer edges of any replaced range. If the file changed since the read the whole patch is rejected.`;

const editParameters = obj({
	patch: str({ description: "One string containing all ¶path#TAG sections and their PUT/CUT/INS operations." }),
	reason: opt(str({ description: "Why this edit is needed, in one sentence." })),
});

export function createEditTool(ctx: ToolContext): AgentTool<typeof editParameters, JsonValue | undefined> {
	return {
		name: "edit",
		label: "Edit",
		description: EDIT_DESCRIPTION,
		parameters: editParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof editParameters>,
			signal,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			if (!params.patch.isWellFormed() || params.patch.includes("\0"))
				return failure("Supply valid Unicode text without NUL.");
			const parsed = parsePatch(params.patch);
			if (!parsed.ok) return failure(parsed.error);

			// Validate every section before writing anything, so a bad section leaves all files untouched.
			const planned: FileEdit[] = [];
			const targets = new Set<string>();
			for (const section of parsed.sections) {
				const resolved = resolveInside(ctx.workspace, section.path);
				if (!resolved.ok) return failure(resolved.error);
				if (targets.has(resolved.absolute))
					return failure(
						`Repeated file ${resolved.relative}. Put all operations for one path in a single section.`,
					);
				targets.add(resolved.absolute);
				const permission = ctx.sandbox.check({ tool: "edit", paths: [resolved.absolute] });
				if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
				if (
					permission.effect === "ask" &&
					!(ctx.onPermission && (await ctx.onPermission({ tool: "edit", paths: [resolved.absolute] }, permission)))
				) {
					return failure(`not approved: ${permission.reason}`);
				}
				if (!existsSync(resolved.absolute)) return failure(`file not found: ${resolved.relative}`);
				const source = decodeSource(readFileSync(resolved.absolute), resolved.relative);
				if (!source.ok) return failure(source.error);
				const before = source.content;
				const applied = applySection(before, section);
				if (!applied.ok) {
					const fresh = currentHeader(ctx.workspace, resolved.relative);
					return failure(fresh ? `${applied.error}\nCurrent header: ${fresh}` : applied.error);
				}
				planned.push({
					absolute: resolved.absolute,
					relative: resolved.relative,
					before,
					after: applied.content,
				});
			}

			// Keep all headers above the diffs so a long first patch cannot hide another saved tag.
			const tags = Object.fromEntries(planned.map((plan) => [plan.relative, contentTag(plan.after)]));
			const headers = Object.entries(tags).map(([path, tag]) => sectionHeader(path, tag));
			let report = `${headers.join("\n")}\n`;
			let additions = 0;
			let deletions = 0;
			for (const plan of planned) {
				const change = reviewChange(plan.relative, plan.before, plan.after);
				additions += change.additions;
				deletions += change.deletions;
				report += `${plan.relative}: +${change.additions} -${change.deletions}\n${change.preview}`;
			}
			if (signal?.aborted) return failure("Edit cancelled before saving.");
			try {
				saveEdits(planned);
			} catch (error) {
				return failure(`edit: ${(error as Error).message}`);
			}
			return {
				content: [{ type: "text", text: report.trimEnd() }],
				details: toDetails({
					files: planned.map((plan) => plan.relative),
					tags,
					...(planned.length === 1 ? { tag: tags[planned[0].relative] } : {}),
					additions,
					deletions,
				}),
			};
		},
	};
}

/** Extracts the current section header for files named in an edit, for error recovery messages. */
export function currentHeader(workspace: string, path: string): string | undefined {
	const resolved = resolveInside(workspace, path);
	if (!resolved.ok || !existsSync(resolved.absolute)) return undefined;
	return sectionHeader(resolved.relative, contentTag(readFileSync(resolved.absolute, "utf8")));
}

/** Removes a file. Kept out of the model surface unless a tool explicitly needs it (tests). */
export function removeForTest(path: string): void {
	if (existsSync(path)) rmSync(path);
}
