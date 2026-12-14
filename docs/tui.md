# Mission Control

Code: `packages/tui/src/`. Built on `@earendil-works/pi-tui` (ADR-0007).

| File | Role |
| --- | --- |
| `view.ts` | `MissionView`: a pure projection of `BedrockEvent`s (strategy, workers, transcript, tool cards, gate rows, ledger, proof) |
| `render.ts` | pure rendering: `renderMission(view, width, height)` plus the panes; Markdown for assistant text |
| `app.ts` | `MissionApp`: `TuiMainScreen` + cockpit component + pi-tui `Editor`, keys and slash commands |
| `welcome.ts` | Responsive wordmark, session details and first actions |
| `columns.ts` | ANSI-aware width and wrapping for panes and welcome content |
| `picker.ts` | Searchable pi-tui dropdown used for commands, providers, login methods, models and skills |
| `activity.ts` | Public model, tool and phase labels for the status row and Quick session panel |
| `live-panel.ts` | Current status, task, cost and verification details |
| `progress.ts` | current action, check feedback and the live `/progress` panel |
| `tool-cards.ts` | compact transcript cards and expanded output for `/tools` |
| `virtual-terminal.ts` | an in-memory `Terminal` that replays pi-tui output into a screen buffer, for tests |

## Interrupted replies

If a mission starts streaming text and a provider retry interrupts that reply,
a warning separates the fragment from the next attempt in the transcript,
plain output and event log. Retrying before any public text still updates
the live activity. Only a completed response can become the review summary.

## First session

Run `bedrock` to open Mission Control. Check the **Access** row before submitting work.
Local access is the default. Commands run as your user without approval. Use `/sandbox on`
to enable protection for this project. See [Integrity and security](security.md).

