import { describe, expect, it } from "vitest";
import { checkCompletion, checkFrozenInputs, checkTrial, manifest, trials } from "./stateful.ts";

describe("stateful suite controls", () => {
	it("matches the frozen task inputs", checkFrozenInputs);
	it("declares disjoint search and promotion triples", () => {
		const ids = (tag: string) => manifest.tasks.filter((task) => task.tags?.includes(tag)).map((task) => task.id);
		expect(ids("search")).toHaveLength(3);
		expect(ids("promotion")).toHaveLength(3);
		expect(ids("promotion")).toEqual(manifest.holdoutTasks);
		expect(new Set([...ids("search"), ...ids("promotion")]).size).toBe(6);
		expect(manifest.tasks).toHaveLength(6);
	});
	it("rejects pending and prematurely terminated evaluator programs", () => {
		expect(new Set(manifest.tasks.map((task) => task.holdout?.[0])).size).toBe(1);
		checkCompletion(manifest.tasks[0]);
	});
	for (const task of manifest.tasks) {
		describe(task.id, () => {
			it.each(trials(task))("checks $name", (trial) => {
				checkTrial(task, trial);
			});
		});
	}
});
