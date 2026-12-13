import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFindTool, createGrepTool, createListTool, type ToolContext } from "../src/index.ts";

const roots: string[] = [];
function fixture(files: Record<string, string>): ToolContext {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-search-"));
	roots.push(workspace);
	for (const [name, data] of Object.entries(files)) {
		const path = join(workspace, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, data);
	}
	return {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function body(result: { content: { type: string; text?: string }[] }): string {
	return result.content[0]?.text ?? "";
}

describe("project discovery", () => {
	it("omits a generated workspace directory without hiding project settings or direct lookups", async () => {
		const ctx = fixture({
			".bedrock/ledger.sqlite": "",
			".bedrock/sessions/id.jsonl": "",
			".gitignore": "",
			"src/app.ts": "",
		});
		const ls = createListTool(ctx);
		const first = await ls.execute("1", {});
		expect(body(first)).not.toContain(".bedrock");
		expect(body(first)).toContain(".gitignore");
		expect(first.details).toMatchObject({ count: 2 });
		expect(body(await ls.execute("2", { path: ".bedrock" }))).toContain("sessions/");
		writeFileSync(join(ctx.workspace, ".bedrock", "CONTEXT.md"), "project");
		expect(body(await ls.execute("3", { path: "." }))).toContain(".bedrock/");
	});

	it("keeps explicit broad globs out of tool state and generated trees", async () => {
		const ctx = fixture({
			".bedrock/sessions/id.jsonl": "target",
			"node_modules/pkg/index.js": "target",
			"src/dist/output.js": "target",
			"src/index.js": "target",
		});
		const grep = createGrepTool(ctx);
		expect(body(await grep.execute("1", { pattern: "target", glob: "**/*" }))).toBe("src/index.js:1:target");
		expect(body(await grep.execute("2", { pattern: "target", path: ".bedrock/sessions" }))).toContain("id.jsonl");
	});
});

describe("file discovery", () => {
	it("recognizes filename globs across directories and accepts a single file root", async () => {
		const ctx = fixture({ "src/nested/router.ts": "", "web/router.ts": "", "src/index.js": "" });
		const find = createFindTool(ctx);
		expect(body(await find.execute("1", { pattern: "*.ts" }))).toBe("src/nested/router.ts\nweb/router.ts");
		expect(body(await find.execute("2", { path: "src/nested/router.ts" }))).toBe("src/nested/router.ts");
		expect(body(await find.execute("3", { path: "src", pattern: "nested/*.ts" }))).toBe("src/nested/router.ts");
		expect(body(await find.execute("4", { pattern: "./*.ts" }))).toBe("no files matched");
	});

	it("distinguishes invalid roots, incomplete pages and genuine absence", async () => {
		const ctx = fixture({ "src/a.ts": "", "src/b.ts": "", "src/c.ts": "" });
		const find = createFindTool(ctx);
		const missing = await find.execute("1", { path: "typo" });
		expect(missing.isError).toBe(true);
		expect(body(missing)).toContain("typo");
		expect(body(missing)).not.toContain(ctx.workspace);
		expect((await find.execute("cancel", {}, AbortSignal.abort())).isError).toBe(true);
		expect((await find.execute("2", { path: ".." })).isError).toBe(true);
		const first = await find.execute("3", { maxResults: 2 });
		expect(body(first)).toContain("src/a.ts\nsrc/b.ts");
		expect(body(first)).toContain("offset 2");
		expect(first.details).toMatchObject({ count: 2, truncated: true, nextOffset: 2 });
		const last = await find.execute("4", { maxResults: 1, offset: 2 });
		expect(body(last)).toBe("src/c.ts");
		expect(last.details).toMatchObject({ count: 1, truncated: false });
		expect(body(await find.execute("5", { contains: "absent" }))).toBe("no files matched");
	});

	it("discovers hidden project files on request while skipping generated folders", async () => {
		const ctx = fixture({
			".github/workflows/check.yml": "",
			".bedrock/chest/plan.yml": "",
			".git/a.yml": "",
			"src/events.yml": "",
		});
		const find = createFindTool(ctx);
		expect(body(await find.execute("1", { pattern: "*.yml" }))).toBe("src/events.yml");
		expect(body(await find.execute("2", { hidden: true, pattern: "*.yml" }))).toBe(
			".github/workflows/check.yml\nsrc/events.yml",
		);
	});
});

describe.each(["default", "built-in"])("grep (%s)", (engine) => {
	beforeEach(() => {
		if (engine === "built-in") vi.stubEnv("PATH", join(tmpdir(), "no-ripgrep-installed-here"));
	});
	afterEach(() => vi.unstubAllEnvs());

	it("counts matches independently of their surrounding lines, including a single file", async () => {
		const ctx = fixture({ "src/x.ts": "// first\nconst x = 1;\n// last\n\n// skip\nconst x = 2;\n" });
		const grep = createGrepTool(ctx);
		const result = await grep.execute("1", { path: "src/x.ts", pattern: "const x", maxResults: 1, context: 1 });
		expect(body(result)).toContain("src/x.ts-1-// first");
		expect(body(result)).toContain("src/x.ts:2:const x = 1;");
		expect(body(result)).toContain("src/x.ts-3-// last");
		expect(body(result)).not.toContain("const x = 2");
		expect(body(result)).not.toContain("skip");
		expect(body(result)).toContain("more matches");
		expect(result.details).toMatchObject({ matches: 1, truncated: true });
	});

	it("emits each matching path only once, honors filename globs and preserves matched text", async () => {
		const ctx = fixture({ "src/a.ts": "hit\nHIT\n", "src/b.js": "hit" });
		const grep = createGrepTool(ctx);
		const result = await grep.execute("1", { pattern: "hit", ignoreCase: true, filesOnly: true, glob: "*.ts" });
		expect(body(result)).toBe("src/a.ts");
		expect(result.details).toMatchObject({ matches: 1, truncated: false });
		const text = `a real path: ${ctx.workspace}/a.ts`;
		writeFileSync(join(ctx.workspace, "src/a.ts"), text);
		expect(body(await grep.execute("2", { pattern: "real path" }))).toContain(text);
	});

	it("marks missing paths, invalid patterns and cancellation as errors", async () => {
		const grep = createGrepTool(fixture({ "a.ts": "real" }));
		expect((await grep.execute("1", { pattern: "[" })).isError).toBe(true);
		expect((await grep.execute("2", { path: "typo", pattern: "real" })).isError).toBe(true);
		expect((await grep.execute("3", { pattern: "real" }, AbortSignal.abort())).isError).toBe(true);
		expect(body(await grep.execute("4", { pattern: "absent" }))).toBe("no matches");
	});

	it("stops early on dense output without dropping the matched line", async () => {
		const ctx = fixture({ "data.csv": "prefix,many\n".repeat(15000) });
		const result = await createGrepTool(ctx).execute("1", { pattern: "many", maxResults: 2 });
		expect(body(result)).toContain("data.csv:2:prefix,many");
		expect(body(result)).not.toContain("data.csv:3:");
		expect(result.details).toMatchObject({ matches: 2, truncated: true });
	});

	it("keeps the first match in a long UTF-8 line with a bounded response", async () => {
		const text = `${"語".repeat(70000)}needle${"λ".repeat(8000)}`;
		const ctx = fixture({ "min.js": text });
		const result = await createGrepTool(ctx).execute("1", { pattern: "needle" });
		expect(body(result)).toContain("needle");
		expect(body(result)).not.toContain("�");
		expect(Buffer.byteLength(body(result))).toBeLessThan(40000);
		expect(result.details).toMatchObject({ matches: 1, truncated: true });
	});
});
