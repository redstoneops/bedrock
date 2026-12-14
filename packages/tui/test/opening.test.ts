import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MissionApp, renderWelcome, VirtualTerminal } from "../src/index.ts";
import { WELCOME_FRAMES, WELCOME_INTERVAL } from "../src/welcome.ts";

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv("TERM", "xterm-256color");
	for (const key of ["BEDROCK_NO_ANIMATION", "BEDROCK_REDUCED_MOTION", "NO_COLOR"]) vi.stubEnv(key, "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

it("keeps every glyph and cell fixed throughout the one-shot opening and stops requesting frames", () => {
	const app = new MissionApp({ terminal: new VirtualTerminal(86, 25) });
	app.start();
	try {
		const text = () => stripVTControlCharacters(renderWelcome(app.view, 86, 19).join("\n"));
		const initial = text();
		for (let frame = 0; frame < WELCOME_FRAMES; frame++) {
			expect(app.view.welcomeFrame).toBe(frame);
			expect(text()).toBe(initial);
			vi.advanceTimersByTime(WELCOME_INTERVAL);
		}
		expect(app.view.welcomeFrame).toBeUndefined();
		expect(text()).toBe(initial);
		const render = vi.spyOn(app.tui, "requestRender");
		vi.advanceTimersByTime(5000);
		expect(render).not.toHaveBeenCalled();
	} finally {
		app.stop();
	}
});

it("accepts the first keystroke during the opening and releases the timer", () => {
	const terminal = new VirtualTerminal(100, 30);
	const app = new MissionApp({ terminal });
	app.start();
	try {
		vi.advanceTimersByTime(180);
		expect(app.view.welcomeFrame).toBe(3);
		terminal.type("a");
		expect(app.editor.getText()).toBe("a");
		expect(app.view.welcomeFrame).toBeUndefined();
		vi.advanceTimersByTime(1200);
		expect(app.editor.getText()).toBe("a");
	} finally {
		app.stop();
	}
});

it.each(["BEDROCK_NO_ANIMATION", "BEDROCK_REDUCED_MOTION", "NO_COLOR"])(
	"skips the light when %s is requested",
	(key) => {
		vi.stubEnv(key, "1");
		const app = new MissionApp({ terminal: new VirtualTerminal(100, 30) });
		app.start();
		try {
			expect(app.view.welcomeFrame).toBeUndefined();
		} finally {
			app.stop();
		}
	},
);

it("ends immediately when a task starts or the terminal stops", () => {
	for (const stop of [true, false]) {
		const app = new MissionApp({ terminal: new VirtualTerminal(100, 30) });
		app.start();
		try {
			expect(app.view.welcomeFrame).toBe(0);
			if (stop) app.stop();
			else app.setBusy(true);
			expect(app.view.welcomeFrame).toBeUndefined();
		} finally {
			app.stop();
		}
	}
});
