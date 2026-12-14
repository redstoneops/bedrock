// Worker observations guide the next model turn. They do not run tools or decide the gate.
import type { CheckFeedback } from "@bedrock/protocol";
import type { AfterToolCallContext, AfterToolCallResult, AgentToolResult } from "@earendil-works/pi-agent-core";
import { recognizedCheck } from "./review.ts";

const editTools = new Set(["code", "write", "edit", "str_replace", "apply_patch"]);

// pi emits the same content array to the display and the model after the hook.
// Keep coaching out of tool cards and evidence without parsing untrusted text.
const originals = new WeakMap<AgentToolResult<unknown>["content"], AgentToolResult<unknown>>();

export function originalToolResult(result: unknown): AgentToolResult<unknown> | undefined {
	const record = result as AgentToolResult<unknown> | undefined;
	return record?.content ? (originals.get(record.content) ?? record) : record;
}

function guide(result: AgentToolResult<unknown>, instruction: string): AfterToolCallResult {
	const content: AgentToolResult<unknown>["content"] = [
		...result.content,
		{ type: "text", text: `[Bedrock] ${instruction}` },
	];
	originals.set(content, result);
	return { content, structuredContent: result.structuredContent };
}

/** Per agent. Only completed, allowlisted shell commands from the workspace root are tracked. */
export function createCheckFeedback(emit: (feedback: CheckFeedback) => void) {
	const attempts = new Map<string, number>();
	const jobs = new Map<string, string>();
	const pending = new Map<string, "failed" | "recheck">();
	return async (
		{ toolCall, args, result, isError }: AfterToolCallContext,
		signal?: AbortSignal,
	): Promise<AfterToolCallResult | undefined> => {
		if (signal?.aborted) return;
		const input = args as { command?: unknown; cwd?: unknown; dryRun?: boolean } | undefined;
		const details = result.details as
			| {
					id?: string;
					status?: string;
					background?: boolean;
					exitCode?: number;
					sandboxDenied?: boolean;
					dryRun?: boolean;
					additions?: number;
					deletions?: number;
					created?: boolean;
			  }
			| undefined;
		if (toolCall.name === "bash" || toolCall.name === "task") {
			if (input?.cwd !== undefined && input.cwd !== ".") return;
			const id = details?.background && details.id;
			const command = toolCall.name === "bash" ? recognizedCheck(input?.command) : id && jobs.get(id);
			if (command && id) {
				if (toolCall.name === "bash") {
					if (jobs.size >= 128) jobs.delete(jobs.keys().next().value ?? "");
					jobs.set(id, command);
					return;
				}
				if (details?.status === "running") return;
				jobs.delete(id);
				if (details?.status === "cancelled") return;
			}
			const exitCode = details?.exitCode;
			if (
				!command ||
				details?.sandboxDenied ||
				typeof exitCode !== "number" ||
				!Number.isInteger(exitCode) ||
				(exitCode === 0 && isError)
			)
				return;
			const attempt = (attempts.get(command) ?? 0) + 1;
			attempts.set(command, attempt);
			if (exitCode === 0) {
				const recovered = pending.delete(command);
				emit({ command, status: recovered ? "recovered" : "passed", exitCode, attempt });
				return;
			}
			const repeated = pending.get(command) === "failed";
			pending.set(command, "failed");
			emit({ command, status: "failed", exitCode, attempt });
			if (!repeated)
				return guide(
					result,
					`${command} exited ${exitCode}. Isolate the first failure, fix its cause, then rerun the same command from the workspace root. Report any remaining blocker.`,
				);
			return;
		}

		if (!pending.size || !editTools.has(toolCall.name) || isError || input?.dryRun || details?.dryRun) return;
		if (!details?.created && !(Number(details?.additions) > 0 || Number(details?.deletions) > 0)) return;
		const recheck: string[] = [];
		for (const [command, state] of pending) {
			if (state !== "failed") continue;
			pending.set(command, "recheck");
			recheck.push(command);
			emit({ command, status: "recheck", attempt: attempts.get(command) ?? 1 });
		}
		if (!recheck.length) return;
		const commands = recheck.slice(0, 3).join(", ");
		const rest = recheck.length > 3 ? ` and ${recheck.length - 3} other failed checks` : "";
		return guide(result, `Files changed. Rerun ${commands}${rest} from the workspace root to check the fix.`);
	};
}
