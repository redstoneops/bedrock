import { type Dirent, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** Directory names never worth walking. */
export const SKIP_DIRS = new Set([
	".bedrock",
	".git",
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	".turbo",
	"__pycache__",
	".venv",
	"target",
]);

// Enumerate only as far as the caller needs. A sparse query must not stop after
// scanning an arbitrary number of unrelated source files.
export function* filePaths(root: string, hidden: boolean, skipped: { count: number }): Generator<string> {
	const info = statSync(root);
	if (info.isFile()) {
		yield root;
		return;
	}
	if (!info.isDirectory()) throw new Error("expected a directory or regular file");
	function* visit(dir: string): Generator<string> {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch (error) {
			if (dir === root) throw error;
			skipped.count++;
			return;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			if (!hidden && entry.name.startsWith(".")) continue;
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) yield* visit(absolute);
			} else if (entry.isFile()) yield absolute;
		}
	}
	yield* visit(root);
}

/** Collects a bounded sample for callers that need an array. */
export function walkFiles(root: string, options: { limit?: number; includeHidden?: boolean } = {}): string[] {
	const limit = options.limit ?? 20_000;
	const found: string[] = [];
	if (limit <= 0) return found;
	try {
		for (const file of filePaths(root, options.includeHidden ?? false, { count: 0 })) {
			found.push(file);
			if (found.length >= limit) break;
		}
	} catch {
		return found;
	}
	return found;
}

/** Converts a glob to a RegExp (subset: **, *, ?, {}). */
export function globMatch(pattern: string): RegExp {
	let out = "";
	for (let index = 0; index < pattern.length; index++) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				out += pattern[index + 2] === "/" ? "(?:.*/)?" : ".*";
				index += pattern[index + 2] === "/" ? 2 : 1;
			} else out += "[^/]*";
		} else if (char === "?") out += "[^/]";
		else if (char === "{") {
			const end = pattern.indexOf("}", index);
			if (end < 0) out += "\\{";
			else {
				out += `(${pattern
					.slice(index + 1, end)
					.split(",")
					.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
					.join("|")})`;
				index = end;
			}
		} else out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}
