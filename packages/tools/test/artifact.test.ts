import { ArtifactStore } from "@bedrock/context";
import { Sandbox } from "@bedrock/sandbox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { createArtifactTool } from "../src/index.ts";

function context() {
	const workspace = process.cwd();
	return {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
		artifacts: new ArtifactStore({ kind: "memory" }),
	};
}

async function call(tool: { execute: unknown }, params: object): Promise<AgentToolResult<unknown>> {
	return (tool.execute as (id: string, params: object) => Promise<AgentToolResult<unknown>>)("c", params);
}

const text = (result: AgentToolResult<unknown>) => (result.content[0]?.type === "text" ? result.content[0].text : "");

describe("artifact result paging", () => {
	it("starts filtered pages at the requested source line and resumes at the next match", async () => {
		const ctx = context();
		const { id } = ctx.artifacts.put("ok\nA 1\nok\nA 2\nok\nA 3");
		const tool = createArtifactTool(ctx);
		const page = await call(tool, { id, pattern: "^A", offset: 2, limit: 1 });
		expect(text(page)).toContain("4:A 2");
		expect(text(page)).not.toContain("A 1");
		expect(text(page)).toContain("offset=5");
		expect(page.details).toMatchObject({ matched: 2, next: { offset: 5 } });
		expect(text(await call(tool, { id, pattern: "^A", offset: 5 }))).toBe("6:A 3");
		expect((await call(tool, { id, pattern: "(" })).isError).toBe(true);
	});

	it("reconstructs a large single-line artifact across UTF-8 safe pages", async () => {
		const ctx = context();
		const value = "𝄞hey例".repeat(12_000);
		const { id } = ctx.artifacts.put(value);
		const tool = createArtifactTool(ctx);
		let piece = "";
		let next: { offset: number; column?: number } | undefined = { offset: 0 };
		for (let i = 0; i < 10 && next; i++) {
			const page = await call(tool, { id, ...next });
			expect(Buffer.byteLength(text(page))).toBeLessThanOrEqual(32_000);
			expect(text(page)).not.toContain("�");
			piece += text(page).split("\n")[0].slice(2);
			next = (page.details as { next?: { offset: number; column?: number } }).next;
			if (next) expect(text(page)).toContain(`offset=0 column=${next.column}`);
		}
		expect(next).toBeUndefined();
		expect(piece === value).toBe(true);
		expect((await call(tool, { id, column: 1 })).isError).toBe(true);
	});
});
