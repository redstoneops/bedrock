import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentTag, createEditTool, type ToolContext } from "../src/index.ts";
import { saveEdits } from "../src/save-edits.ts";

let root: string;
const original = "// ação 📚\r\n";
const updated = "// test\r\n";
const names = ["first.ts", "last.ts"];
const edits = () =>
	names.map((relative) => ({
		relative,
		absolute: join(root, relative),
		before: original,
		after: updated,
	}));
const patch = names.map((name) => `¶${name}#${contentTag(original)}\nPUT 1\n// test`).join("\n");

function context(ask = false): ToolContext {
	return {
		workspace: root,
		artifacts: new ArtifactStore({ kind: "memory" }),
		sandbox: new Sandbox({ workspace: root, preset: ask ? "strict" : "yolo", autonomous: !ask }),
	};
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bedrock-batch-"));
	for (const file of edits()) writeFileSync(file.absolute, file.before);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("publishing a multi-file edit", () => {
	it("restores deleted files and removes new files and directories after a later publication error", () => {
		const files = edits();
		const created = { absolute: join(root, "new/child/empty"), relative: "new/child/empty", after: "" };
		const removed = { absolute: files[0].absolute, relative: files[0].relative, before: original };
		chmodSync(removed.absolute, 0o711);
		expect(() =>
			saveEdits([created, removed, files[1]], (src) => {
				expect(readFileSync(created.absolute, "utf8")).toBe("");
				expect(readdirSync(root)).not.toContain(removed.relative);
				renameSync(src, join(root, "missing", "child"));
			}),
		).toThrow("ENOENT");
		for (const file of files) expect(readFileSync(file.absolute, "utf8")).toBe(original);
		expect(statSync(files[0].absolute).mode & 0o777).toBe(0o711);
		expect(readdirSync(root).sort()).toEqual(names);
	});

	it("never overwrites a destination that appears during a batch", () => {
		const file = edits()[0];
		const created = { absolute: join(root, "new/value"), relative: "new/value", after: "desired" };
		expect(() =>
			saveEdits([file, created], (src, dest) => {
				renameSync(src, dest);
				if (String(src).endsWith("pending")) writeFileSync(created.absolute, "external");
			}),
		).toThrow("already exists");
		expect(readFileSync(file.absolute, "utf8")).toBe(original);
		expect(readFileSync(created.absolute, "utf8")).toBe("external");
		expect(readdirSync(join(root, "new"))).toEqual(["value"]);
	});

	it("leaves both originals intact if the second file is read-only", async () => {
		chmodSync(join(root, names[1]), 0o444);
		const result = await createEditTool(context()).execute("readonly", { patch });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining("last.ts") });
		for (const file of edits()) expect(readFileSync(file.absolute, "utf8")).toBe(original);
		expect(readdirSync(root).sort()).toEqual(names);
	});

	it.each([true, false])("rechecks an earlier file after the next permission prompt, unchanged=%s", async (noop) => {
		const ctx = context(true);
		let requests = 0;
		ctx.onPermission = async () => {
			if (++requests === 2) writeFileSync(join(root, names[0]), "newer\n");
			return true;
		};
		const current = noop ? patch.replace("// test", "// ação 📚") : patch;
		const result = await createEditTool(ctx).execute("permission", { patch: current });
		expect(requests).toBe(2);
		expect(result.isError).toBe(true);
		expect(readFileSync(join(root, names[0]), "utf8")).toBe("newer\n");
		expect(readFileSync(join(root, names[1]), "utf8")).toBe(original);
		expect(readdirSync(root).sort()).toEqual(names);
	});

	it("rolls back an already published replacement on a later I/O error", () => {
		const files = edits();
		chmodSync(files[0].absolute, 0o751);
		expect(() =>
			saveEdits(files, (src, dest) => {
				if (dest === files[1].absolute) {
					expect(readFileSync(files[0].absolute, "utf8")).toBe(updated);
					return renameSync(src, join(root, "missing", "child"));
				}
				renameSync(src, dest);
			}),
		).toThrow("ENOENT");
		for (const file of files) expect(readFileSync(file.absolute, "utf8")).toBe(original);
		expect(statSync(files[0].absolute).mode & 0o777).toBe(0o751);
		expect(readdirSync(root).sort()).toEqual(names);
	});

	it("keeps the backup when another writer changes the first published file", () => {
		const files = edits();
		expect(() =>
			saveEdits(files, (src, dest) => {
				if (dest === files[1].absolute) {
					writeFileSync(files[0].absolute, "external\n");
					throw new Error("failed to save last file");
				}
				renameSync(src, dest);
			}),
		).toThrow("Recovery needed");
		expect(readFileSync(files[0].absolute, "utf8")).toBe("external\n");
		expect(readFileSync(files[1].absolute, "utf8")).toBe(original);
		const backups = readdirSync(root).filter((name) => name.startsWith(".bedrock-edit-"));
		expect(backups).toHaveLength(1);
		expect(readFileSync(join(root, backups[0], "original"), "utf8")).toBe(original);
	});

	it("does not publish a cancelled batch", async () => {
		const signal = AbortSignal.abort();
		const result = await createEditTool(context()).execute("cancel", { patch }, signal);
		expect(result.isError).toBe(true);
		for (const file of edits()) expect(readFileSync(file.absolute, "utf8")).toBe(original);
		expect(readdirSync(root).sort()).toEqual(names);
	});

	it("retains executable modes and removes staging directories on success", async () => {
		chmodSync(join(root, names[0]), 0o751);
		const result = await createEditTool(context()).execute("ok", { patch });
		expect(result.isError).toBeFalsy();
		for (const file of edits()) expect(readFileSync(file.absolute, "utf8")).toBe(updated);
		expect(statSync(join(root, names[0])).mode & 0o777).toBe(0o751);
		expect(readdirSync(root).sort()).toEqual(names);
	});
});
