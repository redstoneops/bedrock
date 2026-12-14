import { stripVTControlCharacters } from "node:util";
import { createId, type ProofOfWork } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { MissionView, renderConversation, renderMission, renderProof } from "../src/index.ts";

const missionId = createId("mission");
const goal = "Research the problem.\nCheck a partial result.";
const summary = "Local search completed.\nThe conjecture is open.";

function finish(view: MissionView, review: NonNullable<ProofOfWork["review"]>): void {
	const proof: ProofOfWork = {
		missionId,
		finalState: "unverified",
		summary: "No independent checks were configured.",
		review,
		diffStat: { files: review.files.length, additions: 2, deletions: 0 },
		evidence: [],
		risks: ["Small sample."],
		unverified: ["General case."],
		checkpoints: [],
		cost: { usd: 0, tokens: 20, wallClockMs: 300 },
		createdAt: "t",
	};
	view.apply({ type: "mission_finish", missionId, finalState: proof.finalState, proof, at: "t" });
}

it("shows the returned work, limitations and observed command exits without a verification verdict", () => {
	const view = new MissionView();
	view.apply({ type: "mission_start", missionId, goal, workspace: "/project", at: "t" });
	const id = createId("strategy");
	view.apply({
		type: "strategy_node",
		missionId,
		at: "t",
		node: {
			id,
			status: "review",
			children: [],
			title: "Try a bound",
			hypothesis: "A finite range suffices.",
			risks: [],
		},
	});
	finish(view, { summary, files: ["PROGRESS.md"], commands: [{ command: "lake build", exitCode: 1 }] });
	const rows = renderMission(view, 100, 32);
	const screen = stripVTControlCharacters(rows.join("\n"));
	for (const term of [
		"FOR REVIEW",
		"Local search completed.",
		"The conjecture is open.",
		"PROGRESS.md",
		"[exit 1] lake build",
		"General case.",
		"Small sample.",
	])
		expect(screen).toContain(term);
	expect(screen).not.toMatch(/UNVERIFIED|FAILED|PASSED|0\/0|--gate/);
	expect(view.proof?.finalState).toBe("unverified");
	expect(rows.every((row) => !row.includes("\n") && visibleWidth(row) <= 100)).toBe(true);
});

it("prints a streamed answer only once and keeps it available in a compact /proof panel", () => {
	const view = new MissionView();
	view.apply({ type: "mission_start", missionId, goal, workspace: "/project", at: "t" });
	const workerId = createId("worker");
	for (const [i, text] of ["Local search completed.\n", "The conjecture is open."].entries())
		view.apply({ type: "assistant_delta", missionId, workerId, text, append: i > 0, at: "t" });
	finish(view, { summary, files: [] });
	expect(view.conversation.filter((line) => line.kind === "text").map((line) => line.text)).toEqual([summary]);
	const rows = renderProof(view, 42);
	const panel = stripVTControlCharacters(rows.join("\n"));
	expect(panel).toContain("ANSWER");
	expect(panel).toContain("Local search completed.");
	expect(panel).toContain("The conjecture is open.");
	expect(rows.every((row) => !row.includes("\n") && visibleWidth(row) <= 42)).toBe(true);
});

it("follows the last answer line after a long pasted prompt on a 34 by 12 terminal", () => {
	const view = new MissionView();
	view.apply({ type: "mission_start", missionId, goal: goal.repeat(12), workspace: "/project", at: "t" });
	const longAnswer = `${"Partial result.\n\n".repeat(24)}Final visible line.`;
	finish(view, { summary: longAnswer, files: ["PROGRESS.md"] });
	const screen = stripVTControlCharacters(renderMission(view, 34, 9, { input: false }).join("\n"));
	expect(screen).toContain("Final visible line.");
	expect(screen).toContain("/proof");
	expect(screen).not.toMatch(/[◐◓◑◒]/);
});

it("keeps a single open worker inspectable without generic strategy text in the main transcript", () => {
	const view = new MissionView();
	const id = createId("strategy");
	const workerId = createId("worker");
	view.apply({ type: "mission_start", missionId, goal, workspace: "/w", at: "t" });
	view.apply({
		type: "gate_compiled",
		missionId,
		gateId: createId("gate"),
		version: 1,
		checks: 0,
		checkList: [],
		at: "t",
	});
	view.apply({
		type: "strategy_node",
		missionId,
		node: { id, status: "running", children: [], title: "1.1 work from the request", hypothesis: "", risks: [] },
		at: "t",
	});
	view.apply({
		type: "worker_spawned",
		missionId,
		workerId,
		spec: {
			missionId,
			strategyId: id,
			role: "worker",
			brief: "",
			workspace: "/w",
			baseCommit: "",
			turnCap: 4,
			kernel: false,
		},
		at: "t",
	});
	expect(view.workers.size).toBe(1);
	expect(view.approaches()).toHaveLength(1);
	const screen = stripVTControlCharacters(renderMission(view, 52, 20).join("\n"));
	expect(screen).not.toMatch(/APPROACHES|round 1|work from the request|worker wrk/);
});

it("distinguishes an unfinished branch from applied changes and expands every path in the proof", () => {
	const view = new MissionView();
	const files = Array.from({ length: 9 }, (_, i) => `src/part-${i}.ts`);
	const proof: ProofOfWork = {
		missionId,
		finalState: "unverified",
		summary: "Turn limit reached after 20 turns. No final response.",
		partial: { reason: "turn-limit", turns: 20, files, location: "branch", branch: "bedrock/work" },
		diffStat: { files: 9, additions: 9, deletions: 0 },
		evidence: [],
		risks: [],
		unverified: [],
		checkpoints: [{ label: "bedrock/work", commit: "abcdef" }],
		cost: { usd: 0, tokens: 500, wallClockMs: 500 },
		createdAt: "t",
	};
	view.apply({ type: "mission_finish", missionId, finalState: proof.finalState, proof, at: "t" });
	const inline = stripVTControlCharacters(renderProof(view, 80, true).join("\n"));
	expect(inline).toContain("Unfinished on bedrock/work. Not applied.");
	expect(inline).toContain("6 more in the proof");
	const panel = stripVTControlCharacters(renderProof(view, 80).join("\n"));
	for (const path of files) expect(panel).toContain(path);
	expect(panel).not.toContain("FOR REVIEW");
});

it("scrolls past a reviewed answer that fills one page exactly", () => {
	const view = new MissionView();
	finish(view, { summary: "First paragraph.\n\nLast paragraph.", files: [] });
	const height = renderConversation(view, 60, 100).length;
	expect(height).toBeGreaterThan(0);
	view.conversation.unshift({ kind: "user", text: "Earlier prompt" });
	view.scroll = 1;
	const page = renderConversation(view, 60, height);
	expect(view.scroll).toBe(1);
	expect(page).toHaveLength(height);
	expect(stripVTControlCharacters(page.at(-1) ?? "")).toContain("1 more line below");
});
