// Loopback servers share the OpenAI chat protocol. Their catalog is session-local.
import type { Model, MutableModels, Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

const servers = [
	{ id: "ollama", name: "Ollama", port: 11434 },
	{ id: "lmstudio", name: "LM Studio", port: 1234 },
	{ id: "llama-cpp", name: "llama.cpp", port: 8080 },
] as const;

export function isLocalProvider(id: string): boolean {
	return servers.some((server) => server.id === id);
}

type LocalModel = Model<"openai-completions">;

function localModels(provider: string, baseUrl: string, entries: unknown[]): LocalModel[] {
	const models = new Map<string, LocalModel>();
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const { id, context_length, meta, architecture } = entry as {
			id?: unknown;
			context_length?: unknown;
			meta?: { n_ctx?: unknown };
			architecture?: { output_modalities?: unknown };
		};
		if (typeof id !== "string" || !/^[a-zA-Z0-9_./:@+-]{1,256}$/.test(id)) continue;
		if (/embed|rerank|(?:-|:)cloud(?:$|:)/i.test(id)) continue;
		const outputs = architecture?.output_modalities;
		if (Array.isArray(outputs) && !outputs.includes("text")) continue;
		const size = context_length ?? meta?.n_ctx;
		const contextWindow = typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : 8192;
		models.set(id, {
			id,
			name: id,
			provider,
			baseUrl,
			api: "openai-completions",
			input: ["text"],
			reasoning: false,
			contextWindow,
			maxTokens: Math.min(4096, contextWindow),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
				maxTokensField: "max_tokens",
			},
		});
	}
	return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function localProvider(server: (typeof servers)[number], request: typeof fetch): Provider {
	const { id, name, port } = server;
	const baseUrl = `http://127.0.0.1:${port}/v1`;
	const api = openAICompletionsApi();
	let current: LocalModel[] = [];
	// pi's OpenAI client requires a nonempty key to construct a request.
	// Only the JSON body and transport headers belong on a keyless server.
	const chat: typeof fetch = (url, init) => {
		if (String(url) !== `${baseUrl}/chat/completions`) throw new Error("unexpected local chat endpoint");
		return request(url, {
			...init,
			headers: { "content-type": "application/json", accept: "text/event-stream" },
			redirect: "error",
		});
	};
	return {
		id,
		name,
		baseUrl,
		auth: {
			apiKey: {
				name: "Local server",
				check: async () => (current.length ? { type: "api_key", source: "local server" } : undefined),
				resolve: async () => ({ auth: {}, source: "local server" }),
			},
		},
		getModels: () => current,
		async refreshModels(context) {
			let models: LocalModel[] = [];
			if (context.allowNetwork) {
				const response = await request(`${baseUrl}/models`, { signal: context.signal, redirect: "error" });
				if (!response.ok) throw new Error(`${name} returned HTTP ${response.status}`);
				const catalog = (await response.json()) as { data?: unknown } | null;
				if (!Array.isArray(catalog?.data)) throw new Error(`invalid ${name} model list`);
				models = localModels(id, baseUrl, catalog.data);
			}
			await context.publish({
				update: () => {
					current = models;
				},
			});
		},
		stream: (model, context, options) => api.stream(model, context, { ...options, apiKey: "unused", fetch: chat }),
		streamSimple: (model, context, options) =>
			api.streamSimple(model, context, { ...options, apiKey: "unused", fetch: chat }),
	};
}

export function registerLocalProviders(models: MutableModels, request: typeof fetch = fetch): void {
	for (const server of servers) {
		if (!models.getProvider(server.id)) models.setProvider(localProvider(server, request));
	}
}
