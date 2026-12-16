// Test fixture: a scripted local model for driving real Pi through pi-segue rotations.
// Loaded with -e by tests/scripted/run.py only. No network, no credentials.
//
// The "task" is TASK_STEPS steps; step k appends "step-k" to steps.log (so duplicate work is
// visible) and creates step-k.txt. Reported usage grows with every assistant message in the
// context, so the rotation threshold is crossed deterministically. Behaviour per scenario
// (SEGUE_SCENARIO): task | ignore | complete | blocked | invalid | loop.
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { join } from "node:path";

type Block = { type: "text"; text: string } | { type: "toolCall"; name: string; arguments: Record<string, unknown> };

const SCENARIO = process.env.SEGUE_SCENARIO ?? "task";
const STEPS = Number(process.env.TASK_STEPS ?? 12);
const PER_TURN = Number(process.env.TOKENS_PER_TURN ?? 4000);
let jumped = false;
// FAIL_ON_REQUEST=1: the first response to a checkpoint request is a (non-retryable) provider error.
let failedRequest = false;
// FAIL_ON_KICKOFF=1: the first response to a recovery prompt is a (non-retryable) provider error.
let failedKickoff = false;

function textOf(message: any): string {
	const c = message?.content;
	if (typeof c === "string") return c;
	if (!Array.isArray(c)) return "";
	return c.map((p: any) => (p.type === "text" ? p.text : "")).join("\n");
}

