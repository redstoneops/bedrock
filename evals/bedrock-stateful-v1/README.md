# Bedrock Stateful v1

Six small services exercise failures that emerge across calls, restarts or
transaction boundaries. Each task has a public contract, one visible example
and an independent evaluator. Code runs locally with Node built-ins. Use a
standard Node 22.19+ build with `node:sqlite`, Git, Bash and grep.

| Area | Search task | Reserved task |
| --- | --- | --- |
| Async APIs | `cursor-feed` follows overlapping remote pages | `refresh-cache` coordinates concurrent requests |
| SQLite | `stock-receipts` imports a batch inside a caller's transaction | `contact-migration` upgrades a persistent schema |
| Files | `checkpoint-log` recovers a partially written journal | `durable-leases` resumes leased work after process restart |

## Run one comparison

From the repository root, set `MODEL` to a configured provider/model pair. The
following command makes model calls. Keep the model, suite, runtime and budgets
fixed between revisions. For a configuration experiment, change a single setting.

```sh
bedrock lab run evals/bedrock-stateful-v1/suite.json --model "$MODEL" \
  --tags search --attempts 1 --parallel 1 --max-attempts 1 --turns 20 \
  --no-web --no-advisor --no-red-team
```

Use `--tags feed`, `--tags stock` or `--tags journal` to reproduce an individual
search case. Record each run ID. Use `bedrock lab compare <before> <after>` to
inspect first-attempt gains, regressions and resource use.

Select a single finalist on search results. Freeze both revisions and commands
before running each once with `--tags promotion` in place of `--tags search`.
Keep the four records together and [replay the decision](../../docs/lab.md#offline-research-replay).
Running without a tag selects both splits. Once reserved outcomes influence a
change, use fresh cases for confirmation.

## Audit the evaluation offline

```sh
(cd evals/bedrock-stateful-v1 && shasum -a 256 -c SHA256SUMS)
node --conditions=bedrock-source packages/lab/test/stateful.ts
```

The [driver](../../packages/lab/test/stateful.ts) uses fresh copies of each
fixture and no provider. The reference and mutations live outside the worker's
checkout. The driver adds `holdout.js` only after the public check. The hidden
command awaits all assertions and checks for a completion line. Its controls
include a promise that never settles and a premature successful process exit.
Bash pipeline failures count. The five-second guard limits a stalled async
evaluator. The driver also treats subprocess timeouts as audit failures.

| Control | Count | Visible pass | Independent pass |
| --- | ---: | ---: | ---: |
| Broken starting implementation | 6 | 0 | 0 |
| Reference implementation | 6 | 6 | 6 |
| One deliberately wrong behavior | 64 | 64 | 0 |

On one shared Apple Silicon host these controls took 5.04 seconds with Node
22.19.0 and 6.75 seconds with Node 26.15.0. The driver prints the launcher's
runtime, the login shell's Node version and median command durations by task.
The numbers include process startup and do not measure agent speed or quality.

## Limits

The task definitions and fixture bytes are pinned in `SHA256SUMS`. Keep v1
unchanged for historical comparisons. Publish fixes as a separate revision.
The digests help detect drift. They provide no authentication. The tasks are
public and run on a shared host. Isolation from the normal worker checkout
cannot enforce secrecy against a hostile process. Three reserved examples do
not support broad comparisons between agents.

The design draws on [Terminal-Bench's task validation](https://arxiv.org/abs/2601.11868),
[SWE-Bench+ on weak checks and solution leakage](https://arxiv.org/abs/2410.06992)
and [continuous benchmark maintenance](https://arxiv.org/abs/2611.08417).
The task code and controls are original.
