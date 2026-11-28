# 0014 — Evolutionary archive, self-healing workers, relentless autonomy and unified TUI

Status: accepted (2026-11-28). Extends ADR-0013.

## Context

Long-horizon autonomous missions hit four structural failure modes:

1. **Greedy single-parent continuation**: continuing only from one "furthest" candidate over-exploited a single branch and failed to combine complementary partial solutions or escape local optima.
2. **Coarse loop detection and context collapse**: workers repeating errors, oscillating (`A-B-A-B`), or thrashing a single file were either left burning turns or stopped without a mid-run Reflexion steer; overflowing the provider context window killed the worker instead of compacting and resuming.
3. **Brittle non-HITL stops**: advisor blockers could emit `ask_human` in policy checks, and model-family blind spots persisted when effort was already high.
4. **Disjoint TUI transitions**: submitting a goal switched abruptly from the full-width welcome screen to a cramped 34%-width split sidebar, and startup warnings hid the welcome screen prematurely.

## Decision

- **Evolutionary `CandidateArchive` + UCT selection (`core/archive.ts`)**: tracks every clean, non-empty candidate across rounds; balances quality, rare-check coverage, and child-count exploration penalties; spots complementary pairs; forces fresh base restarts after consecutive stagnant rounds; persists atomically in `.bedrock/chest/checkpoint.json` for `--resume`.
- **Two-stage self-healing `StuckDetector` & two-tier compaction (`core/stuck-detector.ts`, `core/compaction.ts`, `core/worker.ts`)**: detects exact repeats, normalized repeated errors, period-2/3 oscillations, file thrashing, and no-progress stalls, injecting targeted Reflexion steers before stopping; adds Tier-2 artifact-preserving history checkpoints and reactive context-overflow compaction recovery.
- **Model-assisted PDR refiner & cross-model rotation (`core/refiner.ts`, `core/budget-policy.ts`, `ai/ai.ts`)**: synthesizes cross-candidate failures and complementary strengths (with holdout redaction), never emits `ask_human` in autonomous mode, rotates across provider families on stagnation, and adds `--relentless` / `/relentless`.
- **Unified full-width TUI (`tui/src/`)**: keeps one consistent full-width layout from welcome through execution and proof of work using a compact Mission HUD strip, instant optimistic user echo, and collapsible drawers (`Ctrl+K`, `Ctrl+L`, `Ctrl+B`).

## Alternatives considered

- Keep greedy single-branch continuation: simpler, but stalls whenever a hard task requires escaping a local minimum or combining partial fixes across branches.
- Keep the permanent 34% left sidebar during missions: wastes horizontal space for code/tool output and caused jarring layout jumps after the welcome screen.

## Consequences

Hard missions accumulate and recombine partial progress across crashes, recover from loops and context overflows mid-run, and rotate models without human intervention. Checkpoints and archive branches remain inspectable under `.bedrock/chest/checkpoint.json`.
