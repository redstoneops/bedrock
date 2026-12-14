<p align="center">
  <a href="https://github.com/redstoneops"><img width="84" alt="Redstone Operations" src="https://raw.githubusercontent.com/redstoneops/.github/main/profile/assets/avatar.png"></a>
</p>
<h1 align="center">Bedrock</h1>
<p align="center"><strong>A terminal coding agent that shows what passed, on which tree, and what remains unverified.</strong></p>
<p align="center">
  <a href="#quick-start">First run</a> ·
  <a href="docs/tui.md">Commands</a> ·
  <a href="#what-counts-as-done">Philosophy</a> ·
  <a href="docs/lab.md">Benchmarks</a> ·
  <a href="docs/sdk.md">SDK</a> ·
  <a href="https://github.com/redstoneops/bedrock/actions/workflows/ci.yml">CI</a>
</p>

![Bedrock showing a failed test, a sum function edit and a successful rerun in /progress](docs/assets/code-session.gif)

*Recorded in a terminal with a scripted provider. The same Node.js checks pass 1 of 3 cases before the edit and 3 of 3 after it.*

## Quick start

Use Node.js 22.19 or newer, npm, Git and Bash. Start in a checkout you trust.

```sh
git clone https://github.com/redstoneops/bedrock
cd bedrock
npm ci
npm run bedrock
```

**Commands run as your OS user by default, with network access and no tool approval prompts.**
Type `/sandbox` to save the protected worker policy for this project. Use `--sandbox` for one launch.
Check `/sandbox status` for the actual backend. On hosts without Seatbelt or a configured container,
only the tool policy applies. Gate commands and trusted JavaScript extensions run on the host.
Read the [access guide](docs/security.md) before opening an unfamiliar project.

Press **Ctrl+P** to search commands. Try `/plan Fix the failing test` offline. For a cloud model, use
`/login` and pick a model. For a local model, start Ollama, LM Studio or llama.cpp and select it
with `/providers local`. Use a model that supports tool calls. See [provider setup](docs/configuration.md).

Start in the folder where you want the result. A new directory works too. From the Bedrock
checkout, save the launcher path in your current shell.

```sh
bedrock="$PWD/packages/cli/bin/bedrock.js"
cd /path/to/your-project
node "$bedrock" "Explore the recurrence and save partial results in PROGRESS.md"
```

