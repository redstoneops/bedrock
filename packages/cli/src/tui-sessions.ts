import { basename } from "node:path";
import { toolDescription, toolPreview } from "@bedrock/core";
import {
	forkGlobalSession,
	formatSessionAge,
	type GlobalSessionMeta,
	type GlobalSessionPayload,
	listProjectSessions,
	loadGlobalSession,
	quickTranscript,
} from "@bedrock/memory";
import type { Id } from "@bedrock/protocol";
import type { MissionApp } from "@bedrock/tui";
import type { SelectItem } from "@earendil-works/pi-tui";

export interface TuiSessionsOptions {
	app: MissionApp;
	workspace: string;
	sessionsRoot?: string;
	current: () => { sessionId: string } | undefined;
	onRestore: (payload: GlobalSessionPayload, source: "resume" | "fork") => void;
}

/** Converts saved session summaries into searchable TUI picker items. */
export function sessionPickerItems(sessions: GlobalSessionMeta[]): SelectItem[] {
	return sessions.map((session) => {
		const tag = session.parentSessionId ? `${session.kind} · fork` : session.kind;
		const model = session.model ? ` · ${session.model}` : "";
		return {
			value: session.sessionId,
			label: `[${tag}] ${session.title}`,
			description: `${session.sessionId.slice(0, 12)} · ${session.status} · ${session.turns}t · $${session.costUsd.toFixed(2)} · ${formatSessionAge(session.updatedAt)}${model}`,
		};
	});
}

/** Formats a compact session/fork badge for the TUI footer and welcome card. */
export function formatSessionBadge(meta: Pick<GlobalSessionMeta, "sessionId" | "parentSessionId">): string {
	const id = meta.sessionId.slice(0, 10);
	return meta.parentSessionId ? `${id} ⑂ fork` : id;
}

/** Replays a saved session's public transcript into the TUI conversation view. */
export function replaySessionTranscript(app: MissionApp, payload: GlobalSessionPayload): void {
	app.view.reset();
	app.view.conversation = [];
	const parentNote = payload.meta.parentSessionId ? ` (fork of ${payload.meta.parentSessionId})` : "";
	app.note(
		`session ${payload.meta.sessionId}${parentNote} · ${payload.meta.kind} · ${payload.meta.status} · ${payload.meta.turns} turns`,
	);
	// Older headless chats only saved user prompts in their preview. Rebuild it from the actual turns.
	const replay = (line: string) => {
		if (line.startsWith("you: ")) app.view.note(line.slice(5), "user");
		else if (line.startsWith("assistant: ")) app.view.note(line.slice("assistant: ".length), "text");
		else app.view.note(line);
	};
	if (payload.meta.kind === "quick" && payload.messages.some((m) => m.role === "assistant")) {
		const calls = new Map<string, unknown>();
		for (const message of payload.messages) {
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const part of message.content) if (part?.type === "toolCall") calls.set(part.id, part.arguments);
			}
			if (
				message.role === "toolResult" &&
				typeof message.toolName === "string" &&
				typeof message.toolCallId === "string"
			) {
				const name = message.toolName;
				app.view.replayTool({
					workerId: "worker_archive" as Id<"worker">,
					toolCallId: message.toolCallId,
					name,
					...toolDescription(name, calls.get(message.toolCallId)),
					status: message.isError ? "error" : "ok",
					startedAt: "",
					preview: Array.isArray(message.content)
						? toolPreview(message, false, name === "bash", !!message.isError)
						: [],
				});
				calls.delete(message.toolCallId);
			} else for (const line of quickTranscript([message])) replay(line);
		}
	} else for (const line of payload.fullTranscript ?? payload.transcript) replay(line);
	if (payload.meta.model) app.view.model = payload.meta.model;
	app.view.sessionLabel = formatSessionBadge(payload.meta);
	app.tui.requestRender();
}

/** Handles `--resume`, `/resume`, and `/fork` against `$HOME/.sessions/`. */
export function tuiSessions(options: TuiSessionsOptions) {
	const { app, workspace, sessionsRoot } = options;

	const pickAndResume = async (
		query?: string,
		source: "resume" | "fork" = "resume",
	): Promise<GlobalSessionPayload | undefined> => {
		const sessions = listProjectSessions(workspace, sessionsRoot);
		if (!sessions.length) {
			app.note(`No saved sessions for ${basename(workspace)} in ~/.sessions.`);
			return undefined;
		}
		let payload: GlobalSessionPayload | undefined;
		if (query) {
			payload = loadGlobalSession(workspace, query, sessionsRoot);
			if (!payload) {
				app.note(`Session "${query}" not found for ${basename(workspace)}.`);
				return undefined;
			}
		} else {
			const selected = await app.choose(
				`Resume session · ${basename(workspace)} (${sessions.length})`,
				sessionPickerItems(sessions),
			);
			if (!selected) return undefined;
			payload = loadGlobalSession(workspace, selected, sessionsRoot);
			if (!payload) {
				app.note(`Could not load session ${selected}.`);
				return undefined;
			}
		}
		options.onRestore(payload, source);
		return payload;
	};

	const forkCommand = async (rawArgs: string): Promise<GlobalSessionPayload | undefined> => {
		const args = rawArgs.trim();
		const explicit = args ? loadGlobalSession(workspace, args, sessionsRoot) : undefined;
		if (explicit) {
			const forked = forkGlobalSession(workspace, explicit.meta.sessionId, {}, sessionsRoot);
			if (!forked) {
				app.note(`Failed to fork ${explicit.meta.sessionId}.`);
				return undefined;
			}
			options.onRestore(forked, "fork");
			app.note(`forked session ${forked.meta.sessionId} from ${explicit.meta.sessionId} (saved in ~/.sessions)`);
			return forked;
		}

		if (/^ses_\S*$/.test(args)) {
			app.note(`No unique session matches "${args}" in ${basename(workspace)}. Use /resume to see the IDs.`);
			return undefined;
		}

		const live = options.current();
		if (live?.sessionId) {
			const sourceId = live.sessionId;
			const forked = forkGlobalSession(workspace, sourceId, { title: args || undefined }, sessionsRoot);
			if (forked) {
				options.onRestore(forked, "fork");
				app.note(`forked live session -> ${forked.meta.sessionId} (parent: ${sourceId})`);
				return forked;
			}
		}

		const sessions = listProjectSessions(workspace, sessionsRoot);
		if (!sessions.length) {
			app.note("No active or saved sessions to fork yet.");
			return undefined;
		}
		const selected = await app.choose(
			`Fork session · ${basename(workspace)} (${sessions.length})`,
			sessionPickerItems(sessions),
		);
		if (!selected) return undefined;
		const forked = forkGlobalSession(workspace, selected, { title: args || undefined }, sessionsRoot);
		if (!forked) {
			app.note(`Could not fork session ${selected}.`);
			return undefined;
		}
		options.onRestore(forked, "fork");
		app.note(`forked session ${forked.meta.sessionId} from ${selected} (saved in ~/.sessions)`);
		return forked;
	};

	return {
		pickAndResume,
		forkCommand,
		command(command: string, args: string): boolean {
			if (command !== "resume" && command !== "fork") return false;
			if (app.view.busy) {
				app.note(`/${command} is available when idle.`);
				return true;
			}
			if (command === "resume") {
				void pickAndResume(args.trim() || undefined).catch((error: Error) => app.note(error.message));
			} else {
				void forkCommand(args).catch((error: Error) => app.note(error.message));
			}
			return true;
		},
	};
}
