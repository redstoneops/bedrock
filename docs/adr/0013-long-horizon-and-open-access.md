# 0013 — Long horizons, open web research and an explicit no-sandbox mode

Status: accepted (2026-11-28). Supersedes the "opt-in" default of ADR-0011.

## Context

A real mission (formalize a proof in Lean, clone a repo, push the result) stopped after five turns: the
sandbox blocked `git clone`, search needed a Brave key the user did not have, the advisor declared a blocker,
and the policy's "ask a human" ended an autonomous run. Each round also restarted from the base commit,
so partial progress on a hard problem was thrown away.

## Decision

- Web research is on by default: keyless `web_search` over documented public APIs (arXiv, GitHub, Stack
  Overflow, Wikipedia, npm; Brave when keyed) and `web_fetch` for any public host. They still run in the
  harness with the public-address and size limits of ADR-0011; `--no-web` and `web: off` disable them.
- `--no-sandbox` is an explicit, visible opt-out: `yolo` permissions (no Seatbelt or container), shell
  network on, web on. The TUI prints `NO SANDBOX` at start.
- Missions plan checkable milestones and continue each round from the furthest candidate. `--hours`
  turns a mission into a long-horizon run bounded by time and dollars, not by an attempt count.
- The advisor never recommends stopping; environment limits become next actions.

## Alternatives considered

- Keep web opt-in: safe by default, but the agent silently loses the ability to research, which made hard
  tasks fail for the wrong reason. Network in the shell stays off by default and is asked for instead.
- Scraping HTML search engines: they return captchas or unrelated results to automated clients.

## Consequences

Search queries and fetched URLs leave the machine by default. `--no-sandbox` gives the agent the user's full
authority; use it only on trusted tasks. Long runs can spend the whole budget; the budget is the stop.
