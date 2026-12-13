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
import { contentTag, createCodeTool, createReadTool, createTools, type ToolContext } from "../src/index.ts";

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
