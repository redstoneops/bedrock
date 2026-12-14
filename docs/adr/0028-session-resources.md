# 0028. Scope browser and background work to the active session

Accepted on 2026-12-13

## Context

Reading HTML omits the results of JavaScript. Awaiting a whole build or investigation
also prevents the model from doing unrelated work. Both features require resources
that outlive a single tool call.

## Decision

Give each Quick session or mission worker a task registry and a lazily launched browser.
Join command results to their original calls by task ID before recording evidence.
Keep child browsers separate and disallow nested jobs. Close resources on teardown.

Chromium has no direct web access. Route permitted same-host resources through the existing
public HTTPS client and block service workers as described in
[Playwright routing](https://playwright.dev/docs/api/class-browsercontext#browser-context-route).
The designs for bounded output and job ownership draw on
[oh-my-pi](https://github.com/can1357/oh-my-pi/tree/main/packages/coding-agent/src/async)
and [Codex](https://github.com/openai/codex/tree/main/codex-rs/core/src/unified_exec).

## Consequences

The browser requires an installed runtime. Cross-host assets and authenticated workflows
are unsupported. Processes and browser state never resume from an archived chat.
A job launch contributes no exit code. The verifier still runs its own checks.
