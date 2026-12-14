// @bedrock/tools: the shell tool.

import { stripVTControlCharacters } from "node:util";
import { truncateOutput } from "@bedrock/context";
import { failureRows } from "@bedrock/protocol";
import type { AgentTool, AgentToolParams, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import { bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import { failure, prepareSandboxed, resolveInside, runSandboxed, type ToolContext, toDetails } from "./types.ts";

const BASH_DESCRIPTION = `Run a shell command in the workspace. Returns exit code, stdout and stderr.

Rules that matter:
- Prefer read, grep and find over cat/rg/find when you can; they are cheaper and structured.
- Respect the active access policy. Stay within the requested task, keep credentials private and never edit gate or holdout material.
- Long output is truncated in the middle and stored as an artifact; do not re-run a command to "see more", grep the artifact instead.
- Do not chain unrelated commands with &&; one command per call is easier to verify.
- Tests and builds can take minutes; raise timeoutMs when needed (max 10 minutes).`;

const bashParameters = obj({
	reason: opt(
		str({
			description: "Short public purpose of the command in the user's language, e.g. Check the parser regression.",
		}),
	),
	command: str({
		description: "Run with bash -o pipefail -lc. Run tests directly so their exit status and output are visible.",
	}),
	timeoutMs: opt(
		int({ description: "Timeout in milliseconds (default 120000, max 600000).", minimum: 1000, maximum: 600_000 }),
	),
	cwd: opt(str({ description: "Working directory relative to the workspace." })),
	background: opt(
		bool({
			description: "Start without waiting for completion. Read the result and exit code with task(action=wait,id).",
		}),
	),
});

export function createBashTool(ctx: ToolContext): AgentTool<typeof bashParameters, JsonValue | undefined> {
	return {
		name: "bash",
		label: "Shell",
		description: BASH_DESCRIPTION,
		parameters: bashParameters,
		execute: async (
			_toolCallId,
			params: AgentToolParams<typeof bashParameters>,
			signal,
			onUpdate,
		): Promise<AgentToolResult<JsonValue | undefined>> => {
			let cwd = ctx.workspace;
			if (params.cwd) {
				const resolved = resolveInside(ctx.workspace, params.cwd);
				if (!resolved.ok) return failure(resolved.error);
				cwd = resolved.absolute;
			}
			if (params.background && !ctx.background) return failure("background tasks are unavailable in this context");
			const ready = await prepareSandboxed(ctx, params.command, cwd, signal);
			if (!ready.ok) return failure(ready.error);
			const execute = async (
				stop?: AbortSignal,
				output?: (chunk: string) => void,
			): Promise<AgentToolResult<JsonValue | undefined>> => {
				let streamed = "";
				let lastUpdate = 0;
				const options = {
					timeoutMs: params.timeoutMs,
					signal: stop,
					onOutput:
						output ??
						((chunk: string) => {
							streamed = (streamed + chunk).slice(-4000);
							const now = Date.now();
							// Throttle partial updates: a chatty build must not flood the event stream.
							if (onUpdate && now - lastUpdate > 150) {
								lastUpdate = now;
								onUpdate({ content: [{ type: "text", text: streamed }], details: undefined });
							}
						}),
				};
				let outcome = await ready.run(options);
				let networkNote = "";
				if (
					!stop?.aborted &&
					ctx.sandbox.backend !== "none" &&
					ctx.sandbox.policy.network === "none" &&
					looksLikeNetworkDenial(outcome.outcome)
				) {
					// A detached job cannot open a modal after its host has moved on.
					const granted =
						!params.background && ctx.requestNetwork ? await ctx.requestNetwork(params.command) : false;
					if (stop?.aborted) return failure("network request cancelled");
					if (granted) {
						ctx.sandbox.setNetwork("all");
						const retry = await runSandboxed(ctx, params.command, { ...options, cwd });
						if (!retry.ok) return failure(retry.error);
						outcome = retry;
						networkNote = "\n[harness] network access was granted by the human and the command was re-run";
					} else {
						networkNote =
							"\n[harness] network access is disabled in this sandbox, so this failure is the sandbox, not the remote. Work offline if you can; otherwise record it as a blocker. The human can enable it with --network all or /network on.";
					}
				}
				const result = outcome.outcome;
				const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()]
					.filter((part) => part.length > 0)
					.join("\n");
				const truncated = truncateOutput(combined, { maxLines: 400, maxBytes: 32_000 });
				const artifact = truncated.truncated ? ctx.artifacts.put(combined) : undefined;
				const digest = result.exitCode !== 0 && truncated.truncated ? extractErrorDigest(combined) : [];
				const digestBlock =
					digest.length > 0 ? `Key errors:\n${digest.map((line) => `  ${line}`).join("\n")}\n---\n` : "";
				const header = `exit ${result.exitCode} · ${result.durationMs}ms${
					result.sandboxDenied
						? ` · sandbox denied (${result.denialSignal}); ask the human to widen the policy`
						: ""
				}`;
				const note = `${artifact ? `\nfull output: artifact ${artifact.id}` : ""}${networkNote}`;
				return {
					content: [{ type: "text", text: `${header}\n${digestBlock}${truncated.text}${note}`.trimEnd() }],
					details: toDetails({
						exitCode: result.exitCode,
						durationMs: result.durationMs,
						sandboxDenied: result.sandboxDenied,
						truncated: truncated.truncated,
						artifact: artifact?.id,
					}),
					isError: result.exitCode !== 0,
				};
			};
			if (params.background && ctx.background)
				return ctx.background.start("bash", params.reason?.trim() || params.command, execute, signal);
			return execute(signal);
		},
	};
}

const ERROR_LINE_PATTERN =
	/\berror TS\d+|\berror\[E\d+\]|^\s*(?:FAIL|FAILED|ERROR)\b|AssertionError|TypeError|ReferenceError|SyntaxError|ValueError|RuntimeError|Traceback \(most recent|panicked at|^\s*(?:Expected|Received):|^[^\s:]+:\d+(?::\d+)?:\s*(?:error|fatal\s+error):|Segmentation fault|SIGSEGV/i;

/** Pulls high-signal compiler, test, and runtime error lines from long failing command output. */
export function extractErrorDigest(output: string, maxLines = 12): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const lines = stripVTControlCharacters(output).split("\n");
	const firstFailure = new Set(failureRows(lines));
	for (const [index, raw] of lines.entries()) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.length < 4) continue;
		if (!firstFailure.has(index) && !ERROR_LINE_PATTERN.test(trimmed)) continue;
		const compact = trimmed.length > 200 ? `${trimmed.slice(0, 199)}…` : trimmed;
		if (seen.has(compact)) continue;
		seen.add(compact);
		out.push(compact);
		if (out.length >= maxLines) break;
	}
	return out;
}

/** DNS and connect failures that mean the sandbox blocked the network. */
export function looksLikeNetworkDenial(result: { exitCode: number; stdout: string; stderr: string }): boolean {
	if (result.exitCode === 0) return false;
	return /Could not resolve host|getaddrinfo|ENOTFOUND|EAI_AGAIN|nodename nor servname|Network is unreachable|Temporary failure in name resolution|Failed to connect to .* port|Operation not permitted.*(connect|socket)|unable to access 'https?:/i.test(
		`${result.stdout}\n${result.stderr}`,
	);
}
