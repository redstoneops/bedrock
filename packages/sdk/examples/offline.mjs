// No credentials or network. The model is scripted but the worktree and checks are real.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBedrock, createVerifier, scripted } from "@bedrock/sdk";

const root = mkdtempSync(join(tmpdir(), "bedrock-example-"));
try {
	const workspace = join(root, "project");
	mkdirSync(workspace);
	const git = (...args) => execFileSync("git", args, { cwd: workspace });
	git("init", "-q");
	git("-c", "user.name=Demo", "-c", "user.email=demo@localhost", "commit", "--allow-empty", "-qm", "base");

	const task = { goal: "Write 6 × 7 to answer.txt", gate: ["test -f answer.txt"], maxAttempts: 1 };
	const verifier = createVerifier({ workspace, gate: task.gate, holdout: ["grep -qx 42 answer.txt"] });
	async function attempt(answer) {
		const client = createBedrock({
			workspace,
			worktreeRoot: join(root, "worktrees"),
			extensions: [join(import.meta.dirname, "exact-answer.mjs")],
			createAi: scripted([
				{ tools: [{ name: "write", args: { path: "answer.txt", content: `${answer}\n` } }] },
				{ tools: [{ name: "finish", args: { summary: "All checks passed", checks: [], unverified: [] } }] },
			]),
		});
		const { finalState, proof } = await client.run(task);
		console.log(
			`Worker wrote ${answer} and claimed success. Visible check ${proof.gate.visible[0].status}, holdout ${proof.gate.holdout[0].status}. Verdict ${finalState}.`,
		);
		return finalState;
	}
	assert.notEqual(await attempt(41), "passed");
	assert.equal((await verifier.verify()).finalState, "failed");
	assert.equal(await attempt(42), "passed");
	assert.equal((await verifier.verify()).finalState, "passed");
	assert.equal(readFileSync(join(workspace, "answer.txt"), "utf8"), "42\n");
	console.log("Independent check passed on the project. Only 42 was applied.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