The welcome screen adapts to the space above the editor. The red ore emblem
and lettering give way to a row of commands when the terminal is small.
The model, access information and warning get space before the artwork.
In a color terminal with room for the full wordmark, a light crosses the
letters once in 900 ms. The editor works from the first frame. Typing or
starting a task stops the effect. Set `BEDROCK_NO_ANIMATION=1` to disable
animation or `BEDROCK_REDUCED_MOTION=1` to skip the sweep. A nonempty
`NO_COLOR` also skips this color-only effect. See the
[NO_COLOR convention](https://no-color.org/).

The layout takes inspiration from the centered, width-aware
[OpenCode home view](https://github.com/anomalyco/opencode/blob/1477694554e563b48e05301831aadf330353119a/packages/tui/src/routes/home.tsx).

Type `/` to see suggestions, or press Ctrl+P and search by name or description. Arrow keys
move, Enter selects, Ctrl+U clears a search and Esc closes it. Search accepts multiple
terms. Short windows show fewer options to keep the activity row, access mode and
draft in view. The current selection follows a resize. When you select a command such as `/goal` or `/btw`, the picker keeps the full
text of any large paste in your draft. Press Enter again to send it.
Try `/help provider` for a shorter list, or `/shortcuts` for keyboard controls.

- **Cloud account**. Open `/login`, choose a provider and follow the browser or hidden API key
  prompt. Pick a model after login. Esc leaves the account connected without changing the model.
- **Local server**. Use `/providers local` or `/model ollama`. Choose a running server and a
  loaded model. Ollama, LM Studio and llama.cpp require no Bedrock login.
- **Offline preview**. Try `/plan Fix the failing test` to inspect the workflow without model calls.
- **Mission**. Type a task or use `/cheering-goal Fix the failing test` for advisor updates.
  From Quick, this saves the chat and opens a new mission with the active skills and model.
  The mission receives the goal separately from the chat transcript.

The [coaching loop](loop.md#coaching-a-retry) uses an additional advisor request per attempt.
Use `/proof` to review the notes. This scripted example shows a working fix with no holdout coverage.

![A mission after one verified fix and a Portuguese advisor note](assets/cheering-goal.png)

## Starting with just a prompt

In Mission Control, paste a task and press Enter. From the shell, use a quoted phrase or `--goal`.
A single word on its own is reserved for commands, so a typo cannot start work.

```sh
bedrock "Compare the two approaches and write a brief in PROGRESS.md"
bedrock --goal "Explain"
bedrock run --goal "Check the Lean proof" --gate "lake build"
```

Use `/plan <task>` to preview the local checks and workflow without calling a model.
If there are no project checks, Bedrock starts work and returns an **ANSWER** or **FOR REVIEW**
with the changed paths. In a folder without Git, edits happen directly in the folder.
Open `/proof` to read the full response, any recorded check commands and exit codes, and known
limitations. A command the worker ran is an observation. Only independent verification can
produce a **PASSED** verdict.

Detected project checks and every explicit `--gate` still apply. To require independent checks
even when none are detected, pass `--strict-gate`. Publishing with `--commit`, `--pr` or
`--auto-merge` also requires verification.

An answer returned for review has exit code 0 in Mission Control and plain text mode. Its saved
`finalState` remains `unverified`. For automation, `--json` includes the `review` object in
the result and exits with code 1 for these responses. Only a verified pass returns 0 in JSON mode.

## Layout

Mission Control keeps the main transcript at full width. The activity row stays directly below the
header while the mission runs. Side Chat opens a second pane on demand. Press Ctrl+O to
switch between the main prompt and Side Chat. Each keeps its own unsent text, cursor
position and undo history. Page Up and Page Down scroll the focused transcript.
End returns that pane to its latest message. Esc in Side Chat returns to the main prompt.
Each pending side reply has an independent clock, including with reduced motion.
`/sidechat close` hides the pane and leaves the request running. While the main
prompt is idle, the activity row keeps the timer and the `/sidechat` shortcut
visible until the reply arrives. A small label announces a new reply or notice
without showing its contents. Reopen the pane to read the message and clear the
label. During a main task the side status shares the activity row when it fits.

```
◆ Bedrock · execute · <goal>                                    ◆ auto · ▰▱▱▱▱▱ $0.42/$20.00
◑ Running bash · 1m12s  ▰▰▱▱▱ M 1/2 · round 2 · 1 worker · turn 4
MILESTONES ▰▰▱▱▱ 1/2  ✓ M1 lexer  ○ M2 parser
APPROACHES (2)  ✗ 1.1 direct fix  ◐ 2.1 reproduce first
GATE 3/4  ✓ build 0.1s  ✗ test_unicode  ✓ holdout 🔒
──────────────────────────────────────────────────────────────────────────────────────────
  ▌ <your prompt>
  Reading the lexer first…
  ✓ code  edit src/lexer.ts · 1 change                                          +1 -1 · 8ms
    │ -  return text.length
    │ +  return Array.from(text).length
  ◌ bash  $ npm test                                                                  2.3s
LEDGER  facts 4 · hyp 1 open · evidence 9 · risks 0 · next: widen
┌ editor ─────────────────────────────────────────────────────────────────────────────────┐
```

When the mission finishes, a result card appears below the transcript. Small terminals prioritize
the last lines of the response. Use `/proof` for the complete result. Use `/agents` for agents, Ctrl+L
for the ledger or Ctrl+B for strategy and gate details.

## Keys

| Key | Action |
| --- | --- |
| Enter | send: a new mission goal when idle, steering while busy, an answer when asked |
| Esc | close the active panel or picker, decline a question, or return from Side Chat. In the main prompt, stop the current task |
| Ctrl+K / Cmd+K | clear the focused draft or filter. Cmd+K requires terminal forwarding |
| Ctrl+C | in the editor, press twice to clear the draft or four times to quit, with up to 1.5 seconds between presses |
| `/agents` / Ctrl+L / Ctrl+B | agent hub / ledger pane / detailed strategy and gate drawer |
| `/context` | inspect history size, estimated model input and the soft token budget in Quick or for each running mission worker |
| `/compact` | summarize older messages locally for the next request, preserving the opening task and recent turns |
| `/context full` | remove a manual checkpoint and keep automatic compaction enabled |
| `/relentless` | toggle autonomous never-give-up mode |
| Wheel or trackpad | scroll the focused chat or popup. Set `BEDROCK_MOUSE=0` for native selection |
| PgUp / PgDn / End | scroll the transcript. End returns to live output when scrolled back, otherwise it moves to the end of the input line |
| Ctrl+P | open the command picker; use arrows and Enter or type to filter |
| Ctrl+R or `/history [query]` | search past prompts and load one for editing |
| Tab | complete a slash command |
| `/help [topic]` / `/shortcuts` | search commands or display keyboard controls |
| `/cheering-goal <task>` | start a mission with advisor updates in either layout |
| `/progress` | follow the current task, recent actions and checks in either layout |
| `/jobs [id]` · `/jobs stop <id>` | list background jobs, follow their output or cancel one. Use the full worker prefix when IDs overlap. |
| `/settings` | search settings, select a row with arrows and Enter, press Esc to cancel |
| `/effort [level]` | pick an effort supported by the current worker model. Use `/effort status` for available levels |
| `/verbose [on\|off\|status]` | expand or collapse tool cards, elapsed time, activity counts and long waits |
| `/auto-improve [count] [goal]` | repeat work with a critique between deliveries. Use `/auto-improve status` or `/auto-improve stop` |
| `/tools [filter]` | inspect tool calls, live output, timing and edit previews, newest first |
| `/checks` | inspect status and duration of recorded verification checks |
| `/goal <task>` | start a mission in Mission Control |
| `/plan [task]` | without an argument, inspect the latest recorded strategy; with a task, preview the local workflow without running a model or editing files |
| `/login [provider] [oauth\|api-key]` | open the provider/method pickers or connect directly; secrets are entered without echo |
| `/logout [provider]` | pick or name a saved credential to remove |
| `/providers [query]` | search by name or method, then choose a model or sign in |
| `/model [provider\|provider/model\|auto]` | choose the global model across all roles (saved in `~/.bedrock/settings.json` for future sessions and shown in the header & welcome card) |
| `/skills [add <path>]` | list or install local Markdown skills |
| `/skill [name\|off]` | pick, select or disable a skill for this session |
| interactive `ask` prompt | when an agent asks for action/clarification, select an offered option, type a custom answer directly, or pick `Custom answer…` without stopping the run |
| permission popup | Allow once, decline or allow later requests for this protected session |
| `/btw <question>` | open a separate question popup. Press Esc twice to close. Extra Esc presses are ignored for 950 ms |
| `/sidechat [question\|close\|clear]` | open a parallel read-only split-pane chat about the live task without interrupting or steering workers (`Ctrl+O` toggles focus, `Esc` returns focus) |
| `/extensions [name]` | inspect session skills, project guidance and live JavaScript tools, including their source |
| `/resume [session-id]` | browse and resume a saved session for this project directory from `~/.sessions` |
| `/fork [title\|session-id]` | fork the active (or a chosen) session into a new branch in `~/.sessions` |
| `/sandbox [on\|off\|status]` | enable protection, save local access or report the active policy. No argument enables protection |
| `/network [on\|off]` | show or change shell network access when OS isolation is active |
| `/status` `/cost` `/tasks` | session information, estimated model spend, and live `todo` checklist panel |
| `/proof` | read the latest answer, changes, checks, saved proof path and any advisor notes |
| `/gate` `/agents` `/ledger` `/clear` `/quit` | inspect the mission, clear the transcript or leave |

Editor history, paste handling and line editing come from pi-tui's `Editor`. Prompts persist across sessions in
`~/.bedrock/history.jsonl` (`packages/cli/src/history.ts`, last 1000, owner-only); ↑/↓ recall them. Answers to
questions and secrets stay out of prompt history. If a worker asks a question while you
are typing, a separate field opens. Answer or press Esc to return to your draft at the
same cursor position. Pending pastes stay in that draft.

For example, type `/history parser timezone` to find prompts containing both words, even
across separate lines. Enter loads the selected prompt for editing. A second Enter sends
it. Esc keeps your draft. Prompt history is shared across projects, and a search shows
each distinct prompt once. Searches and inline `/login` arguments are excluded. Arrow
navigation in pi-tui stores up to 100 recent entries. Search can use up to 1,000 prompts
of at most 20,000 characters each.

While the main task says **Stopping…**, you can draft the next prompt. Enter holds it
in the editor until the current step stops. Press Enter again when idle to send it.
Slash commands such as `/status` remain available. Extra Esc presses while stopping leave the original interruption in progress. A pending Ctrl+C confirmation
expires when a turn finishes, including a reply in Side Chat.

A worker question arriving while you search a menu waits for the menu to close. The
menu shows **Question waiting**. Press Esc to leave the menu and answer, or finish your
selection first. Multiple workers take turns asking.

Before anything runs, a full-width welcome screen shows the model, access mode, web tools and the main keys.
Your prompts and steering appear as highlighted `▌` blocks. In both Quick and Mission
Control, `(steering)` marks an instruction submitted during a running turn. The marker
records your input. Check the response and tool output for its effect.

Tool cards show the action, target,
status, time, exit code when available and a short explanation when the model provides one.
Running commands show up to four recent lines. A completed shell call shows the end of its
recorded output. Edits highlight added and removed lines. A `preview` label marks a dry run.
For multiple workers, a colored `w1` or `w2` badge identifies each call. Each worker
continues its own response even when a command or another worker adds a message.
After `/clear`, new text appears without restoring the cleared transcript.

With `--no-tui`, logs show the purpose of a command when provided, its exit status and a short
preview of the output or changed lines.

In Quick, `/status` shows the active model, access, session and current activity.
The latest input appears only when a user message is present in the transcript.

When another round starts, its checks are pending. Open `/checks` for the previous
report until the next result arrives. The gate count and `/progress` only summarize
the active round.

Use `/tools` for expanded output in Quick or Mission Control. Try `/tools code`, `/tools calc.js` or
`/tools error` to filter by tool, target, purpose or status. Arrow keys and PgUp/PgDn scroll the
panel. Esc returns to the transcript. The elapsed time on running tools refreshes each
second even during silence. Each result contains at most 80 preview lines. The panel
uses public labels and output previews and never expands raw argument objects.

The header shows phase, goal, worker model and spend. On narrow screens the phase
and numeric totals take priority over the model name, goal preview and budget meter.
The activity row keeps a rotating indicator and the total elapsed time visible
through long pauses. **Thinking** means Bedrock is waiting for the model.
**Responding** marks the start of a public text block. The detail row indicates
when the first text is still pending, then counts Unicode code points received
in that block. Each worker has its own counter. The transcript updates as text
arrives and the counter refreshes with the clock.

**Composing code** means the model is preparing an edit. **Running** shows the
tool name. **Retrying** times the current recovery from the public retry event.
`/progress` counts these events across workers separately from tool errors. The
counts remain available after the turn and reset on the next one. Private reasoning
and raw tool arguments stay out of the indicator.

When there is room, a signal travels back and forth on a short wire beside the clock.
It indicates ongoing work. Its position says nothing about how much work remains.
The signal gives way to check results, worker counts and controls on small screens.

Use `BEDROCK_REDUCED_MOTION=1 bedrock` for a static dot and a clock that updates once
per second. `BEDROCK_NO_ANIMATION=1` and `TERM=dumb` also select this mode. You can
combine it with `NO_COLOR=1`.

A second row shows the current tool target and purpose or the last completed action. After 12 seconds
without new activity it shows the quiet interval. A heartbeat alone does not reset that clock.

Use `/progress` to see tool calls, successful edits, tool errors, pending tasks and the six most
recent actions. The panel updates while the agent works and resets for a new mission or Quick turn.
Dry runs, failed edits and empty diffs do not count as applied edits. Counts describe tool calls
in the working directory, including a worker's isolated checkout. Use `/proof` for the delivered files.

**Worker checks** show observed command exits. **Recheck** means a file changed after a failure.
**Recovered** means a later run of that command succeeded. **Independent checks** have a separate
section and determine whether a mission can pass.

For missions with checks, the area above the transcript lists milestones and the approaches tried.
The footer shows ledger counts, the access mode (`LOCAL`, `SANDBOX`, or `POLICY ONLY`) and key hints.
In a command panel, arrows move one row and Page Up/Down moves by the visible page, even with
Side Chat open. Home and End jump to the first and last page. Esc closes the panel.
Keep `/tasks`, `/cost`, `/status` or `/checks` open to follow changes while the agent works.
Long descriptions wrap inside panels. Resizing a terminal reflows expanded tool
calls from the stored previews. The page counter counts display rows.
Menus do not require a search
query: arrows and Enter suffice. A Quick chat starts a fresh model conversation when its selected
model changes. Changes to skills or sandbox policy keep the same conversation.

Typing another key or switching between working and idle clears a pending Ctrl+C confirmation.
Two Ctrl+C presses in a picker or question cancel that interaction. The editor sequence starts fresh afterward.
Scrolling reaches the start of a restored conversation. `/clear` only clears the visible transcript.
The status row in Quick shows the conversation count and estimated tokens when space permits.
Esc still closes the current menu, dismisses a suggestion or interrupts active work. In an
interactive `run --no-tui` or `quick --no-tui`, two Ctrl+C presses interrupt work. A single
SIGINT cancels a non-interactive command.

## Rendering rules

Use `NO_COLOR=1 bedrock` to disable terminal colors. Any nonempty value works,
including `0`. Icons, emphasis, keyboard controls and the clock remain available.

- Every line is clipped with pi-tui's ANSI-aware `truncateToWidth`; tests assert no line exceeds the width.
- The transcript collects rows from the bottom until it fills the requested page.
  A large paste can span many pages in either pane. PgUp and PgDn browse it,
  and End returns to the newest output.
- Tool cards update in place using the pair of `workerId` and `toolCallId`. Late progress after completion is ignored.
- The spinner ticks every 125 ms while busy. Timers stop on interruption, completion or exit.

## Testing

Pure renderers are tested as strings (`test/tui.test.ts`). The app is tested on `VirtualTerminal` with real
pi-tui rendering and Editor input (`test/app.test.ts`). For a live check, run under tmux with a scripted
model (see the `tui-components` skill).

### Reproducing the tool panel stress case

```sh
node --conditions=bedrock-source packages/tui/test/tool-reflow.ts
```

The driver formats 300 synthetic Bash cards with 40 output lines each at 74 columns.
One card is still running. It measures eight frames per block, with reuse off, on, on
and off. Replacing card objects outside the timed region prevents row reuse. Each
frame's SHA-256 must match the corresponding frame in every other block.

On one macOS arm64 run with Node 26.15.0, the median of the 14 subsequent frames
per condition was 403.70 ms without reuse and 1.37 ms with reuse. The four first
frames took 402 to 444 ms. Opening a long history still takes work. This stress
case measures only formatting. It excludes model calls and terminal drawing.
Timing varies with machine load and is not a pass criterion.

### Reading failed checks

Failed shell cards use up to three lines to show the first recognizable
diagnostic, compared values or the source location. Unknown formats retain
the last three lines. The plain CLI uses the same selection. Open `/tools bash`
for more context. The exit code comes directly from execution. These display
hints cannot change it.

The 80-line display window keeps nearby lines around a recognized failure
even in the middle of a command result. Each gap is labelled. Live progress
uses a four-line tail. For larger logs the shell tool itself may already have
shortened the result. Its artifact holds the captured output.

### Prompt retention

A partial last line in the JSONL file is skipped. The next submission starts on
its own line. After 2,000 physical records, the next append replaces the file
with at most 1,000 recent prompts, including the new one. Replacement uses a
private file in the same folder. The format stays compatible with previous
versions. The separate append and retention limits were informed by
[Codex message history](https://github.com/openai/codex/blob/9596d6e/codex-rs/message-history/src/lib.rs).

Multiple terminals take turns writing under a short-lived
[SQLite writer reservation](https://sqlite.org/lang_transaction.html).
The empty `history.jsonl.lock` sidecar contains no prompts and can remain after
exit. An interrupted process releases its reservation automatically. A session
can skip saving a prompt if another writer blocks for more than 250 ms.

## Automatic improvement

In Quick or Mission Control, type `/auto-improve 3 Check CSV parsing and add regression tests`.
Bedrock works on the goal, asks the worker model what could improve and sends the suggestion
back for execution and verification. This example produces three deliveries and two reviews.
Tool calls, reasoning events and review replies do not consume rounds. A review has no tools.

A bare `/auto-improve` arms the next prompt. The default of 20 deliveries can require
19 extra model reviews plus the work itself. Choose 1 to 100 rounds in `/settings`.
Use `/auto-improve stop` to cancel, or Esc during work. A failed review, interruption,
budget limit or incomplete response can end the cycle early. In Mission Control the
loop runs on one worker in one workspace. The usual verifier determines the result.
Resuming a saved conversation does not restart unattended work.

Verbose output starts enabled. Tool cards expand the available sanitized preview, up to
80 lines. Scroll the chat or use `/tools` to inspect earlier calls. The activity row shows
effort, counts and time since progress during long waits. Private model reasoning is omitted.
