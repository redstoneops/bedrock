import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, describe, expect, it } from "vitest";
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
