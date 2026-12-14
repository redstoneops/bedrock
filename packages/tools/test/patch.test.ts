import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import {
	applyHunks,
	createApplyPatchTool,
	createArtifactTool,
	createStrReplaceTool,
	parseApplyPatch,
	type ToolContext,
} from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(files: Record<string, string> = {}): ToolContext {
	const root = mkdtempSync(join(tmpdir(), "bedrock-patch-"));
	dirs.push(root);
	for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
	return {
		workspace: root,
		sandbox: new Sandbox({ workspace: root, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
}

async function call(tool: { execute: unknown }, params: object): Promise<AgentToolResult<unknown>> {
	return (tool.execute as (id: string, params: object) => Promise<AgentToolResult<unknown>>)("c", params);
}

const text = (result: AgentToolResult<unknown>) => (result.content[0]?.type === "text" ? result.content[0].text : "");

describe("apply_patch grammar", () => {
	it("retains executable permissions and final bytes on a move", async () => {
		const source = "#!/bin/sh\r\necho 'Ação'";
		const ctx = context({ old: source });
		chmodSync(join(ctx.workspace, "old"), 0o751);
		const patch = "*** Begin Patch\n*** Update File: old\n*** Move to: bin/tool\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBeFalsy();
		expect(existsSync(join(ctx.workspace, "old"))).toBe(false);
		expect(readFileSync(join(ctx.workspace, "bin/tool"), "utf8")).toBe(source);
		expect(statSync(join(ctx.workspace, "bin/tool")).mode & 0o777).toBe(0o751);
	});

	it("leaves no new directories, changes or deletions when a later file is read-only", async () => {
		const ctx = context({ original: "one\n", readonly: "two\n" });
		chmodSync(join(ctx.workspace, "readonly"), 0o444);
		const patch =
			"*** Begin Patch\n*** Add File: nested/deep/new\n+new\n*** Delete File: original\n*** Update File: readonly\n-two\n+changed\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("read-only");
		expect(existsSync(join(ctx.workspace, "nested"))).toBe(false);
		expect(readFileSync(join(ctx.workspace, "original"), "utf8")).toBe("one\n");
		expect(readFileSync(join(ctx.workspace, "readonly"), "utf8")).toBe("two\n");
	});

	it("does not overwrite an invalid UTF-8 source while applying a text patch", async () => {
		const ctx = context({});
		const bytes = Buffer.from([97, 10, 0xc3, 0x28]);
		writeFileSync(join(ctx.workspace, "invalid"), bytes);
		const patch = "*** Begin Patch\n*** Update File: invalid\n-a\n+b\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, "invalid"))).toEqual(bytes);
	});

	it("retains source whitespace on fuzzy context rows and mixed line endings", async () => {
		const source = "\ufeff// início  \r\nlet old = 1;\n  // café \r\n// tail";
		const ctx = context({ "route.ts": source });
		const patch =
			"*** Begin Patch\n*** Update File: route.ts\n // início\n-let old = 1;\n+let old = 2;\n // café\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(ctx.workspace, "route.ts"), "utf8")).toBe(source.replace("old = 1", "old = 2"));
		expect(result.details).toMatchObject({ additions: 1, deletions: 1 });
	});

	it.each([
		["old", ["old"], ["new"], "new"],
		["old\n", ["old"], [], ""],
		["old\r\n", ["old"], ["first", "second"], "first\r\nsecond\r\n"],
		["", [], ["first"], "first\n"],
	])("keeps the final newline policy of %j", (source, before, after, expected) => {
		expect(applyHunks(source, [{ before, after, endOfFile: false }], "a")).toEqual({ ok: true, content: expected });
	});

	it("distinguishes a new zero-byte file from one blank row", async () => {
		const ctx = context({});
		const patch = "*** Begin Patch\n*** Add File: empty\n*** Add File: blank\n+\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(ctx.workspace, "empty"), "utf8")).toBe("");
		expect(readFileSync(join(ctx.workspace, "blank"), "utf8")).toBe("\n");
	});

	it("clips a missing hunk without cutting a Unicode character", () => {
		const hunk = { before: [`${"x".repeat(159)}🚀`], after: ["y"], endOfFile: false };
		const result = applyHunks("unrelated\n", [hunk], "x");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.isWellFormed()).toBe(true);
	});

	it("detects overlapping repeated sequences and keeps a later valid match after a near miss", () => {
		const overlap = { before: ["a", "a"], after: ["changed"], endOfFile: false };
		expect(applyHunks("a\na\na\n", [overlap], "x")).toMatchObject({
			ok: false,
			error: expect.stringContaining("lines 1 and 2"),
		});
		const tail = { before: ["a", "b", "c"], after: ["tail"], endOfFile: false };
		expect(applyHunks("a\nb\na\nb\nc\n", [tail], "x")).toEqual({ ok: true, content: "a\nb\ntail\n" });
	});

	it.each(["    pass\n", "pass\n"])("refuses multiple matches at the same strictness in %j", async (row) => {
		const source = `def first():\n${row}def second():\n${row}`;
		const ctx = context({ "route.py": source });
		const patch = "*** Begin Patch\n*** Update File: route.py\n-pass\n+    return True\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("lines 2 and 4");
		expect(readFileSync(join(ctx.workspace, "route.py"), "utf8")).toBe(source);
	});

	it("requires an explicit anchor to exist exactly once and respects the previous hunk", () => {
		const before = "def first():\n    pass\ndef second():\n    pass\n";
		const hunk = { before: ["    pass"], after: ["    return True"], endOfFile: false };
		for (const header of ["missing", "def "]) {
			expect(applyHunks(before, [{ ...hunk, header }], "x")).toMatchObject({
				ok: false,
				error: expect.stringContaining("anchor"),
			});
		}
		const expected = before.replace("second():\n    pass", "second():\n    return True");
		expect(applyHunks(before, [{ ...hunk, header: "def second" }], "x")).toEqual({ ok: true, content: expected });
		expect(applyHunks(before, [{ ...hunk, endOfFile: true }], "x")).toEqual({ ok: true, content: expected });
		const rewrite = { before: ["    return True"], after: ["    pass"], endOfFile: true };
		expect(applyHunks(before, [{ ...hunk, endOfFile: true }, rewrite], "x")).toMatchObject({ ok: false });
	});

	it("prefers a single exact match over alternatives that would need whitespace repair", () => {
		const hunk = { before: ["x"], after: ["y"], endOfFile: false };
		expect(applyHunks("  x\nx\n", [hunk], "x")).toEqual({ ok: true, content: "  x\ny\n" });
	});

	it.each([
		["*** Update File: old.ts\n*** Move to: present.ts", "already exists"],
		["*** Update File: old.ts\n*** Move to: ./old.ts", "Repeated path"],
		["*** Update File: old.ts\n-old\n+first\n*** Update File: ./old.ts\n-old\n+last", "Repeated path"],
		["*** Add File: next.ts\n+new\n*** Add File: ./next.ts\n+other", "Repeated path"],
		["*** Update File: old.ts\n*** Move to: next.ts\n*** Add File: next.ts\n+other", "Repeated path"],
		["*** Delete File: old.ts\n*** Add File: old.ts/child.ts\n+new", "both a file and a directory"],
		["*** Add File: child/file.ts\n+new\n*** Add File: child\n+new", "both a file and a directory"],
	])("preflights colliding patch targets before writing %j", async (body, message) => {
		const ctx = context({ "old.ts": "old\n", "present.ts": "owned\n" });
		const patch = `*** Begin Patch\n*** Add File: first.ts\n+early\n${body}\n*** End Patch`;
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain(message);
		expect(readFileSync(join(ctx.workspace, "old.ts"), "utf8")).toBe("old\n");
		expect(readFileSync(join(ctx.workspace, "present.ts"), "utf8")).toBe("owned\n");
		expect(existsSync(join(ctx.workspace, "first.ts"))).toBe(false);
		expect(existsSync(join(ctx.workspace, "next.ts"))).toBe(false);
		expect(existsSync(join(ctx.workspace, "child"))).toBe(false);
	});

	it("requests permission for the entire patch including move destinations", async () => {
		const ctx = context({ "old.ts": "original\n" });
		ctx.sandbox = new Sandbox({ workspace: ctx.workspace, preset: "strict", autonomous: false });
		const requests: string[][] = [];
		ctx.onPermission = async (request) => {
			requests.push([...(request.paths ?? [])]);
			return false;
		};
		const patch = "*** Begin Patch\n*** Update File: old.ts\n*** Move to: moved.ts\n*** End Patch";
		const result = await call(createApplyPatchTool(ctx), { patch });
		expect(result.isError).toBe(true);
		expect(requests).toEqual([[join(ctx.workspace, "old.ts"), join(ctx.workspace, "moved.ts")]]);
		expect(readFileSync(join(ctx.workspace, "old.ts"), "utf8")).toBe("original\n");
		expect(existsSync(join(ctx.workspace, "moved.ts"))).toBe(false);
	});

	it("parses add, update with move, and delete", () => {
		const parsed = parseApplyPatch(
			"*** Begin Patch\n*** Add File: n.ts\n+one\n*** Update File: a.ts\n*** Move to: b.ts\n@@ fn\n x\n-y\n+z\n*** Delete File: old.ts\n*** End Patch",
		);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.operations.map((operation) => operation.kind)).toEqual(["add", "update", "delete"]);
		const update = parsed.operations[1];
		expect(update.kind === "update" && update.moveTo).toBe("b.ts");
	});

	it.each([
		"*** End Patch\n*** Begin Patch\n*** Add File: new\n+after",
		"*** End Patch\nother content",
		"*** Update File: old\n@@",
		"*** Update File: old\n unchanged",
		"*** Update File: old\n@@\n@@\n-old\n+new",
		"*** Update File: old\n*** Move to:  \n-old\n+new",
		"*** Update File: old\n*** End of File\n+tail",
		"*** Update File: old\n-old\n*** End of File\n+tail",
		"*** Update File: old\n-old\n*** End of File\n*** End of File",
		"*** Update File: old\n-old\n*** End of File\n@@\n+late",
		"*** Update File:  \n-old\n+new",
		"*** Add File:  \n+new",
		"*** Delete File:  ",
	])("rejects a malformed tail before touching a valid earlier file (%s)", async (body) => {
		const ctx = context({ early: "keep", old: "old\n" });
		const patch = `*** Begin Patch\n*** Delete File: early\n${body}\n*** End Patch`;
		expect(parseApplyPatch(patch).ok).toBe(false);
		const result = await createApplyPatchTool(ctx).execute("call", { patch });
		expect(result.isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, "early"), "utf8")).toBe("keep");
		expect(readFileSync(join(ctx.workspace, "old"), "utf8")).toBe("old\n");
	});

	it("keeps indented marker literals as context and permits spacing after an EOF anchor", async () => {
		const ctx = context({ a: "*** End of File\nold\nnext\nold\n", b: "old\nnext\nold\n" });
		const patch =
			"*** Begin Patch\n*** Update File: a\n *** End of File\n-old\n+new\n*** Update File: b\n-old\n+new\n*** End of File\n\n*** End Patch\n";
		const result = await createApplyPatchTool(ctx).execute("call", { patch });
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(ctx.workspace, "a"), "utf8")).toBe("*** End of File\nnew\nnext\nold\n");
		expect(readFileSync(join(ctx.workspace, "b"), "utf8")).toBe("old\nnext\nnew\n");
	});

	it("rejects malformed patches with a useful message", () => {
		expect(parseApplyPatch("*** Update File: a.ts")).toMatchObject({
			ok: false,
			error: expect.stringContaining("Begin Patch"),
		});
		expect(parseApplyPatch("*** Begin Patch\n*** Add File: a\nno plus\n*** End Patch")).toMatchObject({ ok: false });
		expect(parseApplyPatch("*** Begin Patch\n*** Update File: a\n x\n")).toMatchObject({
			ok: false,
			error: expect.stringContaining("End Patch"),
		});
	});

	it("locates hunks exactly, then ignoring whitespace drift", () => {
		const source = "function a() {\n  return 1;\n}\nfunction b() {\n  return 2;  \n}\n";
		const exact = applyHunks(
			source,
			[{ before: ["function a() {", "  return 1;"], after: ["function a() {", "  return 10;"], endOfFile: false }],
			"x",
		);
		expect(exact.ok && exact.content).toContain("return 10;");
		const fuzzy = applyHunks(source, [{ before: ["return 2;"], after: ["  return 20;"], endOfFile: false }], "x");
		expect(fuzzy.ok && fuzzy.content).toContain("return 20;");
		expect(applyHunks(source, [{ before: ["nope"], after: [], endOfFile: false }], "x")).toMatchObject({ ok: false });
	});

	it("applies a multi-file patch atomically through the tool", async () => {
		const ctx = context({ "a.ts": "const x = 1;\nconst y = 2;\n", "old.ts": "bye\n" });
		const result = await call(createApplyPatchTool(ctx), {
			patch: "*** Begin Patch\n*** Update File: a.ts\n const x = 1;\n-const y = 2;\n+const y = 3;\n*** Add File: n.ts\n+hello\n*** Delete File: old.ts\n*** End Patch",
		});
		expect(result.isError).toBeFalsy();
		expect(readFileSync(join(ctx.workspace, "a.ts"), "utf8")).toBe("const x = 1;\nconst y = 3;\n");
		expect(readFileSync(join(ctx.workspace, "n.ts"), "utf8")).toBe("hello\n");
		expect(existsSync(join(ctx.workspace, "old.ts"))).toBe(false);
		const failed = await call(createApplyPatchTool(ctx), {
			patch: "*** Begin Patch\n*** Add File: z.ts\n+z\n*** Update File: a.ts\n-missing\n+x\n*** End Patch",
		});
		expect(failed.isError).toBe(true);
		expect(existsSync(join(ctx.workspace, "z.ts"))).toBe(false);
	});
});

