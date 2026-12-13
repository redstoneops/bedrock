// @bedrock/core: the Reflector. Turns a finished mission into guarded playbook deltas.
//
// Only additive deltas are proposed, scoped to the repository, and every lesson
// is attributed to the mission it came from. The reflector cannot touch the gate,
// the verifier or the integrity rules; those are immutable to refinement.

import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Ai } from "@bedrock/ai";
import type { PlaybookDelta } from "@bedrock/memory";
import type { FinalState, RefineBrief } from "@bedrock/protocol";

const REFLECT_PROMPT = `You extract reusable lessons from a finished software task, for future tasks in the same repository.
A good lesson is concrete, checkable and not obvious: a command that must be run a certain way, a file that owns a behavior, a trap that wasted time.
Do not restate the task. Do not give generic advice ("write tests", "read the code").
Answer with JSON only: {"lessons":[{"trigger":"when this applies, 3-8 words","content":"the lesson, one or two sentences"}]} with at most 3 lessons, or {"lessons":[]}.`;

export interface ReflectInput {
	ai: Ai;
	goal: string;
	finalState: FinalState;
	scope: string;
	missionId: string;
	briefs: RefineBrief[];
	workerSummaries: string[];
}

/** Proposes up to three `add` deltas. Returns [] on any failure. */
export async function reflect(input: ReflectInput): Promise<PlaybookDelta[]> {
	const failures = input.briefs.flatMap((brief) =>
		brief.failingChecks.map((check) => `${check.name}: ${check.reason}`),
	);
	const ruledOut = input.briefs.flatMap((brief) => brief.ruledOut);
	const context = [
		`Task: ${input.goal}`,
		`Outcome: ${input.finalState}`,
		input.workerSummaries.length
			? `Worker reports:\n${input.workerSummaries.map((line) => `- ${line}`).join("\n")}`
			: "",
		failures.length ? `Failing checks seen:\n${failures.map((line) => `- ${line}`).join("\n")}` : "",
		ruledOut.length ? `Ruled out:\n${ruledOut.map((line) => `- ${line}`).join("\n")}` : "",
	]
		.filter((line) => line.length > 0)
		.join("\n\n");
	try {
		const answer = await input.ai.call("reflector", `${REFLECT_PROMPT}\n\n${context}`, { maxTokens: 800 });
		const json = answer.text.slice(answer.text.indexOf("{"), answer.text.lastIndexOf("}") + 1);
		const parsed = JSON.parse(json) as { lessons?: Array<{ trigger?: string; content?: string }> };
		return (parsed.lessons ?? [])
			.filter(
				(lesson) =>
					typeof lesson.trigger === "string" && typeof lesson.content === "string" && lesson.content.length > 10,
			)
			.slice(0, 3)
			.map((lesson) => ({
				kind: "add" as const,
				scope: input.scope,
				trigger: lesson.trigger as string,
				content: lesson.content as string,
				sourceMission: input.missionId,
			}));
	} catch {
		return [];
	}
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const REFLECT_SKILL_PROMPT = `You extract at most ONE reusable project skill from a solved hard software/math task, to save in .agents/skills/<name>/SKILL.md.
Only propose one when a non-obvious workflow, build/test command, proof tactic, or domain trap was uncovered. If trivial, return {"skill":null}.
Answer with JSON only: {"skill":{"name":"kebab-case","description":"<=120 chars","body":"concrete Markdown instructions"}} or {"skill":null}.`;

/**
 * Optionally distills a solved mission into a project-local `.agents/skills/<name>/SKILL.md`
 * when the project already maintains `.agents/` (or `force` is set). Returns the relative path if saved.
 */
export async function reflectSkill(input: {
	ai: Ai;
	workspace: string;
	goal: string;
	finalState: FinalState;
	workerSummaries: string[];
	briefs: RefineBrief[];
	force?: boolean;
}): Promise<string | undefined> {
	if (input.finalState !== "passed") return undefined;
	const hasLocalRepo = existsSync(join(input.workspace, ".agents"));
	if (!hasLocalRepo && !input.force) return undefined;
	const context = [
		`Task: ${input.goal}`,
		input.workerSummaries.length ? `Reports:\n${input.workerSummaries.slice(-3).join("\n")}` : "",
		input.briefs.length
			? `Facts:\n${input.briefs
					.flatMap((b) => b.useful)
					.slice(-6)
					.join("\n")}`
			: "",
	]
		.filter(Boolean)
		.join("\n\n");
	try {
		const answer = await input.ai.call("reflector", `${REFLECT_SKILL_PROMPT}\n\n${context}`, { maxTokens: 900 });
		const start = answer.text.indexOf("{");
		const end = answer.text.lastIndexOf("}");
		if (start < 0 || end <= start) return undefined;
		const parsed = JSON.parse(answer.text.slice(start, end + 1)) as {
			skill?: { name?: unknown; description?: unknown; body?: unknown } | null;
		};
		const s = parsed.skill;
		if (!s || typeof s.name !== "string" || typeof s.description !== "string" || typeof s.body !== "string") {
			return undefined;
		}
		const name = s.name.trim();
		if (!SKILL_NAME.test(name) || name.length > 64) return undefined;
		const description = s.description
			.replace(/[\p{Cc}\p{Cf}\r\n]/gu, " ")
			.trim()
			.slice(0, 160);
		const body = s.body.trim();
		if (!description || body.length < 20) return undefined;
		const rel = join(".agents", "skills", name, "SKILL.md");
		const dest = join(input.workspace, rel);
		const markdown = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
		if (Buffer.byteLength(markdown, "utf8") > 24 * 1024) return undefined;
		// Do not displace a local guide or follow a linked directory when writing a new one.
		if (existsSync(join(input.workspace, ".bedrock", "skills", name, "SKILL.md"))) return undefined;
		const directory = dirname(dest);
		for (const path of [dirname(dirname(directory)), dirname(directory), directory]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (stat && !stat.isDirectory()) return undefined;
		}
		mkdirSync(directory, { recursive: true });
		writeFileSync(dest, markdown, { encoding: "utf8", flag: "wx" });
		return rel;
	} catch {
		return undefined;
	}
}
