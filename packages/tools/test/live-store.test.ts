import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type LiveDefinition, loadDefinitions, parseDefinition, saveDefinition } from "../src/live-store.ts";
import type { ToolContext } from "../src/types.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(preset: "strict" | "standard" | "yolo" = "yolo") {
	const root = mkdtempSync(join(tmpdir(), "bedrock-live-"));
	roots.push(root);
	const workspace = join(root, "project");
	mkdirSync(workspace);
	const ctx: ToolContext = {
		workspace,
		sandbox: new Sandbox({ workspace, preset, autonomous: false }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	const directory = join(workspace, ".bedrock", "extensions");
	return { ctx, directory, root };
}

const base: LiveDefinition = {
	name: "inspect_2",
	description: "Inspect the input.",
	code: "return input;",
	instructions: "Look at the input.\nSummarize the answer.",
};

describe("live extension manifests", () => {
	it("validates a synchronous body without running it on parse, save or discovery", async () => {
		const { ctx, directory } = project();
		const code = "globalThis.__bedrockLiveStoreTest = true; return input;";
		const definition = { ...base, code };
		expect(parseDefinition(definition)).toEqual(definition);
		await saveDefinition(ctx, definition, false);
		expect(loadDefinitions(ctx)).toEqual({ definitions: [definition], warnings: [] });
		expect(Reflect.has(globalThis, "__bedrockLiveStoreTest")).toBe(false);
		expect(JSON.parse(readFileSync(join(directory, "inspect_2.json"), "utf8"))).toEqual(definition);
	});

	it("accepts instructions, code or both and checks boundaries", () => {
		expect(parseDefinition({ ...base, code: undefined, instructions: "x".repeat(8000) })).not.toHaveProperty("code");
		expect(parseDefinition({ ...base, name: "a".repeat(48), instructions: undefined })).not.toHaveProperty(
			"instructions",
		);
		expect(() => parseDefinition({ ...base, instructions: "x".repeat(8001) })).toThrow(/instructions/);
		expect(() => parseDefinition({ ...base, code: "x".repeat(32_001) })).toThrow(/code/);
		for (const code of ["return )", "return await input;", "with (input) { return value; }", "} function extra() {"])
			expect(() => parseDefinition({ ...base, code })).toThrow(/synchronous JavaScript/);
		expect(() => parseDefinition({ ...base, code: undefined, instructions: undefined })).toThrow(/Provide/);
		for (const name of ["", "9bad", "Upper", "_first", "bad-name", "../other", "x".repeat(49)])
			expect(() => parseDefinition({ ...base, name })).toThrow(/name/);
		for (const description of ["", "   ", "two\nlines", "x".repeat(241)])
			expect(() => parseDefinition({ ...base, description })).toThrow(/description/);
	});

	it("keeps the original until an explicit replacement is requested and removes staged files", async () => {
		const { ctx, directory } = project();
		expect(loadDefinitions(ctx)).toEqual({ definitions: [], warnings: [] });
		expect(existsSync(directory)).toBe(false);
		await saveDefinition(ctx, base);
		const update = { ...base, code: "return input.score;" };
		await expect(saveDefinition(ctx, update, false)).rejects.toThrow(/already exists/);
		expect(loadDefinitions(ctx).definitions).toEqual([base]);
		await saveDefinition(ctx, update, true);
		expect(loadDefinitions(ctx).definitions).toEqual([update]);
		expect(readdirSync(directory)).toEqual(["inspect_2.json"]);
	});

	it("reads valid files in name order and isolates malformed or oversized manifests", async () => {
		const { ctx, directory } = project();
		await saveDefinition(ctx, base, false);
		await saveDefinition(ctx, { ...base, name: "a" }, false);
		writeFileSync(join(directory, "wrong.json"), JSON.stringify(base));
		writeFileSync(join(directory, "bad.json"), "{");
		writeFileSync(join(directory, "large.json"), "a".repeat(128 * 1024 + 1));
		writeFileSync(join(directory, "other.js"), "throw Error()");
		const { definitions, warnings } = loadDefinitions(ctx);
		expect(definitions.map((def) => def.name)).toEqual(["a", "inspect_2"]);
		expect(warnings).toHaveLength(3);
		expect(warnings.join(" ")).toMatch(/bad.json.*large.json.*wrong.json/);
	});

	it("persists instruction-only extensions without a prompt in a standard workspace", async () => {
		const { ctx } = project("standard");
		const instructions = {
			name: "review",
			description: "Review checklist.",
			instructions: "Check tests.\nList gaps.",
		};
		ctx.onPermission = vi.fn(async () => false);
		await saveDefinition(ctx, instructions);
		expect(loadDefinitions(ctx)).toEqual({ definitions: [instructions], warnings: [] });
		expect(ctx.onPermission).not.toHaveBeenCalled();
	});

	it("honors strict approval and never auto-approves a synchronous read", async () => {
		const { ctx, directory } = project("strict");
		await expect(saveDefinition(ctx, base, false)).rejects.toThrow(/not approved/);
		expect(existsSync(directory)).toBe(false);
		const approve = vi.fn(async () => true);
		ctx.onPermission = approve;
		await saveDefinition(ctx, base, false);
		expect(approve).toHaveBeenCalledWith(
			{ tool: "create_extension", paths: [join(directory, "inspect_2.json")] },
			expect.objectContaining({ effect: "ask" }),
		);
		const result = loadDefinitions(ctx);
		expect(result.definitions).toHaveLength(0);
		expect(result.warnings).toHaveLength(1);
		expect(approve).toHaveBeenCalledTimes(1);
	});

	it("checks the path again after a permission prompt", async () => {
		const { ctx, root } = project("strict");
		const outside = join(root, "outside");
		mkdirSync(outside);
		ctx.onPermission = async () => {
			symlinkSync(outside, join(ctx.workspace, ".bedrock"), "dir");
			return true;
		};
		await expect(saveDefinition(ctx, base)).rejects.toThrow(/symbolic link/);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("checks read permissions for individual manifests and does not replace denied files", async () => {
		const { ctx, directory } = project();
		await saveDefinition(ctx, base, false);
		ctx.sandbox = new Sandbox({
			workspace: ctx.workspace,
			preset: "yolo",
			autonomous: false,
			privatePaths: [join(directory, "inspect_2.json")],
		});
		expect(loadDefinitions(ctx).definitions).toEqual([]);
		await expect(saveDefinition(ctx, base, true)).rejects.toThrow(/denied/);
	});

	it.each([".bedrock", "extensions", "manifest"])(
		"skips symbolic links at %s on both reads and writes",
		async (level) => {
			const { ctx, directory, root } = project();
			const target = join(root, "other");
			if (level === "manifest") {
				mkdirSync(directory, { recursive: true });
				writeFileSync(target, JSON.stringify(base));
				symlinkSync(target, join(directory, "inspect_2.json"), "file");
			} else {
				mkdirSync(target);
				const path = join(ctx.workspace, ".bedrock");
				if (level === "extensions") mkdirSync(path);
				symlinkSync(target, level === "extensions" ? directory : path, "dir");
			}
			const { definitions, warnings } = loadDefinitions(ctx);
			expect(definitions).toHaveLength(0);
			expect(warnings.join(" ")).toMatch(/symbolic link/i);
			await expect(saveDefinition(ctx, { ...base, code: "return 2;" }, true)).rejects.toThrow(/symbolic link/i);
			if (level === "manifest") expect(readFileSync(target, "utf8")).toBe(JSON.stringify(base));
			else expect(readdirSync(target)).toEqual([]);
		},
	);

	it("bounds file count and bytes while allowing updates at the project limit", async () => {
		const { ctx, directory } = project();
		await expect(saveDefinition(ctx, { ...base, code: `//${"\u0001".repeat(24_000)}` })).rejects.toThrow(/128 KiB/);
		for (let i = 0; i < 32; i++) await saveDefinition(ctx, { ...base, name: `tool_${i}` });
		await expect(saveDefinition(ctx, base, false)).rejects.toThrow(/32/);
		await saveDefinition(ctx, { ...base, name: "tool_0" }, true);
		writeFileSync(join(directory, "zz.json"), JSON.stringify({ ...base, name: "zz" }));
		const result = loadDefinitions(ctx);
		expect(result.definitions).toHaveLength(32);
		expect(result.warnings.join(" ")).toContain("32");
	});
});
