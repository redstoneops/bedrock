import { getEventListeners } from "node:events";
import { Ai } from "@bedrock/ai";
import { defaultConfig } from "@bedrock/protocol";
import {
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { streamIdleMs, withIdleLimit } from "../src/stream.ts";

const models = createModels();
const faux = fauxProvider();
models.setProvider(faux.provider);
const model = new Ai({ config: defaultConfig(), models }).resolve("worker").model;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

it("times out without ever receiving headers, even for a provider that ignores cancellation", async () => {
	const controller = new AbortController();
	let stopped: AbortSignal | undefined;
	const guarded = withIdleLimit((_model, _context, options) => {
		stopped = options?.signal;
		return new Promise(() => {});
	}, 120);
	const stream = await guarded(model, normalizeContext({ messages: [] }), { signal: controller.signal });
	await vi.advanceTimersByTimeAsync(120);
	expect(await stream.result()).toMatchObject({
		stopReason: "error",
		content: [],
		errorMessage: expect.stringContaining("120 ms"),
	});
	expect(stopped?.aborted).toBe(true);
	expect(controller.signal.aborted).toBe(false);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	expect(vi.getTimerCount()).toBe(0);
});

it("keeps a long productive stream alive and passes through real model usage", async () => {
	const events = createAssistantMessageEventStream();
	const stream = await withIdleLimit(() => events, 100)(model, normalizeContext({ messages: [] }));
	const message = fauxAssistantMessage("finished");
	events.push({ type: "start", partial: message });
	for (let i = 0; i < 10; i++) {
		await vi.advanceTimersByTimeAsync(90);
		events.push({ type: "text_delta", contentIndex: 0, partial: message, delta: "." });
	}
	events.push({ type: "done", message, reason: "stop" });
	expect(await stream.result()).toBe(message);
	expect(vi.getTimerCount()).toBe(0);
});

it("discards incomplete tool arguments and late completion after an event gap", async () => {
	const events = createAssistantMessageEventStream();
	const partial = fauxAssistantMessage([fauxToolCall("write", { path: "late.txt", content: "late" })]);
	const stream = await withIdleLimit(() => events, 100)(model, normalizeContext({ messages: [] }));
	events.push({ type: "start", partial });
	await vi.advanceTimersByTimeAsync(110);
	events.push({ type: "done", message: partial, reason: "toolUse" });
	expect(await stream.result()).toMatchObject({ stopReason: "error", content: [] });
	const order = [];
	for await (const event of stream) order.push(event.type);
	expect(order).toEqual(["start", "error"]);
});

it.each([true, false])("cleans up immediately on parent abort (already cancelled=%s)", async (already) => {
	const controller = new AbortController();
	const source = vi.fn(() => createAssistantMessageEventStream());
	if (already) controller.abort();
	const stream = await withIdleLimit(source, 100)(model, normalizeContext({ messages: [] }), {
		signal: controller.signal,
	});
	controller.abort();
	expect((await stream.result()).stopReason).toBe("aborted");
	expect(source).toHaveBeenCalledTimes(already ? 0 : 1);
	expect(vi.getTimerCount()).toBe(0);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("bounds user configuration and permits explicit opt-out", () => {
	for (const invalid of ["", "1e7", "-1", "bad", "2147483648"]) expect(streamIdleMs(invalid)).toBe(300000);
	expect(streamIdleMs("5200")).toBe(5200);
	const source = () => createAssistantMessageEventStream();
	expect(withIdleLimit(source, streamIdleMs("0"))).toBe(source);
});

it("does not let empty deltas extend a stalled stream indefinitely", async () => {
	const events = createAssistantMessageEventStream();
	const stream = await withIdleLimit(() => events, 100)(model, normalizeContext({ messages: [] }));
	const partial = fauxAssistantMessage("");
	events.push({ type: "start", partial });
	await vi.advanceTimersByTimeAsync(80);
	events.push({ type: "text_delta", contentIndex: 0, delta: "", partial });
	await vi.advanceTimersByTimeAsync(25);
	expect(vi.getTimerCount()).toBe(0);
	expect(await stream.result()).toMatchObject({ stopReason: "error", content: [] });
});

it("fails on EOF without a final message instead of waiting for the whole idle deadline", async () => {
	const events = createAssistantMessageEventStream();
	const stream = await withIdleLimit(() => events, 300000)(model, normalizeContext({ messages: [] }));
	events.end();
	await vi.advanceTimersByTimeAsync(1);
	expect(vi.getTimerCount()).toBe(0);
	expect(await stream.result()).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("ended") });
});

it("accepts providers that return a complete final message with end()", async () => {
	const events = createAssistantMessageEventStream();
	const stream = await withIdleLimit(() => events, 100)(model, normalizeContext({ messages: [] }));
	const final = fauxAssistantMessage("ready");
	events.end(final);
	expect(await stream.result()).toBe(final);
	expect(vi.getTimerCount()).toBe(0);
});
