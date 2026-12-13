# Bedrock SDK

Use `createVerifier` to add a verification step to an existing harness. Use
`createBedrock` when Bedrock should run the worker, manage Git worktrees, retry,
collect evidence and apply the winning patch. Both APIs run in your Node process.

## Try two attempts offline

Use Node.js 22.19 or newer, npm, Git and a POSIX shell with `grep`. In the Bedrock checkout, run

```sh
npm ci --ignore-scripts
npm run demo -w @bedrock/sdk
```

The [example](../packages/sdk/examples/offline.mjs) creates a temporary Git repository.
The scripted worker writes a value and reports success twice. A visible check requires the
file to exist. An [extension](../packages/sdk/examples/exact-answer.mjs) independently checks
its contents. The example checks the primary workspace after each run and removes its temporary
files at the end.

```text
Worker wrote 41 and claimed success. Visible check passed, holdout failed. Verdict partial.
Worker wrote 42 and claimed success. Visible check passed, holdout passed. Verdict passed.
Independent check passed on the project. Only 42 was applied.
```

## Link another project

Build the SDK and its dependencies from the Bedrock checkout. Then link the package from
the application where you want to use it.

```sh
npm run build -w @bedrock/sdk
sdk="$PWD/packages/sdk"
cd /absolute/path/to/your-app
npm install --ignore-scripts "$sdk"
```

Keep the checkout and its dependencies on disk. npm links the package directory locally.
Run the build again after updating Bedrock. The package uses ESM and ships TypeScript
declarations in `dist/`. For TypeScript, use `module: "NodeNext"` and `skipLibCheck: true`
as in this repository. One model provider's declarations refer to an optional peer dependency
that the SDK does not install. JavaScript callers can use a `.mjs` file directly.

To test the complete installation path offline, run `npm run test:consumer -w @bedrock/sdk`
from the checkout. It builds the SDK, links it in a temporary npm project, runs the
example with compiled JavaScript and typechecks a TypeScript caller.

## Verify an existing agent loop

Create the verifier before the agent changes any files. The verifier captures the repository's
detected commands, your extra checks and the baseline commit. Every call runs those checks
against the current workspace. The returned gate is a copy for inspection.

```js
import { createVerifier } from "@bedrock/sdk";

export async function evaluate(workspace, runAgent) {
  const verifier = createVerifier({
    workspace,
    gate: ["test -f answer.txt"],
    holdout: ["grep -qx 42 answer.txt"],
  });

  await runAgent(workspace, "Write 6 × 7 to answer.txt");
  const { finalState, result } = await verifier.verify();
  return {
    accepted: finalState === "passed",
    finalState,
    tree: result.treeHash,
    checks: [...result.visible, ...result.holdout],
  };
}
```

Only `passed` should authorize delivery. A missing check suite returns `unverified`.
A failed check, changed verification inputs or an interrupted run can never authorize a pass.
Call `verify(signal)` to support cancellation. Your harness owns isolation, retries, rollback
and any persistence of the returned result. Keep holdout commands and results away from the
agent. A passing gate covers only the behavior its checks actually exercise.

## Run a coding mission

Use a trusted Git checkout with an initial commit. By default, worker shell commands run
as your OS account, with network access and no sandbox or approval prompt. Git worktrees
separate candidate edits but do not restrict access to the host.

For protection, set `permissions: "standard"` in `createBedrock`. The SDK requests
a sandbox with shell networking disabled. On macOS this uses Seatbelt when available.
On other hosts only the [tool policy](security.md) applies, without OS-level filesystem
or network restrictions. Operations requiring approval are declined
unless your task supplies an `onPermission` callback that approves them. Use
`permissions: "strict"` to deny worker shell commands. The SDK takes its settings
from the caller and built-in defaults, independently of CLI preferences.

Replace the model reference with one available on your server or through a configured
Bedrock account. The
[configuration guide](configuration.md) covers local servers and login.

```js
import { createBedrock } from "@bedrock/sdk";

const client = createBedrock({
  workspace: process.cwd(),
  model: "ollama/qwen2.5-coder:7b",
  extensions: ["/absolute/path/to/exact-answer.mjs"],
});
const task = {
  goal: "Write 6 × 7 to answer.txt",
  gate: ["test -f answer.txt"],
  maxAttempts: 2,
  onEvent(event) {
    if (event.type === "mission_phase") console.log(event.phase);
  },
};
const handle = client.start(task);
handle.steer("Use one line of plain text.");
const stop = () => handle.cancel();
process.once("SIGINT", stop);
try {
  const result = await handle.result;
  console.log(result.finalState, result.proof.summary, result.proofPath);
  if (result.finalState !== "passed") process.exitCode = 1;
} finally {
  process.off("SIGINT", stop);
}
```

