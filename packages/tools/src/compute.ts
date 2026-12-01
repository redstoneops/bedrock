// @bedrock/tools: exact/symbolic/numerical computation tool (Python or Node fallback).
//
// Coding and math agents fail when they do mental arithmetic or guess edge
// cases. `compute` executes short self-contained Python (math, fractions,
// decimal, itertools, plus sympy/numpy/z3 if installed) or Node.js (with
// arbitrary-precision BigInt) inside the sandbox, returning exact stdout.

import { spawnSync } from "node:child_process";
import { truncateOutput } from "@bedrock/context";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, runSandboxed, type ToolContext, toDetails } from "./types.ts";

const COMPUTE_DESCRIPTION = `Evaluate exact math, symbolic checks, combinatorics, brute-force small cases, or algorithmic sanity checks in Python (default when python3 is installed) or JavaScript (Node).
Use this instead of doing arithmetic, algebra, bit-twiddling, or edge-case tracing in your head.
Python pre-imports math, fractions (Fraction), decimal (Decimal), itertools, functools, collections, random, json, statistics, re, heapq, and bisect. Print the values you want to inspect.`;

const computeParameters = obj({
	code: str({ description: "Python or JavaScript code to evaluate. Print results to stdout." }),
	language: opt(str({ description: "Execution runtime: 'python' (default if python3 is available) or 'node'." })),
	timeoutMs: opt(int({ description: "Timeout in ms (default 15000, max 120000).", minimum: 500, maximum: 120_000 })),
});

let cachedPython: boolean | undefined;
function hasPython3(): boolean {
	if (cachedPython === undefined) {
		cachedPython = spawnSync("python3", ["--version"], { stdio: "ignore", timeout: 3000 }).status === 0;
	}
	return cachedPython;
}

const PYTHON_PRELUDE =
	"import math, fractions, decimal, itertools, functools, collections, random, json, statistics, re, heapq, bisect\nfrom fractions import Fraction\nfrom decimal import Decimal\n";

export function createComputeTool(ctx: ToolContext): AgentTool<typeof computeParameters, JsonValue | undefined> {
	return {
		name: "compute",
		label: "Compute",
		description: COMPUTE_DESCRIPTION,
		parameters: computeParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof computeParameters>,
			signal,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			const requested = params.language?.toLowerCase();
			if (requested && requested !== "python" && requested !== "node" && requested !== "js") {
				return failure(`unsupported compute language "${params.language}"; use "python" or "node"`);
			}
			const usePython = requested === "python" || (!requested && hasPython3());
			if (requested === "python" && !hasPython3()) {
				return failure("python3 is not available on PATH; retry with language='node'");
			}
			const permission = ctx.sandbox.check({ tool: "compute", paths: [ctx.workspace] });
			if (permission.effect === "deny") return failure(`denied: ${permission.reason}`);
			if (
				permission.effect === "ask" &&
				!(ctx.onPermission && (await ctx.onPermission({ tool: "compute", paths: [ctx.workspace] }, permission)))
			) {
				return failure(`not approved: ${permission.reason}`);
			}

			const payload = usePython ? `${PYTHON_PRELUDE}\n${params.code}` : params.code;
			const encoded = Buffer.from(payload, "utf8").toString("base64");
			const command = usePython
				? `python3 -c "import base64; exec(compile(base64.b64decode('${encoded}').decode('utf-8'), '<compute>', 'exec'))"`
				: `node -e "eval(Buffer.from('${encoded}', 'base64').toString('utf8'))"`;

			const outcome = await runSandboxed(ctx, command, {
				timeoutMs: params.timeoutMs ?? 15_000,
				cwd: ctx.workspace,
				signal,
			});
			if (!outcome.ok) return failure(outcome.error);
			const result = outcome.outcome;
			const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()]
				.filter((part) => part.length > 0)
				.join("\n");
			const truncated = truncateOutput(combined || "(no output)", { maxLines: 200, maxBytes: 16_000 });
			const artifact = truncated.truncated ? ctx.artifacts.put(combined) : undefined;
			const header = `${usePython ? "python" : "node"} exit ${result.exitCode} · ${result.durationMs}ms`;
			return {
				content: [
					{
						type: "text",
						text: `${header}\n${truncated.text}${artifact ? `\nfull output: artifact ${artifact.id}` : ""}`,
					},
				],
				details: toDetails({
					runtime: usePython ? "python" : "node",
					exitCode: result.exitCode,
					durationMs: result.durationMs,
					artifact: artifact?.id,
				}),
				isError: result.exitCode !== 0,
			};
		},
	};
}
