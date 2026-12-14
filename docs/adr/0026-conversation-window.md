# 0026. Separate the conversation from the model window

Accepted

## Context

Short previews had become the only copy of earlier messages on disk. Restoring
a long chat could silently change a requirement in the middle of a prompt.

## Decision

Archive public messages and derive the model input at each turn. A manual checkpoint
pins a prefix length counted in conversation messages. The runtime supplies system
instructions and tool declarations separately. The local compactor keeps the opening
task, a structured summary and recent complete exchanges. It skips changes that would
increase the estimate. Quick stores the boundary with the chat. Active mission workers
each have their own window. A mission resume continues from the mission checkpoint.

## Consequences

A fork or a resumed chat can undo manual compaction offline. Previews remain bounded.
Loading and saving long sessions costs more memory, disk and time. Original tool
results may already have been bounded by a tool before they reached the agent.
