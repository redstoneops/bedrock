// Runs in a dedicated Node worker. Only JSON crosses into the QuickJS guest.
// The guest never gets a Node callback, a module loader, credentials or file handles.
import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS, shouldInterruptAfterDeadline } from "quickjs-emscripten";

const { code, input } = workerData as { code: string; input: string };
try {
	const engine = await getQuickJS();
	const program = `(() => {
		const run = Function("input", ${JSON.stringify(`"use strict";\n${code}`)});
		const result = run(JSON.parse(${JSON.stringify(input)}));
		if (result && typeof result.then === "function") throw Error("Return a synchronous JSON value.");
		const value = JSON.stringify(result);
		if (typeof value !== "string") throw Error("Return a JSON value.");
		return value;
	})()`;
	const output = engine.evalCode(program, {
		memoryLimitBytes: 16 * 1024 * 1024,
		shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + 1000),
	});
	if (typeof output !== "string" || Buffer.byteLength(output) > 256 * 1024)
		throw new Error("Return at most 256 KiB of JSON.");
	parentPort?.postMessage({ output });
} catch (error) {
	const message = error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
	parentPort?.postMessage({ error: message.slice(0, 800) });
}
