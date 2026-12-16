# Changelog

## [0.2.0] - 2026-12-16

- Fix: a provider error during the checkpoint turn no longer leaves pi-segue stuck "checkpointing"; the
  rotation is cancelled and paused, and `/segue now` retries.
- Loop guard: a fresh session that reaches the threshold within its first 3 turns (not only the first) pauses
  automatic rotation instead of rotating every couple of steps.
- Fix: user messages sent around a rotation are no longer lost or run with every tool blocked. Input after
  the checkpoint is delivered to the new conversation as a user message. A message Pi had already queued
  postpones the rotation until the agent has handled it. `/segue off` now also cancels a pending rotation.
- An agent that keeps working through a checkpoint request is reminded every 5 turns (abandoned after 3), and
  a user message during checkpointing is followed by a note that it doesn't cancel the rotation. Found live:
  Haiku took a user's "carry on" as cancelling the checkpoint and ran to 5× the threshold.
- Checkpoint validation: files in Pi's session directory (session files, earlier checkpoint documents) no
  longer count as updated checkpoint files, since Pi modifies them anyway.

## [0.1.0] - 2026-12-16

- Automatic session rotation at a context threshold (`/segue on`), manual rotation (`/segue now`).
- Validated checkpoints (`segue_checkpoint`: status, note, updated, references) with recorded git facts.
- Model, thinking level, active tools and chain state carried into each new session.
- Guards: rotation cap, post-rotation loop guard, completed/blocked detection, Escape cancels.
- Configurable thresholds (tokens or %), prompts and required project checkpoint files.
