import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { compile } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
	applySection,
	contentTag,
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createReadTool,
	createTools,
	createWriteTool,
	diffStat,
	parsePatch,
	parseSectionHeader,
	patchPaths,
	renderTaggedFile,
	type ToolContext,
} from "../src/index.ts";

const dirs: string[] = [];
function workspace(files: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-tools-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		const path = join(dir, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, content, "utf8");
	}
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(root: string): ToolContext {
	return {
		workspace: root,
		sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
}

async function run(
	tool: ReturnType<typeof createReadTool> | ReturnType<typeof createEditTool>,
	params: object,
): Promise<AgentToolResult> {
	// Tools are typed per parameter shape; tests exercise the runtime contract.
	return (tool.execute as unknown as (id: string, params: object) => Promise<AgentToolResult>)("call", params);
}

const sample = ["const a = 1;", "const b = 2;", "export function main() {", "  return a + b;", "}", ""].join("\n");

describe("hashline format", () => {
	it("tags content deterministically and heading a file", () => {
		expect(contentTag("abc\n")).toBe(contentTag("abc\r\n"));
		expect(contentTag("abc")).toMatch(/^[0-9A-F]{4}$/);
		const rendered = renderTaggedFile("src/a.ts", sample);
		expect(rendered.text.split("\n")[0]).toBe(`¶src/a.ts#${contentTag(sample)}`);
		expect(rendered.text).toContain("1:const a = 1;");
		expect(rendered.totalLines).toBe(5);
	});

	it("renders windows with a hidden-lines note", () => {
		const rendered = renderTaggedFile("a.ts", sample, { offset: 1, limit: 2 });
		expect(rendered.text).toContain("2:const b = 2;");
		expect(rendered.text).toContain("3:export function main() {");
		expect(rendered.text).toContain("lines 4-5 hidden");
		expect(rendered.truncated).toBe(true);
	});

	it("parses headers with and without tags", () => {
		expect(parseSectionHeader("¶src/a.ts#A3F1")).toEqual({ path: "src/a.ts", tag: "A3F1" });
		expect(parseSectionHeader("[src/a.ts]")).toEqual({ path: "src/a.ts", tag: undefined });
		expect(parseSectionHeader("const x = 1;")).toBeNull();
	});
});

describe("parsePatch and applySection", () => {
	const tag = () => contentTag(sample);

	it("replaces a single line", () => {
		const parsed = parsePatch(`¶a.ts#${tag()}\nPUT 1\nconst a = 10;`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.content.split("\n")[0]).toBe("const a = 10;");
		expect(result.preview).toContain("-const a = 1;");
		expect(result.preview).toContain("+const a = 10;");
	});

	it("replaces a range and composes edits against original line numbers", () => {
		const parsed = parsePatch(`¶a.ts#${tag()}\nPUT 1.=2\nconst sum = [1, 2];\nCUT 4`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.content.split("\n").slice(0, 4)).toEqual([
			"const sum = [1, 2];",
			"export function main() {",
			"}",
			"",
		]);
	});

	it("inserts before and after, and appends at the end", () => {
		const parsed = parsePatch(`¶a.ts#${tag()}\nPUT 1.<\n// header\nPUT 5.>\n// footer\nPUT .>\nexport default main;`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const lines = result.content.split("\n");
		expect(lines[0]).toBe("// header");
		expect(lines[6]).toBe("// footer");
		expect(lines[7]).toBe("export default main;");
	});

	it("keeps insertion order for ops anchored on the same line", () => {
		const parsed = parsePatch(`¶a.ts#${tag()}\nINS.PRE 3\n// one\nINS.PRE 3\n// two\nINS.POST 3\n// three`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const lines = result.content.split("\n");
		expect(lines.slice(2, 7)).toEqual([
			"// one",
			"// two",
			"export function main() {",
			"// three",
			"  return a + b;",
		]);
	});

	it("rejects a stale tag without changing anything", () => {
		const parsed = parsePatch("¶a.ts#0000\nPUT 1\nconst a = 10;");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toContain("changed since it was read");
		expect(result.error).toContain(`current tag #${tag()}`);
	});

	it("accepts a patch without a tag and rejects out-of-range lines", () => {
		const untagged = parsePatch("¶a.ts\nPUT 1\nconst a = 10;");
		expect(untagged.ok && applySection(sample, untagged.sections[0]).ok).toBe(true);
		const bad = parsePatch("¶a.ts\nPUT 99\nx");
		expect(bad.ok).toBe(true);
		if (!bad.ok) return;
		expect(applySection(sample, bad.sections[0])).toMatchObject({ ok: false });
	});

	it("rejects overlapping operations", () => {
		const parsed = parsePatch(`¶a.ts#${tag()}\nPUT 1.=3\nx\nCUT 2`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = applySection(sample, parsed.sections[0]);
		expect(result.ok).toBe(false);
	});

	it("reports parse errors with context", () => {
		expect(parsePatch("PUT 1\nx")).toMatchObject({ ok: false, error: expect.stringContaining("section header") });
		expect(parsePatch("¶a.ts\n")).toMatchObject({ ok: false, error: expect.stringContaining("no operations") });
		expect(parsePatch("¶a.ts\nhello")).toMatchObject({
			ok: false,
			error: expect.stringContaining("expected an operation"),
		});
	});
});

describe("file tools", () => {
	it.each([
		["// ação\r\nold\n// café\r\n// tail\n", "PUT 2\nnew", "// ação\r\nnew\n// café\r\n// tail\n"],
		["one\ntwo\r\nthree\nfour", "PUT 2.=3\nsecond\nthird", "one\nsecond\r\nthird\nfour"],
		["one\r\ntwo\nthree", "CUT 1\nINS.POST 2\nextra", "two\nextra\nthree"],
		["\ufeffold\r\n// café 🚀\r\n", "PUT 1\nnew", "\ufeffnew\r\n// café 🚀\r\n"],
		["\ufeffold\n", "PUT .<\nfirst", "\ufefffirst\nold\n"],
		["\ufeffold\n", "PUT 1\n\ufeffnew", "\ufeffnew\n"],
		["\ufeffold\n", "CUT 1", ""],
	])("preserves the original rows and BOM for %j with %j", async (source, op, expected) => {
		const root = workspace({ "file.txt": source });
		const result = await createEditTool(context(root)).execute("layout", {
			patch: `¶file.txt#${contentTag(source)}\n${op}`,
		});
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(root, "file.txt"))).toEqual(Buffer.from(expected));
		expect(result.details).toMatchObject({ tag: contentTag(expected) });
	});

	it.each([
		["CUT 373*=377", "CUT 373*=377*"],
		["PUT 267*=283*", "PUT 267.=283"],
		["PUT 267.=283.", "PUT 267.=283"],
		["PUT 3.*=23*", "PUT 3.=23"],
		["PUT 2.=", "PUT N.=M"],
		["PUT 0.>", "PUT .>"],
		["INS.POST 0", "PUT .>"],
	])("rejects a malformed numeric directive %s anywhere in a batch", async (operation, suggestion) => {
		const root = workspace({ "a.ts": sample, "b.ts": sample });
		const valid = `PUT 1\nconst a = 2;`;
		const patch = `¶a.ts#${contentTag(sample)}\n${valid}\n¶b.ts#${contentTag(sample)}\n${valid}\n${operation}`;
		const result = await createEditTool(context(root)).execute("broken", { patch });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining(suggestion) });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("b.ts") });
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(sample);
		expect(readFileSync(join(root, "b.ts"), "utf8")).toBe(sample);
	});

	it("rejects text after CUT without swallowing it or deleting the original", async () => {
		const root = workspace({ "a.ts": sample });
		const patch = `¶a.ts#${contentTag(sample)}\nCUT 1\nconst a = 2;`;
		const result = await createEditTool(context(root)).execute("cut", { patch });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("PUT 1") });
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(sample);
	});

	it("accepts the suggested syntax and keeps unrelated text such as HTTP methods", async () => {
		const root = workspace({ "a.ts": sample });
		const patch = `¶a.ts#${contentTag(sample)}\nPUT 1.=2\nPUT /api/orders\n// CUT 2\nCUT 3*=5*`;
		const result = await createEditTool(context(root)).execute("fixed", { patch });
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("PUT /api/orders\n// CUT 2\n");
	});

	it("accepts an optional edit reason while enforcing the rest of the tool schema and tag", async () => {
		const root = workspace({ "a.ts": sample });
		const edit = createEditTool(context(root));
		const validator = compile(edit.parameters);
		const patch = `¶a.ts#${contentTag(sample)}\nPUT 1\nconst a = 2;`;
		const reason = "Match the new default.";
		expect(validator.check({ patch, reason })).toBe(true);
		expect(validator.check({ patch })).toBe(true);
		expect(validator.check({ patch, reason: 1 })).toBe(false);
		expect(validator.check({ patch, reason, force: true })).toBe(false);
		expect(validator.check({ patch: [patch] })).toBe(false);
		const stale = await edit.execute("stale", { patch: patch.replace(contentTag(sample), "0000"), reason });
		expect(stale.isError).toBe(true);
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(sample);
		const saved = await edit.execute("ok", { patch, reason });
		expect(saved.isError).toBeFalsy();
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(sample.replace("a = 1", "a = 2"));
	});

	it("reports zero changes and leaves the file untouched for a redundant PUT", async () => {
		const root = workspace({ "a.ts": sample });
		const path = join(root, "a.ts");
		utimesSync(path, 1_600_000_000, 1_600_000_000);
		const mtime = statSync(path).mtimeMs;
		const result = await createEditTool(context(root)).execute("same", {
			patch: `¶a.ts#${contentTag(sample)}\nPUT 1\nconst a = 1;`,
		});
		expect(result.isError).toBeFalsy();
		expect(result.details).toMatchObject({ additions: 0, deletions: 0 });
		expect(statSync(path).mtimeMs).toBe(mtime);
		expect(readFileSync(path, "utf8")).toBe(sample);
	});

	it("labels a full replacement when a rewrite exceeds the diff search limit", async () => {
		const before = "old\n".repeat(1600);
		const after = "new\n".repeat(1600);
		const root = workspace({ "a.txt": before });
		const result = await createWriteTool(context(root)).execute("rewrite", {
			path: "a.txt",
			content: `¶a.txt#${contentTag(before)}\n${after}`,
		});
		expect(result.isError).toBeFalsy();
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Full replacement") });
		expect(result.details).toMatchObject({ additions: 1600, deletions: 1600 });
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe(after);
	});

	it.each([
		["a\r\nb\r\nc\r\n", "PUT 2\nupdated\n", "a\r\nupdated\r\nc\r\n"],
		["a\nb\n", "PUT 2\nc\n", "a\nc\n"],
		["a\nb\n", "PUT 2\nc\n\n", "a\nc\n\n"],
		["a\nb", "PUT .>\nc", "a\nb\nc"],
		["a\n", "CUT 1", ""],
		["a\r\n", "CUT 1\r\n", ""],
	])("preserves line endings for %j with %j", async (source, operation, expected) => {
		const root = workspace({ "text.txt": source });
		const result = await createEditTool(context(root)).execute("newline", {
			patch: `¶text.txt#${contentTag(source)}\n${operation}`,
		});
		expect(result.isError).toBeFalsy();
		expect(result.details).toMatchObject({ tag: contentTag(expected) });
		expect(readFileSync(join(root, "text.txt"), "utf8")).toBe(expected);
	});

	it("keeps arrays and destructuring in the body while recognizing tagged bracket sections", async () => {
		const initial = "placeholder\n";
		const root = workspace({ "a.ts": initial, "b.json": initial });
		const patch = [
			`¶a.ts#${contentTag(initial)}`,
			"PUT 1",
			"  [first, second] = load();",
			"  [items].forEach(render);",
			`[b.json#${contentTag(initial)}]`,
			"PUT 1",
			"[",
			"  [1, 2],",
			"  [3, 4]",
			"]",
		].join("\n");
		const result = await createEditTool(context(root)).execute("arrays", { patch });
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(
			"  [first, second] = load();\n  [items].forEach(render);\n",
		);
		expect(JSON.parse(readFileSync(join(root, "b.json"), "utf8"))).toEqual([
			[1, 2],
			[3, 4],
		]);
		expect(patchPaths(patch)).toEqual(["a.ts", "b.json"]);
	});
	it("keeps bracket characters in actual paths and rejects unbalanced wrappers", () => {
		expect(parseSectionHeader("¶pages/[id]")).toMatchObject({ path: "pages/[id]" });
		expect(parseSectionHeader("[pages/[id]#ABCD]")).toEqual({ path: "pages/[id]", tag: "ABCD" });
		expect(parseSectionHeader("[a,b] = tuple")).toBeNull();
	});
	it("supports legacy file-like bracket sections with operations", () => {
		const patch = "[src/a.ts]\nPUT 1\nconst a = 1;\n[src/b.ts]\nPUT 1\nconst b = 2;";
		expect(patchPaths(patch)).toEqual(["src/a.ts", "src/b.ts"]);
		const parsed = parsePatch(patch);
		expect(parsed.ok && parsed.sections.length).toBe(2);
	});

	it("applies insertions at the outer edges of a replacement and rejects anchors it consumes", async () => {
		const root = workspace({ "calc.js": "a\nb\nc\n" });
		const tool = createEditTool(context(root));
		const header = `¶calc.js#${contentTag("a\nb\nc\n")}`;
		for (const operation of ["INS.PRE 2", "INS.POST 1"]) {
			const failed = await tool.execute("blocked", {
				patch: `${header}\n${operation}\ninside\nPUT 1.=2\nreplacement`,
			});
			expect(failed.isError).toBe(true);
			expect(readFileSync(join(root, "calc.js"), "utf8")).toBe("a\nb\nc\n");
		}
		const ok = await tool.execute("edges", {
			patch: `${header}\nINS.PRE 1\nbefore\nPUT 1.=2\nreplacement\nINS.POST 2\nafter`,
		});
		expect(ok.details).toMatchObject({ additions: 3, deletions: 2 });
		expect(readFileSync(join(root, "calc.js"), "utf8")).toBe("before\nreplacement\nafter\nc\n");
	});
	it("refuses duplicate path aliases before touching any file", async () => {
		const root = workspace({ "calc.js": "a\nb\n", "other.js": "z\n" });
		const tool = createEditTool(context(root));
		const tag = contentTag("a\nb\n");
		const failed = await tool.execute("duplicate", {
			patch: `¶other.js#${contentTag("z\n")}\nPUT 1\ny\n¶calc.js#${tag}\nPUT 1\nx\n¶./calc.js#${tag}\nPUT 2\ny`,
		});
		expect(failed.isError).toBe(true);
		expect(readFileSync(join(root, "calc.js"), "utf8")).toBe("a\nb\n");
		expect(readFileSync(join(root, "other.js"), "utf8")).toBe("z\n");
	});

	it("reads a file with line numbers and a tag", async () => {
		const root = workspace({ "a.ts": sample });
		const result = await run(createReadTool(context(root)), { path: "a.ts" });
		const body = result.content[0].type === "text" ? result.content[0].text : "";
		expect(body).toContain(`¶a.ts#${contentTag(sample)}`);
		expect(body).toContain("4:  return a + b;");
	});

	it("refuses paths outside the workspace and missing files", async () => {
		const root = workspace();
		const tool = createReadTool(context(root));
		expect((await run(tool, { path: "../etc/passwd" })).isError).toBe(true);
		expect((await run(tool, { path: "nope.ts" })).isError).toBe(true);
	});

	it("writes a new file, then requires the tag to replace it", async () => {
		const root = workspace();
		const write = createWriteTool(context(root));
		await run(write, { path: "new.ts", content: "¶new.ts\nexport const x = 1;\n" });
		expect(readFileSync(join(root, "new.ts"), "utf8")).toBe("export const x = 1;\n");
		const refused = await run(write, { path: "new.ts", content: "unconditional" });
		expect(refused.isError).toBe(true);
		const accepted = await run(write, {
			path: "new.ts",
			content: `¶new.ts#${contentTag("export const x = 1;\n")}\nexport const x = 2;\n`,
		});
		expect(accepted.isError).toBeFalsy();
		expect(readFileSync(join(root, "new.ts"), "utf8")).toBe("export const x = 2;\n");
	});

	it("distinguishes missing bodies, deliberate truncation and a single blank line", async () => {
		const root = workspace({ "a.ts": sample });
		const write = createWriteTool(context(root));
		const path = "a.ts";
		const header = `¶a.ts#${contentTag(sample)}`;
		const bare = await write.execute("bare", { path, content: header });
		expect(bare.isError).toBe(true);
		expect(bare.content[0]).toMatchObject({ text: expect.stringContaining("newline") });
		expect(readFileSync(join(root, path), "utf8")).toBe(sample);
		const missing = await write.execute("missing", { path, content: "" });
		expect(missing.isError).toBe(true);
		expect(missing.content[0]).toMatchObject({ text: expect.stringContaining("¶a.ts#TAG") });
		expect(readFileSync(join(root, path), "utf8")).toBe(sample);
		const clear = await write.execute("clear", { path, content: `${header}\n` });
		expect(clear.details).toMatchObject({ tag: contentTag(""), created: false, additions: 0, deletions: 5 });
		expect(readFileSync(join(root, path), "utf8")).toBe("");
		const blank = await write.execute("blank", { path, content: `¶a.ts#${contentTag("")}\n\n` });
		expect(blank.details).toMatchObject({ tag: contentTag("\n"), created: false, additions: 1 });
		expect(readFileSync(join(root, path), "utf8")).toBe("\n");
	});

	it("creates an empty file without writing a bare section header as source", async () => {
		const root = workspace();
		const write = createWriteTool(context(root));
		const path = "empty.ts";
		expect((await write.execute("bare", { path, content: "¶empty.ts" })).isError).toBe(true);
		const result = await write.execute("clear", { path, content: "" });
		expect(result.details).toMatchObject({ tag: contentTag(""), created: true, additions: 0 });
		expect(readFileSync(join(root, path), "utf8")).toBe("");
	});

	it("edits a file through the tool and reports the diff", async () => {
		const root = workspace({ "a.ts": sample });
		const edit = createEditTool(context(root));
		const result = await run(edit, { patch: `¶a.ts#${contentTag(sample)}\nPUT 2\nconst b = 20;` });
		expect(result.isError).toBeFalsy();
		const body = result.content[0].type === "text" ? result.content[0].text : "";
		expect(body).toContain("+const b = 20;");
		expect(readFileSync(join(root, "a.ts"), "utf8")).toContain("const b = 20;");
	});

	it("leaves every file untouched when one section is stale", async () => {
		const root = workspace({ "a.ts": sample, "b.ts": "one\ntwo\n" });
		const edit = createEditTool(context(root));
		const result = await run(edit, {
			patch: `¶a.ts#${contentTag(sample)}\nPUT 1\nchanged\n¶b.ts#0000\nPUT 1\nchanged`,
		});
		expect(result.isError).toBe(true);
		expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(sample);
		expect(readFileSync(join(root, "b.ts"), "utf8")).toBe("one\ntwo\n");
	});
});

