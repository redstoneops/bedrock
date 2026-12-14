import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import type { BrowserContext, Route } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserSession, browserExecutable, createBrowserTool } from "../src/browser.ts";
import { BrowserTraffic } from "../src/browser-network.ts";
import type { ToolContext } from "../src/types.ts";
import * as web from "../src/web-client.ts";

const projects: ToolContext[] = [];
function project(preset: "strict" | "standard" = "standard", hosts: string[] = ["docs.example.com"]) {
	const workspace = process.cwd();
	const audit = new MemoryAuditLog();
	const ctx: ToolContext = {
		workspace,
		sandbox: new Sandbox({ workspace, preset, autonomous: true, audit }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
	projects.push(ctx);
	const tool = createBrowserTool(ctx, hosts);
	const run = (args: Parameters<typeof tool.execute>[1], signal?: AbortSignal) => tool.execute("call", args, signal);
	return { ctx, audit, run };
}

afterEach(async () => {
	await Promise.all(projects.splice(0).map((ctx) => ctx.browser?.close()));
	vi.restoreAllMocks();
});

const open = { action: "open", url: "https://docs.example.com/intro" } as const;
const preview = { action: "preview", html: "<button>Ready</button>" } as const;

describe("browser policy without launching Chrome", () => {
	it("requires opt-in and valid public HTTPS even with a wildcard", async () => {
		const send = vi.spyOn(web, "requestPublicWeb").mockRejectedValue(new Error("unexpected transport"));
		const { run } = project();
		for (const url of ["https://other.example.com", "https://sub.docs.example.com", "https://docs.example.com:9000/"])
			expect((await run({ action: "open", url })).isError).toBe(true);
		const all = project("standard", ["*"]);
		for (const url of [
			"file:///tmp/page",
			"data:text/html,Hi",
			"https://localhost",
			"https://demo.local",
			"http://docs.example.com",
			"https://127.0.0.1",
			"https://[::1]",
			"https://foo:bar@docs.example.com",
			"https://docs.example.com/?api_key%3Dexamplevalue",
		])
			expect((await all.run({ action: "open", url })).isError).toBe(true);
		expect((await project("standard", []).run(open)).isError).toBe(true);
		expect(send).not.toHaveBeenCalled();
	});

	it("audits strict refusal even during autonomous work and omits page contents", async () => {
		const { run, audit, ctx } = project("strict");
		const refuse = vi.fn(async () => false);
		ctx.onPermission = refuse;
		expect((await run(open)).isError).toBe(true);
		expect(refuse).toHaveBeenCalledWith(
			{ tool: "browser", hosts: ["docs.example.com"], args: { action: "open" } },
			expect.objectContaining({ effect: "ask" }),
		);
		expect((await run(preview)).isError).toBe(true);
		expect(audit.byTool("browser").map((r) => r.executed)).toEqual([false, false]);
		expect(JSON.stringify([audit, refuse.mock.calls])).not.toContain(preview.html);
		expect((await run({ action: "close" })).isError).toBeUndefined();
		expect(refuse).toHaveBeenCalledTimes(2);
	});

	it("refuses idle requests and caps the lifetime request count across calls", async () => {
		const send = vi
			.spyOn(web, "requestPublicWeb")
			.mockResolvedValue({ status: 200, contentType: "text/plain", body: "ok" });
		const traffic = new BrowserTraffic("docs.example.com");
		let handle!: (route: Route) => Promise<void>;
		await traffic.install({
			routeWebSocket: vi.fn(),
			route(_pattern: string, handler: typeof handle) {
				handle = handler;
			},
		} as unknown as BrowserContext);
		const route = {
			request: () => ({
				url: () => open.url,
				resourceType: () => "fetch",
				method: () => "GET",
				isNavigationRequest: () => false,
			}),
			abort: vi.fn(async () => {}),
			fulfill: vi.fn(async () => {}),
		} as unknown as Route;
		const action = new AbortController();
		traffic.activate(action.signal);
		await handle(route);
		action.abort();
		await handle(route);
		expect(send).toHaveBeenCalledTimes(1);
		expect(route.abort).toHaveBeenCalledTimes(1);
		traffic.activate(new AbortController().signal);
		for (let i = 0; i < 48; i++) await handle(route);
		expect(send).toHaveBeenCalledTimes(48);
		expect(route.fulfill).toHaveBeenCalledTimes(48);
		expect(traffic.blocked).toBe(2);
	});

	it("rejects malformed arguments and cancellation before launch", async () => {
		const { run, audit } = project();
		for (const args of [
			{ action: "preview", html: "π".repeat(132_000) },
			{ action: "fill", ref: "e1", value: "" },
			{ action: "click", ref: "foo" },
			{ action: "click", selector: "div >> button" },
			{ action: "press", key: "Control+V" },
			{ action: "snapshot" },
		] as const)
			expect((await run(args)).isError).toBe(true);
		expect(await run(open, AbortSignal.abort())).toMatchObject({
			isError: true,
			content: [{ text: expect.stringMatching(/cancelled/) }],
		});
		expect(audit.byTool("browser")[0]).toMatchObject({ executed: false });
	});
});

// CI images without Chrome exercise the policy above. An installed browser that fails to launch must fail the tests.
describe.skipIf(!(await browserExecutable()))("sandboxed browser with real Chromium", () => {
	it("renders offline JavaScript, uses snapshot refs and CSS, and resets after close", async () => {
		const send = vi.spyOn(web, "requestPublicWeb").mockRejectedValue(new Error("offline"));
		const { ctx, run } = project("standard", []);
		const initial = await run({
			action: "preview",
			html: `
			<label>Price<input id="price" onkeydown="if(event.key==='Enter') document.title='Entered'"></label>
			<button onclick="this.textContent='Total '+(Number(price.value)*2)">Double</button>
			<img src="https://docs.example.com/photo.png"><script>fetch('https://docs.example.com/other').catch(()=>{})</script>`,
		});
		expect(initial.isError).toBeUndefined();
		const content = JSON.stringify(initial.content);
		expect(content).toMatch(/untrusted/);
		const ref = /textbox.*?\[ref=(e\d+)\]/.exec(content)?.[1];
		expect(ref).toBeTruthy();
		expect((await run({ action: "fill", ref, value: "21" })).isError).toBeUndefined();
		expect(JSON.stringify(await run({ action: "press", key: "Enter" }))).toContain("Entered");
		expect(JSON.stringify(await run({ action: "click", selector: "button" }))).toContain("Total 42");
		expect(JSON.stringify(await run({ action: "snapshot" }))).toContain("Total 42");
		await run({ action: "close" });
		await ctx.browser?.close();
		expect((await run({ action: "snapshot" })).isError).toBe(true);
		expect(JSON.stringify(await run(preview))).toContain("Ready");
		expect(send).not.toHaveBeenCalled();
	}, 20_000);

	it("mediates every asset through the approved host, never forwarding browser headers or writes", async () => {
		const send = vi.spyOn(web, "requestPublicWeb").mockImplementation(async (url) => {
			if (url.pathname === "/init.js")
				return { status: 200, contentType: "text/javascript", body: "document.title = 'Script loaded';" };
			if (url.pathname === "/note") {
				await new Promise((resolve) => setTimeout(resolve, 75));
				return { status: 200, contentType: "text/plain", body: "loaded" };
			}
			return {
				status: 200,
				contentType: "text/html",
				body: `
				<script src="/init.js"></script>
				<script src="https://other.example.com/no.js"></script>
				<script>
					document.cookie='state=local';
					const good = fetch('/note',{headers:{'X-Private':'local'}}).then(r=>r.text());
					const write = fetch('/write',{method:'POST',body:'blocked'}).catch(()=>'blocked');
					Promise.all([good,write]).then(([g,w])=>document.title+=' '+g+' '+w);
				</script>
				<button>Read</button>`,
			};
		});
		const { ctx, run, audit } = project("strict", ["*"]);
		ctx.browser = new BrowserSession();
		ctx.onPermission = async (request) => request.hosts?.[0] === "docs.example.com";
		const result = await run(open);
		expect(result.isError).toBeUndefined();
		expect(JSON.stringify(result.content)).toContain("Script loaded");
		expect(JSON.stringify(await run({ action: "snapshot" }))).toContain("Script loaded loaded blocked");
		expect(send.mock.calls.map(([url]) => url.pathname).sort()).toEqual(["/init.js", "/intro", "/note"]);
		for (const [url, headers, signal] of send.mock.calls) {
			expect(url.hostname).toBe("docs.example.com");
			expect(headers).toEqual({ accept: "*/*" });
			expect(signal?.aborted).toBe(true);
		}
		expect(audit.byTool("browser").map((r) => r.executed)).toEqual([true, true]);
		const narrower = createBrowserTool(ctx, []);
		expect((await narrower.execute("call", { action: "snapshot" })).isError).toBe(true);
	}, 20_000);

	it("cancels an active transport, releases the browser and permits a fresh preview", async () => {
		const started = Promise.withResolvers<void>();
		const cancelled = vi.fn();
		vi.spyOn(web, "requestPublicWeb").mockImplementation(
			(_url, _headers, signal) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => {
							cancelled();
							reject(new Error("cancelled"));
						},
						{ once: true },
					);
					started.resolve();
				}),
		);
		const { run } = project();
		const control = new AbortController();
		const result = run(open, control.signal);
		await started.promise;
		control.abort();
		expect(await result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/cancelled/) }] });
		expect(cancelled).toHaveBeenCalledOnce();
		expect((await run({ action: "snapshot" })).isError).toBe(true);
		expect(JSON.stringify(await run(preview))).toContain("Ready");
	}, 20_000);

	it("refuses redirects and never returns an earlier snapshot as the new page", async () => {
		const send = vi.spyOn(web, "requestPublicWeb").mockResolvedValue({
			status: 302,
			contentType: "text/html",
			body: "",
			location: "https://mirror.example.com",
		});
		const { run } = project();
		await run(preview);
		const result = await run(open);
		expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/redirect refused/i) }] });
		expect(send).toHaveBeenCalledOnce();
		expect((await run({ action: "snapshot" })).isError).toBe(true);
	}, 20_000);

	it("clips long snapshots, retains a sanitized artifact and refuses private fields", async () => {
		const { run, ctx } = project();
		const result = await run({
			action: "preview",
			html: `<input type="password"><p>password=examplevalue ${"x".repeat(18_000)} END</p>`,
		});
		const id = (result.details as { artifactId: string }).artifactId;
		const artifact = ctx.artifacts.getById(id);
		expect(artifact).toContain("END");
		expect(artifact).not.toContain("examplevalue");
		expect(JSON.stringify(result.content).length).toBeLessThan(13000);
		expect((await run({ action: "fill", selector: "input", value: "demo" })).isError).toBe(true);
	}, 20_000);
});
