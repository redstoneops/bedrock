import { Worker } from "node:worker_threads";
import { truncateOutput } from "@bedrock/context";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { map, obj, opt, unknown } from "@earendil-works/pi-schema";
import type { LiveDefinition } from "./live-store.ts";
import { failure, type ToolContext, text } from "./types.ts";

export const inputSchema = map(unknown(), { description: "JSON object passed to the tool as input." });
const params = obj({ input: opt(inputSchema) });

export async function runLiveCode(
	ctx: ToolContext,
	code: string,
	input: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<string> {
	const encoded = JSON.stringify(input);
	if (Buffer.byteLength(encoded) > 128 * 1024) throw new Error("Input exceeds 128 KiB.");
	const request = { tool: "compute", paths: [ctx.workspace] };
	const decision = ctx.sandbox.check(request);
	if (decision.effect === "deny" || (decision.effect === "ask" && !(await ctx.onPermission?.(request, decision))))
		throw new Error(`Computation not approved. ${decision.reason}`);
	signal?.throwIfAborted();
	const url = new URL(import.meta.url.endsWith(".ts") ? "./live-eval.ts" : "./live-eval.js", import.meta.url);
	const worker = new Worker(url, {
		workerData: { code, input: encoded },
		execArgv: [],
		resourceLimits: { maxOldGenerationSizeMb: 64 },
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: () => void = () => {};
	try {
		return await new Promise<string>((resolve, reject) => {
			abort = () => reject(new Error("Tool interrupted."));
			signal?.addEventListener("abort", abort, { once: true });
			timer = setTimeout(() => reject(new Error("Tool timed out.")), 5000);
			worker.once("message", (reply: { output: string } | { error: string }) => {
				if ("error" in reply) reject(new Error(reply.error));
				else resolve(reply.output);
			});
			worker.once("error", reject);
			worker.once("exit", () => reject(new Error("Tool worker stopped without a result.")));
		});
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		await worker.terminate();
	}
}

export function liveTool(
	ctx: ToolContext,
	definition: LiveDefinition,
): AgentTool<typeof params, JsonValue | undefined> {
	return {
		name: definition.name,
		label: definition.name,
		description: `Local JavaScript tool. ${definition.description}`,
		parameters: params,
		async execute(_id, args, signal) {
			try {
				if (!definition.code) return failure("This extension has no executable tool.");
				const output = await runLiveCode(ctx, definition.code, args.input ?? {}, signal);
				const result = truncateOutput(output, { maxLines: 200, maxBytes: 16_000 });
				const artifact = result.truncated ? ctx.artifacts.put(output).id : undefined;
				return text(result.text + (artifact ? `\nfull output: artifact ${artifact}` : ""), {
					runtime: "quickjs",
					artifact,
				});
			} catch (error) {
				return failure(`${definition.name} failed. ${(error as Error).message}`);
			}
		},
	};
}
