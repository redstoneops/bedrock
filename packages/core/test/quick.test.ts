import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { createId, defaultConfig } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { QuickSession } from "../src/quick.ts";

describe("QuickSession", () => {
	it("restores prior messages and rebinds cleanly when forked", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("resumed answer noting factorial(5)=120")]);
		const ai = new Ai({ config: defaultConfig(), models });

		const initialMessages: AgentMessage[] = [
			{ role: "user", content: "remember x = 42", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "noted x = 42" }],
				api: "openai-responses",
				provider: "faux",
				model: "faux",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		];

		const session = new QuickSession({
			ai,
			workspace: process.cwd(),
			sandbox: new Sandbox({ workspace: process.cwd(), preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: () => {},
			sessionId: createId("session"),
			initialMessages,
		});

		expect(session.exportMessages()).toHaveLength(2);
		await session.send("what is 5!?");
		expect(session.exportMessages().length).toBeGreaterThanOrEqual(4);

		const originalId = session.sessionId;
		const forkedId = createId("session");
		session.rebindSession(forkedId);
		expect(session.sessionId).toBe(forkedId);
		expect(session.sessionId).not.toBe(originalId);
		expect(session.agent.sessionId).toBe(forkedId);
	});
});
