// @bedrock/tools: a single-file change with one reason and one reviewable diff.

import { randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { AgentTool, AgentToolParams } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import { applyTextSpans, exactStart } from "./exact.ts";
import { contentTag, normalize, sectionHeader } from "./hashline.ts";
import { failure, resolveInside, type ToolContext, text, textPrefix } from "./types.ts";

const codeParameters = obj({
	reason: str({ description: "Why this change is needed, in one sentence." }),
	path: str({ description: "One file inside the workspace." }),
	content: opt(str({ description: "New file only. Exact contents, no header or line numbers." })),
	tag: opt(
		str({
			description: "Existing file only. Copy the tag after # from read or the last successful write, edit or code.",
		}),
	),
	edits: opt(
		arr(
			obj({
				old: str({ description: "Exact text occurring once in the original file or on the selected line." }),
				new: str({ description: "Literal replacement. Use an empty string to delete." }),
				line: opt(
					int({ minimum: 1, description: "1-based original line where old starts. Use for repeated text." }),
				),
			}),
			{ description: "Existing file only. Non-overlapping changes, all against the same read." },
		),
	),
	dryRun: opt(bool({ description: "Preview the diff without writing. Defaults to false." })),
});

type CodeParams = AgentToolParams<typeof codeParameters>;
const MAX_BYTES = 10 * 1024 * 1024;

function replaceSpans(source: string, edits: NonNullable<CodeParams["edits"]>): string {
	const view = normalize(source);
	const spans = edits
		.map((edit, index) => {
			const label = `edit ${index + 1}`;
			if (!edit.old || typeof edit.new !== "string")
				throw new Error(`${label}: supply non-empty old and a literal new string`);
			if (!edit.old.isWellFormed() || !edit.new.isWellFormed())
				throw new Error(`${label}: supply valid Unicode text.`);
			const old = normalize(edit.old);
			const start = exactStart(view, old, label, edit.line);
			return { start, end: start + old.length, replacement: normalize(edit.new), label };
		})
		.sort((a, b) => a.start - b.start);

	for (let index = 1; index < spans.length; index++) {
		const previous = spans[index - 1],
			current = spans[index];
		if (current.start < previous.end) {
			throw new Error(
				`${current.label}: overlapping edits with ${previous.label}. Combine them into one replacement.`,
			);
		}
	}
	return applyTextSpans(source, spans);
}

// Check every component, including dangling links and parents of new files.
function inspect(workspace: string, relative: string) {
	let path = workspace;
	for (const part of relative.split("/")) {
		path = join(path, part);
		if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error("code does not follow symlinks");
	}
	return lstatSync(path, { throwIfNoEntry: false });
}

function save(path: string, before: string, after: string, mode?: number) {
	const directory = dirname(path);
	if (mode === undefined) {
		mkdirSync(directory, { recursive: true });
		writeFileSync(path, after, { flag: "wx" });
		return;
	}
	accessSync(path, constants.W_OK);
	const temp = join(directory, `.bedrock-${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
		chmodSync(temp, mode & 0o777);
		if (readFileSync(path, "utf8") !== before)
			throw new Error("File changed while preparing the edit. Re-read and retry.");
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function createCodeTool(ctx: ToolContext): AgentTool<typeof codeParameters, JsonValue | undefined> {
	return {
		name: "code",
		label: "Code",
		description:
			"Create one new file with content, or read an existing file and send its tag plus edits [{old,new,line?}]. Each old must match uniquely. Set line for repeated text. Returns a unified diff and a fresh tag after saving. Use dryRun to preview.",
		parameters: codeParameters,
		execute: async (_id, params, signal) => {
			if (!params.reason?.trim()) return failure("Supply a reason for this change.");
			if (!params.path?.trim() || /[\r\n\0]/.test(params.path)) return failure("Supply a valid file path.");
			const resolved = resolveInside(ctx.workspace, params.path);
			if (!resolved.ok) return failure(resolved.error);
			const { absolute, relative } = resolved;
			const creating = params.content !== undefined;
			if (creating ? params.edits !== undefined || params.tag !== undefined : !params.edits?.length || !params.tag)
				return failure(
					"Use content alone for a new file, or tag and a non-empty edits array for an existing file.",
				);
			const request = { tool: "code", paths: [absolute] };
			const permission = ctx.sandbox.check(request);
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (permission.effect === "ask" && !(await ctx.onPermission?.(request, permission)))
				return failure(`not approved: ${permission.reason}`);

			try {
				if (signal?.aborted) return failure("Code change cancelled.");
				const file = inspect(ctx.workspace, relative);
				if (creating && file) return failure(`${relative} already exists. Read it and supply tag and edits.`);
				if (!creating && !file?.isFile()) return failure(`${relative} is not an existing regular file.`);
				if (file && (file.size > MAX_BYTES || file.nlink > 1))
					return failure("Use a regular text file up to 10 MiB without hard links.");
				const before = file
					? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(absolute))
					: "";
				if (before.includes("\0")) return failure("Cannot edit a binary file.");
				if (file && params.tag?.replace(/^#/, "").toUpperCase() !== contentTag(before))
					return failure(`${relative} changed since read. Re-read and retry.`);
				const after = params.content ?? replaceSpans(before, params.edits ?? []);
				if (!after.isWellFormed()) return failure("Supply valid Unicode text.");
				if (after.includes("\0") || Buffer.byteLength(after) > MAX_BYTES)
					return failure("Supply UTF-8 text up to 10 MiB.");
				if (file && after === before) return failure("No change. The result matches the original file.");

				// Bound the Myers search on rewrites. Pure additions and deletions need no search.
				const patch = structuredPatch(
					file ? `a/${relative}` : "/dev/null",
					`b/${relative}`,
					before,
					after,
					undefined,
					undefined,
					{
						context: 3,
						maxEditLength: before && after ? 2048 : Number.MAX_SAFE_INTEGER,
					},
				);
				if (!patch) return failure("Diff too large. Split the edits into smaller changes and retry.");
				let additions = 0;
				let deletions = 0;
				for (const hunk of patch.hunks)
					for (const line of hunk.lines) {
						if (line.startsWith("+")) additions++;
						if (line.startsWith("-")) deletions++;
					}
				const diff = formatPatch(patch, FILE_HEADERS_ONLY);
				const artifact = diff.length > 24000 ? ctx.artifacts.put(diff) : undefined;
				const excerpt = artifact ? `${textPrefix(diff, 24000)}\n[full diff: ${artifact.id}]` : diff;
				const dryRun = params.dryRun ?? false;
				if (!dryRun) save(absolute, before, after, file?.mode);
				const tag = dryRun ? (file ? contentTag(before) : undefined) : contentTag(after);
				const action = dryRun ? "preview" : creating ? "created" : "edited";
				const header = dryRun ? "" : `${sectionHeader(relative, tag)}\n`;
				return text(`${header}${action} ${relative} (+${additions} -${deletions})\n${excerpt}`, {
					path: relative,
					tag,
					created: creating && !dryRun,
					dryRun,
					additions,
					deletions,
					artifactId: artifact?.id,
				});
			} catch (error) {
				return failure(`code: ${(error as Error).message}`);
			}
		},
	};
}
