# Skills and project context

Keep rules that apply to every task in `AGENTS.md`. Put repeatable procedures in a skill and select one
when you need its steps. A skill can suggest checks. Only the [gate](gate.md) decides whether a mission
passes its checks.

## Start with a built-in skill

All four guides ship with the CLI. You can read their full instructions before using them.

| Skill | Use it to |
| --- | --- |
| [`repo-map`](../packages/cli/skills/repo-map/SKILL.md) | Trace an entry point to its owner and find the smallest baseline check. |
| [`test-first`](../packages/cli/skills/test-first/SKILL.md) | Demonstrate a failing assertion and rerun it under the same conditions after the fix. |
| [`debug-regression`](../packages/cli/skills/debug-regression/SKILL.md) | Isolate the cause of a failure and leave enough evidence to resume the investigation. |
| [`pr-review`](../packages/cli/skills/pr-review/SKILL.md) | Review a branch against its base and tie findings to lines, inputs and consequences. |

```sh
bedrock skills list
bedrock quick --skill repo-map "Trace how the CLI turns a goal into a gate"
bedrock run --skill debug-regression --skill test-first \
  --goal "Fix the parser's handling of an empty final field" --gate "npm test"
```

Use a gate command that exercises the requested behavior in your project. Quick mode runs without a gate.
The CLI accepts up to three distinct `--skill` values. In the terminal UI, `/skills` lists available skills
and their sources. Use `/skill` to open the picker, `/skill test-first` to switch to one guide, or
`/skill off` to clear the selection. Make changes between turns.

## Where Bedrock looks

When two guides have the same name, the first location wins.

1. `.agents/skills/<name>/SKILL.md` in the workspace
2. `.bedrock/skills/<name>/SKILL.md` in the workspace
3. `~/.bedrock/skills/<name>/SKILL.md` or `$BEDROCK_HOME/skills/<name>/SKILL.md`
4. The built-in guides shipped with the CLI

Bedrock ignores the legacy singular `.agent` directory. Move the guides you want to keep into
`.agents/skills/`. Check names for collisions before moving files.

Mission planning lists project skill names, paths and short descriptions. Workers may open relevant
project files. Explicit selection includes the Markdown text in the model's instructions, which also
works for a local guide unavailable inside an isolated worktree. Review project instructions and
selected guides before sharing a workspace with a provider.

## Add a project guide

Save a file such as `check-csv.md` with a short description and reproducible steps.

```md
---
name: check-csv
description: Verify CSV imports after changing a field parser.
---

1. Import a fixture ending in a trailing comma and confirm the final field is empty.
2. Import a quoted comma and compare the exact field count with the fixture.
3. Run the CSV integration tests and record the command, exit code and any skipped cases.
```

```sh
bedrock skills add --local ./check-csv.md
bedrock skills list
bedrock quick --skill check-csv "Check the importer against the project fixtures"
```

Pass a single file to install just the main document. Pass a directory to install
`SKILL.md` and Markdown documents under `references/`, including nested references.
Each file must fit in 24 KiB. Hidden files and scripts are omitted. Linked paths are
rejected. The initial prompt includes the document path so the worker can follow
relative links on demand. It does not preload the reference text.

Use a lowercase kebab-case name of at most 64 characters matching
the installed folder. Without `--local`, the installer uses the project's `.agents/skills/` when
`.agents/` exists and the user store otherwise. The UI accepts `/skills add --local ./check-csv.md`.

The installer refuses duplicate names at the destination. By default the [`save_skill` tool](tools.md) writes to
`.agents/skills/` and requires an explicit `overwrite: true` to replace a document. After a passing mission,
reflection can add a guide when enabled and the workspace already uses `.agents/`. It leaves existing
documents intact. Review generated instructions before committing them.

## Use a skill immediately

An agent can call `save_skill` with a kebab-case `name`, a short `description`,
a Markdown `body` and `scope` set to `session` or `project`. Session recipes
travel with the saved conversation. Project recipes are source files and
follow normal worktree review. Use `use_skill({})` to list current recipes
and `use_skill({"name":"check-cents"})` to load a recipe into the next turn.
The tool looks in the session, then `.agents/skills`, then `.bedrock/skills`.
Session recipes are visible in `/extensions`. Markdown is guidance. Loading
it never runs commands. Each document is limited to 24 KiB.

## Keep project context small

Quick sessions and missions read the following files at startup in the order shown.

| File | Suggested contents |
| --- | --- |
| `AGENTS.md` | Repository conventions and required checks |
| `.agents/CONTEXT.md` | Architecture notes or workflows shared across tools |
| `.bedrock/CONTEXT.md` | Local commands, environment constraints or Bedrock-specific guidance |

Each file contributes up to 12,000 bytes of text, with a marker when truncated. Bedrock skips linked
paths, directories, unreadable files and content with NUL bytes. Missions also consult `CLAUDE.md`,
`README.md`, `CONTRIBUTING.md`, `.cursorrules` and `.github/copilot-instructions.md`.
Run `bedrock scout` to inspect the file list. These instructions can reach the configured model.
Keep credentials and private data out of them.
