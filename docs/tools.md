# Tools

Code: `packages/tools/src/` (generic tools) and `packages/core/src/tools.ts` (gate- and kernel-aware tools).

| Tool | File | Notes |
| --- | --- | --- |
| `read` | `files.ts` | numbered lines under a `¶path#TAG` header; windows via offset/limit; tag covers the whole file |
| `outline` | `outline.ts` | structural symbol and line-range outline across TypeScript/JS/Python/Rust/Go/Markdown |
| `write` | `files.ts` | new files need no tag; replacing a file requires its current tag |
| `edit` | `files.ts`, `hashline.ts` | hashline patches (`PUT`, `CUT`, `INS.PRE/POST`) against original line numbers; recovers missing top-level tag from inline `LINE#TAG` anchors |
| `str_replace` | `patch.ts` | one exact, unique occurrence; reports line numbers on ambiguity and closest lines when missing |
| `apply_patch` | `patch.ts` | Codex grammar; exact, then trailing-whitespace, then whitespace-insensitive hunk matching |
| `compute` | `compute.ts` | sandboxed Python (`math`, `fractions`, `decimal`, `itertools`, `statistics`, `heapq`, `bisect`, `re`) or Node `BigInt` evaluator |
| `save_skill` | `skill-tool.ts` | writes validated kebab-case `SKILL.md` into `<workspace>/.agents/skills/<name>/SKILL.md` and preserves existing [skills](skills.md) unless `overwrite: true` |
| `artifact` | `artifact-tool.ts` | page or grep a stored output by `art_…` handle |
| `grep` / `find` / `ls` | `search.ts` | ripgrep when installed, built-in walker otherwise; skip build dirs |
| `bash` | `bash.ts` | sandboxed, non-blocking, streams partial output, abortable, surfaces key compiler/test errors above truncated output with artifact handle |
| `todo` / `ask` | `todo.ts` | checklist; non-terminating human prompt (choose among suggested `options` or enter a custom reply; returns "no human available" in autonomous mode) |
| `ledger` / `finish` | `ledger-tool.ts` | facts/hypotheses/decisions/risks/questions; the worker's final claim |
| `checks` | `core/tools.ts` | visible gate checks; each run is an evidence entry bound to a tree hash |
| `subagent` | `core/subagent.ts` | delegate a side task to a fresh agent; 2 concurrent, 16 per run (max 60 turns), no nesting |
| `python` | `core/tools.ts` | persistent kernel (`loop.kernel: true`, `--kernel`, or auto in `--hours`/`--relentless` when `python3` exists) |
| `web_search` | `web.ts`, `web-sources.ts` | arXiv, GitHub, Stack Overflow, Wikipedia, npm (+ Brave with a key) |
| `web_fetch` | `web.ts` | public HTTPS pages as readable text; redirects re-checked; `--web-host` restricts hosts |

## Web research

Web tools are on by default (`web: full` in config; `--no-web` turns them off):

- `web_search` queries keyless public APIs in parallel: Wikipedia, arXiv, GitHub repositories, Stack
  Overflow and npm (pick with `sources`). With `BRAVE_SEARCH_API_KEY` set, Brave general web search is
  added. Generic HTML engines (DuckDuckGo, Bing) serve captchas or junk to bots, so they are not used.
- `web_fetch` reads any public HTTPS host (`--web-host` restricts it to exact hosts), follows up to 4
  redirects re-checked against the same policy, converts HTML to readable text (`raw: true` for source),
  and caps bodies at 2 MiB, stored as an artifact when truncated.

Both run in the harness, not in the shell: they pin a public IPv4 answer and refuse private addresses.
Search queries and fetched URLs leave your machine; never put secrets in them. `--no-sandbox` additionally
removes the OS sandbox and turns on shell networking. See [ADR-0013](adr/0013-long-horizon-and-open-access.md).
