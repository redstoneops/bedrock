import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BedrockEvent, createId } from "@bedrock/protocol";
import { expect, it } from "vitest";
import { extensionHooks, loadExtensions } from "../src/index.ts";

it("loads an explicit JS extension, freezes check contributions and sends private event copies", async () => {
	const folder = mkdtempSync(join(tmpdir(), "bedrock-ext-"));
	try {
		writeFileSync(
			join(folder, "example.mjs"),
			`export default {
			name:"quality", context:"Test the boundary.", checks:[{name:"edge",command:"npm test",visibility:"holdout"}],
			onEvent(event){ event.text="different"; }
		}`,
		);
		const loaded = await loadExtensions(["./example.mjs"], folder);
		const hooks = extensionHooks(loaded);
		loaded[0].checks?.splice(0);
		const event: BedrockEvent = {
			type: "notice",
			level: "info",
			text: "original",
			missionId: createId("mission"),
			at: "now",
		};
		hooks.emit(event);
		expect(event.text).toBe("original");
		expect(hooks.checks).toMatchObject([{ name: "quality/edge", command: "npm test", visibility: "holdout" }]);
		expect(hooks.context).toContain("Test the boundary.");
		expect(() => extensionHooks([...loaded, ...loaded])).toThrow(/unique/);
		expect(() => extensionHooks([{ name: "empty", checks: [{ name: "bad", command: " " }] }])).toThrow(/invalid/);
		await expect(loadExtensions(["example.json"], folder)).rejects.toThrow(/extension file/);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
