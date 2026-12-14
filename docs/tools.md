# Tools

Code: `packages/tools/src/` (generic tools) and `packages/core/src/tools.ts` (gate- and kernel-aware tools).

| Tool | File | Notes |
| --- | --- | --- |
| `read` | `files.ts` | numbered lines under a `¶path#TAG` header; windows via offset/limit; tag covers the whole file |
| `code` | `code.ts` | create a new file or apply a batch of exact replacements to one tagged file, with optional preview |
| `outline` | `outline.ts` | structural symbol and line-range outline across TypeScript/JS/Python/Rust/Go/Markdown |
| `write` | `files.ts` | new files need no tag; replacing a file requires its current tag |
| `edit` | `files.ts`, `hashline.ts` | hashline patches (`PUT`, `CUT`, `INS.PRE/POST`) against original line numbers; recovers missing top-level tag from inline `LINE#TAG` anchors |
| `str_replace` | `patch.ts` | one exact, unique occurrence; reports line numbers on ambiguity and closest lines when missing |
| `apply_patch` | `patch.ts` | Codex grammar; exact, then trailing-whitespace, then whitespace-insensitive hunk matching |
| `compute` | `compute.ts` | sandboxed Python (`math`, `fractions`, `decimal`, `itertools`, `statistics`, `heapq`, `bisect`, `re`) or Node `BigInt` evaluator |
| `create_extension` | `live.ts` | register a named [JavaScript tool or instructions](extensions.md) for a session or project, with an optional test before activation |
| `use_skill` | `skill-tool.ts` | list or read current session and project skills by name |
| `save_skill` | `skill-tool.ts` | saves a session skill or writes validated kebab-case `SKILL.md` into `<workspace>/.agents/skills/<name>/SKILL.md` and preserves existing [skills](skills.md) unless `overwrite: true` |
| `artifact` | `artifact-tool.ts` | page or grep a stored output by `art_…` handle |
| `grep` / `find` / `ls` | `grep.ts`, `search.ts` | grep streams ripgrep JSON with a built-in fallback. File discovery uses a directory walker |
| `task` | `background.ts` | list, inspect, wait for or stop background commands and subagents |
| `bash` | `bash.ts` | sandboxed, non-blocking, streams partial output, abortable, surfaces key compiler/test errors above truncated output with artifact handle |
| `todo` / `ask` | `todo.ts` | checklist; non-terminating human prompt (choose among suggested `options` or enter a custom reply; returns "no human available" in autonomous mode) |
| `ledger` / `finish` | `ledger-tool.ts` | facts/hypotheses/decisions/risks/questions; the worker's final claim |
| `checks` | `core/tools.ts` | visible gate checks; each run is an evidence entry bound to a tree hash |
| `subagent` | `core/subagent.ts` | delegate a side task to a fresh agent; 2 concurrent, 16 per run (max 60 turns), no nesting |
| `python` | `core/tools.ts` | persistent kernel (`loop.kernel: true`, `--kernel`, or auto in `--hours`/`--relentless` when `python3` exists) |
| `web_search` | `web.ts`, `web-sources.ts` | arXiv, GitHub, Stack Overflow, Wikipedia, npm (+ Brave with a key) |
| `browser` | `browser.ts` | drive a disposable Chromium page with accessibility snapshots, element references and keyboard input |
| `web_fetch` | `web.ts` | public HTTPS pages as readable text; redirects re-checked; `--web-host` restricts hosts |

## Searching a project

A new run creates a local ledger. The root `ls` omits `.bedrock/` when it contains only
generated state. Project settings, skills and other custom files keep the directory visible.
Broad searches skip `.bedrock`, Git internals, dependencies and common build directories,
even with `glob: "**/*"`. Set `path` to a specific directory to inspect it directly.

For `find`, a filename pattern such as `*.ts` searches every directory. Use `./*.ts` to
restrict the search to one level or `src/**/*.ts` for a path pattern. Set `hidden: true` to
include project dotfiles. A page ends at `maxResults` (500 by default) or about 40 KB. Keep
the filters and pass the suggested `offset` to continue. An invalid search root returns an
error. An incomplete scan reports skipped directories.

