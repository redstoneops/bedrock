# @bedrock/lab

Beacon and Anvil: benchmarks, ablations, metrics and the meta-harness evolve loop.

Part of [Bedrock](../../README.md). See [docs/architecture.md](../../docs/architecture.md).

## Checking a local fixture

Put the visible tests in the fixture and reserve its root `holdout.js` for the evaluator.
Set `"holdout": ["node holdout.js"]` in the task manifest. The lab keeps that file in memory
until the mission finishes, then runs it against the resulting workspace. If the path is
already occupied, the evaluator fails. An empty command list or a blank command also fails.
Omitting `holdout` reruns the visible gate. A replay cannot count as an independent solve.

Run `npm test -- packages/lab/test/runner.test.ts` from the repo root to compare a general
fix with one that only passes the visible example. See [ADR 0016](../../docs/adr/0016-isolate-holdout.md)
for the limits of local evaluation.
