// @bedrock/core: drafting acceptance checks when the repository advertises none.
//
// A mission without checks can only end UNVERIFIED, which in practice means the
// worker's word. For goals like "write X.lean and make it compile" or "add a CLI
// flag that prints Y", the goal itself implies shell checks. A model drafts them
// once, before any solving, from the goal and the scout report; the human approves
// them with the rest of the gate. Drafted checks are gate material: workers cannot
// edit them, and they are never relaxed later.

import type { Ai } from "@bedrock/ai";
import type { CommandCheck, Gate, GateResult, Id, RubricCriterion, ScoutReport } from "@bedrock/protocol";

const DRAFT_PROMPT = `You write acceptance checks for a software task before anyone works on it.
Each check is one POSIX shell command run from the workspace root; exit code 0 means the requirement holds.
Rules:
- Check observable outcomes the task demands: files exist with the right content, programs build or run, outputs match, a proof checker accepts the file, forbidden things are absent.
- Never write a check that passes on the current, unsolved workspace unless it guards something that must stay true.
- Prefer the project's own tooling (compilers, test runners, linters) over string matching. Use grep -q / test / diff for exact facts.
- No network access, no interactive prompts, no destructive commands, no commands that modify the workspace except build artifacts.
- 1 to 6 checks. Short, specific names.
- Optionally include 1 to 3 rubric criteria for essential qualities that shell commands cannot verify cleanly.
Answer with JSON only: {"checks":[{"name":"...","command":"...","why":"..."}],"rubric":[{"criterion":"...","severity":"blocker"|"major"|"minor","evidenceHint":"..."}],"note":"anything the checks cannot capture"}`;

export interface DraftedGate {
	checks: CommandCheck[];
	rubric?: RubricCriterion[];
	note?: string;
	/** Why nothing was drafted, for the notice a human sees. */
	error?: string;
}

/** Asks the strategist role for acceptance checks. Returns none on any failure. */
export async function draftAcceptanceChecks(input: {
	ai: Ai;
	goal: string;
	scout: ScoutReport;
	signal?: AbortSignal;
}): Promise<DraftedGate> {
	const context = [
		`Task:\n${input.goal}`,
		`Workspace: ${input.scout.root}`,
		`Languages: ${input.scout.languages.map((language) => `${language.name} (${language.files})`).join(", ") || "none detected"}`,
		`Build system: ${input.scout.buildSystem ?? "none detected"}`,
		`Toolchain: ${input.scout.services.map((service) => `${service.name}${service.reachable ? "" : " (missing)"}${service.detail ? ` ${service.detail}` : ""}`).join(", ") || "unknown"}`,
		input.scout.notes.length ? `Notes:\n${input.scout.notes.map((note) => `- ${note}`).join("\n")}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	let lastError = "no answer";
	// The strategist may be a model the account cannot use; the worker model is the fallback.
	for (const role of ["strategist", "worker"] as const) {
		const drafted = await draftWith(input, role, context).catch((error: Error) => ({
			checks: [],
			error: error.message,
		}));
		if (drafted.checks.length > 0) return drafted;
		lastError = drafted.error ?? "the model proposed no usable checks";
	}
	return { checks: [], error: lastError };
}

async function draftWith(
	input: { ai: Ai; signal?: AbortSignal },
	role: "strategist" | "worker",
	context: string,
): Promise<DraftedGate> {
	{
		const answer = await input.ai.call(role, `${DRAFT_PROMPT}\n\n${context}`, { maxTokens: 2000 });
		const start = answer.text.indexOf("{");
		const end = answer.text.lastIndexOf("}");
		if (start < 0 || end <= start) return { checks: [], error: "the answer had no JSON" };
		const parsed = JSON.parse(answer.text.slice(start, end + 1)) as {
			checks?: Array<{ name?: unknown; command?: unknown }>;
			rubric?: Array<{ criterion?: unknown; severity?: unknown; evidenceHint?: unknown }>;
			note?: unknown;
		};
		const checks = (parsed.checks ?? [])
			.filter(
				(check): check is { name: string; command: string } =>
					typeof check?.name === "string" && typeof check.command === "string" && check.command.trim().length > 0,
			)
			.filter((check) => safeCommand(check.command))
			.slice(0, 6)
			.map(
				(check, index): CommandCheck => ({
					id: `chk_${crypto.randomUUID().replaceAll("-", "")}` as Id<"check">,
					name: `drafted-${index + 1}-${slug(check.name)}`,
					kind: "command",
					command: check.command.trim(),
					expect: { kind: "exit_code", code: 0 },
					origin: "acceptance",
					visibility: "visible",
				}),
			);
		const rubric: RubricCriterion[] = (parsed.rubric ?? [])
			.filter(
				(item): item is { criterion: string; severity?: unknown; evidenceHint?: unknown } =>
					typeof item?.criterion === "string" && item.criterion.trim().length > 5,
			)
			.slice(0, 3)
			.map((item, index) => ({
				id: `drafted-rubric-${index + 1}`,
				criterion: item.criterion.trim().slice(0, 250),
				weight: item.severity === "blocker" ? 3 : item.severity === "major" ? 2 : 1,
				severity:
					item.severity === "blocker" || item.severity === "major" || item.severity === "minor"
						? item.severity
						: "major",
				evidenceHint: typeof item.evidenceHint === "string" ? item.evidenceHint.slice(0, 150) : undefined,
			}));
		return {
			checks,
			rubric: rubric.length > 0 ? rubric : undefined,
			note: typeof parsed.note === "string" ? parsed.note.slice(0, 500) : undefined,
		};
	}
}

/** Drops individual drafted checks that already pass on the unsolved workspace. */
export function filterVacuousDraftedChecks(
	checks: CommandCheck[],
	baseline: Pick<GateResult, "visible">,
): { kept: CommandCheck[]; dropped: CommandCheck[] } {
	const passedIds = new Set(baseline.visible.filter((run) => run.status === "passed").map((run) => run.checkId));
	const kept = checks.filter((check) => !passedIds.has(check.id));
	const dropped = checks.filter((check) => passedIds.has(check.id));
	return { kept, dropped };
}

/** Rejects drafted commands that could damage the machine or reach the network. */
export function safeCommand(command: string): boolean {
	if (command.length > 600) return false;
	return !/(\brm\s+-[a-z]*r|\bsudo\b|\bcurl\b|\bwget\b|\bgit\s+(push|reset|clean|checkout)\b|\bmkfs\b|\bdd\s+if=|>\s*\/dev\/|:\(\)\s*\{|\bshutdown\b|\breboot\b)/i.test(
		command,
	);
}

function slug(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40) || "check"
	);
}

/** Adds drafted checks (and any drafted rubric) to a gate and rewrites its rationale. */
export function withDraftedChecks(gate: Gate, drafted: DraftedGate): Gate {
	if (drafted.checks.length === 0 && !drafted.rubric?.length) return gate;
	return {
		...gate,
		checks: [...gate.checks, ...drafted.checks],
		rubric: [...(gate.rubric ?? []), ...(drafted.rubric ?? [])],
		rationale: `No project checks were detected; ${drafted.checks.length} acceptance check(s) were drafted from the goal.${drafted.note ? ` Not captured: ${drafted.note}` : ""}`,
	};
}
