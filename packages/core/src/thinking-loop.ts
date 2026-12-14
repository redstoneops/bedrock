import type { AssistantMessage } from "@earendil-works/pi-ai";

export const THINKING_STOP =
	"Stop here. After 5 consecutive thinking-only turns there is no visible answer or tool call. Resume with a concrete action or a different approach.";
export const THINKING_RETRY =
	"[advisor] Return a concrete next action, use a tool, or explain the result or blocker to the user. Do not repeat silent reasoning.";

// Count completed assistant responses, never streamed deltas or individual reasoning blocks.
// Like OMP's unexpected-stop classifier, inspect block types without reading reasoning text.
export class ThinkingLoop {
	#streak = 0;

	reset(): void {
		this.#streak = 0;
	}

	observe(message: AssistantMessage): "normal" | "retry" | "stop" {
		const onlyThinking =
			(message.stopReason === "stop" || message.stopReason === "length") &&
			!message.errorMessage &&
			message.content.some((block) => block.type === "thinking") &&
			message.content.every((block) => block.type === "thinking" || (block.type === "text" && !block.text.trim()));
		if (!onlyThinking) {
			this.reset();
			return "normal";
		}
		return ++this.#streak >= 5 ? "stop" : "retry";
	}
}
