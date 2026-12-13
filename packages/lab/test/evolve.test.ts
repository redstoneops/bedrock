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

describe("held-out promotion", () => {
	it("rejects a worse finalist even above threshold and never consults runners-up", async () => {
		const seen: string[] = [];
		const result = await evolve({
			...experiment(),
			propose: async () => [variant("candidate"), variant("spare")],
			evaluateHoldout: async (v) => {
				seen.push(v.id);
				return v.id === "candidate" ? { success: 0.5, costPerSolved: 2 } : { success: 1, costPerSolved: 1 };
			},
		});
		expect(seen).toEqual(["base", "candidate"]);
		expect(result.promoted).toBeUndefined();
		expect(result.archive[1].holdout).toMatchObject({ passed: true, success: 0.5 });
		expect(result.archive[2].holdout).toBeUndefined();
		expect(result.log.at(-1)).toContain("nothing promoted");
	});
	it("spends no holdout trials when no variant improves search", async () => {
		const options = experiment();
		const result = await evolve({
			...options,
			evaluate: async () => options.evaluate(options.base),
			evaluateHoldout: async () => {
				throw new Error("no finalist");
			},
		});
		expect(result.promoted).toBeUndefined();
		expect(result.log.at(-1)).toContain("no search improvement");
	});
	it.each([
		[0.25, 0.01, 0, false],
		[0.5, 1, 0, false],
		[0.5, 0.99, 0, true],
		[1, 1, 0, true],
		[1, 2, 0, false],
		[1, 1, 0.1, false],
	] as const)(
		"compares held-out success %s, cost %s and false completion %s",
		async (success, costPerSolved, falseCompletionRate, promote) => {
			const result = await evolve({
				...experiment(),
				evaluateHoldout: async (v) =>
					v.id === "candidate"
						? { success, costPerSolved, falseCompletionRate }
						: { success: 0.5, costPerSolved: 1, falseCompletionRate: 0 },
			});
			expect(result.promoted?.variant.id).toBe(promote ? "candidate" : undefined);
		},
	);
	it("excludes search improvements with more false completion claims", async () => {
		const options = experiment();
		const result = await evolve({
			...options,
			evaluate: async (v) =>
				runSuite({
					suite: {
						name: "trial",
						description: "retries",
						tasks: (await options.search()).map(({ id }) => ({ id, goal: id, gate: ["true"] })),
					},
					config: v.config,
					attempts: 2,
					runner: async (task, _, n) => {
						const passed = v.id === "base" ? task.id === "a" : n === 2;
						return {
							taskId: task.id,
							finalState: passed || v.id === "candidate" ? "passed" : "failed",
							holdoutPassed: passed,
							evaluation: { kind: "holdout", passed },
							tokens: 1,
							turns: 1,
							costUsd: 0.004,
							wallClockMs: 1,
						};
					},
				}),
			evaluateHoldout: async () => {
				throw new Error("ineligible finalist");
			},
		});
		expect(result.archive.map((e) => [e.score.success, e.score.falseCompletionRate])).toEqual([
			[0.5, 0],
			[1, 0.5],
		]);
		expect(result.promoted).toBeUndefined();
	});
	it("uses the threshold even when the baseline was weaker", async () => {
		const result = await evolve({
			...experiment(),
			holdoutThreshold: 1,
			evaluateHoldout: async (v) => ({
				success: v.id === "base" ? 0 : 0.5,
				costPerSolved: v.id === "base" ? undefined : 1,
			}),
		});
		expect(result.promoted).toBeUndefined();
		expect(result.log.at(-1)).toContain("threshold missed");
	});
	it("blocks incomplete matched cost and false-completion evidence", async () => {
		await expect(
			evolve({ ...experiment(), evaluateHoldout: async () => ({ success: 1, costPerSolved: undefined }) }),
		).rejects.toThrow("missing cost");
		await expect(
			evolve({
				...experiment(),
				evaluateHoldout: async (v) => ({
					success: 1,
					costPerSolved: 1,
					falseCompletionRate: v.id === "base" ? 0 : undefined,
				}),
			}),
		).rejects.toThrow("inconsistent");
	});
});
