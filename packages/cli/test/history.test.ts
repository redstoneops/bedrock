import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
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
	expect(readdirSync(root).sort()).toEqual(["history.jsonl", "history.jsonl.lock"]);
	expect(readFileSync(`${path}.lock`, "utf8")).not.toContain("Fresh");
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
	expect(existsSync(`${root}.lock`)).toBe(false);
});

it("retains every concurrent terminal's prompt when the history needs compaction", async () => {
	writeFileSync(
		path,
		Array.from({ length: 2010 }, (_, i) => JSON.stringify(`Prompt ${i} ${"z".repeat(512)}`)).join("\n") + "\n",
	);
	const module = new URL("../src/history.ts", import.meta.url).href;
	const workerSource = `
 import { parentPort, workerData } from "node:worker_threads";
 const { appendHistory } = await import(workerData.module);
 parentPort.once("message",()=>appendHistory(workerData.prompt,workerData.path));
 parentPort.postMessage("ready");
 `;
	const prompts = ["one", "two", "three", "four"];
	const clients = prompts.map(
		(prompt) =>
			new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`), {
				execArgv: ["--conditions=bedrock-source", "--disable-warning=ExperimentalWarning"],
				workerData: { module, path, prompt },
			}),
	);
	try {
		await Promise.all(
			clients.map(
				(client) =>
					new Promise<void>((ready, reject) => {
						client.once("message", () => ready());
						client.once("error", reject);
					}),
			),
		);
		const done = Promise.all(
			clients.map(
				(client) =>
					new Promise<number>((exit, reject) => {
						client.once("exit", exit);
						client.once("error", reject);
					}),
			),
		);
		for (const client of clients) client.postMessage("append");
		expect(await done).toEqual([0, 0, 0, 0]);
		expect(loadHistory(path).slice(-4).sort()).toEqual([...prompts].sort());
	} finally {
		await Promise.all(clients.map((client) => client.terminate()));
	}
});
