# Changelog

## [0.4.1] - 2026-12-19

- Docs: the README suggests `.pi/PROGRESS.md` for projects that want an enforced progress file but have no
  convention yet, and says any path works except Pi's session directory. Without `checkpointFiles` nothing is
  required. No behaviour change.

## [0.4.0] - 2026-12-17

- Leaner recovery: the default recovery prompt reads the project's instructions and the checkpoint, then opens
  other files only as the next action needs them (before: every file the checkpoint names). The checkpoint lists
  them as "Files for the next action (open as needed)", and the agent is asked to name only the few files
  (about five) the next action needs, also when the project uses its own checkpoint prompt. In a 23-rotation
  chain each fresh conversation spent 50–93k tokens re-reading before working.
- The default checkpoint prompt asks for background processes that may still be running (command, PID, log
  path, how to check), and to move anything the next conversation needs out of /tmp. The default recovery
  prompt checks on them and never relaunches one that is still running.
- Custom prompts: the example prompts in `examples/` include the same points. Projects with their own prompt
  files should add them there; only the few-references rule is applied automatically.

## [0.3.1] - 2026-12-17

- The checkpoint records git state (branch, HEAD, `git status`) for every repository or worktree that holds a
  file the checkpoint names, not only the working directory. Work in a separate worktree was missing from the
  recorded facts.
- The checkpoint records the model and thinking level in use, so the next conversation sees the current
  setting rather than an older one mentioned in the note.

## [0.3.0] - 2026-12-16

- Fix: reaching the threshold with the agent's final reply (an answer or a question for the user, no tool
  calls) no longer forces a checkpoint turn and a rotation, which replaced the screen holding the reply.
  pi-segue now checks again at the next run's first tool turn. A conversation that never calls tools isn't
  rotated automatically; Pi's compaction still protects it.
- After the agent reports `blocked` or `complete`, your next message re-arms automatic rotation (before:
  paused until `/segue on`, so the work after you answered a blocking question never rotated).
- Footer status is styled with the theme: `↻ 500k` dim like the rest of the footer (it was plain white), `↻ paused`
  in the warning colour when rotation stopped unexpectedly, dim after `complete`/`blocked`. RPC clients still get
  plain text.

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
