// pi-segue - automatic session rotation for Pi.
//
// When the active context reaches a threshold during a run, pi-segue asks the agent for a
// checkpoint, validates it, opens a genuinely new Pi session in the same process (the old one
// stays in /resume, linked as parentSession) and submits a recovery prompt so the work continues.
//
//   /segue              status
//   /segue on | off     enable or pause automatic rotation for this conversation chain
//   /segue now          checkpoint and rotate now (works when automatic rotation is off)
//   /segue threshold X  set the threshold for this chain ("500k", "60%")
//
// Lifecycle (ADR-0002): turn_end (threshold reached) -> request checkpoint via a boundary
// custom_message + continue -> agent calls segue_checkpoint (validated, terminates the run)
// -> agent_settled -> pi.sendUserMessage("/segue __rotate <token>", expandPromptTemplates)
// -> command context -> ctx.newSession({ setup: carry state, withSession: send kickoff }).
// Copyright (c) 2026 Alvi Sait. MIT License - see LICENSE.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringEnum, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	checkpointPathFor,
	displayPath,
	gitProbeDirs,
	renderCheckpointDocument,
	validateCheckpoint,
	type CheckpointInput,
	type CheckpointStatus,
	type ProjectFacts,
	type RepoFacts,
} from "./lib/checkpoint.ts";
import { compactionSettings, DEFAULTS, effectiveThreshold, formatTokens, loadConfig, parseThreshold, type LoadedConfig } from "./lib/config.ts";
import { buildCheckpointRequest, buildKickoff, buildReminder, buildUserInterjection } from "./lib/prompts.ts";

const TOOL = "segue_checkpoint";
const MESSAGE_TYPE = "pi-segue";
const STATE_ENTRY = "pi-segue-state";
const CARRY_ENTRY = "pi-segue-carry";
const STATUS_KEY = "pi-segue";
/** Reminders after the agent stops without a valid checkpoint. */
const MAX_REMINDERS = 2;
/** Rejected segue_checkpoint calls before the rotation is abandoned. */
const MAX_INVALID_CHECKPOINTS = 3;
/** While a checkpoint is requested, remind the agent every this many turns (models were seen working on through the request). */
const TURNS_PER_NUDGE = 5;
/** Ignored mid-run reminders before the rotation is abandoned. */
const MAX_NUDGES = 3;
/** A recovered conversation that reaches the threshold within this many turns would rotate without real progress. */
const MIN_TURNS_AFTER_ROTATION = 3;
/** Directories probed, and repositories recorded, for a checkpoint's git facts. */
const MAX_GIT_PROBES = 24;
const MAX_GIT_REPOS = 8;

/** Persisted per session (custom entry) and carried into the replacement session. */
interface ChainState {
	enabled: boolean;
	/** Session-level threshold override set with /segue threshold. */
	threshold?: string;
	/** Rotations already completed in this chain. */
	rotations: number;
	chainId: string;
	/** Set on a session that was rotated away from; resuming it does not resume automation. */
	rotatedOut?: boolean;
}

interface Carry {
	state: ChainState;
	model?: { provider: string; id: string };
	thinking?: string;
	activeTools: string[];
	sessionName?: string;
	checkpointPath?: string;
	parentSession?: string;
}

type Phase =
	| { kind: "watching" }
	| { kind: "requested"; at: number; manual: boolean; reminders: number; invalid: number; userSpoke?: boolean; turns: number; nudges: number }
	| { kind: "ready"; kickoff: string; checkpointPath?: string; manual: boolean }
	| { kind: "rotating"; token: string; kickoff: string; checkpointPath?: string; manual: boolean }
	/** A user message arrived after the checkpoint: let the agent handle it, then checkpoint again. */
	| { kind: "postponed"; manual: boolean }
	/** untilUserInput: the agent reported complete/blocked; the user's next message re-arms automatic rotation. */
	| { kind: "paused"; reason: string; untilUserInput?: boolean };

/** User input submitted while a rotation is pending, delivered to the next conversation. */
type HeldInput = { text: string; images?: ImageContent[] };

