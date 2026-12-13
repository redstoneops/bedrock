import { defaultConfig } from "@bedrock/protocol";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { Ai, configuredProviders, listProviders, refreshModelCatalog, registerLocalProviders } from "../src/index.ts";

function catalog() {
	return Response.json({
		data: [
			{ id: "team/coder:7b", context_length: 16384, baseUrl: "https://example.invalid" },
			{ id: "chat.gguf", meta: { n_ctx: 8192 } },
			{ id: "chat.gguf" },
			{ id: "text-embedding-small" },
			{ id: "abc:cloud" },
			{ id: "classifier", architecture: { output_modalities: ["decisions"] } },
			{ id: "hello\n/world" },
			{ id: true },
			null,
		],
	});
}

describe("local providers", () => {
	it("allows browsing providers and generic refreshes without probing loopback", async () => {
		const models = createModels();
		const request = vi.fn<typeof fetch>();
		registerLocalProviders(models, request);
		await refreshModelCatalog(models);
		expect((await listProviders(models)).map((item) => item.id)).toEqual(["llama-cpp", "lmstudio", "ollama"]);
		expect(await configuredProviders(models)).toHaveLength(0);
		expect(await models.getAvailable()).toHaveLength(0);
		expect(request).not.toHaveBeenCalled();
	});

	it.each([
		["ollama", 11434],
		["lmstudio", 1234],
		["llama-cpp", 8080],
	] as const)("discovers %s and streams chat with no credential headers", async (id, port) => {
		const models = createModels();
		const base = `http://127.0.0.1:${port}/v1`;
		const request = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(catalog())
			.mockResolvedValueOnce(
				new Response(
					'data: {"id":"reply","choices":[{"delta":{"content":"ok"},"index":0,"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
			);
		registerLocalProviders(models, request);
		await refreshModelCatalog(models, { providers: [id] });
		expect(await configuredProviders(models)).toEqual([id]);
		expect(await models.getAvailable(id)).toMatchObject([
			{ id: "chat.gguf", contextWindow: 8192, baseUrl: base },
			{ id: "team/coder:7b", contextWindow: 16384, baseUrl: base },
		]);
		const config = defaultConfig();
		config.roles.default = `${id}/team/coder:7b`;
		const ai = new Ai({ config, models });
		ai.setAvailableProviders(await configuredProviders(models));
		expect(await ai.call("worker", "hello", { maxTokens: 32 })).toMatchObject({
			model: config.roles.default,
			text: "ok",
			usedFallback: false,
		});
		expect(request).toHaveBeenCalledTimes(2);
		const [[get, discovery], [post, chat]] = request.mock.calls;
		expect(get).toBe(`${base}/models`);
		expect(discovery?.redirect).toBe("error");
		expect(discovery?.headers).toBeUndefined();
		expect(String(post)).toBe(`${base}/chat/completions`);
		expect(chat?.redirect).toBe("error");
		expect(new Headers(chat?.headers).has("authorization")).toBe(false);
		expect(JSON.parse(String(chat?.body))).toMatchObject({ model: "team/coder:7b", stream: true, max_tokens: 32 });
	});

	it("invalidates a failed refresh and cannot send a local request to a remote fallback", async () => {
		const models = createModels();
		const remote = fauxProvider({ provider: "remote", models: [{ id: "coder" }] });
		models.setProvider(remote.provider);
		const request = vi.fn<typeof fetch>().mockResolvedValueOnce(catalog()).mockResolvedValueOnce(Response.json({}));
		registerLocalProviders(models, request);
		await refreshModelCatalog(models, { providers: ["ollama"] });
		const config = defaultConfig();
		config.roles.default = "remote/coder";
		config.roles.roles.worker = { model: "ollama/chat.gguf", fallback: ["remote/coder"] };
		const ai = new Ai({ config, models });
		expect(ai.resolve("worker").fallbacks).toEqual([]);
		expect(ai.fallbackModels("worker")).toEqual([]);
		expect(ai.rotateModel("worker")).toBeUndefined();
		config.roles.roles.scout = { model: "remote/coder", fallback: ["ollama/chat.gguf"] };
		expect(ai.resolve("scout").fallbacks).toEqual([]);
		expect(ai.fallbackModels("scout")).toEqual([]);
		const note = vi.fn();
		await refreshModelCatalog(models, { providers: ["ollama"], note });
		expect(note).toHaveBeenCalledWith(expect.stringContaining("/model ollama"));
		expect(models.getModels("ollama")).toEqual([]);
		expect(() => ai.resolve("worker")).toThrow(/unavailable/);
	});
});
