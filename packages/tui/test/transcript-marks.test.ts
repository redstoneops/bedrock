import { stripVTControlCharacters as strip } from "node:util";
import { createId, type ToolCallCard } from "@bedrock/protocol";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

it.each(["", "1"])("keeps one-cell action and status marks legible with NO_COLOR=%j", async (setting) => {
	vi.stubEnv("NO_COLOR", setting);
	vi.resetModules();
	const { renderToolCard } = await import("../src/tool-cards.ts");
	const { renderConversation } = await import("../src/render.ts");
	const { MissionView } = await import("../src/view.ts");
	const view = new MissionView();
	view.note("Review the change", "user");
	view.note("I read the file.", "text");
	const chat = renderConversation(view, 40, 8).map(strip).join("\n");
	expect(chat).toContain("▌ Review the change");
	expect(chat).toContain("◆ I read the file.");
	const marks = {
		code: "±",
		bash: "›",
		read: "▤",
		grep: "⌕",
		web_search: "◎",
		subagent: "◈",
		checks: "≡",
		other: "◇",
	};
	const statuses = { running: "◐", ok: "✓", error: "✗" } as const;
	for (const [name, mark] of Object.entries(marks)) {
		expect(visibleWidth(mark)).toBe(1);
		for (const status of Object.keys(statuses) as (keyof typeof statuses)[]) {
			const icon = statuses[status];
			expect(visibleWidth(icon)).toBe(1);
			const card: ToolCallCard = {
				workerId: createId("worker"),
				toolCallId: name,
				name,
				label: name,
				args: {},
				status,
				startedAt: "2026-01-01T00:00:00Z",
			};
			for (const width of [15, 24, 60]) {
				const head = renderToolCard(card, width, "", false, Date.parse(card.startedAt))[0];
				expect(visibleWidth(head)).toBeLessThanOrEqual(width);
				expect(strip(head)).toContain(width < 24 ? icon : `${icon} ${mark} ${name}`);
				if (setting) expect(head).not.toMatch(/\x1b\[(?:3[0-9]|9[0-7]|38;5;\d+)m/);
			}
		}
	}
});
