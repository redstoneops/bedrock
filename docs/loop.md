# The mission loop

Code: `packages/core/src/mission.ts` (`runMission`). Read it top to bottom; the numbered comments match
the steps below.

```
mission_start
 ├─ scout            core/scout.ts       deterministic repo map, commands, context files, toolchain probe
 ├─ snapshot         isolation/snapshot  commit of the dirty working tree (temporary index; user index untouched)
 ├─ gate             gate/compiler.ts    repo commands + --gate commands (+ optional acceptance validation)
 │                   core/review.ts      no checks → work on the request and return a local draft
 │                   core/gate-draft.ts  optional in strict mode, discard checks that already pass
 ├─ plan             core/strategist.ts  root node; each round adds distinct approaches
 ├─ round r ─────────────────────────────────────────────────────────────────────────────
 │   ├─ execute      1..N workers in parallel, each in its own worktree on its own approach
 │   ├─ verify       verifyStack per candidate, sequentially (suites share ports and caches)
 │   ├─ select       TournamentSelection among passing candidates → winner → stop
 │   └─ refine       refine brief (ledger + failing checks + ruled-out approaches)
 │                   BudgetPolicy.decide → stop | ask_human | widen | escalate | refine | branch
 ├─ apply            apply a verified winner or review draft after checking for conflicts
 ├─ cleanup          remove clean worktrees, retain interrupted edits and the best failed branch
 ├─ reflect          optional playbook lessons + project skills distilled into `.agents/skills/`
 └─ proof            proof.md + proof.json, mission_finish
```

[Open tasks](adr/0021-open-tasks.md) use one worker. A normal response completes the
interaction. The worker can run checks and report partial progress. Its report cannot select
a winner. Planning, milestone generation and reflection require no extra model calls in this
path. Existing checks, user requirements, publication and lab evaluation keep the strict path.

## Long sessions

Ordinary missions continue while work remains and budget permits. They have
no turn, attempt or wall-clock ceiling unless configured. A verified solution,
a completed open answer, cancellation, unrecoverable provider failure or a
stop decision still ends the run. Explicit limits and the default USD budget
remain effective. Lab trials retain finite limits for reproducible comparisons.

Workers and Quick compact older observations into checkpoints for the model.
The model still has a physical context window. A single oversized request
can exceed it. Compaction preserves the opening request and recent exchanges
but can lose detail from older turns. The local checkpoint includes excerpts from recent
user corrections, tool observations and earlier replies. In Quick, the full chat stays
available for scrolling or restoring with `/context full`. The model can still need automatic
compaction afterward. See [ADR 0026](adr/0026-conversation-window.md).

A thinking-only turn is a completed model response containing reasoning
blocks without a tool call or visible text. Count each response once. A tool
call or visible answer resets the streak. The first four occurrences request
a concrete action. The fifth consecutive occurrence emits a deterministic
advisor blocker without another model call. The task stops without starting
another round. Quick remains available for a new prompt. Detection inspects
block types without storing reasoning in advisor messages.

## Workers

`packages/core/src/worker.ts` wraps one pi `Agent`:

- Tools: read, outline, code, write, the configured edit format (hashline by default), compute, save_skill, artifact, grep, find, ls, bash, todo,
  ask, ledger, finish, plus `checks` when a gate is configured and `python` (persistent kernel; auto-enabled in `--hours`/`--relentless` when `python3` is reachable).
- Live stats after every turn: turns, tool calls, sliding-window repeated-action ratio, turns since progress (an edit, a
  check run or a new ledger fact), failed calls, advisor blockers.
- `StuckDetector` (`core/stuck-detector.ts`) monitors a sliding window for exact repeats, normalized repeated errors,
  period-2/3 oscillations, single-file edit thrashing, and no-progress stalls: it injects targeted Reflexion steers
  first (`maxStuckInterventions`, default 2, 3 in `--relentless`) before stopping a worker.
- `shouldStop` enforces hard mission budget limits and outer progress/repetition caps.
- `advise` runs the advisor every 3 turns; its note is steered into the next turn and blockers are counted.
- `transformContext` applies two-tier compaction (`core/compaction.ts`): Tier 1 masks old tool outputs while preserving
  failing output tails; Tier 2 collapses older turns past the hard budget into an artifact-preserving checkpoint
  (modified/read files, commands, errors, optional `smol` summary). Full outputs stay in the event log and artifact store.
- `finish` records the worker's claim. It never decides the outcome. When the gate has visible checks,
  calling `finish` runs them first (`verifyFinish`); a failing gate rejects the finish with the failing
  output, up to 3 times (8 in `--relentless`), so a worker cannot quit early by claiming success.
