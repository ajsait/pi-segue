# Development checkpoint

Updated: 2026-12-19 · Pi 1.10.0 · macOS · Orca 1.4.305 · branch `main` (0.4.1), public at github.com/ajsait/pi-segue

## State

MVP complete and verified: `index.ts` + `lib/` (~1130 lines incl. helpers and comments), unit tests (20), 35 scripted RPC
scenarios, 7 TUI variants, 7 live runs in Orca panes with real models, 9 live steer-probe trials (RPC). Research and decisions:
`docs/research.md`, `docs/decisions.md`.

## Decisions

- Public name: **pi-segue** (renamed from the provisional pi-renew, which clashes with `viniciusps2/pi-renew`).
- Public repository `ajsait/pi-segue`; `main` protected like pi-lull (PRs, code-owner review by @ajsait,
  required CI check, linear history, no force pushes). CI green on Pi 1.10.0 and latest.
- Released **v0.1.0**, **v0.2.0**, **v0.3.0**, **v0.3.1**, **v0.4.0** and **v0.4.1** (GitHub releases and tags). Not published to npm.
- Installed globally from git (user scope, `~/.pi/agent/settings.json`), updated with `pi update --extensions`;
  0.3.1 installed 2026-12-17. New users: `pi install git:github.com/ajsait/pi-segue` and copy
  `examples/personal-segue.json` (plus the two prompt files) to `~/.pi/agent/segue.json`.

## 0.4.1 (docs only): `.pi/PROGRESS.md` suggestion

README: projects with no progress convention that want one enforced can use `.pi/PROGRESS.md`; any path works
except Pi's session directory; without `checkpointFiles` nothing is required. No code change. Verified
2026-12-19: `validateCheckpoint` (real `lib/checkpoint.ts`, temp project) accepts a required, fresh
`.pi/PROGRESS.md` and rejects an `updated` file inside the session dir; typecheck and unit tests on the release
branch. Scripted/TUI suites not run (no code change).

## 0.4.0 slice (PR #8, released 0.4.0): leaner recovery, background jobs, lasting locations

Follow-up to the vial feedback: the instructions given to vial's own prompts that apply to any project went into
pi-segue's defaults. Model policy as dated decisions stayed vial-only (quota management; 0.3.1 already records
the model and thinking level).

- Default recovery prompt: instructions + checkpoint, other files only as the next action needs them, check
  background processes, never relaunch a running one. Was "any files the checkpoint names".
- Default checkpoint prompt: background processes (command, PID, log path, how to check), nothing needed in /tmp.
- Fixed mechanism and tool description (apply to custom prompts too): `references` = the few files (about five)
  the next action needs. The document labels them "Files for the next action (open as needed)" (was "Read first").
- Examples updated with the same points.

Verified 2026-12-17 on Pi 1.10.0, macOS: typecheck; unit 20/20 (4 new on prompt and label text), **red** first
(4 failures); scripted `auto` now asserts the request carries the jobs and few-references rules and the kickoff
the read-as-needed rule: **red** before the change, green after; full scripted 35/35 passed; TUI 7/7 passed.
Not verified: whether real agents read less. The scripted model ignores wording; a paid live A/B was not run.
To be measured on the vial chain (first-10-reply token count per conversation, 50–93k before).

## 0.3.1 slice (PR #6, released 0.3.1): checkpoint facts for worktrees, model and thinking

From user feedback after a 23-rotation live chain (vial, `openai-codex/gpt-6.3-astra`, threshold ~205k). The
session files (`~/.pi/agent/sessions/--Users-alvi.sait-Developer-vial--/`) were read to check each claim
before changing anything:

