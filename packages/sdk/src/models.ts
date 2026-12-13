// The SDK accepts an Ai factory so each mission owns its costs and model state.
import {
	Ai,
	enableModelDiscovery,
	FileCredentialStore,
	parseModelRef,
	refreshModelCatalog,
	registerLocalProviders,
} from "@bedrock/ai";
import { defaultConfig, ROLES } from "@bedrock/protocol";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type JsonObject,
	type Models,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export type AiFactory = (signal: AbortSignal) => Ai | Promise<Ai>;

function pinnedModel(ref: string, models: Models): Ai {
	const config = defaultConfig();
	config.roles.default = ref;
	for (const role of ROLES) config.roles.roles[role] = { model: ref };
	const ai = new Ai({ config, models });
	ai.setAvailableProviders([parseModelRef(ref).provider]);
	return ai;
}

/** Discover only the requested provider. A stale ID must not route a run to another model. */
export function providerModel(ref: string): AiFactory {
	const { provider, id } = parseModelRef(ref);
	return async (signal) => {
		const models = builtinModels({ credentials: new FileCredentialStore() });
		enableModelDiscovery(models);
		registerLocalProviders(models);
		if (!models.getProvider(provider)) throw new Error(`Unknown provider: ${provider}`);
		await refreshModelCatalog(models, { providers: [provider], signal });
		if (!(await models.getAvailable(provider, { signal })).some((model) => model.id === id))
			throw new Error(`Model unavailable: ${ref}. Check the server or provider login.`);
		return pinnedModel(ref, models);
	};
}

export interface ScriptStep {
	text?: string;
	tools?: Array<{ name: string; args: JsonObject }>;
}

/** Fresh, offline pi-ai responses for repeatable harness tests. Tools and checks still execute. */
export function scripted(steps: readonly ScriptStep[]): AiFactory {
	if (!steps.length) throw new Error("At least one scripted response is required");
	const script = structuredClone(steps);
	return () => {
		const models = createModels();
		const faux = fauxProvider({ provider: "script", models: [{ id: "scripted", contextWindow: 200_000 }] });
		models.setProvider(faux.provider);
		faux.setResponses(
			script.map((step) =>
				fauxAssistantMessage([
					...(step.text ? [fauxText(step.text)] : []),
					...(step.tools ?? []).map((tool) => fauxToolCall(tool.name, tool.args)),
				]),
			),
		);
		return pinnedModel("script/scripted", models);
	};
}
