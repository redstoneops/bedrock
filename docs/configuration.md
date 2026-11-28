# Configuration

Precedence: built-in defaults (`packages/protocol/src/roles.ts#defaultConfig`) < `~/.bedrock/config.yml` <
saved `/model` worker preference < `.bedrock/config.yml` < command-line flags. Choosing a model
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
  workerTurnCap: 120         # --turns
  advisor: true              # --[no-]advisor
  redTeam: true              # --[no-]red-team
  kernel: false              # --kernel
  relentless: false          # --relentless (autonomous never-give-up mode)
budget:
  usd: 20                    # --max-usd; hard limit enforced by the harness
  wallClockMs: 14400000
edits:
  default: hashline          # hashline | str_replace | patch
permissions: standard        # yolo | standard | strict; --permissions
isolation: worktree          # worktree | copy | container; --isolation
network: none                # none | all: shell network in the sandbox; --network, /network on|off
web: full                    # full | search | off: web_search + web_fetch; --[no-]web
containerImage: node:22
memory:
  playbook: true             # recall lessons and reflect at the end
```

Roles resolve to models through pi-ai's catalog. A stale model id degrades to the default role's model, then
to any available model; an empty catalog is an error. `requireDifferentFamily` drops same-provider
fallbacks for that role.

`bedrock models`, `/model`, and session startup refresh configured catalogs from the provider.
Live discovery covers OpenAI (API key or ChatGPT sign-in), OpenAI Codex (subscription),
Anthropic (API key), DeepSeek, Gemini, and providers with a native pi-ai refresh hook. Other
providers and failed requests fall back to the bundled catalog. New IDs can be selected before
the bundled catalog is updated. When a provider omits pricing, Bedrock marks it unknown:
dollar estimates and limits cannot account for those calls. See
[ADR-0012](adr/0012-live-model-catalog.md).

`--max-attempts` (default 3) is the total number of workers across all rounds.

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

Project-local skills live in `<workspace>/.agent/skills/<name>/SKILL.md` (with `.agents/skills/` as a
fallback discovery root). Global user skills live in `~/.bedrock/skills/<name>/SKILL.md`.
When resolving a skill by name (`--skill <name>` or `/skill`), Bedrock checks `.agent/skills/` first,
then `.agents/skills/`, then `~/.bedrock/skills/`.

`bedrock skills add [--local] <path>` or `/skills add [--local] <path>` copies a Markdown file (or a
directory's `SKILL.md`) into `.agent/skills/<name>/SKILL.md` (when `--local` is passed or `.agent/`
already exists in the workspace) or `~/.bedrock/skills/<name>/SKILL.md`. Optional YAML frontmatter
supplies `name` and `description`. Names must be lowercase kebab-case; files are limited to 24 KiB.
Installation neither copies companion scripts nor executes anything. Inspect a skill before adding it.

During missions, `scout` automatically surfaces `.agent/skills/` summaries in worker briefs, agents
can record reusable workflows with `save_skill`, and `reflectSkill` can distill passed missions into
`.agent/skills/<name>/SKILL.md` when `.agent/` is present. Explicitly selected skills (`/skill` or up
to three `--skill <name>` flags) send their full body as guidance without changing tools, permissions,
or verification. See [ADR-0010](adr/0010-opt-in-local-skills.md).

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
index summary in `~/.sessions/projects/<hash>/index.jsonl` alongside a stripped, middle-truncated,
gzip-compressed conversation snapshot in `~/.sessions/projects/<hash>/data/<sessionId>.json.gz` so
large histories stay small across many runs and processes.

- Running `bedrock --resume` (or `bedrock quick --resume`) inside a project directory opens an
  interactive picker listing every saved session for that directory. Headless `bedrock quick --no-tui --resume`
  continues the latest quick session, and `bedrock run --resume` restores mission archive checkpoints.
- `/resume [session-id]` and `/fork [title|session-id]` browse, switch to, or branch sessions inside TUI;
  `bedrock sessions [--all]` lists saved sessions and `bedrock fork [session-id]` forks from the shell.
