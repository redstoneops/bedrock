# Integrity and security

## Default access

**Bedrock runs locally with the current user's permissions by default.** Shell commands can
reach files outside the workspace and use the network without an approval prompt. A worker
can modify or delete files your account can write. Bedrock does not elevate OS privileges.
Use local access only with trusted projects, instructions and tools.

For one protected invocation run `bedrock --sandbox`, `bedrock run --sandbox --goal "..."` or
`bedrock quick --sandbox`. In the TUI, type `/sandbox` or `/sandbox on` to keep the protected
policy for this project. `/sandbox status` reports the current policy and approval state.
`/sandbox off` saves local access. Change access only between turns. The welcome screen and
footer identify the active mode. See [configuration](configuration.md#shell-access) and
[ADR 0018](adr/0018-local-access.md) for precedence and storage.

| Policy | Worker behavior |
| --- | --- |
| `yolo` (default) | Local shell, unrestricted network and no approval prompts. The built-in private file and evidence rules still apply to requests routed through the policy. |
| `standard` | Allow normal workspace reads, writes and commands. Ask before destructive shell operations and unclassified tools. Deny structured writes outside the workspace. |
| `strict` | Deny shell calls. Ask for reads and other operations checked by the policy. |

The TUI can allow one request, decline it or approve later requests for this session.
Re-enabling the sandbox clears automatic approval. In the protected CLI, a tool request
that needs a human is declined when no interactive approval handler is available.
A question from the agent is separate from a permission request. Esc cancels a prompt or
interrupts an active task. In the TUI editor, Ctrl+C twice clears the draft and four times exits.

`--no-sandbox` and `--dangerously-skip-permissions` explicitly select local access for one run.
They do not disable gate checks, log redaction, workspace scoping of structured file tools
or the separate configuration of web tools.

Background commands use the same shell policy and timeout as foreground commands.
Detached work cannot approve permission or network changes. The browser uses a
temporary Chrome profile, blocks service workers and direct networking, and requests
public same-host HTTPS resources through the harness only during actions. Never submit
credentials, private HTML or sensitive values to the agent. Arguments and page content
can enter model context and saved chat history. See [the tool limits](tools.md#web-research).

## OS sandbox (`seatbelt.ts`, `sandbox.ts`)

With protection enabled, macOS uses `/usr/bin/sandbox-exec` when available. The Seatbelt
profile allows broad reads so installed toolchains work. It restricts writes to the
workspace and temporary roots, with additional exclusions for protected material. Shell
network starts disabled. A network-related failure can prompt for a retry with access.
`/network on` or `--network all` enables access explicitly. Grants are recorded in the audit.

With `--isolation container` and a configured `containerImage`, shell commands run through
Docker. Without a container image or Seatbelt, **POLICY ONLY** means that Bedrock's tool
policy is active but there is no OS-level restriction on shell files or network.

The worker shell policy does not isolate Bedrock itself. Gate commands and explicitly
loaded `--extension` modules run on the host. Inspect those programs before using them. Separate
worktrees help review changes but do not restrict what a local command can access.

`runAsync` streams output, kills the whole process group on abort or timeout, and never blocks the event loop.

[Live tools](extensions.md) execute in a separate QuickJS guest with JSON input and
output. Project manifests are read as local data. Their descriptions, guidance and
results may influence the model. Review definitions in `/extensions` before using
unfamiliar projects. Never put credentials in tool definitions, skill text or inputs.

## Secrets (`redact.ts`)

Provider keys, GitHub/AWS/Google/Slack tokens, JWTs, private keys, `*_TOKEN=`/`*_SECRET=` assignments and
`Authorization:` headers are redacted from captured command output and audit records.
Bedrock keeps its credential store outside the workspace. Private path checks and pattern
matching reduce accidental disclosure. They cannot keep secrets safe from arbitrary
programs running with the same local account.

## Audit (`audit.ts`)

Every shell decision (allowed or denied, executed or not) is appended to `.bedrock/audit.jsonl`.

## Integrity

- The `protect-gate` rule denies structured writes to gate and holdout material. Seatbelt protects these paths when active.
- The diff monitor flags test edits, skipped tests and rewritten assertions; critical findings block a pass.
- L4 red team reviews passing candidates for gamed checks.
- Refinement cannot touch the gate, verifier, integrity rules or evals.
- The lab measures false completion with holdouts the mission never sees.

## Not yet implemented

Linux Landlock/bubblewrap wrapping, a network proxy for host allowlists, and dual-LLM quarantine of
untrusted content are designed (PRD §7) but not built. On Linux today, set `containerImage` and use `--isolation container`.
