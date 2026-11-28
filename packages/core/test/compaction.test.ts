import { Ai } from "@bedrock/ai";
import { defaultConfig } from "@bedrock/protocol";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	compactHistory,
	estimateTokens,
	extractCompactionFacts,
	isContextOverflowError,
	maskOldObservations,
} from "../src/index.ts";

function userMsg(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function toolResultMsg(toolCallId: string, toolName: string, text: string, isError = false): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: 2,
	};
}

describe("isContextOverflowError", () => {
	it("recognizes provider context-window overflow messages", () => {
		expect(isContextOverflowError("400 context_length_exceeded: max 200000")).toBe(true);
		expect(isContextOverflowError("Input is too long for requested model")).toBe(true);
		expect(isContextOverflowError("prompt is too long: 210000 tokens > 200000 maximum")).toBe(true);
		expect(isContextOverflowError("rate limit exceeded 429")).toBe(false);
	});
});

describe("two-tier context compaction", () => {
	it("preserves last error line when Tier-1 masks failing tool outputs", () => {
		const errText = `running suite\n${"noise\n".repeat(120)}AssertionError: expected 42 to equal 43`;
		const messages: AgentMessage[] = [
			toolResultMsg("c1", "checks", errText, true),
			toolResultMsg("c2", "bash", "ok"),
			toolResultMsg("c3", "bash", "ok"),
		];
		const masked = maskOldObservations(messages, { maxTokens: 50, keepRecent: 1 });
		const first = (masked[0] as { content: Array<{ text: string }> }).content[0].text;
		expect(first).toContain("output elided");
		expect(first).toContain("AssertionError: expected 42 to equal 43");
	});

	it("extracts modified files, inspected files, commands and errors deterministically", () => {
		const callEdit = fauxToolCall("edit", { path: "src/parser.ts", edits: [] });
		const callRead = fauxToolCall("read", { path: "src/lexer.ts" });
		const callBash = fauxToolCall("bash", { command: "npm test" });
		const messages: AgentMessage[] = [
			fauxAssistantMessage([callRead, callEdit, callBash]),
			toolResultMsg(callRead.id, "read", "1:abc|export const x = 1;"),
			toolResultMsg(callEdit.id, "edit", "edited src/parser.ts"),
			toolResultMsg(callBash.id, "bash", "FAIL src/parser.test.ts\nTypeError: boom", true),
		];
		const facts = extractCompactionFacts(messages);
		expect(facts.filesTouched).toContain("src/parser.ts");
		expect(facts.filesRead).toContain("src/lexer.ts");
		expect(facts.commands).toContain("FAIL: npm test");
		expect(facts.errors[0]).toContain("FAIL src/parser.test.ts");
	});

	it("compacts older turns into a structured checkpoint without breaking toolCall/toolResult pairs", async () => {
		const messages: AgentMessage[] = [userMsg("# Task: fix the compiler")];
		for (let i = 0; i < 12; i++) {
			const call = fauxToolCall(
				i % 2 === 0 ? "edit" : "bash",
				i % 2 === 0 ? { path: `src/f${i}.ts` } : { command: `cmd-${i}` },
			);
			messages.push(fauxAssistantMessage([call]));
			messages.push(toolResultMsg(call.id, call.name, `output-${i} ${"x".repeat(800)}`, i === 3));
		}

		const compacted = await compactHistory(messages, {
			maxTokens: 200,
			hardMaxTokens: 300,
			keepRecentMessages: 4,
			keepRecentTools: 2,
		});

		// Preserves initial task brief at index 0 and inserts checkpoint at index 1.
		expect(compacted.length).toBeLessThan(messages.length);
		expect(estimateTokens(compacted)).toBeLessThan(estimateTokens(messages));
		expect((compacted[0] as { content: string }).content).toContain("fix the compiler");
		const checkpointText = (compacted[1] as { content: string }).content;
		expect(checkpointText).toContain("harness context checkpoint");
		expect(checkpointText).toContain("src/f0.ts");
		expect(checkpointText).toContain("FAIL: cmd-3");

		// Tail never starts with an orphaned toolResult.
		const tailStart = compacted[2];
		expect("role" in tailStart && tailStart.role).not.toBe("toolResult");
	});

	it("enriches the checkpoint with a model summary when ai is provided", async () => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("- Fixed tokenizer bug in src/tok.ts\n- Remaining: handle EOF")]);
		const ai = new Ai({ config: defaultConfig(), models });

		const messages: AgentMessage[] = [userMsg("initial task")];
		for (let i = 0; i < 6; i++) {
			const call = fauxToolCall("edit", { path: `src/tok.ts`, step: i });
			messages.push(fauxAssistantMessage([call]));
			messages.push(toolResultMsg(call.id, "edit", "ok"));
		}

		const compacted = await compactHistory(messages, {
			maxTokens: 1000,
			force: true,
			keepRecentMessages: 2,
			ai,
		});
		const checkpointText = (compacted[1] as { content: string }).content;
		expect(checkpointText).toContain("Fixed tokenizer bug in src/tok.ts");
		expect(checkpointText).toContain("src/tok.ts");
	});
});
