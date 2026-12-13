// Vitest loads source aliases. Exercise the compiled exports in a separate npm application too.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const sdk = resolve(import.meta.dirname, "..");
const tsc = join(sdk, "..", "..", "node_modules", "typescript", "bin", "tsc");
const cwd = mkdtempSync(join(tmpdir(), "bedrock-sdk-consumer-"));
function run(...args) {
	execFileSync(process.execPath, args, { cwd, stdio: "inherit" });
}
try {
	writeFileSync(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
	run(process.env.npm_execpath, "install", "--offline", "--ignore-scripts", "--no-fund", "--no-audit", sdk);
	cpSync(join(sdk, "examples"), join(cwd, "examples"), { recursive: true });
	run("examples/offline.mjs");
	writeFileSync(
		join(cwd, "client.ts"),
		`
import { createBedrock, createVerifier, type FinalState, type RunOptions } from "@bedrock/sdk";

export async function run(workspace: string, model: string, task: RunOptions): Promise<FinalState> {
	const verifier = createVerifier({ workspace, gate: task.gate });
	const client = createBedrock({ workspace, model });
	const result = await client.run({ ...task, cheeringGoal: true });
	return result.finalState === "passed" ? (await verifier.verify()).finalState : result.finalState;
}
`,
	);
	run(tsc, "--strict", "--target", "ES2024", "--module", "NodeNext", "--noEmit", "--skipLibCheck", "client.ts");
	console.log("TypeScript and JavaScript consumers passed.");
} finally {
	rmSync(cwd, { recursive: true, force: true });
}
