# @bedrock/sdk

Use Bedrock from an ESM Node application. `createBedrock` runs a coding mission and
returns its proof. `createVerifier` checks the output of your own agent loop.

From the repository root, install dependencies and run the offline example.

```sh
npm ci --ignore-scripts
npm run demo -w @bedrock/sdk
npm run build -w @bedrock/sdk
```

In your application, run `npm install --ignore-scripts /absolute/path/to/bedrock/packages/sdk`.
Keep the built checkout in place. This is a local npm link.

```js
import { createVerifier } from "@bedrock/sdk";

const verifier = createVerifier({ workspace: process.cwd(), gate: ["test -s answer.txt"] });
// Let your agent edit the project here.
const { finalState, result } = await verifier.verify();
console.log(finalState, result.treeHash);
```

Worker shell commands run locally with network access by default. Set
`permissions: "standard"` in `createBedrock` to request sandboxing. Run only trusted
checks and extensions. Read the [SDK guide](../../docs/sdk.md)
for model selection, cancellation, resuming a run, and JavaScript extensions.
The [offline example](examples/offline.mjs) compares two attempts against the same holdout.