- In strict sessions with no checks, finishes before `minEffortTurns` (40; 150 with `--hours`/`--relentless`) are
  rejected up to 4 times with an honest push for verified progress (`persistenceMessage`): attack a special
  case or lemma, produce real artifacts, research or delegate, never fake results. The harness never tells
  the model a problem is easy or solvable; that invites fabricated solutions.
- `subagent` (`core/subagent.ts`) delegates a bounded side task to a fresh agent in the same workspace:
  at most 2 at once and 16 per worker run, 30 turns each (max 60), with transient/fallback provider recovery and no nested subagents. Its report is a claim
  the worker must check. Costs are tracked on the worker role. A delegated call inherits
  the worker model lock. Without a human decision in the side task, a fatal provider
  error returns to the parent. Explicit relentless mode still permits rotation.
- A turn that ends without any tool call is not a finish: the harness steers the worker back up to 3 times (6 in `--relentless`).
- Provider failures are recovered inside the worker: context-length overflows trigger forced Tier-2 compaction and
  continuation (2×); rate limits, overload and network blips retry with
  backoff (3×); model-not-found, auth and unsupported-model errors switch to `Ai.fallbackModels(role)`
  (configured fallbacks, then the best model of every other logged-in provider) and continue the task.
- With a pinned worker, retries keep the same model. In interactive runs an explicit choice
  can authorize a switch after a failure. This includes other models at the same provider.
  A headless run stays on the selected model. Stagnation can increase reasoning effort
  without rotating that model. `--relentless` explicitly enables automatic rotation.

### Silent model requests

Quick, worker and delegated requests get a five-minute limit on a single
gap between model events, including the initial wait. Each event resets the
clock. Running a shell command, waiting on a question or studying a large
codebase across many turns does not spend this allowance between requests.
Use `BEDROCK_STREAM_IDLE_MS=600000` for ten minutes or `0` to disable this
timer for a slow provider. Invalid values use the default.

