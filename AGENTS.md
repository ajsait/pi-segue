# pi-segue — agent instructions

pi-segue is a Pi extension that rotates a long-running task into a fresh Pi
conversation when the context gets large: it asks the agent for a checkpoint,
validates it, opens a new session in the same process and submits a recovery
prompt. Orca (Pi running in an Orca terminal pane, TUI mode) is the primary
environment; it must also work in plain terminals and RPC mode.

## Where things are

- `index.ts` — the extension: events, `/segue` command, `segue_checkpoint` tool.
- `lib/` — pure helpers (config, thresholds, checkpoint validation, prompts). Unit-tested.
- `tests/` — `unit/` (node --test), `scripted/` (real Pi + scripted local model, no network),
  `live/` (real model, costs money, run deliberately).
- `docs/research.md` — alternatives and evidence. `docs/decisions.md` — ADRs.
- `docs/CHECKPOINT.md` — the canonical development checkpoint. Update it after every verified slice.

## Rules

- Use only documented Pi extension APIs (`docs/extensions.md` of the installed Pi). No terminal
  automation or Pi internals in the product. Test harnesses may drive terminals.
- Never replace a session from an event handler or tool. Rotation runs only from the `/segue`
  command dispatched at `agent_settled` (see ADR-0002).
- `withSession` callbacks must never throw: a throw there exits Pi's TUI.
- Don't claim behaviour works from code reading or mocks. Prove it with a real Pi process and
  record the evidence in `docs/CHECKPOINT.md` as passed / failed / skipped / not run.
- Keep it small. No runtime dependencies. No features without a demonstrated requirement.

## Development policy (for agents working on this repo)

Work autonomously within the agreed objective. Resolve routine engineering decisions, research,
implementation, testing, debugging and ordinary blockers yourself, and don't stop after each slice
to ask for approval. Escalate only fundamental objective changes, hard-to-reverse or consequential
decisions, significant security/privacy/data-loss risks, new mandatory dependencies, extra
financial cost beyond small test runs, destructive operations, unauthorised external actions
(publishing, pushing, opening PRs or issues upstream), and critical blockers you cannot resolve.
If one item needs the human, keep doing other independent, reversible, authorised work. Never
bypass approval, security or verification requirements to stay autonomous. Don't modify other
repositories, global Pi settings or other running agents.

This policy governs development of pi-segue only. It is not a behaviour the extension imposes on
its users.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for ajsait/pi-segue (`gh` CLI). See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root (created lazily) and ADRs in `docs/decisions.md`. See `docs/agents/domain.md`.