For `grep`, `maxResults` counts matching lines or distinct files in `filesOnly` mode.
Matches use `path:line:text`. Context uses `path-line-text`. A long line shows an
800-character window around its first match. Narrow the path or pattern when the
response reaches its 40 KB or 400 line limit. Bedrock reads [ripgrep JSON
events](https://docs.rs/grep-printer/latest/grep_printer/struct.JSON.html) until the
result budget is full. The built-in fallback uses JavaScript regular expressions,
skips hidden paths when walking directories and reports skipped files over 10 MiB.
It does not implement Git ignore rules or all ripgrep patterns.

For large files, `outline` scans the full text up to the same 10 MiB input limit as `read`.
Both tools return the same tag. Filter declarations by a case-insensitive `query`, then
pass the suggested `offset` to continue. The offset is a zero-based source line, so
`read` can open the same location. A page contains up to 200 declarations by default
and stays within 300 lines and 24 KB. Detection uses simple line patterns. For method signatures it follows
up to ten lines of parameters, including typed callbacks. It can miss long signatures,
comments or complex literals. Confirm the surrounding code with `read` before changing it.

## Combining hashline edits

Use one section per file in `edit`. All operations in that section use the original line
numbers. For example, a replacement of lines 4 through 7 accepts `INS.PRE 4` and
`INS.POST 7`. Put any inner insertion directly in the new text. Repeated paths and
ambiguous inner anchors reject the full plan before it writes any files.

Use `¶path#TAG` for every section to avoid ambiguity with arrays in code. Legacy
`[path#TAG]` headers are accepted. An untagged bracket line inside a patch body
remains source text unless it looks like a left-aligned path followed by another
operation.

Hashline edits keep the line endings of surviving rows, including in files with
both CRLF and LF. Insertions follow the ending of their anchor. A nonempty
result keeps the original UTF-8 byte order mark. A patch ending in a
single newline terminates its last row. A second newline adds an explicit blank row.
Deleting all rows leaves an empty file.

Run `npx vitest run packages/tools/test/line-endings.test.ts` to compare 1,280
edits with independently constructed byte splices. The grid covers each row
and operation on a five-row document, all 32 line-ending patterns and both
choices for the byte order mark. See the [batch recovery rules](../packages/tools/README.md)
if a multi-file edit encounters a write error.

## Reviewing changes

`write`, `edit`, `str_replace` and `apply_patch` count additions and deletions directly
from the displayed patch. A redundant `edit` reports zero changes and leaves the file
untouched. When both versions have content and the diff search would exceed 3,000
line additions plus deletions, these tools show a labeled full replacement. The counts
then include every line of both versions, including any unchanged rows.

## Reading command results

On a failed command with truncated output, `Key errors` includes the first
recognizable failure and nearby comparison values or source location, within
the existing limit of 12 digest lines. The digest omits terminal escape
sequences. Use the artifact for the captured output in its original order.

The default Bash tool uses `pipefail`, including under Seatbelt and inside containers.
If a test fails in `node --test | tail -20`, the tool returns a failure. Run checks directly
for the clearest output and to enable [automatic retest feedback](loop.md#following-a-failed-check).
Explicit alternatives such as `/bin/sh` keep their native options.
A command cancelled before launch returns 130 and the audit records it as unexecuted.
A process terminated by a signal reports the signal and a nonzero result.

## Editing with `code`

A successful `write`, `code` or `edit` returns a fresh `¶path#TAG` header above the diff.
Use that header for your next change to the same file. Each single-file result carries
`details.tag`. For a batch, `edit` includes a `details.tags` map keyed by workspace path.
A preview leaves the previous tag in effect. If another tool changes the file, read it
again before applying another edit.

The default registry exposes `code`. Each call names one file and explains the intended change
in `reason`. For a new file, supply its exact contents, including the final newline if needed.
An existing path blocks creation.

```json
{"reason":"Add the sum helper","path":"src/math.js","content":"export const add = (a, b) => a + b;\n"}
```

For an existing file, call `read` first. Suppose it returns this one-line module.

```text
¶src/math.js#B642
1:export const add = (a, b) => a - b;
```

Preview a correction using the tag from that read. Omit the line numbers from the text to match.

```json
{
  "reason": "Make add return the sum of its arguments",
  "path": "src/math.js",
  "tag": "B642",
  "edits": [{"old": "a - b", "new": "a + b"}],
  "dryRun": true
}
```

Review the unified diff, then repeat the call without `dryRun` to apply it. Run the relevant
tests to check the behavior. A preview keeps the current tag and leaves the target untouched.
Both modes check write permissions and reject links, binary data and files over 10 MiB.

Each `old` must occur exactly once in the original file. Use surrounding lines to disambiguate.
An empty `new` deletes the matched text. The entire batch fails on overlapping spans, a missing
match or a stale tag. The short tag detects ordinary drift and covers the whole LF-normalized
file, including lines outside the read window. It can collide. Bedrock rechecks the original
bytes before replacing the file. Replacement lines follow the file's first newline convention.

The result contains a diff and line counts. Diffs longer than 24,000 characters include a
handle for the full patch via `artifact`. For edits with nonempty input and output, the diff
search stops at 2,048 line additions plus deletions. Split larger rewrites into smaller batches.
The single-file batch design draws on [oh-my-pi's edit schemas](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/edit/schemas.ts).

## Background jobs

Set `background: true` on `bash` or `subagent` to receive a session-local ID.
Do other work and call `task` with that ID. A launch confirms only that work started.

```json
{"command":"npm test","background":true,"timeoutMs":300000}
{"action":"wait","id":"task-1","timeoutMs":30000}
```

The control actions are `list`, `status`, `output`, `wait` and `stop`. A wait timeout leaves
the job running. Read the final status and exit code. Treat subagent reports as claims.
In Quick or Mission Control, use `/jobs`, `/jobs task-1` and `/jobs stop task-1`.
A worker can retain 128 jobs with up to 64 running. Subagent limits still apply.
Background subagents cannot ask for permission, delegate again or manage the parent's jobs.

Quick keeps jobs across prompts. Replacing or closing the session, ending a headless run
or finishing a worker cancels outstanding work. A mission asks the agent to wait or stop
before finishing. Applications embedding the tools should await `closeTools(ctx)` or
`quickSession.close()` when done. Job handles do not survive a restart.

## Web research

Web tools are on by default (`web: full` in config; `--no-web` turns them off):

- `web_search` queries keyless public APIs in parallel: Wikipedia, arXiv, GitHub repositories, Stack
  Overflow and npm (pick with `sources`). With `BRAVE_SEARCH_API_KEY` set, Brave general web search is
  added. Generic HTML engines (DuckDuckGo, Bing) serve captchas or junk to bots, so they are not used.
- `web_fetch` reads any public HTTPS host (`--web-host` restricts it to exact hosts), follows up to 4
  redirects re-checked against the same policy, converts HTML to readable text (`raw: true` for source),
  and caps bodies at 2 MiB, stored as an artifact when truncated.

- `browser` uses Chrome on macOS or an installed Playwright Chromium
  (`npx playwright-core@1.66.0 install chromium`). Use `open` with a public HTTPS
  `url`, or `preview` with self-contained `html` (256 KiB maximum) for offline JavaScript.
  Inspect the returned accessibility tree and use `click`, `fill` or `press` with an
  element `ref` or CSS `selector`. Call `snapshot` to refresh and `close` when finished.
  The browser resets on a new page or after 120 seconds of inactivity.

```json
{"action":"preview","html":"<button onclick=\"this.textContent='42'\">Calculate</button>"}
{"action":"click","selector":"button"}
{"action":"close"}
```

Browser traffic is limited to same-host HTTPS GET requests during an action, with 48 requests
and 12 MiB per page and 2 MiB per response. Open final URLs directly. Redirects, third-party
assets, network form submissions, downloads and authentication are unsupported.
Search, fetch and browser network requests pin a public IPv4 answer and refuse private addresses.
Search queries and fetched URLs leave your machine; never put secrets in them. `--no-sandbox` additionally
removes the OS sandbox and turns on shell networking. See [ADR-0013](adr/0013-long-horizon-and-open-access.md).
