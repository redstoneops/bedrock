import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore, registerLocalProviders } from "@bedrock/ai";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { createModels } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { afterEach, expect, it, vi } from "vitest";
import { savedModel } from "../src/settings.ts";
import { tuiAccount } from "../src/tui-account.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
	vi.unstubAllEnvs();
});

function setup() {
	const home = mkdtempSync(join(tmpdir(), "bedrock-tui-account-"));
	vi.stubEnv("BEDROCK_HOME", home);
	vi.stubEnv("DEEPSEEK_API_KEY", "");
	const models = createModels({ credentials: new FileCredentialStore() });
	const terminal = new VirtualTerminal(92, 26);
	const history: string[] = [];
	let current: string | undefined;
	const app: MissionApp = new MissionApp({
		terminal,
		tickMs: 0,
		onHistory: (text) => history.push(text),
		onCommand: (name, args) => account.command(name, args),
		onInterrupt: () => account.cancel(),
	});
	const account = tuiAccount(app, models, {
		current: () => current,
		select: (value) => {
			current = value;
		},
	});
	app.start();
	cleanup.push(() => {
		app.stop();
		rmSync(home, { recursive: true, force: true });
	});
	const waitFor = async (expected: string) => {
		await vi.waitFor(
			() => {
				app.tui.renderNow(true);
				expect(terminal.screen().join("\n")).toContain(expected);
			},
			{ interval: 10 },
		);
	};
	const send = (line: string) => {
		for (const key of line) terminal.type(key);
		terminal.type("\r");
	};
	return { app, terminal, models, send, waitFor, history };
}

it("connects through the hidden login prompt and waits for a model choice before saving", async () => {
	const { models, waitFor, send, history, terminal } = setup();
	models.setProvider(builtinModels().getProvider("deepseek")!);
	send("/login");
	send("typed-before-the-picker-opened");
	await waitFor("choose a provider");
	send("deepseek");
	await waitFor("input hidden");
	const placeholder = "offline-only-test";
	send(placeholder);
	await waitFor("Choose a model");
	expect(savedModel()).toBeUndefined();
	send("");
	await waitFor("Saved deepseek/");
	expect(savedModel()).toBe(`deepseek/${models.getModels("deepseek")[0].id}`);
	expect(history).toEqual([]);
	expect(terminal.transcript()).not.toContain(placeholder);
});

it("opens a provider picker with no account, connects to a local model only on selection and honors Esc", async () => {
	const { models, waitFor, send, terminal, app } = setup();
	const requested: string[] = [];
	registerLocalProviders(models, async (url) => {
		requested.push(String(url));
		return Response.json({ data: [{ id: "local-test" }] });
	});
	send("/model");
	await waitFor("Providers");
	expect(requested).toEqual([]);
	send("LM Studio");
	await waitFor("lmstudio/local-test");
	expect(requested).toEqual(["http://127.0.0.1:1234/v1/models"]);
	terminal.type("\x1b");
	await vi.waitFor(() => expect(app.view.busy).toBe(false));
	expect(savedModel()).toBeUndefined();
	send("/providers local");
	await waitFor("Providers");
	send("lmstudio");
	await waitFor("lmstudio/local-test");
	send("");
	await waitFor("Saved lmstudio/local-test");
	expect(savedModel()).toBe("lmstudio/local-test");
	expect(await new FileCredentialStore().list()).toEqual([]);
});

it("explains how to recover when a local server returns an empty catalog", async () => {
	const { models, waitFor, send } = setup();
	registerLocalProviders(models, async () => Response.json({ data: [] }));
	send("/model ollama");
	await waitFor("No local models");
	expect(savedModel()).toBeUndefined();
});
