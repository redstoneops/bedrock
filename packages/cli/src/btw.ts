// /btw: a side question answered from the visible transcript, without touching the running work.
//
// The answer comes from a separate one-shot model call. Nothing is steered into the
// workers, so asking "what is it doing?" or "why that file?" never derails a mission.

import type { Ai } from "@bedrock/ai";
import type { MissionApp } from "@bedrock/tui";

const BTW_PROMPT = `You answer a side question from the human watching an AI coding agent work.
Answer from the transcript below only. Be brief (at most a few sentences). If the transcript does not contain the answer, say so.`;

/** Handles `/btw <question>`; returns false for other commands. */
export function btwCommand(app: MissionApp, command: string, args: string, ai: () => Promise<Ai>): boolean {
	if (command !== "btw") return false;
	app.openBtw(args, async (question, signal) => {
		const transcript = app.view.conversation
			.slice(-60)
			.map((line) => `${line.kind === "text" ? "agent" : line.kind}: ${line.text}`)
			.join("\n")
			.slice(-12_000);
		const client = await ai();
		signal.throwIfAborted();
		const answer = await client.call(
			"smol",
			`${BTW_PROMPT}\n\nGoal: ${app.view.goal || "(none)"}\nPhase: ${app.view.phase}\n\nTranscript:\n${transcript}\n\nQuestion: ${question}`,
			{ maxTokens: 600, signal },
		);
		return answer.text;
	});
	return true;
}