describe("search tools", () => {
	it("finds files by glob and substring", async () => {
		const root = workspace({ "src/a.ts": "x", "src/b.test.ts": "y", "docs/readme.md": "z" });
		const find = createFindTool(context(root));
		const byGlob = await run(find as never, { pattern: "src/*.ts" });
		const text1 = byGlob.content[0].type === "text" ? byGlob.content[0].text : "";
		expect(text1).toContain("src/a.ts");
		expect(text1).toContain("src/b.test.ts");
		expect(text1).not.toContain("docs/readme.md");
		const bySubstring = await run(find as never, { contains: ".test." });
		const text2 = bySubstring.content[0].type === "text" ? bySubstring.content[0].text : "";
		expect(text2.trim()).toBe("src/b.test.ts");
	});

	it("greps contents with a regex", async () => {
		const root = workspace({ "src/a.ts": "const answer = 42;\n", "src/b.ts": "const other = 43;\n" });
		const grep = createGrepTool(context(root));
		const result = await run(grep as never, { pattern: "answer\\s*=\\s*\\d+", path: "src" });
		const body = result.content[0].type === "text" ? result.content[0].text : "";
		expect(body).toContain("src/a.ts:1:const answer = 42;");
		expect(body).not.toContain("b.ts");
	});
});

describe("bash tool", () => {
	it("runs a command and reports exit code", async () => {
		const root = workspace();
		const bash = createBashTool(context(root));
		const result = await run(bash as never, { command: "echo hello" });
		const body = result.content[0].type === "text" ? result.content[0].text : "";
		expect(body).toContain("exit 0");
		expect(body).toContain("hello");
	});

	it("marks a failing command as an error", async () => {
		const root = workspace();
		const bash = createBashTool(context(root));
		const result = await run(bash as never, { command: "exit 3" });
		expect(result.isError).toBe(true);
		expect(result.content[0].type === "text" ? result.content[0].text : "").toContain("exit 3");
	});

	it("refuses a command the policy denies", async () => {
		const root = workspace({ ".env": "SECRET=1" });
		const ctx = context(root);
		ctx.sandbox = new Sandbox({
			workspace: root,
			preset: "standard",
			autonomous: false,
			audit: new MemoryAuditLog(),
		});
		const bash = createBashTool(ctx);
		const result = await run(bash as never, { command: "cat .env" });
		expect(result.isError).toBe(true);
		expect(result.content[0].type === "text" ? result.content[0].text : "").toContain("denied");
	});
});

describe("registry and helpers", () => {
	it("builds the default tool set and honors exclusions", () => {
		const root = workspace();
		const ctx = context(root);
		const names = createTools(ctx).map((tool) => tool.name);
		expect(names).toEqual([
			"read",
			"code",
			"write",
			"edit",
			"artifact",
			"outline",
			"compute",
			"save_skill",
			"grep",
			"find",
			"ls",
			"bash",
			"task",
			"todo",
			"ask",
		]);
		expect(createTools(ctx, { edits: ["patch", "str_replace"] }).map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["apply_patch", "str_replace"]),
		);
		expect(createTools(ctx, { edits: ["patch"] }).map((tool) => tool.name)).not.toContain("edit");
		expect(createTools(ctx, { exclude: ["bash", "ask"] }).map((tool) => tool.name)).not.toContain("bash");
		expect(createTools(ctx).every((tool) => (tool.parameters as { type?: string }).type === "object")).toBe(true);
	});

	it("counts diff additions and deletions", () => {
		expect(diffStat("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ additions: 2, deletions: 1 });
	});
});
