import { createId } from "@bedrock/protocol";
import { describe, expect, it } from "vitest";
import { MissionView, renderConversation } from "../src/index.ts";

function setup() {
	const view = new MissionView();
	const missionId = createId("mission");
	const [a, b] = [createId("worker"), createId("worker")];
	function send(workerId: typeof a, text: string, append = true) {
		view.apply({ type: "assistant_delta", missionId, workerId, at: "t", text, append });
	}
	return { view, a, b, send };
}

describe("streamed responses", () => {
	it("keeps a response intact across local notices and interleaved workers", () => {
		const { view, a, b, send } = setup();
		send(a, "First", false);
		view.note("Unsupported command");
		send(a, " worker");
		send(b, "Second", false);
		send(a, " done.");
		send(b, " worker done.");
		expect(view.conversation.map((line) => line.text)).toEqual([
			"First worker done.",
			"Unsupported command",
			"Second worker done.",
		]);
	});

	it("shows new output after a clear without restoring earlier text", () => {
		const { view, a, send } = setup();
		send(a, "Before", false);
		view.conversation = [];
		send(a, "After");
		expect(view.conversation.map((line) => line.text)).toEqual(["After"]);
	});

	it("keeps the same bounded transcript as tool cards and notices", () => {
		const { view, a, send } = setup();
		for (let i = 0; i < 450; i++) send(a, `reply ${i}`, false);
		expect(view.conversation).toHaveLength(400);
		expect(view.conversation[0].text).toBe("reply 50");
	});
});

it("can scroll to the first archived reply beyond the active buffer, then clear both", () => {
	const { view, a, send } = setup();
	for (let index = 0; index < 450; index++) send(a, `response #${index}.`, false);
	view.scroll = 10000;
	expect(renderConversation(view, 80, 10).join("\n")).toContain("response #0.");
	view.conversation = [];
	view.note("New conversation");
	view.scroll = 10000;
	expect(renderConversation(view, 80, 10).join("\n")).not.toContain("response #");
	expect(view.scroll).toBe(0);
});
