import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultIntegrity } from "@bedrock/gate";
import type { Gate } from "@bedrock/protocol";
import { expect, it } from "vitest";
import { type Milestone, measureMilestones, milestoneText } from "../src/index.ts";

it("measures milestone checks in a workspace and renders the next focus", async () => {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-ms-"));
	try {
		writeFileSync(join(dir, "a.txt"), "a");
		const milestones: Milestone[] = [
			{ index: 1, title: "a", detail: "a exists", check: "test -f a.txt", status: "pending" },
			{ index: 2, title: "b", detail: "b exists", check: "test -f b.txt", status: "pending" },
			{ index: 3, title: "judgment", detail: "no check", status: "pending" },
		];
		const gate = { checks: [], invariants: [], rubric: [], integrity: defaultIntegrity() } as unknown as Gate;
		expect(await measureMilestones(milestones, dir, gate)).toEqual([true, false, false]);
		milestones[0].status = "passed";
		const text = milestoneText(milestones);
		expect(text).toContain("[x] M1 a");
		expect(text).toContain("Focus: reach M2 first");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
