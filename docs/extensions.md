# JavaScript extensions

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
