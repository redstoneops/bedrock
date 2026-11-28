# The mission loop

Code: `packages/core/src/mission.ts` (`runMission`). Read it top to bottom; the numbered comments match
the steps below.

```
mission_start
 ├─ scout            core/scout.ts       deterministic repo map, commands, context files, toolchain probe
 ├─ snapshot         isolation/snapshot  commit of the dirty working tree (temporary index; user index untouched)
 ├─ gate             gate/compiler.ts    repo commands + --gate commands (+ optional acceptance validation)
 │                   core/gate-draft.ts  no checks found → a model drafts acceptance checks from the goal;
 │                                       discarded when they already pass on the unsolved tree
 ├─ plan             core/strategist.ts  root node; each round adds distinct approaches
 ├─ round r ─────────────────────────────────────────────────────────────────────────────
 │   ├─ execute      1..N workers in parallel, each in its own worktree on its own approach
 │   ├─ verify       verifyStack per candidate, sequentially (suites share ports and caches)
 │   ├─ select       TournamentSelection among passing candidates → winner → stop
 │   └─ refine       refine brief (ledger + failing checks + ruled-out approaches)
 │                   BudgetPolicy.decide → stop | ask_human | widen | escalate | refine | branch
 ├─ apply            the winner's diff onto the user's tree (3-way fallback, conflicts reported)
 ├─ cleanup          worktrees removed; the best failed candidate's branch is kept for inspection
 ├─ reflect          optional playbook lessons (add-only, scoped to the repo)
 └─ proof            proof.md + proof.json, mission_finish
```

## Workers

`packages/core/src/worker.ts` wraps one pi `Agent`:

- Tools: read, write, the configured edit format (hashline by default), artifact, grep, find, ls, bash, todo,
  ask, ledger, finish, plus `checks` (visible gate, recorded as evidence) and `python` (kernel) when enabled.
- Live stats after every turn: turns, tool calls, repeated-action ratio, turns since progress (an edit, a
  check run or a new ledger fact), failed calls, advisor blockers.
- `shouldStop` ends a worker early: budget exhausted, 15+ turns without progress, or ≥50% repeated calls.
- `advise` runs the advisor every 3 turns; its note is steered into the next turn and blockers are counted.
- `transformContext` masks old tool outputs past ~60% of the model's context window
  (`core/compaction.ts`); full outputs stay in the event log and artifact store.
- `finish` records the worker's claim. It never decides the outcome. When the gate has visible checks,
  calling `finish` runs them first (`verifyFinish`); a failing gate rejects the finish with the failing
  output, up to 3 times, so a worker cannot quit early by claiming success.
- When nothing can verify a finish (no checks), finishes before `minEffortTurns` (40; 150 with `--hours`) are
  rejected up to 4 times with an honest push for verified progress (`persistenceMessage`): attack a special
  case or lemma, produce real artifacts, research or delegate, never fake results. The harness never tells
  the model a problem is easy or solvable; that invites fabricated solutions.
- `subagent` (`core/subagent.ts`) delegates a bounded side task to a fresh agent in the same workspace:
  at most 2 at once and 8 per worker run, 30 turns each (max 60), no nested subagents. Its report is a claim
  the worker must check; costs are tracked on the worker role.
- A turn that ends without any tool call is not a finish: the harness steers the worker back up to 3 times.
- Provider failures are recovered inside the worker: rate limits, overload and network blips retry with
  backoff (3×); model-not-found, auth and unsupported-model errors switch to `Ai.fallbackModels(role)`
  (configured fallbacks, then the best model of every other logged-in provider) and continue the task.

## Milestones and long horizons

With model planning on, `core/milestones.ts` splits the goal into 2–8 ordered milestones, each with an
optional offline shell check. They appear as `M1…` nodes in the strategy tree. After every round the
harness measures them on every candidate; the furthest candidate (pass ratio, then milestones reached)
becomes the starting commit for the next round's first worker, so progress accumulates instead of
restarting from the base. Workers see `[x]/[ ]` milestone status and the next focus in their brief.

`--hours N` sets the wall-clock budget to N hours, raises the worker turn cap to 400 and lifts the attempt
limit, so a mission keeps buying rounds until the gate passes or the budget ends. Without a human the
policy's `ask_human` becomes "branch to a different approach" instead of stopping.

## Rounds and the budget policy

Round 1 runs one worker. If it fails, `DefaultBudgetPolicy` (`core/budget-policy.ts`) sees the signals and
returns an action. Priority order: hard budget → pass → verifier disagreement (escalate) → advisor blockers
(ask) → repetition (branch) → stall (refine) → first failed attempt with parallelism allowed (widen to 2) →
turn cap → similar failing attempts (widen) → continue.

Every round gets a refine brief: failing checks of the best candidate (holdout failures are named only as
"a holdout check"), refuted hypotheses, established facts, and every approach already tried. Rounds rotate
strategist stances, so a second round is never a copy of the first.

## Steering and interrupts

`MissionController` (`core/controller.ts`) is the only live handle a surface holds. `steer(text)` reaches
every active worker at its next turn boundary (queued if none is running); `cancel()` aborts agents,
running commands and checks through one `AbortSignal`, and the final state becomes `cancelled`.

## Final state

`verify/selection.ts#computeFinalState` derives the verdict from gate results only:
`passed` (a candidate passed at least one executed check with a clean integrity report), `unverified`
(integrity findings, or no check ran at all — an empty gate can never pass and stops after one round),
`exhausted` (budget), `partial` (some checks passed), `failed`, or `cancelled`.