- `await client.run(task)` returns the same result when you need no handle.
  Pass `signal` in the task to cancel from an `AbortController`. Cancellation is cooperative.
  Setup errors such as unavailable models reject the promise.
- `await client.resume({ ...task, maxAttempts: 4 })` continues a saved round. Attempts
  include the workers already used. A missing checkpoint, different goal or exhausted
  attempt limit rejects the request. The core checks the tree, gate, worker context
  and archived commits. If those changed, it emits a warning and starts fresh.
- Keep one active mission per checkout. The client rejects overlapping calls on the same
  instance. State, event logs and proof files live in `.bedrock/`. Exclude that directory
  from version control. Keep `BEDROCK_HOME` and an optional `worktreeRoot` outside the checkout.
- Set `budget`, `maxParallel` and `turnCap` per mission. A custom `policy` can choose the
  next search action. It cannot change the checks or grant a pass.
- Enable `cheeringGoal: true` to request advisor feedback on each attempt. This can
  use additional model calls. Feedback has no vote in the verdict.

## Review open tasks

On a committed Git checkout without project checks, `result.proof.review` can contain a
worker summary, changed files and observed commands. Check `result.finalState` before
publishing. An open task remains `unverified`, even if a worker command succeeded.
Set `strictGate: true` to require independent checks. Set `draftGate: true` to request
model-generated checks before starting when none are detected.

## Watch execution

Subscribe to `worker_activity` for model phases, `tool_progress` for live shell output
and `tool_call` for the running and final cards. Match calls by worker and call ID.
The mission log omits intermediate shell output. The final card contains a
bounded preview, duration and any reported diff counts or exit code.

In Quick and open missions, `check_feedback` carries the command, attempt number and
status in `event.feedback`. A failed check emits `failed`, an edit after failure emits
`recheck`, and a subsequent successful run emits `recovered`. A successful check with
no pending failure emits `passed`. Only completed checks carry an exit code. In an
open task, `proof.review.commands` records the last exit code for each observed command
and includes `attempts` for repeated runs. Use the independent verdict for publication.

## Choose Git delivery

Without a `delivery` option, Bedrock applies a verified patch locally for review.
To create a local commit after verification, pass the option on an individual run.

```js
const result = await client.run({ ...task, delivery: "commit" });
console.log(result.finalState, result.proof.delivery);
```

Only request `delivery: "pr"` when you intend to commit, push the branch and open a
GitHub pull request. `delivery: "auto-merge"` additionally requests GitHub auto-merge.
Both options require an authenticated GitHub CLI. Check the [Git delivery guide](git.md)
for branch selection, existing changes and partial failures. An earlier step may have
succeeded even if delivery ends in `unverified`.

## Supply a worker or extension

Set exactly one of `model` and `createAi`. A model reference requests only its named
provider. `createAi(signal)` returns a fresh `Ai` or promise per mission.
Use `providerModel(ref)` to wrap the built-in provider setup in a factory, or
`scripted(steps)` to replay responses offline. The tools and gate commands still execute.

```js
import { createBedrock, scripted } from "@bedrock/sdk";

const client = createBedrock({
  workspace: process.cwd(),
  createAi: scripted([
    { tools: [{ name: "write", args: { path: "answer.txt", content: "42\n" } }] },
    { tools: [{ name: "finish", args: { summary: "Wrote answer", checks: [], unverified: [] } }] },
  ]),
});
```

Pass extension objects directly or specify a trusted `.mjs` or `.js` file with a default
export. Relative paths resolve against the workspace. There is no directory scan.

```js
// exact-answer.mjs
export default {
  name: "math",
  context: "Use one line of plain text.",
  checks: [{ name: "exact", command: "grep -qx 42 answer.txt", visibility: "holdout" }],
  onEvent(event) {
    if (event.type === "mission_finish") console.log(event.finalState);
  },
};
```

Event observers receive copies. A failing observer stops receiving events. Extensions
run with the host process's privileges. Keep private checks outside the agent's checkout.
Gate commands, including commands detected from project files, run on the host.
Worker permissions govern worker tools only. Review the
project, commands and extension code before running either API.