- Model and thinking were restored in all 23 rotations (carry entry = first assistant message's model; `high`).
  The later `medium` was the user's own switch. Not a bug, but the checkpoint didn't record them, and the
  last note said "Stay Astra high" after the switch. **Fixed:** `- Model when checkpointed: provider/id · thinking X`.
- Git facts covered only Pi's working directory (`vial` main, 1 changed file); the work was in `vial-sw02`
  and `vial-private`, both named in the checkpoint, and the next agent re-derived them with
  `git worktree list`. **Fixed:** facts per distinct `git rev-parse --show-toplevel` of the working directory
  and of each updated/referenced file's directory (≤24 probes, ≤8 repos, 5 s timeouts, failures skipped).
  The working directory's repo is marked explicitly (cwd may be a subdirectory or a symlink, e.g. `/tmp`).
- Not changed: background jobs (the note covered them; no lost job seen), resume cost (50–93k tokens by the
  10th reply, mostly the project's own recovery prompt and reading list), freshness check (the recovery
  prompt already says to verify), quota (not in the extension API), telemetry (no requirement yet).

Verified 2026-12-17 on Pi 1.10.0, macOS: typecheck; unit 16/16 (3 new: model line, per-repo git rendering,
probe dirs), **red** first (missing exports); new scripted `worktree` (a real `git worktree` with an
untracked file, referenced by the checkpoint): **red** with the old `index.ts`/`lib/checkpoint.ts` (stashed),
green after; full scripted 35/35 passed; TUI 7/7 passed. Live run: not run (the change only adds lines to the
checkpoint document; the scripted run exercises the same code path in a real Pi).

## 0.3.0 slice (PR #4): final reply, blocked/complete re-arm, extension input

Verified on Pi 1.10.0, macOS: typecheck, 13/13 unit tests, 34/34 scripted RPC scenarios (after the review follow-ups), 7/7 TUI variants. PR #4
CI (ubuntu, Pi 1.10.0 and latest) green: all 33 scenarios (before `blocked-extension` was added), TUI `plain`, `lull`, `typing`, `paused`, `blocked` (Orca
variants skip). First CI run failed: the colour reference `(main)` doesn't exist on runners, where git defaults to `master`.
The TUI harness now runs `git init -b main`. Each
slice test-first: the red run is recorded before the fix.

- **Fixed: a run's final reply could start a rotation.** If the turn that crossed the threshold had no tool calls (an
  answer, a question for the user), pi-segue forced a checkpoint turn and rotated. The reply left the screen, and the user's
  last instructions survived only if the agent put them in the note. New scripted `final-reply` (threshold crossed by
  "ALL_DONE" after "steps 1 to 4"): **red** before the fix (rotated; the scripted model, which doesn't carry the user's limit into its note, did steps 5–6), green
  after (no request; the next prompt rotates at its first tool turn; steps once each). Tried `event.continue` first:
  it is false at every turn unless an extension proposes a continuation, so 29/31 scenarios stopped rotating. Now uses
  `event.toolResults.length === 0`. Red/green re-confirmed by stashing the fix (HEAD `index.ts`: FAIL; fixed: PASS).
- **Fixed: after `blocked`/`complete`, automatic rotation stayed off until `/segue on`.** New scripted
  `blocked-resume`: the agent reports blocked after step 4; the user replies "approved, continue". **Red** before
  the fix: steps 5–12 all ran in the first conversation, context peaked at 58k (measured from the session file) against a 20k threshold, no rotation.
  Now the pause is marked `untilUserInput`. The next `input` from the user (interactive/RPC, not another
  extension) re-arms watching. Green: no work before the answer, one rotation after it, steps once each. ADR-0006 updated.
- **Checked, not a bug: another extension's `sendUserMessage` right after the checkpoint.** New scripted
  `extension-input` (a test extension sends a follow-up on the `segue_checkpoint` result). Passed first time,
  3/3: held, delivered once in the new session, no blocked turn. With extension input excluded from the hold
  (temporary change, reverted) it also passes: Pi queues it, the rotation is postponed, and it's delivered once in the
  old session. Both routes are safe, so there's no code change. The scenario stays as a regression guard (loss,
  duplication, dead turn).
