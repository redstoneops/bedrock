import {
	configuredProviders,
	FileCredentialStore,
	hasUnknownPricing,
	isLocalProvider,
	listProviders,
	parseModelRef,
	refreshModelCatalog,
} from "@bedrock/ai";
import type { MissionApp } from "@bedrock/tui";
import type { MutableModels } from "@earendil-works/pi-ai";
import { type Asker, matchesProvider, providerItem, signIn, signOut } from "./login.ts";
import { assertExternalAuth } from "./runtime.ts";
import { saveModel } from "./settings.ts";

interface Selection {
	current: () => string | undefined;
	select: (model?: string) => void;
}

async function chooseModel(
	app: MissionApp,
	models: MutableModels,
	selection: Selection,
	input: string,
	signal: AbortSignal,
) {
	const discovery = { signal, note: (line: string) => app.note(line) };
	const current = selection.current();
	let selected: string | undefined = input;
	if (input !== "auto" && !input.includes("/")) {
		const provider = input.toLowerCase();
		if (provider && !models.getProvider(provider)) throw new Error("Unknown provider. Search /providers for its ID.");
		app.setBusy(true, `Loading ${provider || "available"} models · Esc cancels`);
		await refreshModelCatalog(models, { ...discovery, providers: provider ? [provider] : undefined });
		const ids = provider ? [provider] : await configuredProviders(models);
		const available = (await Promise.all(ids.map((id) => models.getAvailable(id, { signal })))).flat();
		if (signal.aborted) return;
		if (!available.length) {
			if (isLocalProvider(provider)) {
				const server = models.getProvider(provider);
				app.note(
					`No local models. Start ${server?.name} at ${server?.baseUrl}, load a chat model and retry /model ${provider}.`,
				);
			} else {
				app.note(`No available models. Use /login${provider ? ` ${provider}` : ""} or browse /providers.`);
			}
			return;
		}
		const items = available.map((model) => {
			const ref = `${model.provider}/${model.id}`;
			const ctx = model.contextWindow ? `${Math.round(model.contextWindow / 1000)}k ctx` : "";
			const price = isLocalProvider(model.provider)
				? "local"
				: hasUnknownPricing(model)
					? "pricing unknown"
					: `$${model.cost.input}/$${model.cost.output} per 1M`;
			return {
				value: ref,
				label: ref === current ? `★ ${ref}` : ref,
				description: [ref === current && "Active", ctx, price, model.name !== model.id && model.name]
					.filter(Boolean)
					.join(" · "),
			};
		});
		items.sort((a, b) => Number(b.value === current) - Number(a.value === current));
		selected = await app.choose(
			`Choose a model · ${provider || "all providers"} · saves for all roles`,
			[...items, { value: "auto", label: "Automatic", description: "Clear saved preference and use defaults" }],
			signal,
		);
	}
	if (!selected || signal.aborted) return;
	if (selected === "auto") {
		saveModel();
		selection.select();
		app.view.model = selection.current();
		app.note("Cleared saved model. Bedrock will use your configured defaults.");
		return;
	}
	const { provider, id } = parseModelRef(selected);
	if (input.includes("/")) await refreshModelCatalog(models, { ...discovery, providers: [provider] });
	if (!models.getModel(provider, id)) throw new Error(`Model unavailable. Use /model ${provider} to browse.`);
	if (!(await models.getAvailable(provider, { signal })).some((model) => model.id === id))
		throw new Error("Model unavailable with the current credentials. Use /providers to connect.");
	if (signal.aborted) return;
	saveModel(selected);
	selection.select(selected);
	app.view.model = selected;
	app.note(`Saved ${selected} for all roles. Type a task to begin or /model to switch.`);
}

export function tuiAccount(app: MissionApp, models: MutableModels, selection: Selection) {
	let pending: AbortController | undefined;
	const asker: Asker = {
		ask: (question, signal) => app.ask(question, undefined, signal),
		askSecret: (question, signal) => app.askSecret(question, signal),
		select: (title, items, signal) => app.choose(title, items, signal),
		say: (text) => app.note(text),
	};
	const connect = async (provider: string | undefined, method: string | undefined, signal: AbortSignal) => {
		if (provider && isLocalProvider(provider)) return chooseModel(app, models, selection, provider, signal);
		assertExternalAuth(process.cwd());
		const connected = await signIn(models, asker, provider, method, signal);
		if (!connected || signal.aborted) {
			app.note("Login cancelled.");
			return;
		}
		await chooseModel(app, models, selection, connected, signal);
	};
	const browse = async (query: string, signal: AbortSignal) => {
		const providers = (await listProviders(models)).filter((provider) => matchesProvider(provider, query));
		if (signal.aborted) return;
		if (!providers.length) {
			app.note("No matching providers. Use /providers to browse all options.");
			return;
		}
		const rank = (id: string, configured?: string) => (configured ? 0 : isLocalProvider(id) ? 1 : 2);
		providers.sort((a, b) => rank(a.id, a.configured) - rank(b.id, b.configured));
		const id = await app.choose("Providers · connect or choose a model", providers.map(providerItem), signal);
		const selected = providers.find((provider) => provider.id === id);
		if (!selected || signal.aborted) return;
		if (selected.configured || isLocalProvider(selected.id))
			return chooseModel(app, models, selection, selected.id, signal);
		if (selected.oauth || selected.apiKey) return connect(selected.id, undefined, signal);
		app.note(`${selected.name} uses environment credentials. Configure them before running /model ${selected.id}.`);
	};
	return {
		get pending() {
			return pending !== undefined;
		},
		cancel: () => pending?.abort(),
		command(command: string, args: string): boolean {
			if (!["login", "logout", "providers", "model"].includes(command)) return false;
			if (pending || app.view.busy) {
				app.note(`/${command} is available when idle`);
				return true;
			}
			const [provider, method, extra] = args.trim().split(/\s+/);
			const controller = new AbortController();
			const { signal } = controller;
			pending = controller;
			app.view.accountPending = true;
			app.setBusy(true, `/${command} · Esc cancels`);
			const run = async () => {
				if (command === "login") {
					if (extra)
						throw new Error("Use /login [provider] [oauth|api-key]. Enter your key only in the hidden prompt.");
					await connect(provider.toLowerCase(), method, signal);
				} else if (command === "logout") {
					const stored = provider ? [] : await new FileCredentialStore().list();
					if (!provider && !stored.length) {
						app.note("No saved credentials to remove.");
						return;
					}
					const selected =
						provider ||
						(await app.choose(
							"Sign out · remove saved credentials",
							stored.map(({ providerId, type }) => ({
								value: providerId,
								label: providerId,
								description: type,
							})),
							signal,
						));
					if (selected && !signal.aborted) await signOut(models, selected, asker.say);
				} else if (command === "providers" || (!args && !(await configuredProviders(models)).length)) {
					await browse(args, signal);
				} else {
					await chooseModel(app, models, selection, args, signal);
				}
			};
			void run()
				.catch((error: Error) => {
					if (!signal.aborted) app.note(error.message);
				})
				.finally(() => {
					pending = undefined;
					app.view.accountPending = false;
					app.setBusy(false, "ready · /help");
				});
			return true;
		},
	};
}
