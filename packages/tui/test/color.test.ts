import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

it.each(["", "0", "1"])("honors NO_COLOR=%j in the transcript, editor and command menu", async (setting) => {
	vi.stubEnv("NO_COLOR", setting);
	vi.resetModules();
	const { MissionApp, VirtualTerminal } = await import("../src/index.ts");
	const terminal = new VirtualTerminal(100, 28);
	const app = new MissionApp({ terminal, tickMs: 0 });
	app.start();
	try {
		app.tui.renderNow(true);
		expect(terminal.transcript()).toContain("Bedrock");
		app.setBusy(true);
		app.tui.renderNow(true);
		expect(terminal.transcript()).toContain("Thinking");
		terminal.type("\x10");
		app.tui.renderNow(true);
		expect(terminal.transcript()).toContain("/help");
		const output = terminal.writes.join("");
		expect(output).toContain("\x1b[1m");
		expect(stripVTControlCharacters(output)).toContain("Bedrock");
		expect(/\x1b\[(?:3[0-7]|9[0-7]|38;[\d;]+)m/.test(output)).toBe(!setting);
	} finally {
		app.stop();
	}
});
