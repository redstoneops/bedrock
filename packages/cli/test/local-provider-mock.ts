// Loaded with node --import by the CLI test, before pi-ai binds fetch.
let wrote = false;
globalThis.fetch = async (url, init) => {
	const base = "http://127.0.0.1:11434/v1";
	if (String(url) === `${base}/models`) return Response.json({ data: [{ id: "coder:7b" }] });
	const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string; tools?: unknown[] };
	if (String(url) !== `${base}/chat/completions` || body.model !== "coder:7b") {
		process.stderr.write(`Unexpected request: ${url}\n`);
		process.exit(2);
	}
	if (process.env.BEDROCK_TEST_TRACE) process.stderr.write(body.tools?.length ? "worker call\n" : "auxiliary call\n");
	const call = wrote
		? { name: "finish", arguments: JSON.stringify({ summary: "added answer", checks: [], unverified: [] }) }
		: { name: "write", arguments: JSON.stringify({ path: "answer.txt", content: "42\n" }) };
	const delta = body.tools?.length
		? { tool_calls: [{ index: 0, id: call.name, type: "function", function: call }] }
		: { content: process.env.BEDROCK_TEST_TRACE ? "I can investigate this." : "{}" };
	if (body.tools?.length) wrote = true;
	const event = {
		id: "local",
		choices: [{ index: 0, delta, finish_reason: body.tools?.length ? "tool_calls" : "stop" }],
	};
	return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
};
