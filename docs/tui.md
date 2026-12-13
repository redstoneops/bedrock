# Mission Control

Code: `packages/tui/src/`. Built on `@earendil-works/pi-tui` (ADR-0007).

| File | Role |
| --- | --- |
| `view.ts` | `MissionView`: a pure projection of `BedrockEvent`s (strategy, workers, transcript, tool cards, gate rows, ledger, proof) |
| `render.ts` | pure rendering: `renderMission(view, width, height)` plus the panes; Markdown for assistant text |
| `app.ts` | `MissionApp`: `TuiMainScreen` + cockpit component + pi-tui `Editor`, keys and slash commands |
| `picker.ts` | Searchable pi-tui dropdown used for commands, providers, login methods, models and skills |
| `virtual-terminal.ts` | an in-memory `Terminal` that replays pi-tui output into a screen buffer, for tests |

## First session

Run `bedrock` to open Mission Control. Check the **Access** row before submitting work.
Local access is the default. Commands run as your user without approval. Use `/sandbox on`
to enable protection for this project. See [Integrity and security](security.md).

Type `/` to see suggestions, or press Ctrl+P and search by name or description. Arrow keys
move, Enter selects, Ctrl+U clears a search and Esc closes it. Search accepts multiple
terms. Try `/help provider` for a shorter list, or `/shortcuts` for keyboard controls.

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

## Layout

Mission Control keeps one unified full-width layout from the welcome screen through active execution and
proof of work (never jumping to a cramped split sidebar):

```
⠴ Bedrock · execute · <goal>                                        $0.42 / $20.00 · 1m12s
status line (live activity, milestone bar, round, workers, turn, pending question)
MILESTONES ▰▰▱▱▱ 1/2  ✓ M1 lexer  ○ M2 parser
APPROACHES (2)  ✗ 1.1 direct fix  ◐ 2.1 reproduce first
GATE 3/4  ✓ build 0.1s  ✗ test_unicode  ✓ holdout 🔒
──────────────────────────────────────────────────────────────────────────────────────────
  ▌ <your prompt>
  Reading the lexer first…
  ● $ npm test +0 -0
  ✔ verification · PASSED (3/3 visible, 1 holdout)
LEDGER  facts 4 · hyp 1 open · evidence 9 · risks 0 · next: widen
┌ editor ─────────────────────────────────────────────────────────────────────────────────┐
```

After a mission finishes, the proof of work card renders inline at the bottom of the transcript and stays
in scrollback. Detail drawers open cleanly below the HUD on demand (`Ctrl+K` agents, `Ctrl+L` ledger,
`Ctrl+B` strategy/gate sidebar).

## Keys

| Key | Action |
| --- | --- |
| Enter | send: a new mission goal when idle, steering while busy, an answer when asked |
| Esc | interrupt the mission (or decline a question) |
| Ctrl+C | press twice within 1.5 seconds to interrupt work, or quit when idle. The first press only shows a hint |
| Ctrl+K / Ctrl+L / Ctrl+B | agent hub / ledger pane / detailed strategy & gate drawer |
| `/relentless` | toggle autonomous never-give-up mode |
| PgUp / PgDn / End | scroll the transcript back; End (or sending anything) follows the live end again |
| Ctrl+P | open the command picker; use arrows and Enter or type to filter |
| Tab | complete a slash command |
| `/help [topic]` / `/shortcuts` | search commands or display keyboard controls |
| `/cheering-goal <task>` | start a mission with advisor updates in either layout |
| `/checks` | inspect status and duration of recorded verification checks |
| `/goal <task>` | start a verified mission; not available in quick mode |
| `/plan [task]` | without an argument, inspect the latest recorded strategy; with a task, preview the local workflow without running a model or editing files |
| `/login [provider] [oauth\|api-key]` | open the provider/method pickers or connect directly; secrets are entered without echo |
| `/logout [provider]` | pick or name a saved credential to remove |
| `/providers [query]` | search by name or method, then choose a model or sign in |
| `/model [provider\|provider/model\|auto]` | choose the global model across all roles (saved in `~/.bedrock/settings.json` for future sessions and shown in the header & welcome card) |
| `/skills [add <path>]` | list or install local Markdown skills |
| `/skill [name\|off]` | pick, select or disable a skill for this session |
| interactive `ask` prompt | when an agent asks for action/clarification, select an offered option, type a custom answer directly, or pick `Custom answer…` without stopping the run |
| permission popup | Allow once, decline or allow later requests for this protected session |
| `/btw <question>` | ask about the current work from the visible transcript; answered by a separate model call, never steered into the workers |
| `/sidechat [question\|close\|clear]` | open a parallel read-only split-pane chat about the live task without interrupting or steering workers (`Ctrl+O` toggles focus, `Esc` returns focus) |
| `/resume [session-id]` | browse and resume a saved session for this project directory from `~/.sessions` |
| `/fork [title\|session-id]` | fork the active (or a chosen) session into a new branch in `~/.sessions` |
| `/sandbox [on\|off\|status]` | enable protection, save local access or report the active policy. No argument enables protection |
| `/network [on\|off]` | show or change shell network access when OS isolation is active |
| `/status` `/cost` `/tasks` | session information, estimated model spend, and live `todo` checklist panel |
| `/proof` | open the latest proof, its relative path and any advisor notes |
| `/gate` `/agents` `/ledger` `/clear` `/quit` | inspect the mission, clear the transcript or leave |

Editor history, paste handling and line editing come from pi-tui's `Editor`. Prompts persist across sessions in
`~/.bedrock/history.jsonl` (`packages/cli/src/history.ts`, last 1000, owner-only); ↑/↓ recall them. Answers to
questions and secrets are never recorded.

Before anything runs, a full-width welcome screen shows the model, access mode, web tools and the main keys.
In the transcript, your prompts and steering appear as highlighted `▌` blocks; tool calls are compact cards
(`●` status, a glyph per tool type, red exit codes, the first output line); with several workers each line
carries a colored `w1`/`w2` badge. Verification results stand out in green or red, and the proof of work is
a framed card.

The header shows phase, goal, worker model, a spend bar and elapsed time. The line below shows live activity:
milestone progress, round, running workers and turn, and the tool running right now with its duration. The
left pane lists milestones with a progress bar and the approaches tried; the footer shows ledger counts, the
access mode (`LOCAL`, `SANDBOX`, or `POLICY ONLY`) and context-sensitive key hints.
Command panels scroll with arrows or Page Up/Down and close with Esc. Menus do not require a search
query: arrows and Enter suffice. A Quick chat starts a fresh model conversation when its selected
model changes. Changes to skills or sandbox policy keep the same conversation.

Typing another key or switching between working and idle clears a pending Ctrl+C confirmation.
Esc still closes the current menu, dismisses a suggestion or interrupts active work. In an
interactive `run --no-tui` or `quick --no-tui`, Ctrl+C also requires two presses. A single
SIGINT cancels a non-interactive command.

## Rendering rules

- Every line is clipped with pi-tui's ANSI-aware `truncateToWidth`; tests assert no line exceeds the width.
- The transcript renders from the end until the pane is full, so long missions stay cheap.
- Tool cards are updated in place by `toolCallId` (running → done), never duplicated.
- The spinner ticks every 250 ms only while busy; differential rendering rewrites only changed lines.

## Testing

Pure renderers are tested as strings (`test/tui.test.ts`). The app is tested on `VirtualTerminal` with real
pi-tui rendering and Editor input (`test/app.test.ts`). For a live check, run under tmux with a scripted
model (see the `tui-components` skill).
