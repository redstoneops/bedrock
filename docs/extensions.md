# JavaScript extensions

## Create tools during a conversation

Try this in `bedrock quick` or a mission.

> Create a session tool named sum_cents that sums integer prices. Check that
> [30, 12] gives 42, then use it for [2290, 1250, 460]. Save a session
> skill named check-cents explaining the workflow.

The agent can call `create_extension` with this JSON.

```json
{
  "name": "sum_cents",
  "description": "Sum integer prices from input.items.",
  "scope": "session",
  "instructions": "Keep amounts in cents until the final display.",
  "code": "return input.items.reduce((sum, price) => sum + price, 0)",
  "test": { "input": { "items": [30, 12] }, "expected": 42 }
}
```

On the next model request the tool is available by name. A call to `sum_cents`
with `{"input":{"items":[2290,1250,460]}}` returns `4000`. Creation and first
use need separate model turns. One user prompt can drive both. A failed
example leaves the previous version intact. Passing one example only checks
that input. The mission's verification rules stay in effect.

Use `/extensions` for the catalog and `/extensions sum_cents` to inspect the
source. Add `overwrite: true` to replace a definition in the same scope.
A definition can supply `code`, `instructions`, or both. Choose short notes.
The combined guidance budget is 16,000 characters. Tool names use lowercase
snake_case and cannot replace built-ins. A session and a project each hold
up to 32 extensions.

| Scope | Lifetime |
| --- | --- |
| `session` (default) | Shared by workers and subagents in this session. Saved with the chat. A full fork receives a copy. A partial fork starts without the registry. |
| `project` | Saved under `.bedrock/extensions/<name>.json` in the project root as local runtime data, even during a worktree mission. Available to other sessions in the project. |

Before each request, Bedrock checks the manifests and refreshes the available
tools. To edit a file by hand, use the fields `name`, `description`, `code` and
`instructions`. Deleting its file removes a project tool on the next request.
Malformed files and collisions appear as warnings in `/extensions`. Automatic
discovery skips reads that require manual permission. Activation never runs a
host module. A running call keeps its original definition.

A tool body runs synchronously in a fresh [QuickJS WebAssembly runtime](https://github.com/justjake/quickjs-emscripten)
in a worker. The only argument is the JSON object `input`. Return a JSON value.
No host APIs, module loader, file handles or network callbacks are supplied.
Bedrock checks compute permissions, sets a 16 MiB guest heap and targets a
one-second execution deadline with a five-second worker timeout. Input is
limited to 128 KiB and output to 256 KiB. Large results have an artifact
handle. See [ADR 0027](adr/0027-live-tools.md) and [skills](skills.md).

## Trusted host modules

A trusted extension can provide project guidance, add required commands and observe progress.
Save this example outside the target repository as `../quality.mjs`. Run it from a Node project
that defines a `test` script and uses Git.

```js
export default {
  name: "quality",
  context: "Write a regression test that fails before the fix.",
  checks: [
    { name: "tests", command: "npm test" },
    { name: "whitespace", command: "git diff --check HEAD^ HEAD", visibility: "holdout" }
  ],
  onEvent(event) {
    if (event.type === "mission_finish") console.error(event.finalState)
  }
}
```

```sh
bedrock run --extension ../quality.mjs --goal "Fix the empty input case"
```

Repeat `--extension` to load multiple files. The [SDK](sdk.md) accepts extension objects directly.
The loader resolves explicit `.mjs` or `.js` paths against the workspace. Use a unique lowercase
name for each extension and each check within it. Context is limited to 12,000 characters per
extension. Checks require exit code zero. A holdout stays out of the worker prompt. Keep confidential
evaluation material on an independent runner.

Extensions run as your user in Node, even with the worker sandbox enabled. Review the entire module
and its imports first. Hooks receive copies of events that can include private code and output.
A thrown hook error disables that observer. Event hooks cannot edit the live result through their
argument. Keep hooks synchronous when you need the output before the process exits.
