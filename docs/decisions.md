# Architecture decisions

## ADR-0001: Build a small new extension instead of adopting or forking

**Context.** Pi has the primitives but no automatic rotation (docs/research.md). The closest existing
packages either need a human to continue, stay in the same session (compaction-based), depend on
specific skills/models, or are large frameworks with features outside the brief.
`viniciusps2/pi-renew` is the closest but deliberately removed absolute thresholds, relies on a
repeating reminder, validates only that a file is non-empty, has no completion/blocked status or rotation
cap, and bundles a loop protocol and skills.

**Decision.** Write a single-purpose extension (~900 lines including comments, no runtime dependencies) on documented Pi APIs.

**Consequences.** We own maintenance against Pi releases (mitigated by a scripted test kit that drives the
real Pi). Because `viniciusps2/pi-renew` exists, the public name is `pi-segue`.

## ADR-0002: Rotation runs only from a self-dispatched command at `agent_settled`

**Context.** `newSession` exists only on command contexts. Calling it from a tool or event handler
deadlocks or aborts the running turn; replacing a session mid-tool would lose work.

**Decision.** The lifecycle is:

1. `turn_end` (run active, outcome `completed`, the turn made tool calls): if enabled and `getContextUsage().tokens ≥ threshold`,
   return a `custom_message` draft with the checkpoint prompt and `continue: true`. Pi guarantees a next
   request, so the agent sees the request at its next step without aborting anything.
2. The agent finishes the current step and calls `segue_checkpoint` (activated only while a checkpoint is
   requested). The tool validates the checkpoint, writes the checkpoint document and returns
   `terminate: true`.
3. While a checkpoint is saved, every other tool call is blocked, so the project can't drift from it.
4. `agent_settled`: send `/segue __rotate <token>` with `expandPromptTemplates: true`. Pi defers it until
   settled handlers finish and runs it as a command, with `isIdle()` true.
5. The command calls `ctx.newSession({ parentSession, setup, withSession })`. `setup` writes a carry entry;
   the new extension instance adopts it in `session_start`; `withSession` sends the kickoff with
   `sendMessage(..., { triggerTurn: true })` **without awaiting the run**, inside try/catch.

A turn without tool calls is the run's final reply, so it never starts a checkpoint. Checkpointing there forced an
unrequested turn and replaced the screen holding the reply; the user's last instructions then survived only if the
agent wrote them into the note (scripted `final-reply`: the scripted model, which doesn't, went past "steps 1 to 4").
`event.continue` can't detect a final reply: it is false unless an extension proposes a continuation.

**Consequences.** Never replaces a session during tool execution; uses only documented APIs; each
rotation command returns promptly (no nesting, old sessions can be garbage-collected). A random token
makes stale or duplicate dispatches no-ops.

## ADR-0003: Checkpoint readiness is mechanical, not a model claim

**Decision.** `segue_checkpoint({status, note, files})` is accepted only if every listed file exists, is
non-empty and was modified after the request (2 s clock slack), every configured `checkpointFiles` entry
is among them, and the note has at least `minNoteChars` (default 200) for `continue`. pi-segue adds facts
it records itself (git branch, HEAD, `git status` lines, context size) to the checkpoint document, which
is written next to the session file (`<session>.segue.md`, mode 0600).

Failures: an invalid call returns the problems to the agent (up to 3); stopping without a checkpoint gets up
to 2 reminders via `agent_before_settle`; after that the rotation is abandoned and the user is told. The
session is never replaced without a valid checkpoint.

## ADR-0004: State lives in the session, not in files or globals

**Decision.** Chain state (`enabled`, threshold override, rotation count, chain id) is a `pi-segue-state`
custom entry in each session; the replacement session receives a `pi-segue-carry` entry through
`newSession`'s `setup`. A rotated-away session is marked `rotatedOut`, so `/resume` of an old session
never resumes automation; a manual `/new` or `/fork` starts disabled.

**Consequences.** No cross-session or cross-project leakage, works for concurrent Pi processes, survives
`/reload`, nothing to clean up. Automation is per conversation chain and opt-in.

## ADR-0005: Thresholds are model-aware and always below native compaction

**Decision.** `threshold` accepts `"70%"`, `"500k"`, `"1.2m"` or a token count. The effective value is
`min(requested, contextWindow - compaction.reserveTokens - headroom)` (per-model compaction overrides
respected, `headroom` default 32k). Compaction remains enabled as the fallback; pi-segue never changes
the model's context window or compaction settings.

**Consequences.** One personal setting (`500k`) behaves sensibly on every model. If compaction happens
first (for example, a single huge tool result), rotation simply happens later in the compacted session.

## ADR-0006: Loop and authority guards

- Automatic rotations per chain are capped (`maxRotations`, default 20).
- If a fresh session reaches the threshold within its first 3 turns, automation pauses (the checkpoint or
  project instructions are too big for the threshold) instead of rotating again. Originally this only checked
  the first turn; a session starting just below the threshold then rotated every couple of steps until
  `maxRotations`. The guard counts turns rather than a token fraction so tight but productive thresholds
  still work.
- `status: complete` or `blocked` never rotates and pauses automation until the user's next message (typed or
  sent over RPC; not another extension's). Nothing continues a task the agent reported complete; a pending
  approval stays pending. Originally the pause lasted until `/segue on`: after the user answered a `blocked`
  question, the continued work never rotated (live run 5 needed `/segue now`; scripted `blocked-resume` reached
  58k against a 20k threshold). Re-arming only watches the threshold again; it starts no work.
- Escape (aborted run) or a failed run (provider error) during checkpointing cancels the rotation and pauses;
  `/segue now` retries. Without this a failed checkpoint turn left pi-segue waiting forever.
- User input that arrives while a rotation is pending is never dropped and never lands in a turn whose tools
  are blocked. Input submitted after the checkpoint (`input` event) is held and sent to the new session as a
  real user message, separate from the kickoff, so the user's words keep the user's authority. A user message
  Pi had already queued that is delivered after the checkpoint makes the checkpoint stale: the rotation is
  postponed, the agent handles the message, and the checkpoint is requested again at the next turn end. Held
  input goes to the current session if the rotation is cancelled or fails.
- While a checkpoint is requested, the agent is reminded every 5 turns and the rotation is abandoned after 3
  ignored reminders; a user message during checkpointing is followed by a note that it doesn't cancel the
  rotation (`/segue off` does). Live runs showed models treating "carry on" as cancelling the checkpoint.
- The kickoff is an extension message (not a user prompt); it grants no permissions and goes through the same
  tools and extension gates as any turn. pi-segue never answers dialogs or bypasses approval extensions.
