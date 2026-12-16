# Research: build vs. reuse

Date: 2026-12-16 · Pi 1.10.0 · macOS · Orca 1.4.305

## Question

Can Pi, with native features or existing extensions, keep an authorised task going across
genuinely fresh conversations, rotating automatically at a context threshold, without a human
running `/new`, copying checkpoints or typing continuation prompts?

## Native Pi 1.10.0 (inspected: docs and `dist/` source)

| Capability | Native? | Evidence |
|---|---|---|
| Context monitoring | API only | `ctx.getContextUsage()` → `{tokens, contextWindow, percent}`; used by the footer. |
| Auto-compaction | Yes | Triggers at `contextWindow - compaction.reserveTokens`; same session, lossy summary, per-model `modelOverrides`. |
| Fresh session in-process | API only | `ctx.newSession({parentSession, setup, withSession})` exists **only on command contexts** (`ExtensionCommandContext`). Tools and event handlers can't call it ("can deadlock"). |
| Handoff | Example only | `examples/extensions/handoff.ts`: manual `/handoff <goal>`, side-model summary, then the prompt sits in the editor for a human to submit. |
| Getting a command context from an event | Documented pattern | `examples/extensions/reload-runtime.ts`: record a request in a tool, then from `agent_settled` call `pi.sendUserMessage("/cmd", { expandPromptTemplates: true })`; Pi defers it until settled handlers finish and runs it as a command. |
| Turn boundary injection | Yes | `turn_end` / `agent_before_settle` can append `custom_message` drafts and request `continue: true`. |

Source facts that shaped the design (all in `dist/core/`):
- `AgentSessionRuntime.newSession` tears down (`abort()` → `session_shutdown`), creates a new
  `SessionManager` file, runs `setup`, rebinds extensions (`session_start` reason `new` in a fresh
  extension instance), then awaits `withSession(createReplacedSessionContext())`.
- Interactive mode wraps `newSession` errors in `handleFatalRuntimeError`, which calls `process.exit(1)`:
  **a throw inside `withSession` kills the TUI.**
- `withSession`'s `sendUserMessage`/`sendMessage` await the whole run. Awaiting it nests every
  later rotation inside the previous command frame (and keeps each old session reachable).
- At `agent_settled`, `isIdle` is already true, so `abort()`/`waitForIdle()` in the deferred command return
  immediately: no deadlock.
- `newSession` creates the runtime from the **settings default model**: the active model and
  thinking level are not carried over unless an extension restores them.

**Conclusion:** Pi provides every primitive but no automatic rotation. Compaction is the native
alternative; it stays in the same session and is lossy, which the brief explicitly wants to go beyond.

Spike (2026-12-16, RPC mode, Haiku): `agent_settled` → self-dispatched command → `newSession` →
`setup` entry visible in the new instance's `session_start` → kickoff via `withSession` →
the new session answered `RECOVERED`; `parentSession` recorded. The highest-risk assumption holds.

## Existing extensions (installed into /tmp, code read, some run)

