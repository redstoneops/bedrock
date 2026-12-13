// @bedrock/context: content-addressed artifact store and output truncation.
//
// Large outputs never enter the prompt whole. They are stored as artifacts and
// replaced with a head, a tail and an explicit note telling the reader how to
// query the rest. This is the difference between a 50 MB test log and a usable
// turn.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Id } from "@bedrock/protocol";

export interface TruncationOptions {
	maxLines?: number;
	maxBytes?: number;
	/** Lines kept from the start and end of the output. */
	headLines?: number;
	tailLines?: number;
}

export interface Truncated {
	text: string;
	truncated: boolean;
	head: string;
	tail: string;
	bytes: number;
	lines: number;
	omittedLines: number;
}

// Use byte windows so a single very long line never fills both excerpts.
// Boundary approach inspired by Codex utils/string and oh-my-pi streaming-output.
function windowText(text: string, bytes: number, side: "head" | "tail"): string {
	if (bytes <= 0) return "";
	const data = Buffer.from(side === "head" ? text.slice(0, bytes) : text.slice(-bytes));
	if (data.length <= bytes) return data.toString();
	if (side === "head") {
		let end = bytes;
		while ((data[end] & 0xc0) === 0x80) end--;
		return data.toString("utf8", 0, end);
	}
	let start = data.length - bytes;
	while ((data[start] & 0xc0) === 0x80) start++;
	return data.toString("utf8", start);
}

function countLines(text: string): number {
	let count = 1;
	for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) count++;
	return count;
}

function excerpt(text: string, bytes: number, lines: number, side: "head" | "tail"): string {
	if (lines === 0 || bytes === 0) return "";
	const window = windowText(text, bytes, side);
	const split = window.split("\n");
	return (side === "head" ? split.slice(0, lines) : split.slice(-lines)).join("\n");
}

/** Includes the marker in the byte budget. The original remains available to the caller. */
export function truncateOutput(output: string, options: TruncationOptions = {}): Truncated {
	const maxBytes = Math.max(0, Math.floor(options.maxBytes ?? 32 * 1024));
	const maxLines = Math.max(0, Math.floor(options.maxLines ?? 400));
	const bytes = Buffer.byteLength(output);
	const lines = countLines(output);
	if (bytes <= maxBytes && lines <= maxLines) {
		return { text: output, truncated: false, head: output, tail: output, bytes, lines, omittedLines: 0 };
	}
	const headLines = Math.max(0, Math.min(maxLines, options.headLines ?? Math.ceil(maxLines / 2)));
	const tailLines = Math.max(0, Math.min(maxLines - headLines, options.tailLines ?? Math.floor(maxLines / 2)));
	const note = (omitted: number, dropped = bytes) =>
		`\n... [${omitted} lines / ${dropped} bytes omitted. Use the artifact handle if available.] ...\n`;
	const short = note(lines).length > maxBytes;
	const marker = ".".repeat(Math.min(maxBytes, 3));
	const room = maxBytes - (short ? marker.length : note(lines).length);
	const first = !tailLines ? room : Math.ceil(room / 2);
	let head = excerpt(output, first, headLines, "head");
	const tail = excerpt(output, room - Buffer.byteLength(head), tailLines, "tail");
	if (tailLines && Buffer.byteLength(tail) < room - first)
		head = excerpt(output, room - Buffer.byteLength(tail), headLines, "head");
	const omittedLines = Math.max(0, lines - (head ? countLines(head) : 0) - (tail ? countLines(tail) : 0));
	const dropped = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
	const text = head + (short ? marker : note(omittedLines, dropped)) + tail;
	return { text, truncated: true, head, tail, bytes, lines, omittedLines };
}

export type ArtifactSink = { kind: "file"; root: string } | { kind: "memory" };

export interface StoredArtifact {
	id: Id<"artifact">;
	/** Path relative to the store root (file sinks) or the key (memory sinks). */
	path: string;
	bytes: number;
	mime: string;
	hash: string;
}

/**
 * Stores artifacts by content hash so running the same command twice does not
 * duplicate a log, and the same evidence always has the same handle.
 */
export class ArtifactStore {
	readonly sink: ArtifactSink;
	#memory = new Map<string, string>();

	constructor(sink: ArtifactSink) {
		this.sink = sink;
		if (sink.kind === "file") mkdirSync(sink.root, { recursive: true });
	}

	put(content: string, mime = "text/plain"): StoredArtifact {
		const bytes = Buffer.byteLength(content, "utf8");
		const hash = createHash("sha256").update(content).digest("hex");
		const id = `art_${hash.slice(0, 32)}` as Id<"artifact">;
		const extension = mime === "application/json" ? "json" : mime.startsWith("text/") ? "txt" : "bin";
		const path = `${hash.slice(0, 2)}/${hash}.${extension}`;
		if (this.sink.kind === "memory") {
			this.#memory.set(hash, content);
		} else {
			const absolute = join(this.sink.root, path);
			if (!existsSync(absolute)) {
				mkdirSync(join(this.sink.root, hash.slice(0, 2)), { recursive: true });
				writeFileSync(absolute, content, "utf8");
			}
		}
		return { id, path, bytes, mime, hash };
	}

	/** Looks an artifact up by the `art_…` id handed to models. */
	getById(id: string): string | undefined {
		const prefix = id.replace(/^art_/, "");
		if (!/^[0-9a-f]{8,64}$/.test(prefix)) return undefined;
		if (this.sink.kind === "memory") {
			for (const [hash, content] of this.#memory) if (hash.startsWith(prefix)) return content;
			return undefined;
		}
		const dir = join(this.sink.root, prefix.slice(0, 2));
		if (!existsSync(dir)) return undefined;
		const file = readdirSync(dir).find((name) => name.startsWith(prefix));
		return file ? readFileSync(join(dir, file), "utf8") : undefined;
	}

	get(hash: string): string | undefined {
		if (this.sink.kind === "memory") return this.#memory.get(hash);
		const absolute = join(this.sink.root, hash.slice(0, 2), `${hash}.txt`);
		const json = join(this.sink.root, hash.slice(0, 2), `${hash}.json`);
		if (existsSync(absolute)) return readFileSync(absolute, "utf8");
		if (existsSync(json)) return readFileSync(json, "utf8");
		const bin = join(this.sink.root, hash.slice(0, 2), `${hash}.bin`);
		return existsSync(bin) ? readFileSync(bin, "utf8") : undefined;
	}
}
