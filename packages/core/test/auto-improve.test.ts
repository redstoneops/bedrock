import { Ai } from "@bedrock/ai";
import { defaultConfig } from "@bedrock/protocol";
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { AutoImprove, type ImprovementStep } from "../src/auto-improve.ts";

function setup() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const ai = new Ai({ config: defaultConfig(), models });
	const agent = new Agent({
		streamFn: models.streamSimple.bind(models),
		initialState: { model: ai.resolve("worker").model },
	});
	const steps: ImprovementStep[] = [];
	const loop = new AutoImprove("verify parser", undefined, (step) => steps.push(step));
	return { ai, agent, loop, steps, faux };
}

it("counts 20 deliveries, with 19 reviews and no extra continuation", async () => {
	const { ai, agent, loop, steps, faux } = setup();
	const steer = vi.spyOn(agent, "steer").mockImplementation(() => {});
	faux.setResponses(Array.from({ length: 19 }, (_, i) => fauxAssistantMessage(`Check case ${i}`)));
	for (let i = 1; i <= 21; i++) expect(await loop.advance(ai, agent, `Delivery ${i}`)).toBe(i < 20);
	expect(loop.completed).toBe(20);
	expect(ai.cost.calls).toBe(19);
	expect(steer).toHaveBeenCalledTimes(19);
	expect(steps.filter((s) => s.phase === "review")).toHaveLength(19);
	expect(steps.at(-1)).toMatchObject({ phase: "done", round: 20 });
});

it("stops during a review even if a provider ignores the abort signal", async () => {
	const { ai, agent, loop, steps } = setup();
	vi.spyOn(ai, "call").mockImplementation(() => new Promise(() => {}));
	const pending = loop.advance(ai, agent, "Delivery");
	loop.cancel();
	expect(await pending).toBe(false);
	expect(steps.at(-1)?.phase).toBe("stopped");
	expect(agent.hasQueuedMessages()).toBe(false);
});

it("does not continue past the budget or an incomplete review", async () => {
	for (const mode of ["budget", "empty", "truncated"]) {
		const { ai, agent, loop, steps, faux } = setup();
		if (mode === "budget") ai.config.budget.usd = 0;
		faux.setResponses([
			fauxAssistantMessage(mode === "empty" ? " " : "Cut", { stopReason: mode === "truncated" ? "length" : "stop" }),
		]);
		expect(await loop.advance(ai, agent, "Delivery")).toBe(false);
		expect(steps.at(-1)?.phase).toBe("stopped");
		expect(agent.hasQueuedMessages()).toBe(false);
		if (mode === "budget") expect(ai.cost.calls).toBe(0);
	}
});
