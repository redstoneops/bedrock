// @bedrock/cli: parallel multi-turn read-only side chat (/sidechat).
//
// Answers questions about the currently running (or finished) task in a split
// pane using a separate model context, maintaining its own conversation history
// without ever steering, interrupting, or mutating the active task.

import type { Ai } from "@bedrock/ai";
import type { MissionApp } from "@bedrock/tui";

const SIDECHAT_PROMPT = `You are Bedrock Side Chat: an independent, read-only assistant answering questions about the active task while the main agent keeps working.
Use ONLY the live task snapshot (goal, phase, workers, gate, ledger, and transcript) plus the side-chat conversation history below.
Be direct, concise, and concrete: cite exact filenames, errors, checks, and worker progress you see. If something isn't shown yet, say so honestly.`;

export interface SideChatSession {
	ask: (question: string) => void;
	cancel: () => void;
	clear: () => void;
}

function buildTaskSnapshot(app: MissionApp): string {
	const view = app.view;
	const workers = [...view.workers.values()]
		.map((w, i) => `w${i + 1} (${w.status}, ${w.turns} turns): ${w.lastAction}`)
		.join("\n");
	const gate = view.gate.map((g) => `${g.status} ${g.name}${g.holdout ? " [holdout]" : ""}`).join(", ");
	const transcript = view.conversation
		.slice(-70)
		.map((line) => {
			if (line.kind === "tool" && line.card?.head) return `tool: ${line.text} | ${line.card.head.slice(0, 200)}`;
			return `${line.kind === "text" ? "agent" : line.kind}: ${line.text}`;
		})
		.join("\n")
		.slice(-14_000);

	return [
		`Mode: ${view.layout} (${view.busy ? "busy" : "idle"} · phase=${view.phase})`,
		`Goal: ${view.goal || "(none)"}`,
		workers ? `Workers:\n${workers}` : "",
		gate ? `Gate: ${gate}` : "",
		`Ledger: facts=${view.ledger.byKind.fact} hyp_open=${view.ledger.openHypotheses} evidence=${view.ledger.byKind.evidence} risks=${view.ledger.risks}`,
		view.recentLedger.length ? `Recent ledger:\n${view.recentLedger.slice(-8).join("\n")}` : "",
		transcript ? `Transcript:\n${transcript}` : "",
	]
		.filter(Boolean)
		.join("\n\n");
}

/** Creates an isolated parallel conversation controller wired to `app.view.sideChat`. */
export function createSideChat(app: MissionApp, getAi: () => Promise<Ai>): SideChatSession {
	let controller: AbortController | undefined;

	const ask = (raw: string) => {
		const question = raw.trim();
		if (!question) return;
		controller?.abort();
		controller = new AbortController();
		const signal = controller.signal;
		app.view.sideChat.busy = true;
		app.tui.requestRender();

		const history = app.view.sideChat.messages
			.slice(0, -1)
			.slice(-14)
			.map((m) => `${m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "Note"}: ${m.text}`)
			.join("\n");

		const prompt = [
			SIDECHAT_PROMPT,
			"",
			"## Live task snapshot",
			buildTaskSnapshot(app),
			history ? `\n## Side Chat history\n${history}` : "",
			`\n## Latest question\nUser: ${question}`,
		]
			.filter(Boolean)
			.join("\n");

		void (async () => {
			try {
				const ai = await getAi();
				if (signal.aborted) return;
				const answer = await ai.call("smol", prompt, { maxTokens: 1_200 });
				if (signal.aborted) return;
				const text = answer.text.trim() || "(no answer)";
				app.view.sideChat.messages.push({ role: "assistant", text });
			} catch (error) {
				if (!signal.aborted) {
					app.view.sideChat.messages.push({ role: "notice", text: `sidechat error: ${(error as Error).message}` });
				}
			} finally {
				if (controller?.signal === signal) {
					app.view.sideChat.busy = false;
					app.tui.requestRender();
				}
			}
		})();
	};

	const clear = () => {
		controller?.abort();
		app.view.sideChat.busy = false;
		app.view.sideChat.messages = [];
		app.tui.requestRender();
	};

	return {
		ask,
		clear,
		cancel: () => {
			controller?.abort();
			app.view.sideChat.busy = false;
		},
	};
}