| Package | Version / updated / licence | What it really does | Verdict |
|---|---|---|---|
| `pi-auto-handoff` (dpaluy) | 0.1.1 · 2026-10 · MIT | Auto checkpoint at % threshold via side-model summary; continuing needs `/handoff continue`. | Not autonomous. |
| `@codeslinger001/pi-auto-handoff` | 0.1.2 · 2026-11 · MIT | Replaces compaction summary with a handoff doc. | Same session (compaction). |
| `@ttiimmaahh/pi-handoff` | 0.1.1 · 2026-07 · MIT | Writes `.pi/handoff.md` at threshold, *offers* to load it in a new session. Pins Pi 0.80.x. | Manual, stale. |
| `pi-agent-handoff` + `pi-auto-unattended` (xiaquwan1001) | 0.12 / 4.1 · 2026-12 · MIT | Threshold reminder (default 35%) → agent writes brief → automatic `newSession` + kickoff. ~7.4k lines + `pi-plugin-kit`; bundles idle nudges, timers, background jobs, nightly reminders, pi-hub/WeChat integrations; Chinese-only docs for much of it. | Functionally close, far too large and coupled. |
| `datcrazy-handoff` | 0.1.1 · 2026-09 · MIT | Agent-initiated `handoff` tool, automatic swap, detached `pi --print` successors, seeds in `~/.pi/datcrazy`. No context monitoring. | Relies on the model deciding; spawns processes. |
| `@protokol11/pi-session-transfer` | 0.1.1 · 2026-10 · MIT | Rotation on a handoff doc; requires `hands-off`/`update-docs` skills, an observer model (default DeepSeek), asks the user before non-explicit rotations. | Not project-agnostic. |
| `pi-handoff-chain` | 1.3.1 · 2026-12 · MIT | Lanes in `.pi/handoff/`, watermark "land the plane", `/next` chaining (manual) or an external shell loop. | Imposes structure; chaining not in-process automatic. |
| `pi-posthorse` | 0.10.78 · 2026-12 · MIT | No-summary rollover via compaction with retain-none; 15.7k lines. | Same session file, not a new conversation. |
| `pi-auto-continue` | 0.4.1 · 2026-09 · MIT | Resumes after quota limits, optionally in a fresh session. | Different trigger. |
| `pi-long-task` | 0.7.3 · 2026-12 · MIT | Task runner with worker sessions and TODO tracking. | An orchestrator; out of scope. |
| `pi-session-tools`, `pi-context-budget` | — | Squash/bash cache; context-window budget switching. | Unrelated. |
| `pi-session-transfer`, `pi-handoff` (unscoped) | 404 / Pi 0.74 | — | Missing / stale. |
| **`viniciusps2/pi-renew`** (GitHub only) | 1.0.0 · last commit 2026-09-07 · MIT | Threshold reminder (fraction of window) → agent writes a handover file → `renew_from_handover` → `newSession` + continuation. Plus `/renew-loop` protocol and three skills. ~2.4k lines src, verified on Pi 0.85. | **Closest match.** Ran its explicit path on Pi 1.10.0 (RPC): works. |

### Gap analysis for the closest candidates

| Requirement | viniciusps2/pi-renew | pi-agent-handoff + pi-auto | This project |
|---|---|---|---|
| Opt-in per conversation, `/segue on/off/now/status` | Global config + per-session off | Env/config | Yes |
| Absolute token threshold (500k) | Removed on purpose (fraction only) | % only | Tokens, %, capped below compaction |
| Rotation not dependent on model remembering | Repeating reminder | Reminder | Boundary injection + bounded reminders + fail-safe |
| Checkpoint validated mechanically | Non-empty file | Size bounds | Files must exist and be modified after the request; required project files; note length |
| Completed / blocked detection | No | Partly (`done/todo/human`) | `status: continue/complete/blocked` |
| Rotation cap, loop guard | No (loop protocol has a turn budget) | Debounce | `maxRotations` + post-rotation loop guard |
| Configurable checkpoint/recovery prompts | No | No | Yes (inline or file) |
| Model / thinking / tools preserved | Model switching feature | Yes | Yes |
| Size, dependencies | ~2.4k lines, skills + loop | ~7.4k lines + kit | ~900 lines incl. comments, none |

Adapting `viniciusps2/pi-renew` would mean reversing its deliberate design choices (fraction-only
thresholds, reminder-only trigger, default `compact` strategy) and carrying a loop framework the brief
doesn't need. Contributing those changes upstream is an external action that needs approval, and they
conflict with the author's stated decisions. A small new extension is the simplest reliable option.

## Threshold default

Pi's own compaction starts at `window - 16384` by default (≈92% of 200k). The surveyed tools use
70–85% (`pi-auto-handoff` 70%, codeslinger/ttiimmaahh 80%, viniciusps2 85%, protokol11
`min(70%, 150k)`); pi-auto uses 35% for quality reasons. pi-segue defaults to **70%**, always capped at
`window - compaction.reserveTokens - headroom(32k)` so the checkpoint turn fits before native compaction.
Personal configuration `"threshold": "500k"` gives 500k on 1M-window models and is automatically capped
on smaller models (e.g. 151.6k on a 200k model with the default reserve).

## Naming

Developed as `pi-renew` (provisional). GitHub already has `viniciusps2/pi-renew`, an MIT Pi extension with
the same purpose and name, so the public name is **`pi-segue`** (decided 2026-12-16): free on npm and GitHub at
the time of checking, describes the experience (the work flows into the next conversation without a break),
and pairs with `pi-lull`. Commands are `/segue …`, the tool is `segue_checkpoint`, config is `segue.json`.