type SegueDetails = { kind: "request" | "reminder" | "kickoff"; summary: string };

export default function piSegue(pi: ExtensionAPI): void {
	let state: ChainState = newChain();
	let phase: Phase = { kind: "watching" };
	let loaded: LoadedConfig = loadConfig([]);
	let turnsThisSession = 0;
	let recovered = false;
	/** Context tokens at the first turn of a recovered conversation. */
	let recoveredBase: number | undefined;
	let lastCheckpointPath: string | undefined;
	let held: HeldInput[] = [];

	function newChain(): ChainState {
		return { enabled: false, rotations: 0, chainId: randomUUID() };
	}

	function reloadConfig(ctx: ExtensionContext): void {
		const files = [join(getAgentDir(), "segue.json")];
		if (ctx.isProjectTrusted()) files.push(join(ctx.cwd, CONFIG_DIR_NAME, "segue.json"));
		loaded = loadConfig(files);
	}

	function persist(): void {
		pi.appendEntry(STATE_ENTRY, { ...state });
	}

	function threshold(ctx: ExtensionContext) {
		const parsed = parseThreshold(state.threshold ?? loaded.config.threshold) ?? parseThreshold(DEFAULTS.threshold)!;
		const window = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow ?? 0;
		const compaction = compactionSettings(pi.getSettings(), ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");
		return effectiveThreshold(parsed, window, compaction, loaded.config.headroom);
	}

	function updateStatus(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		let text: string | undefined;
		let colour: "dim" | "warning" | undefined;
		if (phase.kind === "requested" || phase.kind === "postponed") text = "↻ checkpointing";
		else if (phase.kind === "ready" || phase.kind === "rotating") text = "↻ rotating";
		else if (state.enabled && phase.kind === "paused") {
			text = "↻ paused";
			// After complete/blocked the pause is expected; other pauses mean rotation stopped unexpectedly.
			colour = phase.untilUserInput ? "dim" : "warning";
		} else if (state.enabled) {
			const t = threshold(ctx);
			text = t ? `↻ ${formatTokens(t.tokens)}` : "↻ n/a";
			colour = "dim";
		}
		try {
			// Styled only in the TUI: RPC clients receive the status text verbatim.
			ctx.ui.setStatus(STATUS_KEY, text && colour && ctx.mode === "tui" ? ctx.ui.theme.fg(colour, text) : text);
		} catch {
			// UI may already be gone during session replacement.
		}
	}

	function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info"): void {
		try {
			if (ctx.hasUI) ctx.ui.notify(message, level);
		} catch {
			// Stale context after replacement: nothing useful to do.
		}
	}

	function setToolActive(active: boolean): void {
		const tools = pi.getActiveTools();
		const has = tools.includes(TOOL);
		if (active && !has) pi.setActiveTools([...tools, TOOL]);
		if (!active && has) pi.setActiveTools(tools.filter((name) => name !== TOOL));
	}

	function pause(ctx: ExtensionContext, reason: string, level: "info" | "warning" | "error" = "warning"): void {
		phase = { kind: "paused", reason };
		setToolActive(false);
		notify(ctx, `pi-segue: ${reason}`, level);
		updateStatus(ctx);
		releaseHeld(ctx);
	}

	function heldContent(items: HeldInput[]): string | (TextContent | ImageContent)[] {
		const text = items.map((item) => item.text).join("\n\n");
		const images = items.flatMap((item) => item.images ?? []);
		return images.length ? [{ type: "text", text }, ...images] : text;
	}

	/** The rotation is not happening after all: deliver held input to this conversation. */
	function releaseHeld(ctx: ExtensionContext): void {
		if (!held.length) return;
		const content = heldContent(held);
		held = [];
		try {
			pi.sendUserMessage(content, ctx.isIdle() ? { expandPromptTemplates: true } : { deliverAs: "followUp", expandPromptTemplates: true });
		} catch (error) {
			notify(ctx, `pi-segue: could not deliver your queued message (${error instanceof Error ? error.message : String(error)}); please send it again.`, "error");
		}
	}

	function requestMessage(reason: string) {
		const c = loaded.config;
		return {
			customType: MESSAGE_TYPE,
			content: buildCheckpointRequest(c.checkpointPrompt, { requiredFiles: c.checkpointFiles, minNoteChars: c.minNoteChars, reason }),
			display: true,
			details: { kind: "request", summary: reason } satisfies SegueDetails,
		};
	}

	function startRequest(manual: boolean): void {
		phase = { kind: "requested", at: Date.now(), manual, reminders: 0, invalid: 0, turns: 0, nudges: 0 };
		setToolActive(true);
	}

	/** Git state of the working directory's repository and of every other repository (or worktree) a checkpoint file is in. */
	async function projectFacts(cwd: string, paths: string[]): Promise<ProjectFacts> {
		const git = async (dir: string, ...args: string[]) => {
			try {
				const result = await pi.exec("git", ["-C", dir, ...args], { timeout: 5_000 });
				return result.code === 0 ? result.stdout : undefined;
			} catch {
				return undefined; // Not fatal: the checkpoint simply has fewer recorded facts.
			}
		};
		const roots = await Promise.all(gitProbeDirs(cwd, paths).slice(0, MAX_GIT_PROBES).map(async (dir) => (await git(dir, "rev-parse", "--show-toplevel"))?.trim()));
		const unique = [...new Set(roots.filter((root): root is string => !!root))].slice(0, MAX_GIT_REPOS);
		const repos = await Promise.all(
			unique.map(async (root): Promise<RepoFacts> => {
				const [branch, head, status] = await Promise.all([
					git(root, "rev-parse", "--abbrev-ref", "HEAD"),
					git(root, "rev-parse", "--short", "HEAD"),
					git(root, "status", "--porcelain=v1", "--untracked-files=normal"),
				]);
				const name = branch?.trim();
				// roots[0] is the working directory's probe (gitProbeDirs puts it first).
				return { root, workingDirectory: root === roots[0], branch: name === "HEAD" ? undefined : name, head: head?.trim(), changed: status?.split("\n").filter(Boolean) };
			}),
		);
		return { cwd, repos };
	}

	// ---------------------------------------------------------------- session lifecycle

	pi.on("session_start", async (event, ctx) => {
		reloadConfig(ctx);
		phase = { kind: "watching" };
		turnsThisSession = 0;
		recovered = false;
		recoveredBase = undefined;
		lastCheckpointPath = undefined;
		setToolActive(false);
		for (const error of loaded.errors) notify(ctx, `pi-segue config: ${error}`, "warning");

		const entries = ctx.sessionManager.getEntries();
		const carry = entries.find((e) => e.type === "custom" && e.customType === CARRY_ENTRY) as { data?: Carry } | undefined;
		if (event.reason === "new" && carry?.data && entries.every((e) => !(e.type === "custom" && e.customType === STATE_ENTRY))) {
			await adoptCarry(carry.data, ctx);
		} else {
			const saved = [...entries].reverse().find((e) => e.type === "custom" && e.customType === STATE_ENTRY) as { data?: ChainState } | undefined;
			state = saved?.data ? { ...saved.data } : newChain();
			if (state.rotatedOut || event.reason === "fork") state = { ...state, enabled: false, rotatedOut: undefined };
			if (event.reason === "new" && !carry) state = newChain();
		}
		updateStatus(ctx);
	});

	async function adoptCarry(carry: Carry, ctx: ExtensionContext): Promise<void> {
		state = { ...carry.state, rotations: carry.state.rotations + 1, rotatedOut: undefined };
		persist();
		recovered = true;
		lastCheckpointPath = carry.checkpointPath;
		// newSession() starts from the settings default model; restore what the chain was using.
		if (carry.model && (ctx.model?.provider !== carry.model.provider || ctx.model?.id !== carry.model.id)) {
			const model = ctx.modelRegistry.find(carry.model.provider, carry.model.id);
			if (!model || !(await pi.setModel(model))) notify(ctx, `pi-segue: could not restore model ${carry.model.provider}/${carry.model.id}`, "warning");
		}
		if (carry.thinking && pi.getThinkingLevel() !== carry.thinking) pi.setThinkingLevel(carry.thinking as never);
		const known = new Set(pi.getAllTools().map((tool) => tool.name));
		const tools = carry.activeTools.filter((name) => known.has(name) && name !== TOOL);
		if (tools.length) pi.setActiveTools(tools);
		const base = (carry.sessionName ?? "").replace(/ · segue \d+$/, "").trim();
		pi.setSessionName(`${base || "task"} · segue ${state.rotations}`);
	}

	pi.on("session_shutdown", (_event, ctx) => {
		try {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		} catch {
			// ignore
		}
	});

	// ---------------------------------------------------------------- threshold detection

	pi.on("turn_end", (event, ctx) => {
		turnsThisSession++;
		if (phase.kind === "postponed" && event.outcome === "completed") {
			// The agent has seen the user's late message; checkpoint again with it in mind.
			startRequest(phase.manual);
			updateStatus(ctx);
			const reason = "Rotation resumed: the previous checkpoint was made before the user's latest message. That message doesn't cancel the rotation: take it into account and include it in the checkpoint note if it affects the remaining work.";
			return { entries: [...event.entries, { type: "custom_message" as const, ...requestMessage(reason) }], continue: true };
		}
		if (phase.kind === "requested" && event.outcome === "completed") {
			phase.turns++;
			let content: string | undefined;
			let summary = "";
			if (phase.userSpoke) {
				phase.userSpoke = false;
				content = buildUserInterjection();
				summary = "the rotation continues after your message";
			} else if (phase.turns % TURNS_PER_NUDGE === 0) {
				if (phase.nudges >= MAX_NUDGES) {
					pause(ctx, `the agent kept working for ${phase.turns} turns without checkpointing; rotation cancelled. Run /segue now to retry.`, "error");
					return;
				}
				phase.nudges++;
				const c = loaded.config;
				content = buildReminder({ requiredFiles: c.checkpointFiles, minNoteChars: c.minNoteChars, attempt: phase.reminders + phase.nudges });
				summary = `checkpoint reminder after ${phase.turns} turns`;
			}
			if (!content) return;
			return {
				entries: [...event.entries, { type: "custom_message" as const, customType: MESSAGE_TYPE, content, display: true, details: { kind: "reminder", summary } satisfies SegueDetails }],
				continue: true,
			};
		}
		if (!state.enabled || phase.kind !== "watching" || event.outcome !== "completed") return;
		// No tool calls: this is the run's final reply (an answer, a question for the user). Checkpointing now
		// would force an unrequested turn and replace the screen holding that reply. The next run checks
		// again at its first tool turn, with the user's new message in the conversation. (`event.continue`
		// doesn't help here: it is false unless an extension proposes a continuation.)
		if (event.toolResults.length === 0) return;
		const tokens = ctx.getContextUsage()?.tokens;
		const t = threshold(ctx);
		if (recovered && recoveredBase === undefined && tokens != null) recoveredBase = tokens;
		if (tokens == null || !t || tokens < t.tokens) return;
		if (recovered && turnsThisSession <= MIN_TURNS_AFTER_ROTATION) {
			// The fresh conversation starts so close to the threshold that rotating again would make
			// little or no progress. Leave it to the user (native compaction still protects the window).
			const start = recoveredBase != null ? `; it started at ${formatTokens(recoveredBase)}` : "";
			pause(ctx, `context reached ${formatTokens(tokens)} only ${turnsThisSession} turn(s) after a rotation (threshold ${formatTokens(t.tokens)}${start}); automatic rotation paused to avoid a loop. Lower the instructions/checkpoint size or raise the threshold.`, "error");
			return;
		}
		if (state.rotations >= loaded.config.maxRotations) {
			pause(ctx, `reached maxRotations (${loaded.config.maxRotations}); automatic rotation paused. Native compaction remains active.`);
			return;
		}
		startRequest(false);
		updateStatus(ctx);
		const reason = `Context is ${formatTokens(tokens)} tokens (rotation threshold ${formatTokens(t.tokens)}).`;
		return { entries: [...event.entries, { type: "custom_message" as const, ...requestMessage(reason) }], continue: true };
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (phase.kind !== "requested" || event.outcome !== "completed") return;
		if (phase.reminders >= MAX_REMINDERS) {
			pause(ctx, "the agent stopped without a valid checkpoint; rotation cancelled. Run /segue now to retry.", "error");
			return;
		}
		phase.reminders++;
		const c = loaded.config;
		const content = buildReminder({ requiredFiles: c.checkpointFiles, minNoteChars: c.minNoteChars, attempt: phase.reminders });
		return {
			entries: [
				...event.entries,
				{ type: "custom_message" as const, customType: MESSAGE_TYPE, content, display: true, details: { kind: "reminder", summary: `checkpoint reminder ${phase.reminders}` } satisfies SegueDetails },
			],
			continue: true,
		};
	});

	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted && (phase.kind === "requested" || phase.kind === "ready" || phase.kind === "postponed")) {
			pause(ctx, "rotation cancelled because the run was interrupted. Run /segue now to retry.", "info");
			return;
		}
		// Still waiting at settle means the run ended without our continuation (a provider error,
		// for example): agent_before_settle only sees completed runs. Don't stay stuck waiting.
		if (phase.kind === "requested" || phase.kind === "postponed") {
			pause(ctx, "rotation cancelled because the run failed before a checkpoint was saved. Run /segue now to retry.", "error");
			return;
		}
		if (phase.kind !== "ready") return;
		const token = randomUUID();
		phase = { kind: "rotating", token, kickoff: phase.kickoff, checkpointPath: phase.checkpointPath, manual: phase.manual };
		updateStatus(ctx);
		// Deferred by Pi until all agent_settled handlers finish; runs as a command (ADR-0002).
		pi.sendUserMessage(`/segue __rotate ${token}`, { expandPromptTemplates: true });
	});

	// User input submitted while a rotation is pending would otherwise land in a turn whose tools are
	// blocked, or be dropped by the session replacement: hold it for the next conversation.
	pi.on("input", (event, ctx) => {
		// After complete/blocked, a new message from the user (an answer, a new request) is new authorised
		// work: watch the threshold again. This continues nothing by itself.
		if (phase.kind === "paused" && phase.untilUserInput && event.source !== "extension") {
			phase = { kind: "watching" };
			updateStatus(ctx);
			return;
		}
		if (phase.kind !== "ready" && phase.kind !== "rotating") return;
		held.push({ text: event.text, images: event.images });
		notify(ctx, "pi-segue: the session is rotating; your message will be sent in the new conversation.");
		return { action: "handled" as const };
	});

	// A user message Pi had already queued (a follow-up, or a steer sent while the checkpoint tool
	// ran) arrives after the checkpoint: the checkpoint is stale. Let the agent handle the message
	// with its tools, then checkpoint again at the next turn end.
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "user") return;
		if (phase.kind === "requested") {
			// Remind at the end of this turn that the rotation still stands (see buildUserInterjection).
			phase.userSpoke = true;
			return;
		}
		if (phase.kind !== "ready") return;
		phase = { kind: "postponed", manual: phase.manual };
		notify(ctx, "pi-segue: a message arrived after the checkpoint; the agent handles it first, then checkpoints again.");
		updateStatus(ctx);
		releaseHeld(ctx);
	});

	// Once a checkpoint is saved, nothing may change the project before the rotation.
	pi.on("tool_call", (event) => {
		if ((phase.kind === "ready" || phase.kind === "rotating") && event.toolName !== TOOL) {
			return { block: true, reason: "pi-segue: the checkpoint is saved and the session is about to rotate. Stop here; the next conversation continues the work." };
		}
	});

	// ---------------------------------------------------------------- checkpoint tool

	pi.registerTool({
		name: TOOL,
		label: "Segue checkpoint",
		description:
			"Report the checkpoint for an automatic session rotation. Only call this when pi-segue has asked for a checkpoint; the conversation then continues in a fresh session.",
		parameters: Type.Object({
			status: StringEnum(["continue", "complete", "blocked"] as const, {
				description: "continue: authorised work remains. complete: the task is finished. blocked: no further safe progress without the user.",
			}),
			note: Type.String({ description: "Self-contained handoff for the next conversation." }),
			updated: Type.Optional(Type.Array(Type.String(), { description: "Checkpoint or progress files written for this checkpoint (must be modified after the request)." })),
			references: Type.Optional(Type.Array(Type.String(), { description: "The few files the next conversation needs for its next action (must exist; about five at most)." })),
		}),
		defaultActive: false,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (phase.kind === "ready" || phase.kind === "rotating") {
				return { content: [{ type: "text", text: "The checkpoint is already saved. Stop here." }], details: {}, terminate: true };
			}
			if (phase.kind !== "requested") {
				throw new Error("pi-segue has not requested a checkpoint. Do not call segue_checkpoint unless asked.");
			}
			const input: CheckpointInput = { status: params.status as CheckpointStatus, note: params.note, updated: params.updated, references: params.references };
			const c = loaded.config;
			const sessionFile = ctx.sessionManager.getSessionFile();
			const { errors, files, references } = validateCheckpoint(input, {
				cwd: ctx.cwd,
				requestedAt: phase.at,
				requiredFiles: c.checkpointFiles,
				minNoteChars: c.minNoteChars,
				sessionDir: sessionFile ? dirname(sessionFile) : undefined,
			});
			if (errors.length) {
				phase.invalid++;
				if (phase.invalid >= MAX_INVALID_CHECKPOINTS) {
					pause(ctx, `checkpoint rejected ${phase.invalid} times; rotation cancelled. Last problems: ${errors.join(" ")}`, "error");
					throw new Error(`Checkpoint rejected and rotation cancelled: ${errors.join(" ")} Continue normally.`);
				}
				throw new Error(`Checkpoint rejected: ${errors.join(" ")} Fix this and call segue_checkpoint again.`);
			}

			const document = renderCheckpointDocument({
				input,
				files,
				references,
				facts: await projectFacts(ctx.cwd, [...files.map((file) => file.absolute), ...references]),
				createdAt: new Date(),
				sessionFile,
				rotation: state.rotations,
				contextTokens: ctx.getContextUsage()?.tokens ?? undefined,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinking: pi.getThinkingLevel(),
			});
			const path = checkpointPathFor(sessionFile);
			if (path) {
				try {
					mkdirSync(dirname(path), { recursive: true });
					writeFileSync(path, document, { mode: 0o600 });
					lastCheckpointPath = path;
				} catch (error) {
					phase.invalid++;
					throw new Error(`pi-segue could not save the checkpoint (${error instanceof Error ? error.message : String(error)}). Call segue_checkpoint again.`);
				}
			}

			if (input.status !== "continue") {
				const manual = phase.manual;
				phase = { kind: "paused", reason: input.status === "complete" ? "task reported complete" : "task reported blocked", untilUserInput: true };
				setToolActive(false);
				notify(ctx, `pi-segue: task reported ${input.status}; not rotating.${manual ? "" : " Automatic rotation resumes with your next message."}`, "info");
				updateStatus(ctx);
				return {
					content: [{ type: "text", text: `Recorded (${input.status}). pi-segue will not rotate. Now finish your reply to the user: a short summary${input.status === "blocked" ? " and exactly what you need from them" : ""}. Don't start new work.` }],
					details: { path },
				};
			}

			const kickoff = buildKickoff(c.recoveryPrompt, { path, document });
			phase = { kind: "ready", kickoff, checkpointPath: path, manual: phase.manual };
			setToolActive(false);
			updateStatus(ctx);
			return {
				content: [{ type: "text", text: `Checkpoint saved${path ? ` to ${path}` : ""}. The conversation rotates when this turn ends. Stop now.` }],
				details: { path },
				terminate: true,
			};
		},
	});

	// ---------------------------------------------------------------- rotation

	async function rotate(token: string, ctx: ExtensionCommandContext): Promise<void> {
		if (phase.kind !== "rotating" || phase.token !== token) return; // stale or duplicate dispatch
		await ctx.waitForIdle();
		if (ctx.hasPendingMessages()) {
			// The user queued input; let it run and retry at the next settle.
			phase = { kind: "ready", kickoff: phase.kickoff, checkpointPath: phase.checkpointPath, manual: phase.manual };
			return;
		}
		const { kickoff, checkpointPath } = phase;
		const parentSession = ctx.sessionManager.getSessionFile();
		const carry: Carry = {
			state: { ...state, rotatedOut: undefined },
			model: ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined,
			thinking: pi.getThinkingLevel(),
			activeTools: pi.getActiveTools().filter((name) => name !== TOOL),
			sessionName: pi.getSessionName() ?? firstUserText(ctx),
			checkpointPath,
			parentSession,
		};
		const rotation = carry.state.rotations + 1;
		pi.appendEntry(STATE_ENTRY, { ...state, rotatedOut: true });

		let replaced = false;
		try {
			const result = await ctx.newSession({
				parentSession,
				setup: async (sessionManager) => {
					sessionManager.appendCustomEntry(CARRY_ENTRY, carry);
				},
				withSession: async (next) => {
					replaced = true;
					// Never throw from here: a throw exits Pi's TUI. Don't await the run either, so
					// this command returns and consecutive rotations don't nest.
					try {
						const sent = next.sendMessage(
							{ customType: MESSAGE_TYPE, content: kickoff, display: true, details: { kind: "kickoff", summary: `rotation ${rotation}` } satisfies SegueDetails },
							{ triggerTurn: true },
						);
						const failed = (error: unknown) => notify(next, `pi-segue: recovery prompt failed: ${error instanceof Error ? error.message : String(error)}. The checkpoint is at ${checkpointPath ?? "the previous session"}.`, "error");
						if (next.mode === "print") await sent.catch(failed);
						else void sent.catch(failed);
						// Taken here, not before newSession(): input can still arrive (and be held) while the
						// session is being replaced.
						const userInput = held;
						held = [];
						if (userInput.length) {
							// A real user message (not part of the kickoff), so it carries the user's authority.
							void next
								.sendUserMessage(heldContent(userInput), { deliverAs: "steer", expandPromptTemplates: true })
								.then(() => notify(next, `pi-segue: sent your message${userInput.length > 1 ? "s" : ""} from during the rotation to this conversation.`))
								.catch((error: unknown) => notify(next, `pi-segue: could not deliver your message to the new conversation (${error instanceof Error ? error.message : String(error)}); please send it again.`, "error"));
						}
					} catch (error) {
						notify(next, `pi-segue: could not submit the recovery prompt: ${error instanceof Error ? error.message : String(error)}`, "error");
					}
				},
			});
			if (result.cancelled) {
				pi.appendEntry(STATE_ENTRY, { ...state });
				pause(ctx, "another extension cancelled the new session; staying in this conversation. Run /segue now to retry.", "error");
			}
		} catch (error) {
			if (replaced) return;
			try {
				pi.appendEntry(STATE_ENTRY, { ...state });
				pause(ctx, `could not open a new session: ${error instanceof Error ? error.message : String(error)}`, "error");
			} catch {
				// The old runtime is gone; Pi reports the failure itself.
			}
		}
	}

	function firstUserText(ctx: ExtensionContext): string | undefined {
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const content = entry.message.content;
			const text = typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join(" ");
			const clean = text.replace(/\s+/g, " ").trim();
			if (clean) return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
		}
		return undefined;
	}

	// ---------------------------------------------------------------- command

	function statusText(ctx: ExtensionContext): string {
		const usage = ctx.getContextUsage();
		const t = threshold(ctx);
		const phaseText =
			phase.kind === "paused" ? `paused (${phase.reason})` : phase.kind === "requested"
					? "waiting for checkpoint"
					: phase.kind === "postponed"
						? "handling a late message, then checkpointing again"
						: phase.kind === "watching"
							? "watching"
							: "rotating";
		const lines = [
			`pi-segue: ${state.enabled ? "on" : "off"} · ${phaseText}`,
			t
				? `threshold ${formatTokens(t.tokens)}${t.capped ? ` (asked ${state.threshold ?? loaded.config.threshold} = ${formatTokens(t.requested)}, capped below compaction)` : ` (${state.threshold ?? loaded.config.threshold})`}`
				: "threshold: unavailable for this model (context window too small)",
			`context ${usage?.tokens != null ? formatTokens(usage.tokens) : "?"} of ${usage ? formatTokens(usage.contextWindow) : "?"}`,
			`rotations in this chain: ${state.rotations}/${loaded.config.maxRotations}`,
		];
		if (lastCheckpointPath) lines.push(`last checkpoint: ${displayPath(lastCheckpointPath, ctx.cwd)}`);
		lines.push(`config: ${loaded.sources.length ? loaded.sources.join(", ") : "defaults"}`);
		return lines.join("\n");
	}

	pi.registerCommand("segue", {
		description: "Automatic session rotation: on, off, now, threshold <value>, status",
		getArgumentCompletions: (prefix) =>
			["on", "off", "now", "status", "threshold "].filter((item) => item.startsWith(prefix)).map((item) => ({ value: item, label: item.trim() })),
		handler: async (args, ctx) => {
			const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			switch (sub) {
				case "__rotate":
					await rotate(rest[0] ?? "", ctx);
					return;
				case "status":
					notify(ctx, statusText(ctx));
					return;
				case "on": {
					state.enabled = true;
					if (phase.kind === "paused") phase = { kind: "watching" };
					persist();
					const t = threshold(ctx);
					notify(ctx, t ? `pi-segue on: rotates at ${formatTokens(t.tokens)} context tokens${t.capped ? " (capped below native compaction)" : ""}.` : "pi-segue on, but this model's context window is too small to rotate safely.", t ? "info" : "warning");
					break;
				}
				case "off":
					state.enabled = false;
					if (phase.kind !== "watching" && phase.kind !== "paused") {
						// Cancels a pending rotation too: a queued __rotate dispatch is a no-op once the phase changes.
						phase = { kind: "watching" };
						setToolActive(false);
						releaseHeld(ctx);
					}
					persist();
					notify(ctx, "pi-segue off: no automatic rotation in this conversation.");
					break;
				case "now": {
					if (phase.kind === "rotating" || phase.kind === "ready" || phase.kind === "postponed") {
						notify(ctx, "pi-segue: a rotation is already pending.");
						return;
					}
					if (phase.kind === "requested") {
						notify(ctx, "pi-segue: already waiting for the checkpoint.");
						return;
					}
					startRequest(true);
					const message = requestMessage("Rotation requested by the user.");
					if (ctx.isIdle()) pi.sendMessage(message, { triggerTurn: true });
					else pi.sendMessage(message, { deliverAs: "steer" });
					break;
				}
				case "threshold": {
					const value = rest.join("");
					if (!value || !parseThreshold(value)) {
						notify(ctx, 'Usage: /segue threshold <value>, for example 500k, 1.2m, 60% or 400000 (minimum 1000 tokens).', "warning");
						return;
					}
					state.threshold = value;
					persist();
					const t = threshold(ctx);
					notify(ctx, t ? `pi-segue threshold ${formatTokens(t.tokens)}${t.capped ? ` (asked ${formatTokens(t.requested)}; capped below native compaction)` : ""}.` : "Threshold saved, but this model's window is too small to rotate safely.");
					break;
				}
				default:
					notify(ctx, "Usage: /segue [on|off|now|status|threshold <value>]", "warning");
					return;
			}
			updateStatus(ctx);
		},
	});

	// ---------------------------------------------------------------- rendering

	pi.registerMessageRenderer<SegueDetails>(MESSAGE_TYPE, (message, options, theme) => {
		const details = message.details;
		const label =
			details?.kind === "kickoff"
				? `↻ pi-segue: continued from checkpoint (${details.summary})`
				: details?.kind === "reminder"
					? `↻ pi-segue: ${details.summary}`
					: `↻ pi-segue: checkpoint requested · ${details?.summary ?? ""}`;
		const body = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const text = options.expanded ? `${theme.fg("accent", label)}\n${body}` : theme.fg("dim", label);
		return new Text(text, options.outputPad, 0);
	});
}
