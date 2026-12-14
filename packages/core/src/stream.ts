// One deadline per gap, not one for the lifetime of an agent. A separate
// response stream lets a caller interrupt even a provider that ignores abort.
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const DEFAULT_IDLE_MS = 300_000;

export function streamIdleMs(value = process.env.BEDROCK_STREAM_IDLE_MS): number {
	if (!value || !/^\d+$/.test(value)) return DEFAULT_IDLE_MS;
	const milliseconds = Number(value);
	return milliseconds <= 2_147_483_647 ? milliseconds : DEFAULT_IDLE_MS;
}

/** Never dispatch unfinished tool arguments on timeout or external cancellation. */
export function withIdleLimit(source: StreamFn, idleMs = streamIdleMs()): StreamFn {
	if (idleMs === 0) return source;
	return (model, context, options) => {
		const output = createAssistantMessageEventStream();
		const cancel = new AbortController();
		const started = Date.now();
		const parent = options?.signal;
		let latest: AssistantMessage | undefined;
		let textSeen = false;
		let settled = false;
		const onAbort = () => stop("aborted", "Request cancelled.");
		const timer = setTimeout(
			() => stop("error", `Model stream timed out after ${idleMs} ms without progress.`),
			idleMs,
		);
		function release() {
			settled = true;
			clearTimeout(timer);
			parent?.removeEventListener("abort", onAbort);
		}
		function stop(reason: "aborted" | "error", message: string) {
			if (settled) return;
			release();
			cancel.abort();
			const failure: AssistantMessage = {
				role: "assistant",
				api: model.api,
				model: model.id,
				provider: model.provider,
				timestamp: started,
				stopReason: reason,
				errorMessage: message,
				content: [],
				usage: latest?.usage ?? {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			output.push({ type: "error", reason, error: failure });
		}
		if (parent?.aborted) {
			onAbort();
			return output;
		}
		parent?.addEventListener("abort", onAbort, { once: true });
		// pi only renders updates between start and completion. Some providers
		// deliver text in the final message alone. Never synthesize private blocks.
		function renderFinal(message: AssistantMessage) {
			if (textSeen || message.stopReason === "error" || message.stopReason === "aborted") return;
			const content = message.content.filter((part) => part.type === "text");
			if (!content.some((part) => part.text.trim())) return;
			const partial = { ...message, content };
			if (!latest) output.push({ type: "start", partial });
			for (const [contentIndex, part] of content.entries()) {
				output.push({ type: "text_start", contentIndex, partial });
				output.push({ type: "text_delta", contentIndex, delta: part.text, partial });
				output.push({ type: "text_end", contentIndex, content: part.text, partial });
			}
		}
		async function forward() {
			try {
				const upstream = await source(model, context, { ...options, signal: cancel.signal });
				if (settled) return;
				for await (const event of upstream) {
					if (settled) return;
					if (event.type === "done" || event.type === "error") {
						if (event.type === "done") renderFinal(event.message);
						release();
						output.push(event);
						return;
					}
					latest = event.partial;
					if (event.type === "text_delta" && event.delta.trim()) textSeen = true;
					// Some providers emit empty deltas as keepalives, even on stalled requests.
					if (!("delta" in event) || event.delta.trim()) timer.refresh();
					output.push(event);
				}
				// pi resolves result() synchronously in end(message). A bare end()
				// closes the iterator but leaves that promise pending forever.
				const final = await Promise.race([upstream.result(), undefined]);
				if (!final) return stop("error", "Model stream ended without a final response. Try again.");
				if (!settled) {
					renderFinal(final);
					release();
					output.end(final);
				}
			} catch (error) {
				stop("error", error instanceof Error ? error.message : "Model stream failed.");
			}
		}
		void forward();
		return output;
	};
}
