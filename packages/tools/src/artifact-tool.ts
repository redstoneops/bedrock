// @bedrock/tools: reading stored outputs by handle, so truncation never loses information.

import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, type ToolContext, toDetails } from "./types.ts";

const artifactParameters = obj({
	id: str({ description: "The artifact handle, e.g. art_3f2a… from a truncated tool result." }),
	pattern: opt(str({ description: "Regular expression; return only matching lines (with line numbers)." })),
	offset: opt(int({ description: "0-based source line to start at, including for pattern searches.", minimum: 0 })),
	column: opt(int({ description: "Continuation column from a clipped line. Use with its offset.", minimum: 0 })),
	limit: opt(int({ description: "Maximum lines to return (default 200).", minimum: 1, maximum: 2000 })),
});

export function createArtifactTool(ctx: ToolContext): AgentTool<typeof artifactParameters, JsonValue | undefined> {
	return {
		name: "artifact",
		label: "Artifact",
		description:
			"Read or grep a stored tool output by its handle. Long command and check outputs are truncated in the conversation and kept in full as artifacts; query them here instead of re-running the command.",
		parameters: artifactParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof artifactParameters>,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const content = ctx.artifacts.getById(params.id);
			if (content === undefined) return failure(`no artifact ${params.id}`);
			const lines = content.split("\n");
			const offset = params.offset ?? 0;
			const limit = params.limit ?? 200;
			let regex: RegExp | undefined;
			try {
				if (params.pattern) regex = new RegExp(params.pattern);
			} catch (error) {
				return failure(`invalid pattern: ${(error as Error).message}`);
			}
			const shown: string[] = [];
			let bytes = 0;
			let next: { offset: number; column?: number } | undefined;
			let matched = 0;
			for (let index = offset; index < lines.length; index++) {
				const line = lines[index];
				if (regex && !regex.test(line)) continue;
				matched++;
				if (next) continue;
				if (shown.length >= limit) {
					next = { offset: index };
					continue;
				}
				const column = index === offset ? (params.column ?? 0) : 0;
				if (column > line.length || (column && /[\uDC00-\uDFFF]/.test(line[column] ?? "")))
					return failure("invalid column. Use the last continuation offset and column together.");
				const prefix = `${index + 1}:`;
				const room = 31_850 - bytes - prefix.length - 1;
				if (room < 4) {
					next = { offset: index };
					continue;
				}
				// A byte-sized output buffer accepts only whole UTF-8 code points.
				const rest = line.slice(column);
				const part = Buffer.byteLength(rest) <= room ? rest : prefixWithin(rest, room);
				shown.push(prefix + part);
				bytes += prefix.length + Buffer.byteLength(part) + 1;
				if (part.length < rest.length) next = { offset: index, column: column + part.length };
			}
			const note =
				next && (regex || next.column || shown.length < limit)
					? `\n... continue with offset=${next.offset}${next.column ? ` column=${next.column}` : ""}`
					: "";
			return {
				content: [{ type: "text", text: `${shown.join("\n") || "(no matching lines)"}${note}` }],
				details: toDetails({ lines: lines.length, matched, ...(next ? { next } : {}) }),
			};
		},
	};
}

function prefixWithin(text: string, maxBytes: number): string {
	const window = Buffer.allocUnsafe(maxBytes);
	return window.toString("utf8", 0, window.write(text));
}