describe("str_replace", () => {
	it("honors a denied replacement without changing bytes", async () => {
		const ctx = context({ value: "before\n" });
		ctx.sandbox = new Sandbox({ workspace: ctx.workspace, preset: "strict", autonomous: false });
		ctx.onPermission = async () => false;
		const result = await call(createStrReplaceTool(ctx), { path: "value", old: "before", new: "after" });
		expect(result.isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, "value"), "utf8")).toBe("before\n");
	});

	it("rejects malformed text before attempting an exact replacement", async () => {
		const ctx = context({ value: "before\n" });
		const result = await call(createStrReplaceTool(ctx), { path: "value", old: "before", new: "bad\ud800" });
		expect(result.isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, "value"), "utf8")).toBe("before\n");
	});

	it("preserves mixed line endings and comments around a multiline replacement", async () => {
		const source = "// Ação 📚\r\na = 0\n// café\r\nb = 1\n// tail";
		const ctx = context({ "a.py": source });
		const result = await call(createStrReplaceTool(ctx), {
			path: "a.py",
			old: "a = 0\n// café",
			new: "a = 2\n// café",
		});
		expect(result.isError).toBeFalsy();
		expect(result.details).toMatchObject({ additions: 1, deletions: 1 });
		expect(readFileSync(join(ctx.workspace, "a.py"), "utf8")).toBe(source.replace("a = 0", "a = 2"));
	});

	it("replaces a unique occurrence and refuses ambiguity with line numbers and closest hints", async () => {
		const ctx = context({ "a.ts": "let a = 1;\nlet b = 1;\nfunction computeFast(n) {\n  return n * 2;\n}\n" });
		const tool = createStrReplaceTool(ctx);
		const ambig = await call(tool, { path: "a.ts", old: "= 1;", new: "= 2;" });
		expect(ambig.isError).toBe(true);
		expect(text(ambig)).toContain("at lines 1, 2");
		const missing = await call(tool, {
			path: "a.ts",
			old: "function computeFast(n) {\n  return n * 3;\n}",
			new: "x",
		});
		expect(missing.isError).toBe(true);
		expect(text(missing)).toContain("Closest lines:");
		expect(text(missing)).toContain("L3: function computeFast(n)");
		const ok = await call(tool, { path: "a.ts", old: "let b = 1;", new: "let b = 2;" });
		expect(ok.isError).toBeFalsy();
		expect(readFileSync(join(ctx.workspace, "a.ts"), "utf8")).toContain("let b = 2;\n");
		expect(text(await call(tool, { path: "a.ts", old: "zzz", new: "" }))).toContain("not found");
	});
});

describe("artifact tool", () => {
	it("pages and greps stored outputs by handle", async () => {
		const ctx = context();
		const stored = ctx.artifacts.put(
			Array.from({ length: 500 }, (_, index) => (index === 321 ? "ERROR: boom" : `line ${index}`)).join("\n"),
		);
		const tool = createArtifactTool(ctx);
		expect(text(await call(tool, { id: stored.id, pattern: "ERROR" }))).toBe("322:ERROR: boom");
		expect(text(await call(tool, { id: stored.id, offset: 10, limit: 2 }))).toBe("11:line 10\n12:line 11");
		expect((await call(tool, { id: "art_deadbeef" })).isError).toBe(true);
	});
});