You can also open Bedrock with no arguments, paste a multiline request and press Enter.
The activity row shows elapsed time and the current step. While a command runs, its card
shows live output. A [`code` edit](docs/tools.md#editing-with-code) shows its purpose, the
changed lines and the actual counts. Use `/tools code` to inspect the diff.

Open [`/progress`](docs/tui.md) during a run to see recent actions and pending tests.
When a recognized check fails, Bedrock prompts the worker to find the cause. A file
change marks the check **Recheck**. **Recovered** appears only after the same command
succeeds. The panel lists independent checks separately.

Ask Bedrock to run independent commands or delegate work [in the background](docs/tools.md#background-jobs).
For a page that needs JavaScript it can [open a browser](docs/tools.md#web-research),
read the page, click controls and inspect the result. Use `--no-web` to disable web tools.

**In a folder without tests**, the first model call starts the task. Bedrock returns an
**ANSWER** or files **FOR REVIEW**. The saved verdict stays `unverified`. In an empty folder,
a newly initialized Git repository or a subfolder, changes stay in that folder. At a Git root
with a commit, a local draft can be applied on a feature branch.

**Requiring a check** is useful when the result must pass a specific test. Add
`--gate "lake build"` to require a build, or use `--strict-gate` to require evidence when no
project command is detected. Existing project checks still run. For automation use `--json`,
which returns zero only for a verified pass. [How open tasks work](docs/adr/0021-open-tasks.md).

| Type in Mission Control | What happens |
| --- | --- |
| `/skill test-first` | Load the bundled guide for reproducing a failure and testing the fix. |
| `/goal Fix the parser when the last field is empty` | Start a mission using available project checks. |
| `/cheering-goal Fix the parser when the last field is empty` | Get feedback in Brazilian Portuguese after each attempt. |
| `/auto-improve 3 Cover the CSV edge cases` | Deliver three times, with a model review between deliveries. Omit the number for 20 rounds. |
| `/auto-improve stop` | Stop the cycle or disarm the next prompt. |
| `/settings` · `/effort` · `/verbose off` | Adjust rounds and access, select supported reasoning effort, or collapse tool output. |
| `/progress` | Follow current work, test failures, retries and pending items. |
| `/jobs` · `/jobs task-1` · `/jobs stop task-1` | List, follow or cancel background commands and subagents. |
| `/tools` · `/tools bash` | Inspect tool calls or filter by name, target or purpose. |
| `/checks` · `/proof` | Inspect results, recorded risks and the proof file. |
| `/resume` · `/fork` | Reopen saved work or branch from a session. |
| `/extensions [name]` | Inspect a live tool, its source or a session skill. |
| `/context` · `/compact` · `/context full` | Inspect the model window, summarize older turns or undo a manual checkpoint. |
| `/shortcuts` · `/help model` | Find shortcuts or search the command catalog. |

**Ctrl+K** clears the draft. Cmd+K works when the terminal forwards it.
In the editor, **Ctrl+C twice** clears the text and **four times** quits.
Allow at most 1.5 seconds between presses. Esc closes a menu or interrupts work.
Pipes and CI keep single-signal cancellation.

## What counts as done

A worker can say “fixed” after changing a subtraction to an addition. The reviewer needs to know
which test ran, whether it tested the right thing and whether the patch on disk is the one that passed.
Bedrock gives those decisions to different parts of the system.

1. **Define success before editing.** The [gate](docs/gate.md) combines detected project commands,
   explicit `--gate` requirements and optional hidden checks. Choose at least one check that fails
   on the original bug. A test suite that misses the bug can still pass.
2. **Give each approach a place to fail.** In a Git project, workers start from a snapshot of the
   checkout in separate worktrees. The [ledger](docs/context.md) records observations and decisions.
   A worker can use the visible checks to refine a candidate. Outside Git, edits happen in place.
3. **Verify the exact candidate.** A worker's `finish` starts verification. A pass requires complete
   execution evidence for the expected gate and tree. A model reviewer can block a result. It cannot
   turn a failed command into a pass. Replacing a pinned test script with `exit 0` breaks the evidence.
4. **Persist with a reason.** After a failed round, keep the strongest candidates and record what
   failed. A retry can continue a useful patch, try a different approach or widen the search.
   [Checkpoints](docs/loop.md) are reusable only when the task, checkout, context and checks match.
5. **Verify delivery.** Compare the checkout again before applying the winner. Concurrent edits or
   failed delivery leave the mission `unverified`. Review `.bedrock/missions/<id>/proof.md` or
   consume `proof.json` to see checks, tree identity, risks, cost and delivery details.

The deterministic part is the decision over recorded evidence. Model output, external services and
flaky test programs can vary. A passing gate covers its checks. It cannot prove every claim in a
conversation. This is why the [lab](docs/lab.md) can still report a **false completion** when a
separate evaluator finds a case the mission missed.

### Feedback between attempts

`/cheering-goal` asks the configured advisor model for one measured strength and one next step.
On an open task it sees file counts and observed check results.
The next round receives the latest suggestion. The last note stays in the proof. This costs one
extra model request per attempt. If the response is missing or invalid, Bedrock generates a short
local note from the counts. Feedback has no vote in selection.

In this scripted run the worker fixed addition. The advisor suggested testing zero and negative
numbers. The proof still flags the absence of independent holdouts.

![Terminal showing one verified check, advisor feedback in Portuguese and a warning about missing holdouts](docs/assets/cheering-goal.png)

## Try it without a model account

From the Bedrock checkout, run the [offline SDK example](packages/sdk/examples/offline.mjs).
Both scripted workers claim success. The visible check only tests that a file exists.
The hidden check reads its value.

```sh
npm run demo -w @bedrock/sdk
```

```text
Worker wrote 41 and claimed success. Visible check passed, holdout failed. Verdict partial.
Worker wrote 42 and claimed success. Visible check passed, holdout passed. Verdict passed.
Independent check passed on the project. Only 42 was applied.
```

The [verdict benchmark](docs/lab.md) exercises the selector and final-state function directly.
One case prints the expected text and exits with status 1. Another replays a result that omits
a required check. Run the same 25 cases with the command below.

```sh
node --conditions=bedrock-source packages/lab/test/verdicts.ts
```

| Fixed regression set | [Baseline](https://github.com/redstoneops/bedrock/commit/26f3d93) | Updated |
| --- | ---: | ---: |
| Cases where both decisions were correct | 6/25 | 25/25 |
| Invalid executions reported as passed | 7/10 | 0/10 |
| Inconsistent replays reported as passed | 11/11 | 0/11 |
| Valid controls reported as passed | 4/4 | 4/4 |

These figures measure specific verification regressions. They give no estimate of a model's
success rate on real software tasks.

## From a failing test to a pull request

Run from the target project. Replace the goal and test command with the regression you need.
A budget limits long runs. `--resume` can continue a compatible checkpoint.

```sh
node "$bedrock" run --skill debug-regression --skill test-first \
  --goal "Preserve an empty final CSV field" --gate "npm test" \
  --hours 2 --max-usd 10 --pr
```

On `main`, `master`, a known default branch or a detached HEAD, delivery creates a feature branch.
An existing feature branch stays active. Without delivery flags you review the local changes.
`--commit` records just the verified delta. `--pr` also pushes and opens a GitHub pull request with
`gh`. If the publishable tree differs from the verified candidate, publication stops.
`--pr --auto-merge` asks GitHub to merge the reviewed commit when repository rules allow it.
The [author cannot approve their own PR](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/reviewing-proposed-changes-in-a-pull-request).
See [Git delivery](docs/git.md) for dirty checkouts, branch history and failure recovery.

## Extend Bedrock

- **Project knowledge.** Keep rules in `AGENTS.md`, context in `.agents/CONTEXT.md` or
  `.bedrock/CONTEXT.md`, and reusable workflows under `.agents/skills/` or `.bedrock/skills/`.
  The [four included skills](docs/skills.md) cover repository mapping, testing, debugging and PR review.
- **Live tools.** Ask the agent to build a tool, check an example and use it in the same
  conversation. Save it for this session or the project. [Live extensions](docs/extensions.md)
  run JavaScript in QuickJS with JSON input and output. Inspect them with `/extensions`.
- **Host JavaScript.** Load a reviewed file explicitly with `--extension ./quality.mjs`.
  [Extensions](docs/extensions.md) add guidance, visible checks, holdouts and event observers.
- **Node SDK.** Use [`createBedrock`](docs/sdk.md) for full missions or `createVerifier` to check
  work produced by your own agent. The SDK builds and links locally from this monorepo.

## Design references

[OpenAI's harness engineering report](https://openai.com/index/harness-engineering/) explains
why an agent needs navigable project knowledge and enforceable checks. Bedrock separates short
project instructions from task-specific guides. [Anthropic's work on long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
informs the handoff between rounds. [StrongDM's software factory](https://www.strongdm.com/blog/the-strongdm-software-factory-building-software-with-ai)
illustrates the value of reserving scenarios for evaluation. For a talk and practical examples
of managing context, see [Advanced Context Engineering for Coding Agents](https://www.humanlayer.dev/blog/advanced-context-engineering).

Bedrock builds on pi's published [agent loop](https://www.npmjs.com/package/@earendil-works/pi-agent-core),
[model interface](https://www.npmjs.com/package/@earendil-works/pi-ai) and
[terminal UI](https://www.npmjs.com/package/@earendil-works/pi-tui). See the [reference map](docs/refs.md)
for comparisons with oh-my-pi, prime-agent and Codex.

## Contribute

Run `npm run check`, `npm test` and `npm run build`. For the external SDK consumer, run
`npm run test:consumer -w @bedrock/sdk`. Start with [AGENTS.md](AGENTS.md) and the
[architecture](docs/architecture.md). Read the [decision records](docs/adr/) before changing
the verifier or isolation model.

<details>
<summary>Package map</summary>

| Package | What it owns |
| --- | --- |
| `@bedrock/protocol` | Shared domain types and event schema |
| `@bedrock/ai` | Model roles, routing, fallbacks, cost |
| `@bedrock/ledger` | Evidence ledger (SQLite) |
| `@bedrock/context` | Event log, artifacts, compaction, prompt assembly (Hopper) |
| `@bedrock/tools` | hashline edits, read/write/patch, grep/find, bash, todo, ask |
| `@bedrock/sandbox` | Permissions, command safety, OS sandboxes, redaction, audit (Obsidian) |
| `@bedrock/isolation` | Worktrees, copies, checkpoints, rewind |
| `@bedrock/gate` | Gate compiler, check runner, holdout, integrity (Recipe) |
| `@bedrock/verify` | Verifier stack L0–L4, final state, selection (Observer, Comparator) |
| `@bedrock/kernel` | Persistent Python kernel: context as a variable |
| `@bedrock/memory` | Task state, playbook, guarded refinement (Chest, Bookshelf) |
| `@bedrock/core` | Mission loop, budget controller, workers, advisor (Crafter, Repeater, Pistons) |
| `@bedrock/daemon` | Session ownership, attach/detach, recovery |
| `@bedrock/tui` | Mission Control |
| `@bedrock/lab` | Benchmarks, ablations, meta-harness (Beacon, Anvil) |
| `@bedrock/cli` | `bedrock` / `br` |
| `@bedrock/sdk` | Embedded agents, event subscribers and stand-alone verification |

</details>

[Redstone Operations](https://github.com/redstoneops) · [MIT license](LICENSE) · [Attribution](NOTICE.md)
