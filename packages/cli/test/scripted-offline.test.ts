import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, ROLES } from "@bedrock/protocol";
import { expect, it } from "vitest";
import { createAi, providerModels } from "../src/runtime.ts";

it("keeps all scripted roles on the replay provider even when other models are present", () => {
	const folder = mkdtempSync(join(tmpdir(), "bedrock-offline-"));
	try {
		const config = defaultConfig();
		const original = structuredClone(config);
		const script = join(folder, "script.json");
		writeFileSync(script, JSON.stringify([{ text: "done" }]));
		const ai = createAi(config, providerModels(), script);
		expect(config).toEqual(original);
		for (const role of ROLES) {
			expect(ai.resolve(role).model.provider).toBe("script");
			expect(ai.fallbackModels(role)).toEqual([]);
		}
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});
