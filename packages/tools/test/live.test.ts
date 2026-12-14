import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, expect, it } from "vitest";
import { LiveSession, liveBindings, type ToolContext } from "../src/index.ts";
import { runLiveCode } from "../src/live-run.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-live-"));
	roots.push(workspace);
	const ctx: ToolContext = {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "standard", autonomous: false }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	const session = new LiveSession();
	const bindings = liveBindings(session, ctx, []);
	const creator = session.creator(ctx, ctx, new Set());
	const call = (name: string) => bindings.refresh().tools.find((t) => t.name === name);
	return { workspace, ctx, creator, call, session };
}

const definition = {
	name: "total",
	description: "Sum input.items",
	code: "return input.items.reduce((a,b)=>a+b,0)",
	test: { input: { items: [7, 4] }, expected: 11 },
};

it("rejects example regressions before writing, and reloads updated and removed project tools", async () => {
	const { ctx, workspace, creator, call } = setup();
	const path = join(workspace, ".bedrock/extensions/total.json");
	const args = { ...definition, scope: "project" as const };
	const bad = { ...args, code: "return 2", overwrite: true };
	expect((await creator.execute("1", bad)).isError).toBe(true);
	expect(existsSync(path)).toBe(false);
	expect((await creator.execute("2", args)).isError).toBeFalsy();
	const saved = readFileSync(path, "utf8");
	expect((await creator.execute("3", bad)).isError).toBe(true);
	expect(readFileSync(path, "utf8")).toBe(saved);
	const second = liveBindings(new LiveSession(), ctx, []);
	expect(second.refresh().tools.map((t) => t.name)).toContain("total");
	expect((await call("total")?.execute("4", { input: { items: [10, 20] } }))?.content).toEqual([
		{ type: "text", text: "30" },
	]);
	writeFileSync(path, JSON.stringify({ name: "total", description: "Return a number", code: "return 8" }));
	expect((await call("total")?.execute("5", {}))?.content).toEqual([{ type: "text", text: "8" }]);
	writeFileSync(path, "{");
	expect(call("total")).toBeUndefined();
	expect(second.refresh().warnings).toHaveLength(1);
	rmSync(path);
	expect(second.refresh().warnings).toHaveLength(0);
	expect(call("total")).toBeUndefined();
});

it("reserves verifier and built-in names, and isolates independent sessions", async () => {
	const { creator, session, ctx } = setup();
	for (const name of ["read", "checks", "ledger", "finish", "create_extension", "python", "/escape"]) {
		expect((await creator.execute("1", { ...definition, name })).isError).toBe(true);
	}
	expect(session.snapshot()).toBeUndefined();
	expect((await creator.execute("2", definition)).isError).toBeFalsy();
	expect(liveBindings(new LiveSession(), ctx, []).refresh().entries).toHaveLength(0);
	const restored = new LiveSession(session.snapshot());
	expect([...restored.extensions.keys()]).toEqual(["total"]);
	const malformed = new LiveSession({
		extensions: [{ name: "checks", description: "bad", code: "return 1" }],
		skills: [null],
	});
	expect(malformed.snapshot()).toBeUndefined();
	expect(malformed.warnings).toHaveLength(2);
});

it("exposes JSON only and propagates cancellation, timeout, and execution failures", async () => {
	const { ctx } = setup();
	const result = await runLiveCode(
		ctx,
		"return [typeof require,typeof process,typeof fetch,typeof global, input.name]",
		{ name: "test string" },
	);
	expect(JSON.parse(result)).toEqual(["undefined", "undefined", "undefined", "undefined", "test string"]);
	await expect(runLiveCode(ctx, "throw Error('invalid row')", {})).rejects.toThrow("invalid row");
	await expect(runLiveCode(ctx, "while(true){}", {})).rejects.toThrow(/interrupt|timed out/i);
	const controller = new AbortController();
	const pending = runLiveCode(ctx, "while(true){}", {}, controller.signal);
	controller.abort();
	await expect(pending).rejects.toThrow(/interrupt|abort/i);
	await expect(runLiveCode(ctx, "return 1", { s: "x".repeat(140000) })).rejects.toThrow("128 KiB");
	await expect(runLiveCode(ctx, "return 'x'.repeat(300000)", {})).rejects.toThrow("256 KiB");
	expect(await runLiveCode(ctx, "return input.n+1", { n: 41 })).toBe("42");
}, 10000);

it("cannot execute without the current compute permission", async () => {
	const { workspace, ctx } = setup();
	const strict = { ...ctx, sandbox: new Sandbox({ workspace, preset: "strict", autonomous: false }) };
	await expect(runLiveCode(strict, "return 42", {})).rejects.toThrow(/not approved/);
});
