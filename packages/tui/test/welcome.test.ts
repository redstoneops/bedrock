import { stripVTControlCharacters as plain } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { MissionView, renderWelcome } from "../src/index.ts";

function project() {
	const view = new MissionView();
	view.model = "auto (anthropic/claude-sonnet-5)";
	view.web = "off";
	view.access = "LOCAL · no sandbox";
	view.accessWarning = "Full local access. Commands run as you without approval. Use /sandbox on for protection.";
	return view;
}

it("keeps a complete model identifier on a narrow first screen and drops the logo before commands", () => {
	const text = plain(renderWelcome(project(), 42, 8).join("\n"));
	expect(text).toContain("anthropic/claude-sonnet-5");
	expect(text).toContain("/providers");
	expect(text).toContain("/plan");
	expect(text).toContain("LOCAL · no sandbox");
	expect(text).toContain("without approval");
	expect(text).toContain("protection.");
	expect(text).not.toContain("██");
});

it("fits the initial screen when completions and a wide session name compete for space", () => {
	const view = project();
	view.layout = "chat";
	view.sessionLabel = "session · 東京 🧑‍💻 ".repeat(10);
	for (const width of [20, 32, 42, 52, 61, 65, 70, 77, 80, 86, 108, 144]) {
		for (const height of [3, 7, 9, 12, 14, 20, 26]) {
			const lines = renderWelcome(view, width, height);
			expect(lines.length).toBeLessThanOrEqual(height);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const text = plain(lines.join("\n"));
			expect(text).toContain("/login");
			if (width >= 42 && height >= 8) {
				expect(text).toContain("/resume");
				expect(text).toContain("protection.");
			}
		}
	}
});

it("centers the wordmark independently of the two session columns", () => {
	const view = project();
	view.model = "deepseek/deepseek-flash";
	const lines = renderWelcome(view, 108, 24).map(plain);
	const logo = lines.filter((row) => row.includes("██"));
	expect(logo).toHaveLength(5);
	const left = Math.min(...logo.map((row) => visibleWidth(row) - visibleWidth(row.trimStart())));
	const right = 108 - Math.max(...logo.map((row) => visibleWidth(row.trimEnd())));
	expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
	expect(lines.find((row) => row.includes("/login"))).toContain("deepseek/deepseek-flash (all roles)");
});
