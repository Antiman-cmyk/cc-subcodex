# Upstream checks

Each run of the scheduled task that follows new Claude Code and Codex versions checks these first. When the new versions allow one, the run does it fully and removes it from this list in the commit that does it. Add an item for anything each update should look for.

- **Model and effort.** The Agent tool's `model` parameter takes Claude models only and its `effort` has no `ultra`, so the prompt's first line chooses them (`@codex model=<id> effort=<level>`). Wanted: a native way to choose both, in an Agent call and in a workflow.
- **A Codex agent's native steps.** Its checkpoint, hand-back, `SendMessage` and `StructuredOutput` calls are tool calls of the engine's model loop, so the mod answers its agent's model requests locally (`hooks/model-mock.ts`), with a simulated `not_flagged` safeguard verdict that keeps auto mode from marking them unreviewed. Wanted: a way for a mod's agent to make these calls with no model request and no simulated verdict.
- **A Codex agent's compaction.** The engine compacts an agent's conversation with a model, so the mod's `session.compact` hook puts one line in place of a Codex agent's rows itself (`hooks/register.ts`). Wanted: an agent whose turns a mod supplies left out of the engine's compaction.