function decide(messages: any[]): Block[] | "fail" {
	const assistants = messages.filter((m) => m.role === "assistant");
	const lastUser = [...messages].reverse().find((m) => m.role === "user" || m.role === "custom");
	const lastUserIdx = messages.lastIndexOf(lastUser);
	const sinceUser = messages.slice(lastUserIdx + 1);
	const lastUserText = textOf(lastUser);
	const toolResults = sinceUser.filter((m) => m.role === "toolResult");
	const lastResult = toolResults.at(-1);

	// Highest completed step visible in this conversation (kickoff checkpoint or own work).
	let done = 0;
	for (const m of messages) {
		for (const match of textOf(m).matchAll(/DONE_THROUGH=(\d+)/g)) done = Math.max(done, Number(match[1]));
		if (m.role === "assistant") {
			for (const part of m.content ?? []) {
				if (part.type === "toolCall" && part.name === "bash") {
					const s = /echo step-(\d+) >> steps.log/.exec(String(part.arguments?.command ?? ""));
					if (s) done = Math.max(done, Number(s[1]));
				}
			}
		}
	}

	// A checkpoint request stays pending until it is answered, even if the user writes in between
	// (as a real model would still see the request in its context).
	const isSegueRequest = (m: any) => textOf(m).startsWith("[pi-segue]") && !textOf(m).includes("<checkpoint");
	const reqIdx = messages.findLastIndex(isSegueRequest);
	const sinceReq = reqIdx >= 0 ? messages.slice(reqIdx + 1) : [];
	const answered = sinceReq.some((m) => m.role === "toolResult" && /Checkpoint saved|Recorded \(|rotation cancelled/.test(textOf(m)));
	// follow-user: like a real model seen live, a user message after the request ("carry on") makes it
	// drop the checkpoint and keep working, until a pi-segue message comes after that user message.
	const userAfterReq = messages.findLastIndex((m) => m.role === "user" && !textOf(m).startsWith("[pi-segue]"));
	const distracted = SCENARIO === "follow-user" && userAfterReq > reqIdx && messages.findLastIndex(isSegueRequest) < userAfterReq;
	// busy: keeps working through the first request (seen live); a reminder makes it checkpoint.
	const busy = (SCENARIO === "busy" && !textOf(messages[reqIdx]).includes("still waiting")) || SCENARIO === "busy-forever";
	const isRequest = reqIdx >= 0 && !answered && !distracted && !busy;
	const reqResult = sinceReq.filter((m) => m.role === "toolResult").at(-1);
	if (lastUserText.includes("<checkpoint") && sinceUser.length === 0 && process.env.FAIL_ON_KICKOFF === "1" && !failedKickoff) {
		failedKickoff = true;
		return "fail";
	}
	if (isRequest && process.env.FAIL_ON_REQUEST === "1" && !failedRequest) {
		failedRequest = true;
		return "fail";
	}
	const lastText = textOf(lastResult);
	if (/Recorded \(|has not requested|rotation cancelled|already saved/.test(lastText)) return [{ type: "text", text: `STOPPED ${lastText.slice(0, 40)}` }];
	if (isRequest) {
		if (SCENARIO === "ignore") return [{ type: "text", text: "IGNORING_CHECKPOINT_REQUEST I keep going later." }];
		if (SCENARIO === "complete" || SCENARIO === "blocked") {
			return [{ type: "toolCall", name: "segue_checkpoint", arguments: { status: SCENARIO, note: `Task ${SCENARIO}. DONE_THROUGH=${done}` } }];
		}
		// blocked-resume: blocked (waiting for approval) until a user message says "approved".
		const approved = messages.some((m) => m.role === "user" && textOf(m).includes("approved"));
		if (SCENARIO === "blocked-resume" && !approved) {
			return [{ type: "toolCall", name: "segue_checkpoint", arguments: { status: "blocked", note: `Waiting for approval. DONE_THROUGH=${done}` } }];
		}
		const wrote = sinceReq.some((m) => m.role === "assistant" && m.content?.some((p: any) => p.type === "toolCall" && p.name === "write"));
		const rejected = reqResult?.isError && textOf(reqResult).includes("Checkpoint rejected");
		if (SCENARIO === "invalid") {
			// Always claims a checkpoint file it never wrote.
			return [{ type: "toolCall", name: "segue_checkpoint", arguments: { status: "continue", note: "x".repeat(300), updated: ["NEVER_WRITTEN.md"] } }];
		}
		if (!wrote) {
			return [{ type: "toolCall", name: "write", arguments: { path: "CHECKPOINT.md", content: `# Checkpoint\nDONE_THROUGH=${done}\nNEXT: step ${done + 1}\n` } }];
		}
		if (SCENARIO === "session-file" && !rejected && process.env.SEGUE_SESSION_DIR) {
			// First claims a Pi session file (always freshly modified) as its checkpoint file.
			const session = readdirSync(process.env.SEGUE_SESSION_DIR, { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"));
			const note = "Objective: steps. DONE_THROUGH=" + done + ". ".padEnd(260, ".");
			if (session && !sinceReq.some((m) => m.role === "toolResult" && textOf(m).includes("written by Pi"))) {
				return [{ type: "toolCall", name: "segue_checkpoint", arguments: { status: "continue", note, updated: [join(process.env.SEGUE_SESSION_DIR, session)] } }];
			}
		}
		if (rejected && !(SCENARIO === "session-file" && textOf(reqResult).includes("written by Pi"))) return [{ type: "text", text: "REJECTED_UNEXPECTEDLY" }];
		const note = `Objective: complete steps 1..${STEPS} (each appends to steps.log and creates step-k.txt). DONE_THROUGH=${done}. Next action: run step ${done + 1}. Verification: steps.log lists each step once. No pending approvals. Checkpoint file: CHECKPOINT.md. `.padEnd(260, ".");
		// SEGUE_EXTRA_REFERENCE: a file elsewhere (another worktree, for example) the next conversation should read.
		const references = ["README.md", ...(process.env.SEGUE_EXTRA_REFERENCE ? [process.env.SEGUE_EXTRA_REFERENCE] : [])];
		return [{ type: "toolCall", name: "segue_checkpoint", arguments: { status: "continue", note, updated: ["CHECKPOINT.md"], references } }];
	}

	// A user prompt may cap the steps for this run ("steps 1 to 3", "steps up to 16").
	let limit = STEPS;
	for (const m of messages) {
		if (m.role !== "user" || textOf(m).startsWith("[pi-segue]")) continue;
		const cap = /steps (?:1 to|up to) (\d+)/.exec(textOf(m));
		if (cap) limit = Math.min(STEPS, Number(cap[1]));
	}
	if (done >= limit) return [{ type: "text", text: `ALL_DONE steps=${limit}` }];
	const k = done + 1;
	void assistants;
	return [{ type: "toolCall", name: "bash", arguments: { command: `echo step-${k} >> steps.log && echo ${k} > step-${k}.txt && echo ok-${k}` } }];
}

export default function (pi: ExtensionAPI): void {
	// Simulates another extension refusing session replacement (SEGUE_CANCEL_SWITCH=1).
	// SEGUE_CANCEL_DELAY_MS makes it think first, so input can arrive while the switch is pending.
	if (process.env.SEGUE_CANCEL_SWITCH === "1") {
		pi.on("session_before_switch", async () => {
			await new Promise((r) => setTimeout(r, Number(process.env.SEGUE_CANCEL_DELAY_MS ?? 0)));
			return { cancel: true };
		});
	}
	// Simulates another extension sending a user message right after the checkpoint is saved (SEGUE_EXT_INPUT=1).
	if (process.env.SEGUE_EXT_INPUT === "1") {
		let sent = false;
		pi.on("tool_result", (event) => {
			if (sent || event.toolName !== "segue_checkpoint" || event.isError) return;
			sent = true;
			pi.sendUserMessage("EXT_NOTE from another extension", { deliverAs: "followUp" });
		});
	}
	// /ext-say <text>: another extension sending a user message (input source "extension").
	pi.registerCommand("ext-say", {
		description: "test only",
		handler: async (args) => pi.sendUserMessage(args),
	});
	pi.registerProvider("segue-test", {
		baseUrl: "http://127.0.0.1/unused",
		apiKey: "test-only",
		api: "openai-completions",
		models: [
			{ id: "scripted", name: "Segue scripted", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4_000 },
		],
		streamSimple(model, context) {
			const messages = context.messages as any[];
			// Pi's compaction asks the model for a summary; answer it with text.
			const summarising = messages.some((m) => m.role === "user" && textOf(m).startsWith("<conversation>"));
			let summaryDone = 0;
			if (summarising) for (const m of messages) for (const x of textOf(m).matchAll(/step-(\d+) >> steps.log|DONE_THROUGH=(\d+)/g)) summaryDone = Math.max(summaryDone, Number(x[1] ?? x[2]));
			const decided = summarising ? [{ type: "text" as const, text: `COMPACTION_SUMMARY DONE_THROUGH=${summaryDone}` }] : decide(messages);
			const step: Block[] = decided === "fail" ? [] : decided;
			const assistants = messages.filter((m) => m.role === "assistant").length;
			// JUMP_AT=n: the n-th assistant message reports a context that crosses Pi's own
			// auto-compaction trigger in one step (a huge tool result, for example).
			const jump = !jumped && !summarising && Number(process.env.JUMP_AT ?? 0) === assistants + 1;
			if (jump) jumped = true;
			// BASE_AFTER_ROTATION=n: a recovered conversation starts at n tokens (big instructions + checkpoint).
			const recovered = messages.some((m) => textOf(m).includes("<checkpoint"));
			const base = recovered && process.env.BASE_AFTER_ROTATION ? Number(process.env.BASE_AFTER_ROTATION) : 2_000;
			const input = SCENARIO === "loop" ? 60_000 : jump ? 90_000 : base + PER_TURN * assistants;
			const stream = createAssistantMessageEventStream();
			const output: any = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: input + 50, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
			};
			(async () => {
				stream.push({ type: "start", partial: output });
				if (decided === "fail") {
					await new Promise((r) => setTimeout(r, 20));
					output.stopReason = "error";
					output.errorMessage = "scripted invalid request (not retryable)";
					stream.push({ type: "error", reason: "error", error: output });
					stream.end();
					return;
				}
				let n = 0;
				// RESPONSE_DELAY_MS: slow responses down so a test can type while a phase is visible.
				await new Promise((r) => setTimeout(r, Number(process.env.RESPONSE_DELAY_MS ?? 0)));
				for (const b of step) {
					await new Promise((r) => setTimeout(r, 20));
					const i = output.content.length;
					if (b.type === "text") {
						output.content.push({ type: "text", text: b.text });
						stream.push({ type: "text_start", contentIndex: i, partial: output });
						stream.push({ type: "text_delta", contentIndex: i, delta: b.text, partial: output });
						stream.push({ type: "text_end", contentIndex: i, content: b.text, partial: output });
					} else {
						const call = { type: "toolCall", id: `call_${Date.now()}_${n++}`, name: b.name, arguments: b.arguments };
						output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex: i, partial: output });
						stream.push({ type: "toolcall_delta", contentIndex: i, delta: JSON.stringify(b.arguments), partial: output });
						stream.push({ type: "toolcall_end", contentIndex: i, toolCall: call as any, partial: output });
					}
				}
				output.stopReason = output.content.some((c: any) => c.type === "toolCall") ? "toolUse" : "stop";
				stream.push({ type: "done", reason: output.stopReason, message: output });
				stream.end();
			})();
			return stream;
		},
	});
}
