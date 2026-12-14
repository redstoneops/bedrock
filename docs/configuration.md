# Configuration

Precedence: built-in defaults (`packages/protocol/src/roles.ts#defaultConfig`) < `~/.bedrock/config.yml` <
saved `/model` preference < `.bedrock/config.yml` < saved project `/sandbox` choice < command-line flags. Choosing a model
in the TUI changes the current session immediately; the saved preference in `~/.bedrock/settings.json`
is subject to project config and flags on the next launch. `/model auto` clears it.
Unknown config keys produce a warning. Loader:
`packages/cli/src/config.ts`.

```yaml
roles:
  default: anthropic/claude-sonnet-5          # any provider/model from `bedrock models`
  roles:
    worker:     { model: anthropic/claude-opus-5-5, effort: high, fallback: [openai/gpt-5.5] }
    scout:      { model: anthropic/claude-haiku-4-5, effort: low }
    strategist: { effort: high }
    advisor:    { model: openai/gpt-5.5, effort: medium }
    verifier:   { effort: high, requireDifferentFamily: true }
    judge:      { requireDifferentFamily: true }
    red_team:   { model: google/gemini-3.8-flash, requireDifferentFamily: true }
    reflector:  { effort: medium }
loop:
  maxParallelWorkers: 4      # per round; --parallel
  # workerTurnCap: 120       # optional, like --turns
  advisor: true              # --[no-]advisor
  redTeam: true              # --[no-]red-team
  kernel: false              # --kernel
  relentless: false          # --relentless (autonomous never-give-up mode)
budget:
  usd: 20                    # --max-usd; hard limit enforced by the harness
  # wallClockMs: 14400000    # optional four-hour ceiling
edits:
  default: hashline          # hashline | str_replace | patch
permissions: standard        # this example enables protection. The default is yolo.
isolation: worktree          # worktree | copy | container; --isolation
network: none                # none | all: shell network in the sandbox; --network, /network on|off
web: full                    # full | search | off: web_search + web_fetch + browser; --[no-]web
containerImage: node:22
memory:
  playbook: true             # recall lessons and reflect at the end
```

The CLI checks limits before starting a mission. Pass positive whole counts to
`--turns`, `--max-attempts`, `--attempts` and `--parallel`. Fractional hours and
dollar amounts work, for example `--hours 0.25 --max-usd 0.30`. A blank amount
is invalid. An explicit `--max-usd 0` keeps the zero budget. The duration must
round to at least one millisecond.

Roles resolve to models through pi-ai's catalog. A stale unpinned cloud model ID falls back to the default
cloud model, then to an available cloud provider. An empty catalog is an error.
`requireDifferentFamily` drops same-provider fallbacks for that role. Local models stay pinned.

