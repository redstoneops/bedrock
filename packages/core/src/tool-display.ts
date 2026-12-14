// Display data is derived from a tool's public output independently of its model-facing result.
import { stripVTControlCharacters } from "node:util";
import { failureRows } from "@bedrock/protocol";
import { redact } from "@bedrock/sandbox";
import { describeToolCall } from "@bedrock/tools";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";

function clean(value: string): string {
	const plain = stripVTControlCharacters(value)
		.replace(/\r\n?/g, "\n")
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (char) => (char === "\n" || char === "\t" ? char : ""));
	return redact(plain).text;
}

function limit(value: string, length: number): string {
	return value.length <= length ? value : `${value.slice(0, length - 1)}…`;
}

/** Bound both unusually long individual lines and the size of a complete card. */
export function toolPreview(result: unknown, live = false, tail = false, failed = false): string[] {
	const record = result as AgentToolResult<unknown> | undefined;
	const raw = (record?.content ?? [])
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n");
	if (!raw.trim()) return [];
	const output = clean(raw).trimEnd();
	if (live)
		return output
			.split("\n")
			.slice(-4)
			.map((line) => limit(line, 240));
	const lines = output.split("\n", tail ? undefined : 81);
	if (tail && failed && lines.length > 80) {
		const picked = failureRows(lines);
		if (picked.some((i) => i >= 51 && i < lines.length - 28)) {
			// Keep context around at most three source rows. The largest case is
			// 38 head + 9 diagnostic + 28 tail + 4 omissions = 79 rows.
			const middle = new Set(picked.flatMap((i) => [i - 1, i, i + 1]));
			const visible: string[] = [];
			let omitted = false;
			for (const [i, row] of lines.entries()) {
				if (i < 38 || middle.has(i) || i >= lines.length - 28) {
					if (omitted) visible.push("… output truncated");
					visible.push(limit(row, 320));
					omitted = false;
				} else omitted = true;
			}
			return visible;
		}
	}
	if (lines.length > 80) {
		const last = tail ? lines.slice(-28) : [];
		lines.splice(79 - last.length, lines.length, "… output truncated", ...last);
	}
	return lines.map((line) => limit(line, 320));
}

export function toolDescription(name: string, input: unknown) {
	const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const label = clean(describeToolCall(name, raw)).replace(/\s+/g, " ");
	const reason =
		typeof raw.reason === "string" ? limit(clean(raw.reason).replace(/\s+/g, " ").trim(), 180) : undefined;
	// The code tool's arguments contain entire source files. Its card carries only metadata and a bounded diff.
	const args =
		name === "code"
			? { path: typeof raw.path === "string" ? clean(raw.path) : "", dryRun: raw.dryRun === true }
			: name === "browser"
				? { action: typeof raw.action === "string" ? clean(raw.action) : "" }
				: raw;
	return { label, args, ...(reason ? { reason } : {}) };
}
