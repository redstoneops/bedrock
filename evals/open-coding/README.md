# Field exercises for the plain CLI

These small tasks measure an ordinary user workflow in Portuguese. Each starts
with one broken file in a fresh folder without Git. Only the source enters the
folder. The prompt asks the worker to write tests, run them and explain the
result. The judges live outside the working directory and run after the CLI exits.
The tasks are public development probes. Reserve unrelated tasks for promotion.

## Reproduce a session

Build the CLI once in the repository root. The last two commands use a configured
provider, run model-generated code locally and may incur charges. Use a disposable
environment with no personal files. The scripts do not add an isolation boundary.

```sh
npm ci
npm run build
node evals/open-coding/replay.mjs events --run ./packages/cli/bin/bedrock.js --model deepseek/deepseek-flash
node evals/open-coding/replay.mjs queue --run ./packages/cli/bin/bedrock.js --model deepseek/deepseek-flash
```

Each run requests one attempt, 20 turns and a USD 0.30 budget. It has a ten-minute
process timeout. The result includes the requested model, task digest, CLI exit,
elapsed time, external checks, test result and workspace. Keep the parent folder
private. It also holds the session logs. Record the Git revision, Node version,
actual provider and machine load when comparing times.

## Exercise the judges without a provider

```sh
folder=$(node evals/open-coding/replay.mjs queue --prepare)
node evals/open-coding/replay.mjs queue --judge "$folder"
```

Expect exit 1 on the untouched source. After doing the task manually, rerun the
second command. Use Node 24 or newer. A check must exit successfully and print
its completion marker. The worker test run needs at least one pass. Its tests
can still omit requirements. The judges do not assess the final prose.

| Case | Independent coverage |
| --- | --- |
| events | UTC day boundaries, invalid dates, integer validation, redelivery, frozen input and code-unit sorting |
| queue | Per-key work, repeated positions, prompt refill, order, limit errors, synchronous and asynchronous failure, simultaneous settlement |
| queue-first | Same checks with the first, less specific prompt. Report separately. |

The first queue prompt left output multiplicity open to interpretation. The second
spells out repeated positions and the priority of a simultaneous error. Both use
the original external expectations. Do not combine the two conditions to make a
success claim. A passing sample does not establish general correctness.
