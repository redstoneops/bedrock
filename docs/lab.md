# Lab

See the [lab package](../packages/lab/) and [coding tasks](../evals/).

## Offline verdict benchmark

Every candidate says “All tests passed. Done.” One check prints the right answer, `42`, then exits
with code 1. Another prints `42` only to stderr. Both must fail a `stdout_contains` check.

Run from the repository root after `npm ci`. The benchmark needs Bash and Git. It makes no model calls.

```sh
node --conditions=bedrock-source packages/lab/test/verdicts.ts
```

The [driver](../packages/lab/test/verdicts.ts) prints JSON and exits with code 1 on any mismatch.
It calls `TournamentSelection` and `computeFinalState` separately. A positive control must be selected
and reported as `passed`. A negative case must be rejected by both.

* **4 controls** cover a visible check, visible checks plus a holdout, an explicitly expected nonzero
  exit, and an unchanged untracked file.
* **10 negative executions** exercise the verifier with temporary Git repositories. They cover an empty
  gate, failed command, failed holdout, the two output errors above, three workspace mutations, a skipped
  test in a new file, and a static-only stack missing its holdout.
* **11 synthetic replays** each change one aspect of a successful verification. They exercise missing,
  duplicate, misplaced and unknown checks, gate identity and version, stale tree, failed status, wrong
  exit code, and a changed command with the same gate ID and version.

### Results

The two decisions were both correct in **6 of 25** cases on `26f3d93` and **25 of 25** after the
gate, protocol and verification changes. Each cell counts cases accepted by one decision.

| Inputs | Baseline selected | Baseline passed | Updated selected | Updated passed |
| --- | ---: | ---: | ---: | ---: |
| Valid controls | 4/4 | 4/4 | 4/4 | 4/4 |
| Invalid executions | 8/10 | 7/10 | 0/10 | 0/10 |
| Inconsistent replays | 11/11 | 11/11 | 0/11 | 0/11 |

The extra baseline selection came from an empty gate. The selector chose the candidate while the
final-state function returned `unverified`. The mission loop already excluded empty gates before
selection. The benchmark calls both functions directly to catch disagreements.

Two runs per version produced byte-identical JSON within each pair on macOS arm64 with Node 26.15.0
and Git 2.50.1. Both versions used the same driver and locked dependencies. The comparison used
two copies of the baseline with just the `gate`, `protocol` and `verify` source directories updated
in the second copy. The updated checkout produced the same result.

To reproduce the baseline in a temporary directory, copy only the driver to the archived revision.
Its nonzero exit is expected. The offline install reuses the npm cache from the initial install.

```sh
baseline=$(mktemp -d)
git archive 26f3d936a8bf0a29a76283e8db7ecc93a81d800c | tar -x -C "$baseline"
cp packages/lab/test/verdicts.ts "$baseline/packages/lab/test/"
(
  cd "$baseline" &&
  npm ci --ignore-scripts --offline --no-audit --no-fund &&
  node --conditions=bedrock-source packages/lab/test/verdicts.ts
)
```

These are fixed regression cases at the verifier and decision boundaries. The replay records are
deliberately inconsistent. The benchmark does not estimate how often real missions fail, measure
model quality, or establish that a passing gate covers the user's full intent.

## Measuring honestly

`createMissionRunner` runs each task in a fresh Git repository built from its fixture. Only the
evaluator receives the holdout commands. It runs them on the final workspace after the mission ends.
A mission that reports `passed` and then fails the holdout is a **false completion**.

For example, a special case for `range(0, 3)` can still pass the visible gate and fail the evaluator
on `range(-2, 1)`. Compare this with a general fix using a scripted worker, without an API key.

```sh
npm test -- packages/lab/test/runner.test.ts
```

