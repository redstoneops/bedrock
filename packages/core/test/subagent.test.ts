import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { defaultConfig } from "@bedrock/protocol";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { createSubagentTool } from "../src/index.ts";

const workspaces: string[] = [];
afterEach(() => {
	for (const path of workspaces.splice(0)) rmSync(path, { recursive: true, force: true });
});

function setup() {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-delegate-"));
	workspaces.push(workspace);
	const context = {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	const config = defaultConfig();
	const faux = fauxProvider({ models: [{ id: "requested" }, { id: "alternative" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	config.roles.default = `${faux.provider.id}/requested`;
	config.roles.roles.worker = { model: config.roles.default };
	const ai = new Ai({ config, models });
	return { context, ai, faux };
}

it.each(["role", "parent", "relentless", "default"] as const)(
	"uses the worker's model policy for side tasks (%s)",
	async (mode) => {
		const { ai, context, faux } = setup();
		const used: string[] = [];
		const record =
			(message: ReturnType<typeof fauxAssistantMessage>) =>
			(_context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
				used.push(model.id);
				return message;
			};
		faux.setResponses([
			record(fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_not_found" })),
			record(fauxAssistantMessage("recovered")),
		]);
		ai.config.roles.roles.worker.pinned = mode === "role";
		const tool = createSubagentTool({
			ai,
			context,
			pinnedModel: mode === "parent" || mode === "relentless",
			relentless: mode === "relentless",
		});
		const result = await tool.execute("side", { task: "Read the module" });
		const canSwitch = mode === "default" || mode === "relentless";
		expect(used).toEqual(canSwitch ? ["requested", "alternative"] : ["requested"]);
		expect(Boolean(result.isError)).toBe(!canSwitch);
		expect(JSON.stringify(result.content)).toContain(canSwitch ? "recovered" : "model_not_found");
	},
);