A timeout ends the incomplete request, discards partial tool arguments and
signals cancellation to the provider. A provider can still bill for remote
work. Normal retry, turn and model settings apply. The deadline follows
[Codex's stream idle setting](https://github.com/openai/codex/blob/9596d6e/codex-rs/model-provider-info/src/lib.rs)
and the separation of request and stream gaps described in
[Oh My Pi](https://github.com/can1357/oh-my-pi/blob/1b7951d/packages/ai/src/types.ts).

## Following a failed check

In Quick and open missions, a failed check gives the worker a short instruction with the
exit code. The worker can inspect the first failure, make a change and run the check again.
The first effective edit adds one reminder. Another edit or a preview does not repeat it.
This adds no model calls and starts no commands on its own.

Bedrock tracks [known commands](../packages/core/src/review.ts) such as `npm test` and
`lake build` when run as standalone shell commands in the workspace root. A zero exit
from the same command clears its failure. A different check or a blocked command leaves
it pending. Steering keeps this state. A new Quick prompt starts a fresh set of checks.
The feedback text stays out of output previews and recorded command evidence.

## Coaching a retry

Use `/cheering-goal <task>` to request one extra advisor response per attempt, including
a winning attempt. The advisor receives visible check names and counts, statuses, the integrity
flag and the candidate verdict. For a local draft it also receives the number of changed files
and up to ten observed checks with exit codes and repeat counts. The prompt omits worker
claims, command output and holdout details.
It asks for a strength and a concrete improvement in Brazilian Portuguese. Bedrock adds
“Vai lá, você consegue!” and sends the latest note to the next round. Malformed or unavailable
responses fall back to a local message based on check counts. The model request has a 15-second
timeout and uses the configured advisor role. Its usage counts toward mission cost.

The TUI and the proof preserve this feedback separately from evidence. A suggestion cannot
approve a candidate, raise the budget or restart a completed mission.

## Milestones, evolutionary archive and long horizons

With model planning on, `core/milestones.ts` splits the goal into 2–8 ordered milestones, each with an
optional offline shell check. They appear as `M1…` nodes in the strategy tree. After every round the
harness measures them on every candidate.

`CandidateArchive` (`core/archive.ts`) stores every clean, non-empty candidate across rounds and selects
next-round parents via a UCT + quality-diversity score (balancing pass ratio, milestones, rare-check
novelty, and child-count exploration penalties), detects complementary pairs covering disjoint checks so
workers can inspect and synthesize sibling diffs, and forces clean restarts from base after consecutive
stagnant rounds. After an unsuccessful round, Bedrock writes `.bedrock/chest/checkpoint.json` atomically.
`--resume` restores the archive and refinement brief when the starting tree, goal, gate, guidance and
context match and Git still has every archived commit. Otherwise it starts fresh and reports why.

`--hours N` sets the wall-clock budget to N hours, raises the worker turn cap to 400 and lifts the attempt
limit. `--relentless` enables full autonomous mode (no human prompts, higher finish/stuck persistence,
cross-model family rotation on stagnation via `Ai.rotateModel`). Without a human the
policy's `ask_human` becomes "branch to a different approach" instead of stopping.

## Rounds and the budget policy

Round 1 runs one worker. If it fails, `DefaultBudgetPolicy` (`core/budget-policy.ts`) sees the signals and
returns an action. Priority order: hard budget → pass → verifier disagreement (escalate) → advisor blockers
(ask, or branch when autonomous) → stagnation (`stagnantRounds >= 2`: widen or escalate) → repetition (branch) → stall (refine) → first failed attempt with parallelism allowed (widen to 2) →
turn cap → similar failing attempts (widen) → continue. When `escalate` fires on stagnation, the harness
raises effort (`off..max`) and rotates `worker` across provider families (`Ai.rotateModel`).

Every round gets a distilled `ParallelDistillRefiner` brief (`core/refiner.ts`): failing check error tails
(holdout failures remain named only as `"a holdout check"`), refuted hypotheses, established facts,
complementary candidate strengths, and concrete next steps. Rounds rotate strategist stances (6 distinct
methods), so later rounds never repeat the same framing.

## Steering and interrupts

`MissionController` (`core/controller.ts`) is the only live handle a surface holds. `steer(text)` reaches
every active worker at its next turn boundary (queued if none is running); `cancel()` aborts agents,
running commands and checks through one `AbortSignal`, and the final state becomes `cancelled`.

## Final state

`verify/selection.ts#computeFinalState` derives the verdict from gate results only:
`passed` (a candidate passed at least one executed check with a clean integrity report), `unverified`
(integrity findings, or no check ran at all — an empty gate can never pass and stops after one round),
`exhausted` (budget), `partial` (some checks passed), `failed`, or `cancelled`.

### Delegation and cancellation

A side task stops on either the mission signal or its individual tool signal.
Cancellation during provider backoff interrupts the timer. A task cancelled
before launch uses no delegation slot. The parent receives a cancellation result.
This follows the lifetime relationship of [Codex child invocations](https://github.com/openai/codex/blob/9596d6e/codex-rs/core/src/agent/host/invocation.rs)
using [Node abort signals](https://nodejs.org/api/globals.html#static-method-abortsignalanysignals)
and [cancellable timers](https://nodejs.org/api/timers.html#cancelling-timers).

### Unfinished work

An open task that stops before its final answer can still leave useful files.
Look for `proof.partial` or the **Unfinished work** section of the saved proof.
In a local folder the list compares the final snapshot to the starting one, including
changes made outside the worker. For a retained Git candidate, inspect the named
branch. It has not been applied to your checkout. A cancellation before Git inspection
can instead leave a checkpoint with a path to the unfinished checkout.

The limit reason and turn count follow the distinction in
[Prime Agent's autonomous limits](https://github.com/PrimeIntellect-ai/prime-agent/blob/35ca7fa/crates/pa-core/src/autonomous/mod.rs).
A partial observation never authorizes publication, a review response or a passing verdict.

The CLI prints the first six unfinished paths and exits unsuccessfully. Use
`--json` for the full `partial.files` list. In a terminal, open `/proof` for all paths.

Open tasks keep the cause of a failed model request in the proof summary and
the last `--json` result. The summary uses a fixed vocabulary for connection,
authentication, quota, timeout and service problems. Unknown errors stay
generic. See [Node errors](https://nodejs.org/api/errors.html) and
[DeepSeek status codes](https://api-docs.deepseek.com/quick_start/error_codes).
Inspect any listed edits before retrying. In a terminal, `/resume` reopens
a saved session and lets you edit the goal before submitting it again.

### Toolchain discovery

`bedrock scout` still checks the full toolchain. Regular missions, previews and
standalone verifiers can detect project commands from files without launching
unrelated services. A mission that may draft checks still requests full diagnostics.
Automatic kernel selection checks Python when it needs to decide whether to use it.
The `scout_report.services` array lists only the tools that were actually probed.
A missing entry gives no information about installation or availability.

Workspace discovery uses [Git porcelain v2 branch headers](https://git-scm.com/docs/git-status)
and a commit subject read at that revision. It avoids optional index writes. These
values describe a point in time. The verifier and delivery path each inspect the
workspace again before relying on it.

An incomplete or unreadable `package.json` produces a warning during discovery.
Bedrock can still take a repair request and discover unrelated checks such as
Cargo tests. Discovery considers only nonempty string entries in the
[npm scripts map](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#scripts).
A user-specified npm gate still has to bind to a readable manifest before work
begins. To verify the repair itself, supply a separate check such as
`--gate "node verify-manifest.mjs"` with an independent verifier.
