import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { appendHistory, loadHistory } from "../src/history.ts";

let root: string;
let path: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bedrock-history-"));
	path = join(root, "history.jsonl");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it.each(['"Old"', '"Old"\n"Interrup', '"Old"\n42', '"Old"\r\n'])("isolates a new submission after %j", (initial) => {
	writeFileSync(path, initial);
	appendHistory("Última\nlinha 🌍", path);
	expect(loadHistory(path)).toEqual(["Old", "Última\nlinha 🌍"]);
});

it("compacts by physical record count including malformed lines and consecutive duplicates", () => {
	const lines = Array.from({ length: 2010 }, (_, i) => JSON.stringify(`Prompt ${i}`));
	writeFileSync(path, [...lines, lines.at(-1), "bad"].join("\n"));
	appendHistory("Fresh", path);
	expect(loadHistory(path)).toEqual([...lines.slice(-999).map((row) => JSON.parse(row)), "Fresh"]);
	expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(1000);
	expect(readdirSync(root)).toEqual(["history.jsonl"]);
	if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
});

it("bounds duplicate-only input and retains the final prompt once", () => {
	writeFileSync(path, '"repeat"\n'.repeat(2000));
	appendHistory("repeat", path);
	expect(readFileSync(path, "utf8")).toBe('"repeat"\n');
});

it("leaves unreadable and oversized input alone", () => {
	appendHistory("x".repeat(20001), path);
	expect(readdirSync(root)).toEqual([]);
	expect(loadHistory(root)).toEqual([]);
	expect(() => appendHistory("example", root)).not.toThrow();
});
