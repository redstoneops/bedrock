// Shared JSONL prompt history. The editor receives the most recent 1,000 distinct
// consecutive entries. A torn final row never consumes the next submission.
import { randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultAuthPath } from "@bedrock/ai";

const LIMIT = 1000;
const MAX_PROMPT = 20_000;

export function historyPath(): string {
	return join(dirname(defaultAuthPath()), "history.jsonl");
}

function historyFile(path: string): boolean {
	const entry = lstatSync(path, { throwIfNoEntry: false });
	return !entry || entry.isFile();
}

function readJournal(path: string) {
	let raw = "";
	try {
		if (historyFile(path)) raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const lines = raw.split("\n");
	const missingBreak = raw.length > 0 && !raw.endsWith("\n");
	const rows = lines.length - (missingBreak ? 0 : 1);
	const recent: string[] = [];
	for (let i = lines.length - 1; i >= 0 && recent.length < LIMIT; i--) {
		if (!lines[i]) continue;
		try {
			const value: unknown = JSON.parse(lines[i]);
			if (typeof value === "string" && value.trim() && recent.at(-1) !== value) recent.push(value);
		} catch {
			// Leave earlier valid rows available after a partial write.
		}
	}
	return { entries: recent.reverse(), rows, missingBreak };
}

/** Oldest first, consecutive duplicates collapsed. A broken history must not prevent startup. */
export function loadHistory(path = historyPath()): string[] {
	try {
		return readJournal(path).entries;
	} catch {
		return [];
	}
}

function replaceJournal(path: string, entries: string[]) {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temp, path);
	} finally {
		try {
			unlinkSync(temp);
		} catch {
			/* Renamed, or the file could not be created. */
		}
	}
}

/** Append one complete record. Compact by rows on disk, independently of the display window. */
export function appendHistory(text: string, path = historyPath()): void {
	const value = text.trim();
	if (!value || value.length > MAX_PROMPT) return;
	try {
		if (!historyFile(path)) return;
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		// Hold a cross-process writer lock over read / deduplication / rename. The
		// sidecar never stores prompts and survives journal replacement. SQLite
		// releases the reservation if the process exits halfway through a write.
		const lock = new DatabaseSync(`${path}.lock`, { timeout: 250 });
		try {
			lock.exec("BEGIN IMMEDIATE");
			const { entries, rows, missingBreak } = readJournal(path);
			const duplicate = entries.at(-1) === value;
			if (rows >= LIMIT * 2) {
				if (!duplicate) entries.push(value);
				replaceJournal(path, entries.slice(-LIMIT));
			} else if (!duplicate) {
				appendFileSync(path, `${missingBreak ? "\n" : ""}${JSON.stringify(value)}\n`, { mode: 0o600 });
			}
		} finally {
			lock.close();
		}
	} catch {
		// History is a convenience. An unwritable home must not break a session.
	}
}
