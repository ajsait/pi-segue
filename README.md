# pi-segue

**Automatic session rotation for the [Pi](https://pi.dev) coding agent.** When a long task fills the
context, pi-segue asks the agent for a checkpoint, checks it, opens a genuinely new Pi conversation in the
same terminal and hands it the checkpoint, so the work carries on, unattended, as many times as needed.

```text
 … 40 turns of work …
 ↻ pi-segue: checkpoint requested · Context is 512k tokens (rotation threshold 500k).
 ✓ Edited PROGRESS.md
 ✓ Segue checkpoint
── new conversation ─────────────────────────────────────────────────────────────
 ↻ pi-segue: continued from checkpoint (rotation 3)
 Checked git status against the checkpoint; continuing with M6 …
```

- **Fresh, not compacted.** Each rotation is a real new session (its own file, linked to the previous one
  as `parentSession`, listed in `/resume`). Nothing from the old transcript is replayed except the checkpoint.
- **Not dependent on the model remembering.** pi-segue watches the context size itself and asks at a safe
  point: the request arrives between steps, never during a tool call.
- **Checked, not trusted.** A checkpoint is accepted only if the files the agent says it updated exist and were
  modified after the request, required project checkpoint files are among them, and the handoff note is
  substantial. pi-segue adds facts it records itself: the model and thinking level, and branch, HEAD and
  `git status` for the working directory and for every other repository or worktree the checkpoint names.
- **Stops when it should.** The agent reports `continue`, `complete` or `blocked`; only `continue` rotates.
  After `complete` or `blocked` nothing continues on its own; your next message re-arms automatic rotation.
  Rotations are capped per chain, a loop guard catches checkpoints that are too large, and Escape cancels.
- **Keeps your setup.** Same process, working directory, worktree and uncommitted changes; the model, thinking
  level and active tools are restored in the new session; skills, extensions and permissions load as usual.
- **Opt-in and per conversation.** Off until you run `/segue on`. Small (one file plus helpers), no dependencies.

Built for Pi running in [Orca](https://orca.dev) terminal panes and tested there; it works the same in any
terminal and in Pi's RPC mode.

## Install

**Requirements:** Pi 1.10.0 (the tested version; see [Limitations](#limitations)).

```sh
pi install git:github.com/ajsait/pi-segue
```

Then restart Pi or run `/reload`. pi-segue starts off in every conversation until you run `/segue on`.

**Other ways to install:**

```sh
# Pin a release instead of following main
pi install git:github.com/ajsait/pi-segue@v0.1.0

# Try it for one session without installing
pi -e git:github.com/ajsait/pi-segue

# Install for the current project only (written to .pi/settings.json)
pi install -l git:github.com/ajsait/pi-segue

# From a local clone, for example to hack on it
git clone https://github.com/ajsait/pi-segue.git
pi install ./pi-segue
```

**Update:** `pi update --extensions`, then `/reload`.

## Quick start

```text
/segue on
Work through TASKS.md until every milestone is done.
```

That's it. When the context reaches the threshold (70% of the model's window by default), the agent is
asked to checkpoint, and the conversation continues in a new session. `/segue` shows what it is doing.

## Commands

| Command | Effect |
|---|---|
| `/segue` or `/segue status` | On/off, threshold, current context, rotations so far, last checkpoint, config files used. |
| `/segue on` | Enable automatic rotation for this conversation and the conversations it rotates into. |
| `/segue off` | Pause it (cancels a pending checkpoint request). |
| `/segue now` | Checkpoint and rotate now. Works even when automatic rotation is off. |
| `/segue threshold 500k` | Change the threshold for this chain (`500k`, `1.2m`, `60%`, `400000`). |

Escape during the checkpoint turn cancels that rotation. The footer shows `↻ 500k` (dim, like the rest of
the footer) while enabled, `↻ checkpointing` / `↻ rotating` in normal text while a rotation is under way, and
`↻ paused`: in the warning colour if rotation stopped unexpectedly (loop guard, `maxRotations`, failed
checkpoint), dim after `complete`/`blocked`.

## Configuration

JSON, all keys optional. Global: `~/.pi/agent/segue.json` (Pi's agent directory, `PI_CODING_AGENT_DIR` respected).
Project: `.pi/segue.json`, read only when the project is trusted; it overrides global values key by key.

```json
{
  "threshold": "70%",
  "headroom": 32000,
  "maxRotations": 20,
  "checkpointFiles": [],
  "minNoteChars": 200,
  "checkpointPrompt": "…", "checkpointPromptFile": "path/to/prompt.md",
  "recoveryPrompt": "…",   "recoveryPromptFile": "path/to/prompt.md"
}
```

| Key | Default | Meaning |
|---|---|---|
| `threshold` | `"70%"` | When to rotate: a percentage of the model's context window or an absolute token count. Always capped at `contextWindow − compaction.reserveTokens − headroom`, so it fires before Pi's own compaction on any model. |
| `headroom` | `32000` | Tokens kept free for the checkpoint turn below the compaction trigger. |
| `maxRotations` | `20` | Automatic rotations per chain; after that pi-segue pauses and native compaction takes over. |
| `checkpointFiles` | `[]` | Project checkpoint files (relative to the project root) that must be updated before a checkpoint is accepted. Use this when the project already keeps its own progress file. |
| `minNoteChars` | `200` | Minimum handoff-note length for `continue`. |
| `checkpointPrompt` / `…File` | built in | What the agent should capture. pi-segue always appends the mechanical part (how to call `segue_checkpoint`), so a custom prompt can't lose it. Files are relative to the config file. |
| `recoveryPrompt` / `…File` | built in | What the new conversation is told; the checkpoint is appended. |

### Example: large-window personal setup

```json
{
  "threshold": "500k",
  "checkpointPromptFile": "segue-checkpoint.md",
  "recoveryPromptFile": "segue-recovery.md"
}
```

On a 1M-window model this rotates at 500k; on a 200k model it is capped automatically (151.6k with Pi's
default compaction reserve). `examples/` contains a full personal checkpoint and recovery prompt pair.

### Example: a project with its own checkpoint

`AGENTS.md` says progress lives in `PROGRESS.md`; `.pi/segue.json`:

```json
{ "checkpointFiles": ["PROGRESS.md"] }
```

The agent updates `PROGRESS.md` and lists it; pi-segue refuses the checkpoint until it has really been
updated, and the new conversation is pointed at it. No second source of truth.

No progress file yet but want one enforced? `.pi/PROGRESS.md` keeps it per worktree and out of your product
files; decide whether `.pi/` is committed or ignored. Any path works except Pi's session directory, whose
files change on their own. Without `checkpointFiles`, nothing is required: the note and the `.segue.md`
checkpoint next to the session carry the handoff.

## How it works

1. After each completed turn that called tools, if enabled and `ctx.getContextUsage().tokens` ≥ threshold,
   pi-segue appends a checkpoint request to the conversation and lets the run continue (Pi's turn boundary API).
2. The agent finishes its current step, updates any project checkpoint and calls `segue_checkpoint`
   (`status`, `note`, `updated`, `references`). The tool exists only while a checkpoint is requested.
3. pi-segue validates the checkpoint and writes `<session file>.segue.md` (mode 0600) next to the session.
   After that, other tool calls are blocked until the rotation, so the project can't drift from the checkpoint.
4. When the run has fully settled, pi-segue runs its own `/segue` command, which calls Pi's `newSession`:
   the old session ends normally, a new one starts with the chain state, model, thinking level and tools, and
   the recovery prompt plus the checkpoint is submitted as its first message.

If the agent keeps working instead of checkpointing, it is reminded every 5 turns, and the rotation is abandoned
after 3 ignored reminders. If the agent stops without a valid checkpoint, it gets two reminders; invalid checkpoints are rejected with the
reasons (three tries). After that the rotation is abandoned and you are told why. The session is never
replaced without a valid checkpoint. Design records: `docs/decisions.md`; research: `docs/research.md`.

Typing while it rotates is safe. A message you send after the checkpoint is saved goes to the new conversation
as your own message, right after the recovery prompt. A message Pi had already queued (a follow-up, for
example) is handled first, and then the agent checkpoints again. If the rotation doesn't happen, your message
goes to the current conversation instead.

## Orca

- Each rotation is a new Pi session, so Orca lists the pane's agent under a new Orca session id, as it does for
  `/new`; the pane, tab and title stay the same and Orca's resume record follows the newest session.
- The pane briefly shows **done** between the checkpoint turn and the new conversation (Orca's status
  extension reports the completed checkpoint turn). Expect a "done" blip per rotation.
- The session name becomes `<original prompt> · segue N`, which Orca shows in the pane title.
- Orca's status, prefill and title extensions were loaded in every TUI test.

## Lull

Compatible. pi-segue's messages render as one dim line (`↻ pi-segue: …`); expand with Ctrl+O. Tested with
Lull on and without it.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Never rotates | `/segue` shows `off` (run `/segue on`), or the threshold is above the current context. `threshold: unavailable` means the model's window is too small for headroom + compaction reserve; lower `headroom`. |
| "rotation cancelled because the run was interrupted" | You pressed Escape during the checkpoint turn. `/segue now` retries. |
| "rotation cancelled because the run failed" | The provider returned an error during the checkpoint turn. `/segue now` retries. |
| "the agent kept working for N turns without checkpointing" | The model ignored the request and 3 reminders. `/segue now` retries; consider a stronger model. |
| "the agent stopped without a valid checkpoint" / "checkpoint rejected 3 times" | The model didn't complete the checkpoint. The reasons are in the conversation. `/segue now` retries; consider a stronger model or a simpler prompt. |
| "context reached … only N turn(s) after a rotation" | The new conversation starts at or close to the threshold (very large checkpoint or project instructions), so rotating again would make no real progress. Raise the threshold or shorten them. |
| Recovery prompt ends with a provider error | The new session keeps the checkpoint in its context; send "continue" once the provider works again. |
| "reached maxRotations" | Safety cap. Raise `maxRotations` or `/segue on` again later. |
| Config warning on startup | The message names the file and key; invalid keys fall back to defaults. |

Old conversations: `/resume` (each new session is named `… · segue N` and records `parentSession`).
Checkpoints: `<session dir>/<session>.segue.md`; `/segue status` shows the latest.

## Rollback

`/segue off` stops it for the current conversation. To remove it: `pi remove git:github.com/ajsait/pi-segue` (or
the source you installed), then restart Pi. Optionally delete
`~/.pi/agent/segue.json`, `.pi/segue.json` and the `*.segue.md` files next to your sessions. pi-segue never
changes Pi settings, models or compaction.

## Limitations

- Needs a persistent, interactive or RPC session. Print mode (`pi -p`) is not a target.
- The checkpoint's quality is the model's work. pi-segue checks it mechanically (fresh files, required files,
  note length, recorded git facts) but cannot judge its content; the recovery prompt asks the new
  conversation to verify the project state against it.
- Rotation happens between turns, and only while the agent is working (a turn with tool calls). A final
  reply never triggers a checkpoint: the check runs again in the next run. A single turn that overflows the
  window still falls back to Pi's compaction.
- The context size is Pi's estimate (last reported usage plus an estimate for newer messages).
- Tested with Pi 1.10.0 on macOS; it uses only documented extension APIs.

## Development

```sh
npm install                       # dev types only
npm run check && npm test         # typecheck + unit tests
python3 tests/scripted/run.py     # real Pi, scripted local model, RPC mode (34 scenarios, ~40 s)
tests/scripted/tui.sh             # real Pi TUI in a pseudo-terminal, with/without Lull and Orca extensions, typing during rotations, status colours
tests/live/make-task.sh DIR       # disposable project with a real multi-milestone task for live runs
```

Scripted tests need no network or credentials and run in CI on every pull request. Live runs use a real
model and cost money. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See LICENSE.
