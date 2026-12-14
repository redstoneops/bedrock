# Subagents

A worker can delegate a focused question when a fresh context is useful. Give the child a
specific deliverable, such as the callers of a function and their file and line numbers.
Ask the parent to check the answer against the source before acting on it. A child report
never authorizes a pass, commit or publication.

## One side task

```json
{
  "task": "Find all callers of readCheckpoint and give file names and line numbers.",
  "context": "Restrict the search to packages/core.",
  "maxTurns": 8
}
```

Call `subagent` with this object. A single task inherits the worker's tools for the shared
workspace, including edits and shell access under the parent's sandbox and permissions.
Avoid overlapping edits. Children do not receive the parent's conversation, the `finish`
tool or another `subagent` tool. They use the worker model and retry policy. Their provider
usage accrues on the worker role.

## Limits and control

Set `subagents: { maxTotal: 8, maxConcurrent: 2 }` in `runMission` or `QuickSession` options
to lower the defaults of 64 launches and 4 simultaneous children. Use `subagents: false`
to remove the tool. Limits are integers from 1 to 64. Parallelism cannot exceed the
total. Every mission worker, including workers in later rounds, draws from the same
allowance. Quick shares an allowance across prompts in the same in-memory conversation.
Low-level callers of `createSubagentTool` without a pool retain the two-at-once default.

A child can use 30 model turns by default, configurable from 3 to 60. A rejected request
uses no launch. An admitted child counts even if it fails, returns an unfinished report
or is cancelled. Retrying a provider keeps the same child.

Watch `subagent` events via `onEvent`. Each launch has a unique `childId`, its worker's
`parentId`, an ordinal, a short task brief and a `spawned` status. The terminal status is
`settled` for a complete report or `failed` with a reason. Events carry turns and tool counts.
The optional task context, results and private model reasoning stay out of these events.

Call `controller.cancelSubagent(childId)` with the mission's `MissionController` to interrupt
one live child. It returns false for unknown, finished or already cancelled children.
`controller.cancel()` still interrupts the whole mission.