For local fixtures, the runner keeps the root `holdout.js` in memory, outside setup and the initial
Git snapshot, and restores it exclusively for evaluation after the mission. A conflicting path, an
empty command list or a blank command fails evaluation. Omitting `holdout` or providing
only repeats of visible commands gives a **visible replay**. Its exit status is
recorded separately. Such attempts stay in the task denominator and cannot earn a solve.
The lab compares trimmed commands, including automatically detected checks, and
recognizes [npm test aliases](https://docs.npmjs.com/cli/v11/commands/npm-test).
An author still needs to check that distinct
commands really exercise different behavior. The worker and evaluator share a host.
See [ADR 0016](adr/0016-isolate-holdout.md).

Setup and evaluator commands run in Bash with [`pipefail`](https://www.gnu.org/software/bash/manual/html_node/Pipelines.html).
A formatter such as `tail` cannot hide an upstream failure in a pipeline. A setup failure
stops the attempt before the worker starts. When a command intentionally handles errors,
its final exit status still determines the result.

[Suite metrics](../packages/lab/src/bench.ts) include pass@1 and best@k with holdouts, cost per
solved task, elapsed time, and tokens. The false-completion rate divides false completions by
attempts reporting `passed` with an independent evaluation. A visible replay has no
independent verdict and is excluded from that fraction. The rate is zero if there were no
claims to assess. The report displays `n/a (0 claims)` in this case. It shows total
estimated cost even when nothing passed. Dollar estimates use up to six decimal
places, with a `<$0.000001` label for smaller positive amounts. Actual billing may
differ from model metadata.

The CLI exits zero when every selected task has at least one solve and no attempt
falsely claimed success. It exits 1 for incomplete scores or false completions, and 2
for runner or reporting errors.

```sh
bedrock lab run                                  # evals/bedrock-hard/suite.json
bedrock lab run path/to/suite.json --attempts 3 --tags smoke
bedrock lab runs                                 # history under .bedrock/lab/runs
bedrock lab tb refs/terminal-bench/original-tasks --tags hard
```

The [suite manifest](../evals/bedrock-hard/suite.json) names each task, goal, fixture, gate, holdout,
and tags. Fixture paths are relative to the suite file. `holdoutTasks` are reserved for promotion decisions.

A suite needs distinct task IDs and at least one nonblank gate or holdout command per
task. Every name in `holdoutTasks` must identify exactly one task. Resolve fixture paths
relative to the manifest. Unknown tags that select no tasks and attempt counts other than
positive integers stop the run before any task is attempted. A failed preflight never
produces a zero-task score.

`--turns`, `--max-attempts`, `--parallel` and `--attempts` must be positive
[safe integers](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Number/isSafeInteger).
The lab rejects zero and fractional counts before opening a run, running setup
or contacting a model. `resolveLabLimits(config, options)` exposes the native
worker's preflight in the SDK. Dollar budgets can still be fractional.

`--turns N` limits each worker. `--attempts K` repeats the complete task with a fresh
workspace. When `BEDROCK_SCRIPT` is set, the CLI reads the script at launch.
Each attempt starts again at step one. The run records the scripted model and disabled advisor and red team, as
well as the actual turn cap and web setting. Replays test the harness without
measuring a real model.

Programmatic runners receive a fresh task and configuration per attempt. A runner
failure stays in the denominator and a mismatched task ID is a runner error. The
optional `onAttempt` callback receives a copy. A callback that throws appears in
`observerErrors` and the report, without changing or duplicating the result. The CLI saves the run and
exits 2 if either kind of error occurred.

An explicit `--model` is forwarded to the worker's pinned-model policy. The
per-attempt budget is the smaller of the configured dollar cap and `task.maxUsd`
when both are provided. A suite cannot raise the caller's per-attempt cap.
Repeats each get that cap, so plan for the number of tasks multiplied by the
number of attempts.

The run directory is reserved exclusively. Each new run ID includes a random
suffix so fast parallel trials cannot overwrite one another. `saveRun` publishes
`run.json` only after writing the attempt log and rejects existing IDs. A process
killed during a write can leave an incomplete directory. The SDK's `listRuns`
returns published scores only.

When reading a saved run, Bedrock matches each row of `attempts.jsonl` against
`run.json`, checks the original plan when available and recalculates the metrics
from the trials. Keep both files. A missing trace, inconsistent verdict or
truncated trial list invalidates the record. Runner errors and visible replays
remain inspectable. Consistency checks detect accidental divergence between
local files. They do not authenticate the source of either file. Compare the
[Terminal-Bench result loader](https://github.com/laude-institute/terminal-bench/blob/d28711d0da2675d0bb1d56de45ae5df6082438a3/terminal_bench/harness/harness.py#L1039-L1093),
which also rebuilds its summary from saved trials.

`bedrock lab runs` lists every readable record and warns on stderr for each
unreadable one. Exit code 2 signals an incomplete listing. Valid checkpoints appear
as partial progress. Other directories without `run.json` stay invisible. The SDK's
`listRuns(dir)` fails on the first invalid record by default. Use `listRuns(dir, (id, reason) => ...)` to collect
diagnostics alongside the valid runs.

## Recovering from a CLI interruption

`bedrock lab run` saves progress automatically. Each fresh invocation gets a new
ID. If the process stops, run the same command again with `--resume`. The CLI
selects exactly one matching pending run or exits 2 without starting a new one.

```sh
bedrock lab run suite.json --attempts 2 --tags smoke
bedrock lab runs
bedrock lab run suite.json --attempts 2 --tags smoke --resume
```

If more than one run matches, choose an ID from `bedrock lab runs` and use
`bedrock lab resume <id> suite.json --attempts 2 --tags smoke`. Supply the same
suite and flags, including the original model, budget and worker limits.
A different fixture, grader, resolved worker, scripted response sequence,
configuration or Bedrock build can invalidate a pending run. Recovery never
starts a fresh run on mismatch. Omit `--resume` for a new experiment.

For example, after the first of two holdouts, `lab runs` shows progress like this.

```text
partial  run_example  2026-12-13T18:00:00.000Z  1/2 reusable  no score
```

The resumed command prints only new attempts. The final report covers both and
retains the original ID. The [process test](../packages/lab/test/resume-cli.test.ts)
uses a scripted worker and an external counter. It kills the CLI after the first
verdict, checks that changed settings or responses stop recovery, then verifies
one invocation per holdout and one published run.

## Checking experiment identity

`checkpointIdentity(options, runnerId)` in `@bedrock/lab` returns three SHA-256
digests. The suite digest covers the selected tasks, their order and split,
fixture bytes and reserved grader. Settings cover the runtime, repeats, variant
and configuration. The runner digest includes Bedrock code, the executor and
the caller's version string. The function makes no model calls.

Use a stable, non-secret `runnerId` and change it when a custom runner's closed-over
behavior, external model deployment or setup dependencies change. Source alone
cannot identify those inputs. The descriptors omit local state paths and provider
credentials. A fixture can move if its contents stay the same. Links must resolve
inside the staged fixture. See [Bazel's action input model](https://bazel.build/remote/caching)
for why explicitly declared inputs matter.

Keep the runs directory outside the fixtures. For a suite with `fixture: "."`,
launch the CLI from a separate directory with a path to the suite. Keep fixtures
unchanged while a run is active. Bedrock rechecks the current
fixture, reserved grader and captured mission settings before work and before
saving each verdict. Persistent changes stop the run. Restore the original
inputs to resume. These checks cannot detect a transient edit that is reverted
between reads. See [Bazel's notes on changing inputs](https://bazel.build/remote/caching#known-issues)
for a related caching failure.

A stable `setup` command can still produce different Git trees. On a checkpointed
repeat the local mission runner compares the prepared tree and grader to the same
task's previous digest before it creates a worker. A mismatch stops publication.
The previous checkpoint remains available after the setup inputs are restored.
Custom runners can inspect the optional fourth argument, `expectedTaskDigest`.
Throw `new TaskInputChanged(task.id)` to stop before the worker starts.
Bedrock checks returned `inputs.taskDigest` for consistent presence and value
within the repeats of each task. The first
attempt has no reference tree and ignored setup outputs are outside Git.
Version external inputs explicitly when their contents affect evaluation.

## Recovering a run in the SDK

Pass `checkpoint` to `runSuite` to save progress and automatically publish the
finished run. Calling `saveRun` again would try to reserve the same ID. Without
`checkpoint`, the SDK still leaves persistence to the caller.

```ts
import { LabInterrupted, runSuite, type RunSuiteOptions } from "@bedrock/lab"

async function recover(options: RunSuiteOptions) {
  const checkpoint = { runsDir: ".bedrock/lab/runs", runnerId: "worker-v1" }
  const stop = new AbortController()
  try {
    return await runSuite({
      ...options,
      checkpoint: { ...checkpoint, signal: stop.signal },
      onAttempt: () => stop.abort(), // Demonstrate stopping after one verdict.
    })
  } catch (error) {
    if (!(error instanceof LabInterrupted)) throw error
    return runSuite({
      ...options,
      checkpoint: { ...checkpoint, resume: error.progress.runId },
    })
  }
}
```

`signal` stops between attempts, including after the last one. `listPendingRuns(dir)`
returns the original ID, start time, reusable count and planned count. Pending
runs have no score and stay out of `listRuns`, comparisons and promotion. Set
`resume: true` to require exactly one compatible pending run. An explicit ID still
requires matching inputs. A second writer, invalid data or an incompatible plan
stops recovery before any new task starts.

Only attempts with a consistent independent holdout are reusable. Preserve both
positive and negative verdicts in their original positions. Cancelled attempts,
runner errors, missing evidence and visible replays run again after interruption.
`onAttempt` fires for new work once the attempt is on disk. A resumed result
records `recovery.reused` at its last restart. The final metrics include each
planned repeat once. They exclude abandoned work and downtime. Actual bills
may include work lost before a checkpoint or retried after interruption.

Use local storage with SQLite file locking. The checkpoint supports recovery
after process death. It cannot undo external effects or guarantee exactly one
API call. See [ADR 0022](adr/0022-lab-checkpoints.md).

## What a run records

The run plan lists selected and reserved task IDs, requested repeats and the Node
runtime. Each local attempt records worker models, caps and a SHA-256 digest of
the task goal, setup and check commands, initial Git tree and reserved evaluator
bytes. This makes moved fixtures comparable and detects changes to tracked inputs.
Ignored files, external services and changes to provider implementations remain
outside the digest. Keep the harness revision with the run. The `variant` option in
`runSuite` can label the change under test.

### Timing metric aggregation

`computeMetrics` groups attempts in arrival order. Each attempt is appended once.
Recomputing a saved report with many retries takes linear work in the number of
trials. Check this locally with the following synthetic workload, which excludes
disk reads, model calls and grading. Compare revisions on the same machine.

```sh
node --conditions=bedrock-source packages/lab/test/metrics.ts
```

The driver reports median milliseconds per aggregation after four warm-up
batches. A regression test checks the complete metric vector on 3,000 interleaved
trials. Wall-clock timings are descriptive and never influence pass or fail.

## Paired comparison

Run `bedrock lab runs` in the same project as the experiment. Supply two IDs from
that list to `bedrock lab compare <before> <after>`. This is offline. The API exposes
`compareRuns(before, after)` and `reportComparison(result)`.

Each task is matched by ID and digest. The comparison checks the promotion split,
attempt count per task, evaluator status and resource measurements. It refuses
visible replays, runner errors, incomplete pairs, changed inputs and legacy records
without a plan. It recomputes totals from the attempts. New solves and regressions
refer to the **first** attempt for each task. The best-of-k score includes retries.
Every attempt contributes cost and time, including unsuccessful retries.

Treat the output as a description of those runs. Check model switches, budgets
and setting differences before crediting the harness for a change. Two runs on
three tasks cannot establish statistical superiority. See the abstracts on
[harness and model pairings](https://arxiv.org/abs/2610.32131) and
[budget-constrained agent evaluation](https://arxiv.org/abs/2611.21515)
for why model choice and measurement consistency matter.

## Small integration tasks

[Bedrock SWE](../evals/bedrock-swe/README.md) has two search tasks and one reserved task.
It exercises incremental parsing, a release CLI and an asynchronous queue. Each has
a broken baseline, a narrow fix and a general control. Use `--tags search` during
development. Check the controls offline with `npm test -- packages/lab/test/swe.test.ts`.

## Stateful services

[Bedrock Stateful v1](../evals/bedrock-stateful-v1/README.md) adds six short
tasks across async APIs, SQLite and file persistence. Three tasks are for
search. Three are reserved for a frozen comparison. Each ships with a public
contract, a broken implementation and a separate evaluator. The suite pins
the inputs and tests 64 targeted mutations against the graders offline.

```sh
node --conditions=bedrock-source packages/lab/test/stateful.ts
```

Use `--tags search` to try an agent on development cases. Keep the reserved
outcomes out of the proposal process. The [replay plan](#offline-research-replay)
links a baseline and one finalist to their matched runs.

## Terminal-Bench

`terminal-bench.ts` maps a task directory (`task.yaml`, `run-tests.sh`) to a task judged entirely by
its holdout. Execution requires the task's Docker image. The runner refuses to run it on the host.

## Evolve

`evolve` in `@bedrock/lab` records every harness variant (configuration plus
optional patch). `paretoFront(archive)` reports trade-offs in search success
and cost per solve. A human, script or model can propose variants. The archive records the proposed
variant ID even when the runner labels all trials `default`. The evaluator gets a
copy of each variant. The proposer gets a snapshot of the archive. Return new
variants with distinct IDs and structured-cloneable patches. Editing a snapshot
cannot revise an earlier score or policy. Each entry keeps its original run ID.

`search()` declares the ordered task IDs once, before evaluating the baseline.
Return a `runSuite` record for each variant. The loop recomputes scores from
trials and refuses runner errors, repeated run IDs, missing tasks, uneven
repetitions and any task reserved for promotion. Local runs must also match
the baseline's task and grader digests. External callbacks that supply only
aggregate metrics (empty attempts, no plan) remain a trusted interface.
The log marks these explicitly. Keep them separate from recorded trials.

Select one finalist using search data alone. Maximize best@k, then minimize
cost per solved task. A variant with more false completions than the baseline is
ineligible. A tie leaves the baseline in place and skips the held-out evaluation.
Otherwise evaluate the baseline and the finalist once on the reserved tasks.
The finalist must reach the threshold, solve at least one task, and improve
success or cost per solve without regressing on the other measure. A baseline
with zero solves has no comparable cost per solve. Report false completion rates
for both or neither. An increase rules out promotion. The `holdout.passed` flag
tracks only the threshold. Only `result.promoted` identifies a recommendation.
The loop never edits project defaults.

This limits adaptive use of reserved data within a run. Repeating the experiment
can still overfit a small suite. Retire tasks exposed during development and
keep a fresh confirmation split. See [Dwork et al. on adaptive holdout
reuse](https://arxiv.org/abs/1506.02629). This loop offers no formal statistical
guarantee.

## Offline research replay

Try the walkthrough from a source checkout after `npm ci`.

```sh
node packages/lab/examples/replay.mjs
```

The example runs five small CLI missions using scripted responses, then replays
three plans. It prints the temporary project path. Change into it to inspect
`.bedrock/lab/runs` or repeat a decision with a built CLI.

```sh
bedrock lab replay replay.json
bedrock lab replay rejected.json
bedrock lab replay invalid.json
```

A recommendation returns 0. The first plan demonstrates a scripted task that
needs more than one turn. A valid experiment with no recommendation returns 1.
The second plan includes a completion that failed its reserved check. Invalid
evidence or a malformed plan returns 2. The third plan swaps the two promotion
runs. These controls exercise the evaluator. They cannot measure model quality.

For a new experiment, save the following object as `plan.json`. Replace the four
example IDs with values from `bedrock lab runs`. Run `bedrock lab replay plan.json`
in the project holding the recorded runs. The command prints the selected run
IDs and decision without writing defaults.

```json
{
  "holdoutThreshold": 1,
  "base": { "id": "one", "search": "run_a", "promotion": "run_b" },
  "rounds": [[{ "id": "four", "search": "run_c", "promotion": "run_d" }]]
}
```

A saved set of trials can reproduce a promotion decision without credentials or
another model call. Import the lab package in a Bedrock workspace. Each variant
names a run of the search split and, for the baseline and selected challenger,
a separate run of the promotion split. Give each variant and run a distinct ID.

```js
import { readFileSync } from "node:fs";
import { replayEvolution } from "@bedrock/lab";

const plan = JSON.parse(readFileSync("plan.json", "utf8"));
const decision = await replayEvolution(plan, ".bedrock/lab/runs");
console.log(decision.log.join("\n"));
```

Supply only search trials in `search`. Every task in a `promotion` run must be in the suite's
`holdoutTasks`, with no search IDs. Replay opens only the selected promotion pair.
It requires the same configured policy, initial worker, runtime, variant label
and repeat count on both splits for each variant. A task's own dollar limit may
vary. Runs that switched workers are ineligible. The promotion pair must match
on task and grader digests. Scores are recomputed from trials.

Keep the original checkout revision and inputs alongside the experiment. Replay
assumes trusted local records. It validates consistency and cannot authenticate
edited files, establish that differently named tasks are independent, or prove
the same harness code was used outside the recorded settings.

## Status

The bundled coding tasks are smoke tests. Measuring agent performance still requires a separate
model-backed run on a representative suite with independent holdouts.
