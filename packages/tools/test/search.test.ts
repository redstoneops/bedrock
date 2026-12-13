import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { createGrepTool, createListTool, type ToolContext } from "../src/index.ts";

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