`--model` and `/model` pin a selection. Use `pinned: true` in a role to request
the same catalog check. If a selected model is missing or its provider is unavailable,
the run stops before substituting another model. Inspect `bedrock models` to choose
an available ID. Single-role calls keep the selection on failure unless automatic
rotation is enabled with `--relentless`. See [worker recovery](loop.md#following-a-failed-check).

`bedrock models`, `/model`, and session startup refresh configured catalogs from the provider.
Live discovery covers OpenAI (API key or ChatGPT sign-in), OpenAI Codex (subscription),
Anthropic (API key), DeepSeek, Gemini, and providers with a native pi-ai refresh hook. Other
providers and failed requests fall back to the bundled catalog. New IDs can be selected before
the bundled catalog is updated. When a provider omits pricing, Bedrock marks it unknown:
dollar estimates and limits cannot account for those calls. See
[ADR-0012](adr/0012-live-model-catalog.md).

By default, missions have no fixed turn, round or elapsed-time limit. The
USD budget still applies. Set `--turns` per worker, `--max-attempts` across
rounds or `--hours` for elapsed time. The Lab keeps finite evaluation budgets.
See [long sessions](loop.md#long-sessions) for context recovery and stop rules.

## Shell access

The default is **local access**. Commands run as the current OS account with network access
and no permission popups. Use this mode only with tasks and repositories you trust.

- `bedrock --sandbox` enables protection for one launch. It also works with `run` and `quick`.
- `/sandbox` or `/sandbox on` enables protection for this project, including future sessions.
  `/sandbox status` reports the current mode. `/sandbox off` saves local access.
- `--no-sandbox` and its alias `--dangerously-skip-permissions` select local access for one launch.
- `sandbox: true` in YAML enables the protected policy. `permissions: strict` also denies shell
  calls. A project file cannot explicitly switch protected user settings to local access.
- `--network none` or `--isolation container` implies a protected policy. `--network all`
  enables network inside a sandbox. Use `--no-web` to disable the separate web tools.

Project choices live in `~/.bedrock/projects/<sha256-of-real-workspace-path>.json`.
`BEDROCK_HOME` relocates that directory. A protected policy uses Seatbelt on supported
macOS hosts or a configured container. Otherwise the TUI shows **POLICY ONLY**.
Read [Integrity and security](security.md) before running unfamiliar code.

## Local models

Start a server on your machine with a chat model that supports tool calls and streaming.
Pick its model in the terminal or list the IDs from the command line. These routes require
a server that accepts requests without authentication.

| Server | Address | Model picker | List from a shell |
| --- | --- | --- | --- |
| [Ollama](https://docs.ollama.com/api/openai-compatibility) | `127.0.0.1:11434` | `/model ollama` | `bedrock models ollama` |
| [LM Studio](https://lmstudio.ai/docs/developer/openai-compat) | `127.0.0.1:1234` | `/model lmstudio` | `bedrock models lmstudio` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | `127.0.0.1:8080` | `/model llama-cpp` | `bedrock models llama-cpp` |

For a single run, copy the full `provider/model` reference from the list into
`bedrock quick --model <provider/model> "Summarize this project"`. A selection in `/model`
persists across launches. Use `/model auto` to clear it.

Bedrock queries the selected server's `/v1/models` and uses `/v1/chat/completions` for text
and tools. It skips obvious embedding, reranking and cloud-tagged models. The catalog cannot
prove tool support or where a server runs inference. Choose a model hosted on your own machine
if that matters. When context size is absent, Bedrock budgets 8,192 tokens. Its local cost
counter excludes hardware and electricity.

Local roles never rotate to another provider on failure. Set the global model to run all roles
locally. Per-role overrides can still assign other roles to cloud providers. Web tools and
sandbox network permissions have their own settings. See [ADR 0017](adr/0017-local-models.md).

## Provider authentication

Use `bedrock providers` to see which providers support interactive OAuth, API keys, or ambient
credentials. Sign in with `bedrock login openai oauth` (ChatGPT), `bedrock login anthropic oauth`
(Claude), or `bedrock login deepseek api-key`. OAuth access depends on your account and provider.
`bedrock logout <provider>` removes the local credential; it does not revoke upstream tokens or
unset environment variables.

Keys and tokens live in `~/.bedrock/auth.json` (owner-only, not encrypted). Keep `BEDROCK_HOME`
outside the project. Only run trusted code when shell or verification commands run without OS
isolation. See [ADR-0009](adr/0009-local-provider-credentials.md).

## User and project skills

Use `/skill` or pass up to three `--skill <name>` flags. Bedrock checks `.agents/skills/`,
`.bedrock/skills/`, the user store under `~/.bedrock/skills/` and then its built-in guides.
Use `bedrock skills add --local ./SKILL.md` to install a project guide. Both quick sessions and
missions also read `AGENTS.md`, `.agents/CONTEXT.md` and `.bedrock/CONTEXT.md`. See
[skills and project context](skills.md) for limits and migration.

## Environment

| Variable | Effect |
| --- | --- |
| provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) | credentials, read by pi-ai |
| `BEDROCK_HOME` | overrides the directory for user config, authentication, skills and preferences (default `~/.bedrock`) |
| `BEDROCK_SESSIONS_DIR` | overrides the global cross-process session directory (default `~/.sessions`) |
| `BEDROCK_SCRIPT=file.json` | replace every model with a scripted one (demos and tests only) |
| `BRAVE_SEARCH_API_KEY` | enables the `--web` option; consumed by the host and not passed to child processes |
| `PYTHON` | interpreter for the kernel (default `python3`) |

## Global sessions (`~/.sessions`)

Every interactive and headless session (`bedrock`, `bedrock run`, `bedrock quick`) records a compact
index summary in `~/.sessions/projects/<hash>/index.jsonl` and a gzip snapshot in
`~/.sessions/projects/<hash>/data/<sessionId>.json.gz`. Quick retains all public text, including
multiline prompts, tool arguments and tool results received by the agent. Provider signatures,
private thinking, binary images and system prompts are excluded. Missions retain their editable
goal and public transcript across retries. Picker previews stay short. Earlier releases may
already have discarded text, which cannot be recovered from those snapshots.

These local files may contain sensitive project data. Keep the directory private. Sessions remain
until removed unless an embedding application specifies a retention limit. Long sessions use
more disk space. In Quick, `/compact` saves a message boundary. `/context full` removes that boundary.
Both leave the original conversation available to `/resume` and `/fork`.

- Running `bedrock --resume` (or `bedrock quick --resume`) inside a project directory opens an
  interactive picker listing every saved session for that directory. Browsing a Quick chat is
  read-only and needs no provider. With a prompt, `bedrock quick --resume "continue"` appends
  to the latest Quick chat in that project, both in the terminal and with `--no-tui`. It starts
  a fresh chat when the project has none. `bedrock run --resume` restores mission archive checkpoints.
- Quick estimates context size from compacted messages when the original token counts are
  unavailable. If a provider rejects a turn, Quick records `failed` and headless runs exit 1.
  An interrupted headless run exits 130.
- `/resume [session-id]` and `/fork [title|session-id]` open the selected session in its own mode.
  Switching between Quick and Mission Control keeps selected skills and waits for input.
  The original command line prompt runs only once.
- Each new mission gets its own archive. After resuming an unfinished mission, press Enter to
  continue under the same session ID. Changing the goal starts a separate mission. Use `/fork`
  to give an alternative a title and a link back to the original session.
- Quick previews show recent prompts, answers and tool names. A partial fork keeps the preview
  and turn count within the chosen message range. Saved terminal notices stay out of new turns.
- Quick records the outcome of each turn, including interruption. Resuming keeps the existing
  cost and adds new spend. A fork inherits the conversation and starts its own cost counter.
  A `ses_` identifier in `/fork` must match a single saved session in this project.
- `bedrock sessions [--all]` lists saved sessions and `bedrock fork [session-id]` forks from the shell.

## Interactive preferences

Use `/settings` in Quick or Mission Control. The display choice, default number of
auto-improvement rounds and requested worker effort are stored in `~/.bedrock/ui.json`
(or in `BEDROCK_HOME`). Project role configuration takes precedence on the next launch.
The model determines which effort levels are available. Use `/effort status` to inspect
the active model and `/effort` to change it between turns. Access changes keep their
existing project and session scopes.
