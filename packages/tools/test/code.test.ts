import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { applyPatch } from "diff";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	contentTag,
	createCodeTool,
	createEditTool,
	createReadTool,
	createTools,
	createWriteTool,
	type ToolContext,
} from "../src/index.ts";

let ctx: ToolContext;
const original = "alpha\r\nbeta\r\ngamma\r\n";
const base = { reason: "Update the example", path: "test.txt" };
const edit = { ...base, tag: contentTag(original), edits: [{ old: "alpha", new: "first" }] };
const file = () => join(ctx.workspace, base.path);
const contents = () => readFileSync(file(), "utf8");
beforeEach(() => {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-code-"));
	ctx = {
		workspace,
		artifacts: new ArtifactStore({ kind: "memory" }),
		sandbox: new Sandbox({ workspace, preset: "standard", autonomous: false }),
	};
	writeFileSync(file(), original);
});
afterEach(() => rmSync(ctx.workspace, { recursive: true, force: true }));

describe("code", () => {
	it("shows a short original row when the exact text differs and explains numbered input", async () => {
		const source = "const start = 1;\n  return value ?? 0;\n// tail\n";
		writeFileSync(file(), source);
		const code = createCodeTool(ctx);
		for (const [old, hint] of [
			["  return value ?? 4;", "line 2"],
			["2:  return value ?? 0;", "line-number prefixes"],
		]) {
			const result = await code.execute("missing", {
				...base,
				tag: contentTag(source),
				edits: [{ old, new: "changed" }],
			});
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining(hint) });
			expect(contents()).toBe(source);
		}
	});

	it("keeps a missing-text hint short on a minified line", async () => {
		const source = `const items = ${"0,".repeat(50000)}\n`;
		writeFileSync(file(), source);
		const result = await createCodeTool(ctx).execute("long", {
			...base,
			tag: contentTag(source),
			edits: [{ old: "const items = 123", new: "new" }],
		});
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content).length).toBeLessThan(500);
		expect(contents()).toBe(source);
	});

	it("identifies both original edit indexes after sorting overlapping replacements", async () => {
		const result = await createCodeTool(ctx).execute("overlap", {
			...edit,
			edits: [
				{ old: "pha", new: "X" },
				{ old: "gamma", new: "Y" },
				{ old: "alpha", new: "Z" },
			],
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("edit 1: overlapping edits with edit 3"),
		});
		expect(contents()).toBe(original);
	});

	it("rejects malformed Unicode in all three editors before saving bytes", async () => {
		const invalid = "bad\ud800";
		const code = createCodeTool(ctx);
		const write = createWriteTool(ctx);
		const line = createEditTool(ctx);
		const tag = contentTag(original);
		for (const run of [
			() => code.execute("bad", { ...edit, edits: [{ old: "alpha", new: invalid }] }),
			() => write.execute("bad", { path: base.path, content: `¶${base.path}#${tag}\n${invalid}` }),
			() => line.execute("bad", { patch: `¶${base.path}#${tag}\nPUT 1\n${invalid}` }),
		]) {
			const result = await run();
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("Unicode") });
			expect(contents()).toBe(original);
		}
		const result = await code.execute("emoji", { ...edit, edits: [{ old: "alpha", new: "café 🦊" }] });
		expect(result.isError).toBeFalsy();
		expect(contents()).toBe(original.replace("alpha", "café 🦊"));
	});

	it("does not create a tag from replacement characters in invalid UTF-8 files", async () => {
		const bytes = Buffer.from([0x61, 0x0a, 0xc3, 0x28, 0x0a]);
		writeFileSync(file(), bytes);
		const fake = contentTag(bytes.toString("utf8"));
		const read = await createReadTool(ctx).execute("read", { path: base.path });
		expect(read.isError).toBe(true);
		expect(read.content[0]).toMatchObject({ text: expect.stringContaining("UTF-8") });
		const fileEdit = await createEditTool(ctx).execute("bad", { patch: `¶${base.path}#${fake}\nPUT 1\nb` });
		expect(fileEdit.isError).toBe(true);
		const write = await createWriteTool(ctx).execute("bad", {
			path: base.path,
			content: `¶${base.path}#${fake}\nhello`,
		});
		expect(write.isError).toBe(true);
		expect(readFileSync(file())).toEqual(bytes);
	});

	it("does not split an emoji at the read output limit", async () => {
		const source = "a📚é\n";
		writeFileSync(file(), source);
		const result = await createReadTool({ ...ctx, maxReadChars: 4 }).execute("read", { path: base.path });
		expect(result.details).toMatchObject({ truncated: true, tag: contentTag(source) });
		const body = result.content[0];
		if (body.type !== "text") throw new Error("expected text");
		expect(body.text.isWellFormed()).toBe(true);
		expect(body.text).toContain("1:a\n...");
	});

	it("uses the normalized read view and preserves mixed endings outside and inside each edit", async () => {
		const source = "\ufeff// ação 📚\r\nexport const a = 0;\n// café\r\nexport const b = 0;\n// end";
		writeFileSync(file(), source);
		const code = createCodeTool(ctx);
		const result = await code.execute("mixed", {
			...base,
			tag: contentTag(source),
			edits: [
				{ old: "b = 0;\n// end", new: "b = 1;\n// end", line: 4 },
				{ old: "a = 0;\n// café\n", new: "a = 1;\n// café\n" },
			],
		});
		expect(result.isError).toBeFalsy();
		expect(result.details).toMatchObject({ additions: 2, deletions: 2 });
		expect(contents()).toBe(source.replaceAll("= 0", "= 1"));
	});

	it.each([
		["one\r\ntwo", "two", "two\nthree", "one\r\ntwo\r\nthree"],
		["one\ntwo\r\n", "two", "two\nthree", "one\ntwo\r\nthree\r\n"],
		["a\r\nb\nc\r\n", "\nb\n", "\nβ\n", "a\r\nβ\nc\r\n"],
	])("borrows local endings for inserted breaks in %j", async (source, old, replacement, expected) => {
		writeFileSync(file(), source);
		const result = await createCodeTool(ctx).execute("local", {
			...base,
			tag: contentTag(source),
			edits: [{ old, new: replacement }],
		});
		expect(result.isError).toBeFalsy();
		expect(contents()).toBe(expected);
	});

	it("lists duplicate lines and accepts a unique start on the chosen original line", async () => {
		const source = "first()\r\n  return 0\r\nsecond()\r\n  return 0\r\n";
		writeFileSync(file(), source);
		const code = createCodeTool(ctx);
		const replace = { old: "return 0", new: "return 1" };
		const params = { ...base, tag: contentTag(source), edits: [replace] };
		const retry = await code.execute("ambiguous", params);
		expect(retry.isError).toBe(true);
		expect(retry.content[0]).toMatchObject({ text: expect.stringContaining("lines 2, 4") });
		expect(contents()).toBe(source);
		const result = await code.execute("retry", {
			...params,
			edits: [
				{ old: "first()", new: "// before\nfirst()", line: 1 },
				{ ...replace, line: 4 },
			],
		});
		expect(result.isError).toBeFalsy();
		expect(contents()).toBe("// before\r\nfirst()\r\n  return 0\r\nsecond()\r\n  return 1\r\n");
	});

	it("still requires exact, unambiguous text when given an original line", async () => {
		const source = "alpha\naaaa\n📚 café\ntail\n";
		writeFileSync(file(), source);
		const code = createCodeTool(ctx);
		const params = { ...base, tag: contentTag(source) };
		for (const entry of [
			{ old: "alpha", line: 3 },
			{ old: "alpha", line: 0 },
			{ old: "alpha", line: 1.5 },
			{ old: "aa", line: 2 },
			{ old: "absent", line: 3 },
			{ old: "tail", line: 9000 },
		]) {
			const result = await code.execute("bad", { ...params, edits: [{ ...entry, new: "changed" }] });
			expect(result.isError).toBe(true);
			expect(contents()).toBe(source);
		}
		const result = await code.execute("good", {
			...params,
			edits: [{ old: "café\ntail", new: "coffee\nend", line: 3 }],
		});
		expect(result.isError).toBeFalsy();
		expect(contents()).toBe("alpha\naaaa\n📚 coffee\nend\n");
	});

	it("bounds the retry hint when a small literal repeats many times", async () => {
		const source = "value\n".repeat(100000);
		writeFileSync(file(), source);
		const result = await createCodeTool(ctx).execute("many", {
			...base,
			tag: contentTag(source),
			edits: [{ old: "value", new: "other" }],
		});
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("lines 1, 2, 3") });
		expect(JSON.stringify(result.content).length).toBeLessThan(300);
		expect(contents()).toBe(source);
	});

	it("previews then creates exactly the bytes given and refuses to overwrite", async () => {
		const code = createCodeTool(ctx);
		expect(createTools(ctx, { exclude: ["code"] }).some((t) => t.name === "code")).toBe(false);
		const input = { ...base, path: "src/a.ts", content: "export const a = 1;" };
		const preview = await code.execute("p", { ...input, dryRun: true });
		expect(preview.details).toMatchObject({ dryRun: true, additions: 1, deletions: 0 });
		expect(existsSync(join(ctx.workspace, "src"))).toBe(false);
		const result = await code.execute("c", input);
		expect(result.details).toMatchObject({ created: true, dryRun: false, tag: contentTag(input.content) });
		expect((await code.execute("r", { ...input, content: "replaced" })).isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, input.path), "utf8")).toBe(input.content);
	});

	it("plans all replacements against the original text and emits an applicable patch", async () => {
		const code = createCodeTool(ctx);
		const input = {
			...edit,
			edits: [
				{ old: "beta\ngamma", new: "$&\nend" },
				{ old: "alpha", new: "beta" },
			],
		};
		const preview = await code.execute("p", { ...input, dryRun: true });
		expect(preview.details).toMatchObject({ dryRun: true, tag: edit.tag });
		expect(contents()).toBe(original);
		const result = await code.execute("c", input);
		expect(contents()).toBe("beta\r\n$&\r\nend\r\n");
		expect(result.details).toMatchObject({ tag: contentTag(contents()), additions: 2, deletions: 2 });
		const body = result.content[0];
		if (body.type !== "text") throw new Error("Expected a diff");
		expect(applyPatch(original, body.text.slice(body.text.indexOf("--- ")))).toBe(contents());
	});

	it.each([
		{ reason: " " },
		{ tag: undefined },
		{ tag: "stale" },
		{ edits: [] },
		{ content: "x" },
		{ edits: [{ old: "", new: "x" }] },
		{ edits: [...edit.edits, { old: "missing", new: "x" }] },
		{ edits: [...edit.edits, { old: "pha", new: "x" }] },
		{ edits: [...edit.edits, { old: "a", new: "x" }] },
	])("rejects invalid or ambiguous plans before writing (%j)", async (params) => {
		expect((await createCodeTool(ctx).execute("c", { ...edit, ...params })).isError).toBe(true);
		expect(contents()).toBe(original);
	});

	it("checks write permissions even for previews and rechecks the tag after approval", async () => {
		ctx.sandbox = new Sandbox({ workspace: ctx.workspace, preset: "strict", autonomous: false });
		const code = createCodeTool(ctx);
		expect((await code.execute("c", { ...edit, dryRun: true })).isError).toBe(true);
		ctx.onPermission = async () => {
			writeFileSync(file(), `${original}concurrent update`);
			return true;
		};
		expect((await code.execute("c", edit)).isError).toBe(true);
		expect(contents()).toBe(`${original}concurrent update`);
	});

	it("rejects protected paths, escapes and linked directories", async () => {
		ctx.sandbox = new Sandbox({ workspace: ctx.workspace, preset: "yolo", autonomous: true });
		symlinkSync(ctx.workspace, join(ctx.workspace, "linked"), "junction");
		for (const path of ["../outside.txt", ".git", ".git/config", ".bedrock/gate/test", ".env", "linked/other.txt"]) {
			expect((await createCodeTool(ctx).execute("c", { ...base, path, content: "x", dryRun: true })).isError).toBe(
				true,
			);
		}
	});

	it("retains the BOM, permissions and final newline convention", async () => {
		const input = "\uFEFF#!/bin/sh\necho before";
		writeFileSync(file(), input);
		chmodSync(file(), 0o775);
		const prior = statSync(file()).mode;
		const result = await createCodeTool(ctx).execute("c", {
			...base,
			tag: contentTag(input),
			edits: [{ old: "before", new: "after" }],
		});
		expect(result.isError).toBeFalsy();
		expect(contents()).toBe("\uFEFF#!/bin/sh\necho after");
		expect(statSync(file()).mode).toBe(prior);
	});

	it("keeps the full diff accessible when clipping a long preview", async () => {
		const result = await createCodeTool(ctx).execute("c", {
			...base,
			path: "many.ts",
			content: "// row\n".repeat(5000),
			dryRun: true,
		});
		const details = result.details as { artifactId: string; additions: number };
		expect(details.additions).toBe(5000);
		expect(ctx.artifacts.getById(details.artifactId)?.match(/^\+\/\/ row$/gm)).toHaveLength(5000);
		expect(existsSync(join(ctx.workspace, "many.ts"))).toBe(false);
	});

	it("edits a small window in a large file using the tag from read", async () => {
		const input = `${"row\n".repeat(105_000)}needle\n`;
		writeFileSync(file(), input);
		const read = await createReadTool(ctx).execute("r", { path: base.path, offset: 105_000 });
		expect(read.details).toMatchObject({ tag: contentTag(input) });
		expect(read.content[0]).toMatchObject({ text: expect.stringContaining("105001:needle") });
		const result = await createCodeTool(ctx).execute("c", {
			...base,
			tag: contentTag(input),
			edits: [{ old: "needle", new: "done" }],
		});
		expect(result.details).toMatchObject({ additions: 1, deletions: 1 });
		expect(contents()).toBe(input.replace("needle", "done"));
	});
});

