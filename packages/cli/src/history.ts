// Prompt history shared by every Bedrock session, so ↑ recalls what you typed yesterday.
//
// One JSON string per line in ~/.bedrock/history.jsonl (owner-only). Answers to
// questions and secrets never reach it: the TUI only reports submitted prompts and commands.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultAuthPath } from "@bedrock/ai";

const LIMIT = 1000;

export function historyPath(): string {
	return join(dirname(defaultAuthPath()), "history.jsonl");
}

/** Oldest first, consecutive duplicates collapsed, at most the last 1000 entries. */
export function loadHistory(path = historyPath()): string[] {
	if (!existsSync(path)) return [];
	const entries: string[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line) continue;
		try {
			const value = JSON.parse(line) as unknown;
			if (typeof value === "string" && value.trim() && entries.at(-1) !== value) entries.push(value);
		} catch {
			// A torn last line from a crash is skipped, not fatal.
		}
	}
	return entries.slice(-LIMIT);
}

/** Appends one entry; compacts the file when it grows well past the limit. */
export function appendHistory(text: string, path = historyPath()): void {
	const value = text.trim();
	if (!value || value.length > 20_000) return;
	try {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		const existing = loadHistory(path);
		if (existing.at(-1) === value) return;
		if (existing.length >= LIMIT * 2) {
			writeFileSync(
				path,
				`${[...existing.slice(-LIMIT), value].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
				{
					mode: 0o600,
				},
			);
			return;
		}
		appendFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	} catch {
		// History is a convenience; a read-only home must not break a session.
	}
}
