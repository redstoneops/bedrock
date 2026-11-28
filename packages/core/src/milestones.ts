// @bedrock/core: milestones. A hard goal split into ordered, checkable sub-goals.
//
// The gate says when the whole mission is done; it says nothing about how far a
// failed attempt got. Milestones fill that gap: each has its own optional shell
// check, measured by the harness on every candidate after every round. Workers see
// which milestones are done, the next round continues from the furthest candidate,
// and the budget policy sees progress even while the gate still fails. That is
// what lets a mission keep climbing for hours instead of restarting from zero.

import type { Ai } from "@bedrock/ai";
import { runGateAsync } from "@bedrock/gate";
import type { CommandCheck, Gate, Id, ScoutReport } from "@bedrock/protocol";
import { safeCommand } from "./gate-draft.ts";

export interface Milestone {
	index: number;
	title: string;
	detail: string;
	/** Shell command; exit 0 means the milestone holds. Optional: some milestones are judgment calls. */
	check?: string;
	status: "pending" | "passed";
}

const MILESTONE_PROMPT = `You break a hard software or research task into an ordered list of milestones before work starts.
Each milestone is a concrete intermediate state a reviewer can verify, ordered so later ones build on earlier ones.
When possible give each a shell check run from the workspace root (exit 0 = reached). Checks must be fast, offline, non-destructive, and must fail on the current workspace.
Use 2 to 8 milestones. Small tasks get 2. Do not include "write tests" unless the task asks for them.
Answer with JSON only: {"milestones":[{"title":"<=8 words","detail":"one sentence","check":"optional shell command"}]}`;

/** Asks the strategist for milestones. Returns none on failure; missions work without them. */
export async function planMilestones(input: {
	ai: Ai;
	goal: string;
	gate: Gate;
	scout: ScoutReport;
}): Promise<Milestone[]> {
	const context = [
		`Task:\n${input.goal}`,
		`Final gate: ${
			input.gate.checks
				.filter((check) => check.visibility === "visible")
				.map((check) => check.command)
				.join("; ") || "none"
		}`,
		`Languages: ${input.scout.languages.map((language) => language.name).join(", ") || "none detected"}`,
	].join("\n\n");
	try {
		const answer = await input.ai.call("strategist", `${MILESTONE_PROMPT}\n\n${context}`, { maxTokens: 2500 });
		const json = answer.text.slice(answer.text.indexOf("{"), answer.text.lastIndexOf("}") + 1);
		const parsed = JSON.parse(json) as { milestones?: Array<{ title?: unknown; detail?: unknown; check?: unknown }> };
		return (parsed.milestones ?? [])
			.filter((item) => typeof item?.title === "string")
			.slice(0, 8)
			.map((item, index) => ({
				index: index + 1,
				title: String(item.title).slice(0, 80),
				detail: typeof item.detail === "string" ? item.detail.slice(0, 300) : "",
				check:
					typeof item.check === "string" && item.check.trim() && safeCommand(item.check)
						? item.check.trim()
						: undefined,
				status: "pending" as const,
			}));
	} catch {
		return [];
	}
}

/** Runs every milestone check in a workspace and returns how many hold, in order. */
export async function measureMilestones(
	milestones: Milestone[],
	workspace: string,
	gate: Gate,
	signal?: AbortSignal,
): Promise<boolean[]> {
	const checks: CommandCheck[] = milestones
		.filter((milestone) => milestone.check)
		.map((milestone) => ({
			id: `chk_milestone${milestone.index}` as Id<"check">,
			name: `milestone-${milestone.index}`,
			kind: "command",
			command: milestone.check as string,
			expect: { kind: "exit_code", code: 0 },
			origin: "acceptance",
			visibility: "visible",
		}));
	if (checks.length === 0) return milestones.map(() => false);
	const result = await runGateAsync({
		gate: { ...gate, checks, invariants: [] },
		workspace,
		includeHoldout: false,
		defaultTimeoutMs: 120_000,
		signal,
	});
	const passed = new Set(result.visible.filter((run) => run.status === "passed").map((run) => run.name));
	return milestones.map((milestone) => passed.has(`milestone-${milestone.index}`));
}

/** The milestone list as workers see it. */
export function milestoneText(milestones: Milestone[]): string {
	if (milestones.length === 0) return "";
	const next = milestones.find((milestone) => milestone.status !== "passed");
	return [
		"## Milestones (measured by the harness after every round)",
		...milestones.map(
			(milestone) =>
				`${milestone.status === "passed" ? "[x]" : "[ ]"} M${milestone.index} ${milestone.title}: ${milestone.detail}${milestone.check ? ` (check: \`${milestone.check}\`)` : ""}`,
		),
		next
			? `Focus: reach M${next.index} first, verify it, then continue.`
			: "All milestones hold; make the final gate pass.",
	].join("\n");
}