- **Footer status colours** (asked from a screenshot: `↻ 250k` was white under a dim footer). The status was
  plain text, which Pi prints verbatim. TUI checks compare the status cell with what Pi draws on the same screen
  (an independent reference): the footer path line (theme `dim`) and a `Warning:` notice (theme `warning`).
  - Harness fix first: Pi's default theme draws `dim` as SGR 2 (faint), which pyte drops, so the first version of the
    check passed with no fix (every cell `default`). `COLORTERM=truecolor` didn't change that. `tui.py`'s `Screen`
    now records faint (in pyte's unused blink attribute). The check then went red: status `('default', False)`, footer
    `('default', True)`.
  - Watching `↻ 20k` → dim: red → green in all four companion variants.
  - Found on the way: styled text reached RPC clients as raw ANSI (`\x1b[39m\x1b[2m↻ 20k…`). `auto` now asserts RPC
    status text has no escapes: red → green by styling only when `ctx.mode === "tui"`.
  - New TUI `paused` (`maxRotations: 1`): `↻ paused` vs the yellow `Warning:` (`cdcd00`). Red → green with `warning`.
  - New TUI `blocked`: after `blocked`, `↻ paused` dim. Red (it was yellow after the previous slice) → green.
  - `↻ checkpointing` / `↻ rotating` stay plain (normal text, brighter than the dim footer). Accent was considered,
    but nothing on screen gives a reliable accent reference to test against.
- Review follow-up: review findings fixed (measured 58k figure, no overclaim from the scripted
  model, header/state, README wrapping, `} else if`, dead assertion in `final-reply`, `colour_of` → `style_of`). New
  scripted `blocked-extension` (`/ext-say` test command in `tests/scripted/model.ts`): after blocked, another
  extension's message doesn't re-arm. Passes; with the `event.source !== "extension"` check removed (temporary,
  reverted) it FAILS (1 new checkpoint request), so it discriminates. Full suites re-run: 13/13 unit, 34/34
  scripted, 7/7 TUI, passed.
- Live check (Haiku 4.5 low, Orca panes, `--no-extensions -e ./index.ts` + Lull + the three Orca extensions,
  `/segue on`, disposable repos under `/tmp/pi-segue-live/`), 2026-12-16: **passed**.
  - (a) final reply over the threshold (threshold 9k; a no-tools summary of ~28 KB pasted docs ended the turn at
    11.6k): no checkpoint request, status stayed `↻ 9k`. **Passed.**
  - (b) tool task in the same session ("work through TASKS.md"): request right after the first tool turn (`read`,
    11.6k), checkpoint after 4 more tool calls, rotated; the chain rotated twice more (tight 9k threshold), M1
    committed. **Passed.**
  - (c) approval gate before M4 (threshold 30k, `PROGRESS.md` required): agent stopped after M3 and asked (17.9k);
    `/segue now` → `blocked` (first attempt rejected: PROGRESS.md not modified; fixed on retry), no rotation,
    `↻ paused`. "Approved. Continue with M4 to M8." → status `↻ 30k` at once, M4 done, rotated at 33k, the new
    session finished M5–M8 (69/69 tests, clean tree). **Passed.**

## 0.2.0 slice (PR #2)

Verified 2026-12-16 on Pi 1.10.0, macOS: typecheck, 13/13 unit tests, 30/30 scripted RPC scenarios (two full runs), 5/5 TUI variants, 9 live Haiku probe trials. CI (ubuntu, Pi 1.10.0 and latest) green on PR #2: all 30 scripted scenarios and TUI `plain`, `lull`, `typing` pass on both; `steer-end` and `steer-cancelled` went through the hold there too; Orca TUI variants skip (no Orca extensions on runners).

- **Fixed: stuck after a failed checkpoint turn.** A provider error during the checkpoint turn skipped
  `agent_before_settle`, so the phase stayed `requested` (status "checkpointing", `/segue now` said "already
  waiting"). Reproduced with scripted `error` (red), fixed in `agent_settled`, green.
- **Loop guard widened.** A recovered session crossing the threshold within its first 3 turns now pauses
  (was: first turn only). Scripted `loop-late` (fresh sessions start at 17k of a 20k threshold) rotated 4 times
  for 12 steps before the fix; now 1 rotation, then paused, work continues.
- **Failed recovery evidence.** Scripted `kickoff-error`: the recovery run errors in the new session; Pi stays up
  there and "continue" finishes the work with no duplicates. `sendMessage` rejection itself is not reachable
  through documented APIs (`before_agent_start` errors are swallowed; provider/auth failures become error turns).
- **Fixed: user input around a rotation.** Before: a steer sent while `segue_checkpoint` ran, or a follow-up
  queued during the checkpoint turn, ran in a turn with every tool blocked (scripted `steer-start`,
  `followup-write`: 2 blocked calls each); a steer sent as the checkpoint completed was **lost** (`steer-end`).
  Now input after the checkpoint is held (`input` event) and sent to the new session as a user message; an
  already-queued message postpones the rotation (new `postponed` phase) and the checkpoint is re-requested.
  A first fix took the held input before `newSession()` and still lost `steer-end` (input arrives during the
  switch; RPC showed `disposition: handled`); it is now taken inside `withSession`. `steer-cancelled`: held
  input reaches the current session when the switch is cancelled. `/segue off` cancels a pending rotation.
  TUI `typing`: 4 messages typed into the real editor during 4 rotations, each delivered once, none blocked.
  All 4 landed while checkpointing: the post-checkpoint window is milliseconds, so the hold path itself is
  proven over RPC only.
- **Validation: Pi's own files aren't checkpoint evidence.** Files in the session directory (session `.jsonl`,
  earlier `.segue.md`) are always freshly modified, so listing them under `updated` proved nothing. Now
  rejected with the reason (rule skipped if the project is inside the session directory). Unit tests; scripted
  `session-file` fails without the fix (accepted), passes with it (rejected, corrected checkpoint rotates).
- **Compaction settings lookup moved to `lib/config.ts`** (`compactionSettings`), checked against Pi's
  docs/compaction.md: model override → ordinary → 16384, `enabled` global; invalid values fall back. Unit
  tests; scripted `override` (per-model 60k reserve caps 95% at 8k and rotates). The default threshold
  fallback now uses `DEFAULTS.threshold` instead of a second literal.
- **Decided, not changed:** the kickoff keeps embedding the full checkpoint (no tool call needed to start;
  size bounded by the note cap and the loop guard; no evidence of harm). No state-machine rewrite: phases are
  covered by real-Pi scenarios and a rewrite adds risk without a demonstrated need.
- **Fixed (found live): agents working on through the checkpoint request.** `tests/live/steer_probe.py`
  (Haiku 4.5 low, RPC, user's login, no other extensions, /tmp dirs, threshold 12k) steers "… Carry on." in
  right after the request. Before: 1 of 3 trials dropped the checkpoint and finished the whole task (53 turns,
  context 12.8k → 60k) before a settle reminder. Fix 1: a user message during checkpointing gets a short
  "doesn't cancel the rotation" note at the next turn end. Next run: 3/3 checkpointed within 1–4 turns, but one
  steer landed after the checkpoint (postponed path) and Haiku ignored the re-request for five milestones.
  Fix 2: the re-request says the message doesn't cancel the rotation, and while a checkpoint is requested a
  reminder comes every 5 turns; 3 ignored reminders abandon the rotation (paused). Next run: 3/3 rotated,
  checkpoint 3–5 turns after the steer, the user's note recorded in every checkpoint. Scripted: `follow-user`
  (13 → 3 turns), `busy` (21 → 7), `busy-forever` (abandoned after 3 reminders, work continues), all red first.
- **Correction:** `steer-cancelled` as first written never exercised the hold (the cancel won the race and
  the message arrived after the pause, a plain prompt). The cancelling test extension now waits 1.5 s and the
  scenario requires Pi's `disposition: handled` for the message: held, then released to the current
  session, 3/3. Input delivered after a switch now shows a notice in the new conversation (the old one's
  notice was lost mid-switch); `steer-end` asserts it whenever the message was held (3/3 runs held).
- Harness: the scripted model keeps a checkpoint request pending across user messages (as a real model
  would); optional `RESPONSE_DELAY_MS`; `capped` waits for the `/segue on` reply (it flaked once under load).

## Next steps (if continuing)

- None required. Candidates if continuing: a live run in an Orca pane with a long task near a real threshold.

- Optional: an Opus-length live run near the real 500k threshold (costly; mechanism already proven).

## Acceptance evidence

Legend: **PASS** = demonstrated with a real Pi process; **PARTIAL** = demonstrated with limits noted;
**NOT RUN** = not executed. Scripted = real Pi 1.10.0 + scripted local model (`tests/scripted/run.py`,
RPC mode; `tui.sh`, interactive TUI in a pseudo-terminal). Live = real model in an Orca terminal pane with
the user's real Pi setup (Lull, Orca extensions, global skills), disposable repos under `/tmp/pi-segue-live/`.

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Manual safe rotation | PASS | scripted `manual` (idle), `manual-busy` (steered mid-run); live run 5: `/segue now` while Opus worked → rotation after its current step |
| 2 | Automatic threshold rotation | PASS | scripted `auto`; TUI ×4; live runs 1, 2, 4 |
| 3 | Checkpoint creation and validation | PASS | scripted `invalid`, `project-missing`, `ignore`; live run 2: Haiku's first checkpoint rejected (listed unmodified files), corrected on retry |
| 4 | Genuinely fresh session | PASS | new session file with `parentSession`, no shared entry ids (`chain_checks`), TUI screen replaced, live context drops (22.8k → 8.7k, 26k → 14.8k) |
| 5 | Automatic recovery prompt | PASS | kickoff custom message in every new session (scripted, TUI, live) |
| 6 | Correct continuation | PASS | scripted: every step exactly once across 4 rotations; live: milestones continued in order, 88/88 and 50/50 and 24/24 tests green, commits M1–M8 |
| 7 | ≥3 consecutive automatic rotations | PASS | scripted 4, TUI 4 (each variant), **live run 4: 4 rotations (Haiku, Orca)** |
| 8 | Uncommitted changes preserved | PASS | live checkpoints record `git status` (e.g. ` M src/textkit.js`); run 5: M6 uncommitted at rotation, committed by the new session |
| 9 | Effective configuration preserved | PASS | live: settings default is Opus, new sessions stayed on Haiku/low; scripted: model + thinking `high` in every session; tools restored; extensions/skills reload (startup lists in live panes) |
| 10 | Previous sessions accessible | PASS | files kept, `parentSession` chain; scripted `resume-old` switches back to a rotated-out session |
| 11 | Failed checkpoint handling | PASS | scripted `busy`, `busy-forever` (agent works on through the request → reminded every 5 turns, abandoned after 3), `ignore` (2 reminders → paused), `invalid` (3 rejections → paused), `project-missing`, `session-file` (Pi session file listed as evidence → rejected), `error` (provider error in the checkpoint turn → paused, `/segue now` rotates) |
| 12 | Failed recovery handling | PASS | scripted `cancelled` (another extension refuses the new session → stays, paused, state restored); `loop`, `loop-late` (fresh session too close to the threshold → paused); `kickoff-error` (recovery run fails → Pi stays in the new session, "continue" resumes, no duplicates). The `sendMessage` rejection branch stays untested: not reachable through documented APIs |
| 13 | Manual pause and cancellation | PASS | scripted `off`, `abort` (abort during checkpoint turn cancels rotation); first `abort` attempt also showed Escape during recovery stops the recovered run; user input during a rotation is delivered once and never to a blocked turn (scripted `steer-*`, `followup-write`, TUI `typing`) |
| 14 | Pending approval preserved | PASS | live run 3: `blocked`, no rotation, M6 never started; live run 4: approval constraint (only in the prompt) carried through 4 checkpoints, M6 never started; run 5: approval given → recorded in checkpoint |
| 15 | Completed-task detection | PASS | scripted `complete`, `manual`; live run 2 (`complete` at the second crossing → no rotation) |
| 16 | No duplicate execution | PASS | steps.log exactly once per step in every scripted/TUI scenario; rotation token makes stale dispatches no-ops |
| 17 | No infinite rotation loops | PASS | scripted `loop`, `loop-late`, `max` |
| 18 | Native compaction compatibility | PASS | scripted `compaction` (Pi auto-compacts after a one-turn spike; rotation still happens; steps once), `capped` (95% capped below compaction → rotates, never compacts); unit tests for the cap |
| 19 | Lull and Orca compatibility | PASS | TUI `lull`, `orca`, `orca+lull`; live runs with Lull + Orca's status/prefill/title extensions; Orca's agent record follows the newest session |
| 20 | Without Lull/Orca | PASS | TUI `plain`; all RPC scenarios run with `--no-extensions` |
| 21 | Ordinary project | PASS | live run 2 (no checkpoint mechanism); scripted default |
| 22 | Project with existing checkpoint | PASS | live runs 1, 3, 4, 5 (`PROGRESS.md` required via `.pi/segue.json`); scripted `project-file` |
| 23 | Isolation (projects, concurrent sessions) | PASS | scripted suite runs 30 Pi processes, 6 concurrently, separate projects; live runs ran alongside this agent and another Pi agent in Orca without interference; state is per session (ADR-0004) |
| 24 | Real task across sessions | PASS | textkit (8 milestones, tests, commits) in live runs 1–5 |
| 25 | Comparison | PASS | docs/research.md; `viniciusps2/pi-renew` explicit path run on Pi 1.10.0 |

Live runs (all in Orca panes, closed afterwards):

| Run | Model | Project | Threshold | Rotations | Outcome |
|---|---|---|---|---|---|
| 1 | Haiku 4.5 low | PROGRESS.md required | 25k | 2 | all 8 milestones, 88 tests |
| 2 | Haiku 4.5 low | plain | 20k | 1, then `complete` | all milestones; one checkpoint rejected then fixed |
| 3 | Haiku 4.5 low | PROGRESS.md, personal prompts, approval gate | 17k | 0 (`blocked`) | approval preserved |
| 4 | Haiku 4.5 low | same as 3 | 16k | **4** | approval carried, M6 never started; ended `complete` (status semantics then clarified) |
| 5 | Opus 5.5 medium | same as 3 | 30k | 1 (manual, mid-run) | `blocked` with question → approval → rotation → M6 finished in new session |
| 6 | Haiku 4.5 low | plain | 9k | 3 | final reply over threshold: no request; first tool turn after it: rotated (PR #4) |
| 7 | Haiku 4.5 low | PROGRESS.md, approval gate | 30k | 1 after approval | `/segue now` → `blocked`, paused; approval re-armed, rotated, all milestones, 69 tests (PR #4) |

Findings fixed during verification: stale `ctx` use inside `withSession`; ambiguous `files` parameter (split into
`updated` / `references`); `terminate` on complete/blocked cut off the agent's final question; status wording
made "blocked if anything awaits the user" explicit.

## Known limitations / risks

- Orca shows a brief "done" state per rotation (its status extension sees the checkpoint turn settle).
- Checkpoint content quality is model-dependent (Haiku once wrote "skipped per user approval" for an unapproved
  milestone while correctly not doing it).
- Each rotation re-sends system prompt + skills + project instructions (~12k tokens in the user's setup).
- Linux: scripted and TUI suites run in CI (ubuntu, Pi 1.10.0 and latest; Orca TUI variants skip there).
  Not tested on Windows or with providers other than Anthropic (live) and the scripted model.
- Depends on Pi 1.10.0 extension API semantics (`turn_end` boundary results, `agent_settled` deferral).
