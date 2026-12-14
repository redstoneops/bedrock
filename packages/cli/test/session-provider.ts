// Exercise pi-ai's context estimation and provider serialization entirely offline.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (url, init) => {
	const base = "http://127.0.0.1:11434/v1";
	if (String(url) === `${base}/models`) return Response.json({ data: [{ id: "session-test" }] });
	if (String(url) !== `${base}/chat/completions` || !process.env.SESSION_TRACE) {
		return new Response("Unexpected offline request", { status: 404 });
	}
	const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
	const history = messages.filter((message) => message.role === "assistant" || message.role === "user");
	appendFileSync(process.env.SESSION_TRACE, `${JSON.stringify(history)}\n`);
	if (JSON.stringify(history.at(-1)).includes("Simulate failure")) {
		return Response.json({ error: { message: "Fixture rejected the turn" } }, { status: 400 });
	}
	const event = {
		id: "offline",
		choices: [{ index: 0, delta: { content: "Local reply" }, finish_reason: "stop" }],
	};
	return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
};