describe("successive edits", () => {
	it("reuses the returned header from write, code and edit without guessing or rereading", async () => {
		const path = "answer.ts";
		const write = createWriteTool(ctx);
		const code = createCodeTool(ctx);
		const editor = createEditTool(ctx);
		const tagOf = (result: Awaited<ReturnType<typeof write.execute>>) => {
			const first = result.content[0];
			const tag = first.type === "text" ? first.text.match(/^¶answer\.ts#([0-9A-F]{4})$/m)?.[1] : undefined;
			expect(tag).toBe(contentTag(readFileSync(join(ctx.workspace, path), "utf8")));
			expect(result.details).toMatchObject({ tag });
			return tag;
		};
		const start = tagOf(await write.execute("1", { path, content: "¶answer.ts\nexport const n = 4;" }));
		const update = { reason: "Correct the sum", path, tag: start, edits: [{ old: "4", new: "5" }] };
		const preview = await code.execute("2", { ...update, dryRun: true });
		expect(preview.details).toMatchObject({ dryRun: true, tag: start });
		expect(JSON.stringify(preview.content)).not.toContain("¶answer.ts#");
		const changed = tagOf(await code.execute("3", update));
		const last = tagOf(await editor.execute("4", { patch: `¶answer.ts#${changed}\nPUT 1\nexport const n = 42;` }));
		tagOf(await write.execute("5", { path, content: `¶answer.ts#${last}\nexport const n = 6 * 7;` }));
		expect((await code.execute("6", update)).isError).toBe(true);
		expect(readFileSync(join(ctx.workspace, path), "utf8")).toBe("export const n = 6 * 7;\n");
	});

	it("exposes one post-edit header for every file in the batch", async () => {
		const created = await createCodeTool(ctx).execute("1", {
			path: "new.ts",
			reason: "Add an entry",
			content: "one\n",
		});
		expect(JSON.stringify(created.content)).toContain(`¶new.ts#${contentTag("one\n")}`);
		const patch = `¶new.ts#${contentTag("one\n")}\nPUT 1\ntwo\n¶test.txt#${contentTag(original)}\nPUT 1\nhello`;
		const changed = await createEditTool(ctx).execute("2", { patch });
		const tags = { "new.ts": contentTag("two\n"), "test.txt": contentTag(contents()) };
		expect(changed.details).toMatchObject({ tags });
		for (const [file, tag] of Object.entries(tags))
			expect(JSON.stringify(changed.content)).toContain(`¶${file}#${tag}`);
	});
});
