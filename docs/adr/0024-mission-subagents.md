# 0024. Share child limits across mission workers

Status: accepted (2026-12-13)

## Context

The original tool tracked two active and sixteen total children on each worker. Replacing
a worker reset both counters. Starting a child produced a warning that the worker stopped.
Users had no stable identifier for cancelling one delegation.

## Decision

The mission owns one pool. Reserve a launch synchronously before starting a child,
retain that charge for the mission's lifetime, and release only the concurrency slot
when it finishes. Share the pool across workers and rounds. Keep task-specific state
out of it. Pair each launch with a terminal event and register cancellation before
publishing the launch so observers can stop a child immediately.

Use a maximum of 64 launches and a default concurrency of four. These are operating
limits, not empirical claims about the best model performance. Children cannot delegate.

## Alternatives considered

Per-worker allowances multiply as the budget policy widens the search. Refunding failed
launches would allow unbounded retries in a failing environment. Killing the whole worker
to stop a side task would throw away unrelated work.

## Consequences

Admission order depends on the timing of concurrent worker calls. Every child consumes
capacity even if cancelled immediately. The worker must independently check its findings.
The [tool contract](../subagents.md) describes limits and cancellation.

Codex's [admission guard](https://github.com/openai/codex/blob/9596d6e/codex-rs/core/src/agent/host/admission.rs)
and [OpenCode's child session handling](https://github.com/anomalyco/opencode/blob/14776945/packages/core/src/tool/plugin/subagent.ts)
informed the lifecycle. Bedrock also caps cumulative launches across rounds.
