import type { Ai } from "@bedrock/ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { compactHistory, compactLocally, estimateTokens } from "./compaction.ts";

export interface ContextReport {
	messages: number;
	activeMessages: number;
	tokens: number;
	activeTokens: number;
	budget?: number;
	compactUntil?: number;
}

/** A projection of an append-only conversation. Manual compaction pins a prefix,
 * so subsequent prompts and tool responses never slide into an old checkpoint. */
export class ChatContext {
	#source: () => AgentMessage[];
	#budget?: number;
	#prefix?: { until: number; messages: AgentMessage[] };

	constructor(source: () => AgentMessage[], budget?: number, compactUntil?: number) {
		// pi includes system instructions and tool declarations in its message array.
		// Archive offsets and user-facing counts always refer to conversation messages.
		this.#source = () => source().filter((message) => message.role !== "system");
		this.#budget = budget;
		if (compactUntil) {
			const messages = this.#source();
			if (compactUntil <= messages.length) this.#pin(messages.slice(0, compactUntil));
		}
	}

	get compactUntil(): number | undefined {
		return this.#prefix?.until;
	}

	#pin(messages: AgentMessage[]): void {
		const projected = compactLocally(messages, {
			maxTokens: Number.POSITIVE_INFINITY,
			force: true,
			keepRecentMessages: 2,
		});
		if (projected !== messages) this.#prefix = { until: messages.length, messages: projected };
	}

	#manual(messages: AgentMessage[]): AgentMessage[] {
		const prefix = this.#prefix;
		if (!prefix || messages.length < prefix.until) return messages;
		return prefix.messages.concat(messages.slice(prefix.until));
	}

	#preview(messages: AgentMessage[]): AgentMessage[] {
		const active = this.#manual(messages);
		return this.#budget ? compactLocally(active, { maxTokens: this.#budget }) : active;
	}

	/** The agent retains the source. Only this return value goes to the provider. */
	async prepare(messages: AgentMessage[], ai?: Ai): Promise<AgentMessage[]> {
		const start = messages.findIndex((message) => message.role !== "system");
		if (start < 0) return messages;
		const turns = start ? messages.slice(start) : messages;
		// Preserve mid-conversation system updates in their original order.
		if (turns.some((message) => message.role === "system")) {
			return this.#budget ? compactHistory(messages, { maxTokens: this.#budget, ai }) : messages;
		}
		const result =
			ai && this.#budget
				? await compactHistory(this.#manual(turns), { maxTokens: this.#budget, ai })
				: this.#preview(turns);
		return result === turns ? messages : messages.slice(0, start).concat(result);
	}

	inspect(): ContextReport {
		const messages = this.#source();
		const active = this.#preview(messages);
		const tokens = estimateTokens(messages);
		return {
			messages: messages.length,
			activeMessages: active.length,
			tokens,
			activeTokens: active === messages ? tokens : estimateTokens(active),
			budget: this.#budget,
			compactUntil: this.compactUntil,
		};
	}

	compact(): boolean {
		const messages = this.#source();
		const previous = this.#prefix;
		const before = estimateTokens(this.#preview(messages));
		this.#pin(messages);
		if (this.#prefix === previous || estimateTokens(this.#preview(messages)) >= before) {
			this.#prefix = previous;
			return false;
		}
		return true;
	}

	restore(): void {
		this.#prefix = undefined;
	}
}
