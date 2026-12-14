// Chromium stays offline. The host fetches allowed resources and fulfils intercepted requests from bytes.
import { setTimeout as delay } from "node:timers/promises";
import { redact } from "@bedrock/sandbox";
import type { BrowserContext, Route } from "playwright-core";
import { publicWebUrl, requestPublicWeb, WEB_MAX_BYTES } from "./web-client.ts";

export const PREVIEW = "https://preview.invalid/";
const RESPONSE_TYPES = new Map([
	["document", /^(text\/(html|plain)|application\/json)$/],
	["stylesheet", /^text\/css$/],
	["script", /^(text|application)\/(javascript|ecmascript)$/],
	["image", /^image\/(png|webp|avif|gif|jpeg|x-icon|svg\+xml)$/],
	["font", /^font\/(woff2?|otf|ttf)$/],
	["fetch", /^(text\/(plain|html|csv)|application\/(json|xml|[\w-]+\+json))$/],
	["xhr", /^(text\/(plain|html|csv)|application\/(json|xml|[\w-]+\+json))$/],
]);

export function browserUrl(input: string): URL {
	try {
		if (input.length <= 2048 && !redact(decodeURIComponent(input)).rules.length) {
			const url = publicWebUrl(input);
			if (!/\.(?:local|localhost|internal|invalid|home|lan)$/.test(url.hostname)) return url;
		}
	} catch {}
	throw new Error("Use a public HTTPS URL up to 2048 characters, without credentials or custom ports.");
}

function headers(publicPage: boolean) {
	const site = publicPage ? "'self'" : "";
	return {
		"content-security-policy": [
			`sandbox allow-scripts ${publicPage ? "allow-same-origin" : ""}`,
			"default-src 'none'",
			"object-src 'none'",
			"worker-src 'none'",
			"base-uri 'none'",
			"form-action 'none'",
			`script-src 'unsafe-inline' ${site}`,
			`style-src 'unsafe-inline' ${site}`,
			`img-src data: ${site}`,
			`font-src data: ${site}`,
			`connect-src ${site || "'none'"}`,
		].join("; "),
		"cache-control": "no-store",
		"referrer-policy": "no-referrer",
		"x-dns-prefetch-control": "off",
		"x-content-type-options": "nosniff",
	};
}

/** A budget belongs to one page, even when a model interacts with it over many turns. */
export class BrowserTraffic {
	readonly host?: string;
	#preview?: string;
	#active?: AbortSignal;
	#pending = 0;
	#lastActivity = 0;
	#remaining = 48;
	#bytes = 12 * 1024 * 1024;
	blocked = 0;
	error?: string;

	constructor(host?: string, preview?: string) {
		this.host = host;
		this.#preview = preview;
	}

	async install(context: BrowserContext) {
		await context.routeWebSocket("**/*", async (socket) => {
			this.blocked++;
			await socket.close().catch(() => {});
		});
		await context.route("**/*", async (route) => {
			this.#pending++;
			try {
				await this.#respond(route);
			} catch {
				this.blocked++;
				if (route.request().isNavigationRequest()) this.error ??= "Browser navigation was blocked or failed.";
				await route.abort("blockedbyclient").catch(() => {});
			} finally {
				this.#pending--;
				this.#lastActivity = performance.now();
			}
		});
	}

	/** A load or click can resolve before the renderer dispatches fetch. Wait for a short quiet window. */
	async settle(signal: AbortSignal) {
		if (!this.host) return;
		this.#lastActivity = performance.now();
		const deadline = this.#lastActivity + 2000;
		while (performance.now() < deadline && (this.#pending > 0 || performance.now() - this.#lastActivity < 50))
			await delay(25, undefined, { signal });
	}

	/** Never grant the page background network access after a tool call has returned. */
	activate(signal: AbortSignal) {
		this.error = undefined;
		this.#active = signal;
	}

	async #respond(route: Route) {
		const request = route.request();
		const signal = this.#active;
		if (!signal || signal.aborted || request.method() !== "GET") throw new Error("Request refused.");
		const kind = request.resourceType();
		if (kind === "document" && request.url() === PREVIEW && this.#preview !== undefined) {
			const body = this.#preview;
			this.#preview = undefined;
			return route.fulfill({ contentType: "text/html; charset=utf-8", headers: headers(false), body });
		}
		const allowedType = RESPONSE_TYPES.get(kind);
		const target = browserUrl(request.url());
		if (!allowedType || target.hostname !== this.host || !this.host) throw new Error("Request refused.");
		// Reserve the full per-response cap up front, including for concurrent asset requests.
		if (this.#remaining <= 0 || this.#bytes < WEB_MAX_BYTES) throw new Error("Page resource limit reached.");
		this.#remaining--;
		this.#bytes -= WEB_MAX_BYTES;
		// Never pass through browser headers, cookies, referrers, redirects or Set-Cookie.
		const response = await requestPublicWeb(target, { accept: "*/*" }, signal);
		signal.throwIfAborted();
		const mime = response.contentType.split(";")[0].trim();
		const body = response.bytes ?? Buffer.from(response.body);
		if (body.length > WEB_MAX_BYTES) throw new Error("Resource too large.");
		this.#bytes += WEB_MAX_BYTES - body.length;
		if (response.status < 200 || response.status >= 300 || !allowedType.test(mime)) {
			if (kind === "document")
				this.error =
					response.status >= 300 && response.status < 400
						? "Redirect refused. Open the final HTTPS URL directly."
						: `Page rejected (HTTP ${response.status}). Open an HTML, text or JSON document.`;
			throw new Error("Response refused.");
		}
		return route.fulfill({
			status: response.status,
			contentType: response.contentType,
			headers: headers(true),
			body,
		});
	}
}
