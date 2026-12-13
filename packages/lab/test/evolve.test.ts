import { defaultConfig } from "@bedrock/protocol";
import { describe, expect, it } from "vitest";
import { type EvolveOptions, evolve, runSuite, type Variant } from "../src/index.ts";

function variant(id: string): Variant {
	return { id, description: id, config: defaultConfig(), patch: { turns: [2, 4] } };
}

function experiment(): EvolveOptions {
	const tasks = ["a", "b"].map((id) => ({ id, goal: id, gate: ["true"], holdout: ["echo verify"] }));
	return {
		base: variant("base"),
		rounds: 1,
		holdoutThreshold: 0.5,
		search: async () => tasks,
		evaluate: async (v) =>
			runSuite({
				suite: { name: "trial", description: "small", tasks },
				config: v.config,
				runner: async (task) => {
					const passed = task.id === "a" || v.id !== "base";
					return {
						taskId: task.id,
						finalState: "passed",
						holdoutPassed: passed,
						evaluation: { kind: "holdout", passed },
						tokens: 1,
						turns: 1,
						costUsd: 0.004,
						wallClockMs: 1,
					};
				},
			}),
		propose: async () => [variant("candidate")],
		evaluateHoldout: async (v) => ({ success: v.id === "base" ? 0.5 : 1, costPerSolved: 0.004 }),
	};
}

describe("evolution evidence", () => {
	it("isolates evaluations and proposals and preserves variant IDs across unlabeled runs", async () => {
		const options = experiment();
		const candidate = variant("candidate");
		const result = await evolve({
			...options,
			rounds: 2,
			evaluate: async (v) => {
				const run = await options.evaluate(v);
				expect(run.variant).toBe("default");
				v.id = "changed";
				v.config.loop.advisor = false;
				return run;
			},
			propose: async (archive, round) => {
				archive[0].variant.id = "replaced";
				(archive[0].variant.patch!.turns as number[])[1] = 100;
				archive[0].score.success = 1;
				archive.pop();
				return round === 1 ? [candidate] : [];
			},
			evaluateHoldout: async (v) => {
				const result = await options.evaluateHoldout(v);
				v.id = "changed";
				return result;
			},
		});
		candidate.id = "reused";
		expect(options.base).toEqual(variant("base"));
		expect(result.archive.map((e) => e.variant)).toEqual([variant("base"), variant("candidate")]);
		expect(result.archive.map((e) => [e.score.variantId, e.score.success])).toEqual([
			["base", 0.5],
			["candidate", 1],
		]);
		expect(result.log.join("\n")).toContain("$0.004");
	});

	it.each([
		{ rounds: -1 },
		{ rounds: 0.5 },
		{ rounds: Infinity },
		{ holdoutThreshold: -0.1 },
		{ holdoutThreshold: NaN },
		{ holdoutThreshold: 1.1 },
	])("rejects invalid plans %o before calling an evaluator", async (invalid) => {
		const calls: string[] = [];
		await expect(
			evolve({
				...experiment(),
				...invalid,
				evaluate: async (v) => {
					calls.push(v.id);
					throw new Error("unexpected");
				},
			}),
		).rejects.toThrow(/rounds|holdoutThreshold/);
		expect(calls).toHaveLength(0);
	});

	it.each([
		{ success: Infinity, costPerSolved: 0 },
		{ success: 0.9, costPerSolved: -1 },
		{ success: 0.9, costPerSolved: NaN },
	])("rejects invalid held-out measurements %o", async (input) => {
		await expect(evolve({ ...experiment(), evaluateHoldout: async () => input })).rejects.toThrow(/success|cost/);
	});
});
