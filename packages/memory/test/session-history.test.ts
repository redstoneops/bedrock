import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import {
	forkGlobalSession,
	type GlobalSessionMeta,
	listProjectSessions,
	loadGlobalSession,
	projectSessionKey,
	quickTranscript,
	saveGlobalSession,
} from "../src/sessions.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "bedrock-full-history-"));
	roots.push(root);
	const workspace = root;
	const now = new Date().toISOString();
	const meta: GlobalSessionMeta = {
		sessionId: "ses_history",
		workspace,
		kind: "quick",
		title: "History",
		createdAt: now,
		updatedAt: now,
		turns: 1,
		costUsd: 0,
		status: "finished",
	};
	const path = join(root, "projects", projectSessionKey(workspace), "data", "ses_history.json.gz");
	return { root, workspace, meta, path };
}

it("keeps every public turn, tool argument and result and stores one copy of the full Quick text", () => {
	const { root, workspace, meta, path } = fixture();
	const text = `${"linha com precisão\n".repeat(400)}MIDDLE\n${"最後の行\n".repeat(600)}`;
	const messages = [
		{ role: "system", content: "internal" },
		{ role: "user", content: text },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal" },
				{ type: "text", text, textSignature: "internal" },
				{
					type: "toolCall",
					name: "write",
					id: "w",
					arguments: { text, nested: { text } },
					thoughtSignature: "internal",
				},
			],
		},
		{
			role: "toolResult",
			toolName: "write",
			toolCallId: "w",
			content: [{ type: "text", text }],
			details: "internal",
		},
		{
			role: "user",
			content: [
				{ type: "image", data: "internal" },
				{ type: "text", text },
			],
		},
		...Array.from({ length: 140 }, (_, index) => ({
			role: index % 2 ? "assistant" : "user",
			content: `turn ${index}`,
		})),
	];
	const saved = saveGlobalSession({ meta, messages }, root);
	const loaded = loadGlobalSession(workspace, meta.sessionId, root);
	expect(loaded).toEqual(saved);
	expect(loaded?.messages).toHaveLength(messages.length - 1);
	expect(loaded?.messages[0].content).toBe(text);
	expect(loaded?.messages[1].content).toEqual([
		{ type: "text", text },
		{ type: "toolCall", name: "write", id: "w", arguments: { text, nested: { text } } },
	]);
	expect(loaded?.messages[2].content).toEqual([{ type: "text", text }]);
	expect(loaded?.fullTranscript).toEqual(quickTranscript(saved.messages));
	expect(loaded?.fullTranscript?.[0]).toBe(`you: ${text}`);
	expect(loaded?.fullTranscript?.at(-1)).toBe("assistant: turn 139");
	expect(loaded?.transcript).toHaveLength(60);
	const raw = gunzipSync(readFileSync(path)).toString();
	expect(raw).not.toContain("internal");
	expect(JSON.parse(raw)).not.toHaveProperty("fullTranscript");
});

it("keeps all mission transcript entries and limits only their previews", () => {
	const { root, workspace, meta } = fixture();
	const transcript = Array.from({ length: 125 }, (_, i) => `item ${i}\n${"text".repeat(300)}`);
	const saved = saveGlobalSession({ meta: { ...meta, kind: "mission" }, transcript }, root);
	expect(saved.transcript).toHaveLength(60);
	expect(saved.transcript.every((line) => line.length <= 300)).toBe(true);
	expect(loadGlobalSession(workspace, meta.sessionId, root)?.fullTranscript).toEqual(transcript);
	expect(forkGlobalSession(workspace, meta.sessionId, {}, root)?.fullTranscript).toEqual(transcript);
});

it("carries manual compaction only into forks containing the entire compacted prefix", () => {
	const { root, workspace, meta } = fixture();
	const messages = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `line ${i}` }));
	saveGlobalSession({ meta, messages, compactUntil: 4 }, root);
	const fork = (upToMessages?: number) => forkGlobalSession(workspace, meta.sessionId, { upToMessages }, root);
	expect(fork()?.compactUntil).toBe(4);
	expect(fork(5)?.compactUntil).toBe(4);
	expect(fork(4)?.compactUntil).toBe(4);
	expect(fork(3)?.compactUntil).toBeUndefined();
	expect(fork(3)?.fullTranscript).toHaveLength(3);
	expect(loadGlobalSession(workspace, meta.sessionId, root)?.messages).toEqual(messages);
});

it("loads a legacy archive and removes old private reasoning before replay", () => {
	const { root, workspace, meta, path } = fixture();
	saveGlobalSession({ meta }, root);
	const archive = {
		version: 1,
		meta,
		transcript: ["you: first"],
		messages: [
			{ role: "user", content: "first" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "internal" },
					{ type: "text", text: "second" },
				],
			},
		],
	};
	writeFileSync(path, gzipSync(JSON.stringify(archive)));
	const restored = loadGlobalSession(workspace, meta.sessionId, root);
	expect(restored?.fullTranscript).toEqual(["you: first", "assistant: second"]);
	expect(JSON.stringify(restored)).not.toContain("internal");

	const legacy = {
		...archive,
		messages: archive.messages.slice(0, 1),
		transcript: ["you: first", "reply in preview"],
	};
	writeFileSync(path, gzipSync(JSON.stringify(legacy)));
	expect(loadGlobalSession(workspace, meta.sessionId, root)?.fullTranscript).toEqual(legacy.transcript);
});

it("retains sessions beyond the previous default limit of 300", () => {
	const { root, workspace, meta } = fixture();
	for (let i = 0; i < 302; i++) {
		saveGlobalSession(
			{ meta: { ...meta, sessionId: `ses_${i}`, updatedAt: new Date(1_700_000_000_000 + i).toISOString() } },
			root,
		);
	}
	expect(listProjectSessions(workspace, root)).toHaveLength(302);
	expect(loadGlobalSession(workspace, "ses_0", root)).toBeDefined();
});
