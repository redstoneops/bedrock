# 0017 Select local model servers explicitly

Status: accepted (2026-12-13)

## Context

Ollama, LM Studio and llama.cpp expose OpenAI-compatible chat APIs. A user may have
both local models and paid accounts available. Choosing a local model should keep that
role on the same server even if the server stops responding.

## Decision

Register three fixed loopback endpoints with pi-ai's existing chat adapter. Discover
models on explicit provider selection or when starting a role assigned to a local server.
Keep catalogs in memory, clear stale entries on refresh and reject HTTP redirects.
Send only JSON transport headers to these unauthenticated endpoints. Local roles stop
on a missing model, and automatic fallback and rotation exclude local providers.

## Alternatives considered

Probing every port during startup would make provider discovery initiate unexpected
connections. Accepting a base URL from project configuration would let a checkout choose
the destination of model requests. Keeping the server addresses fixed avoids both issues.

## Consequences

Custom ports and authenticated servers need a separate design. The user is responsible
for the selected server and any forwarding it performs. The CLI integration test exercises
catalog lookup, streamed tool calls, a complete lab mission and its holdout with mocked
HTTP responses. Compatibility with individual installed models depends on their tool support.
