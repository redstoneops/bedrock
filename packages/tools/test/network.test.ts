import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { createBashTool, looksLikeNetworkDenial, type ToolContext } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(requestNetwork?: ToolContext["requestNetwork"]): ToolContext {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-net-"));
	dirs.push(workspace);
	return {
		workspace,
		sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
		artifacts: new ArtifactStore({ kind: "memory" }),
		requestNetwork,
	};
}

const denial = `echo "fatal: unable to access 'https://github.com/x/y.git/': Could not resolve host: github.com" >&2; exit 128`;

describe("network denials", () => {
	it("recognises DNS and connect failures but not ordinary errors", () => {
		expect(looksLikeNetworkDenial({ exitCode: 128, stdout: "", stderr: "Could not resolve host: github.com" })).toBe(
			true,
		);
		expect(
			looksLikeNetworkDenial({ exitCode: 1, stdout: "", stderr: "getaddrinfo ENOTFOUND registry.npmjs.org" }),
		).toBe(true);
		expect(looksLikeNetworkDenial({ exitCode: 1, stdout: "", stderr: "TypeError: x is undefined" })).toBe(false);
		expect(looksLikeNetworkDenial({ exitCode: 0, stdout: "Could not resolve host", stderr: "" })).toBe(false);
	});

	it("tells the model the sandbox blocked the network when nobody can approve", async () => {
		const ctx = context();
		const result = await createBashTool(ctx).execute("1", { command: denial });
		expect(JSON.stringify(result.content)).toContain("network access is disabled in this sandbox");
		expect(ctx.sandbox.policy.network).toBe("none");
	});

	it("asks the human, widens the sandbox on yes and re-runs the command", async () => {
		const asked: string[] = [];
		const ctx = context(async (command) => {
			asked.push(command);
			return true;
		});
		const result = await createBashTool(ctx).execute("1", { command: denial });
		expect(asked).toEqual([denial]);
		expect(ctx.sandbox.policy.network).toBe("all");
		expect(JSON.stringify(result.content)).toContain("network access was granted");
		expect(JSON.stringify(ctx.sandbox.audit)).toContain("network=all");
	});
});
