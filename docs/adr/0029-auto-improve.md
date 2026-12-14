# 0029. Review completed deliveries inside one agent run

Accepted on 2026-12-14

## Context

A tool execution, a streamed token or a provider interruption can end a model turn.
Users want an iteration to represent a finished answer or accepted worker report.
Restarting the entire mission on each answer could repeat delivery actions.

## Decision

Use a bounded continuation after an eligible answer on the active agent. Each review
uses a separate call to the worker role without tools, with a bounded excerpt of the
goal, last delivery and prior suggestion. The continuation passes the critique as
advice. No generated text is sent to the slash command dispatcher. Only the original
mission owns the gate, the worktree and external delivery.

The count and next-prompt behavior draw on
[oh-my-pi's loop controls](https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/modes/loop-limit.ts).

## Consequences

A loop with N deliveries adds at most N minus one reviews. The counter measures
deliveries, not quality. Model usage still costs money. Abort, incomplete output or
a budget limit can stop the cycle. A restart cannot rearm it from history.
