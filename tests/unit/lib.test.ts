import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitProbeDirs, renderCheckpointDocument, validateCheckpoint } from "../../lib/checkpoint.ts";
import { buildCheckpointRequest, buildKickoff, DEFAULT_CHECKPOINT_PROMPT, DEFAULT_RECOVERY_PROMPT } from "../../lib/prompts.ts";
import { compactionSettings, DEFAULTS, effectiveThreshold, loadConfig, parseThreshold } from "../../lib/config.ts";

const compaction = { enabled: true, reserveTokens: 16_384 };

test("thresholds accept percentages, k/m suffixes and plain token counts", () => {
	assert.deepEqual(parseThreshold("70%"), { kind: "percent", fraction: 0.7 });
	assert.deepEqual(parseThreshold("500k"), { kind: "tokens", tokens: 500_000 });
	assert.deepEqual(parseThreshold("1.2M"), { kind: "tokens", tokens: 1_200_000 });
	assert.deepEqual(parseThreshold("400000"), { kind: "tokens", tokens: 400_000 });
	assert.deepEqual(parseThreshold("400_000"), { kind: "tokens", tokens: 400_000 });
	for (const bad of ["0%", "100%", "abc", "", "0.7", "500"]) assert.equal(parseThreshold(bad), undefined, bad);
});

test("500k on a 1M model rotates at 500k", () => {
	const t = effectiveThreshold({ kind: "tokens", tokens: 500_000 }, 1_000_000, { enabled: true, reserveTokens: 40_000 }, 32_000);
	assert.deepEqual(t, { tokens: 500_000, requested: 500_000, limit: 928_000, capped: false });
});

test("500k on a 200k model is capped below native compaction minus headroom", () => {
	const t = effectiveThreshold({ kind: "tokens", tokens: 500_000 }, 200_000, compaction, 32_000);
	assert.equal(t?.tokens, 200_000 - 16_384 - 32_000);
	assert.equal(t?.capped, true);
});

test("the default 70% leaves room before compaction on a 200k model", () => {
	const t = effectiveThreshold({ kind: "percent", fraction: 0.7 }, 200_000, compaction, DEFAULTS.headroom);
	assert.equal(t?.tokens, 140_000);
	assert.equal(t?.capped, false);
});

test("compaction settings follow Pi: model override, then ordinary setting, then 16384; enabled is global", () => {
	assert.deepEqual(compactionSettings(undefined, "a/b"), { enabled: true, reserveTokens: 16_384 });
	assert.deepEqual(compactionSettings({ compaction: { reserveTokens: 30_000 } }, "a/b"), { enabled: true, reserveTokens: 30_000 });
	const settings = { compaction: { enabled: false, reserveTokens: 30_000, modelOverrides: { "a/b/c": { reserveTokens: 400_000 }, "x/y": { keepRecentTokens: 5 } } } };
	assert.deepEqual(compactionSettings(settings, "a/b/c"), { enabled: false, reserveTokens: 400_000 });
	assert.deepEqual(compactionSettings(settings, "x/y"), { enabled: false, reserveTokens: 30_000 });
	// Values Pi would reject don't leak into the threshold maths.
	assert.deepEqual(compactionSettings({ compaction: { reserveTokens: "big", modelOverrides: { "a/b": { reserveTokens: -1 } } } }, "a/b"), { enabled: true, reserveTokens: 16_384 });
});

test("disabled compaction only subtracts headroom; tiny windows cannot rotate", () => {
	assert.equal(effectiveThreshold({ kind: "percent", fraction: 0.99 }, 100_000, { enabled: false, reserveTokens: 16_384 }, 32_000)?.tokens, 68_000);
	assert.equal(effectiveThreshold({ kind: "percent", fraction: 0.5 }, 40_000, compaction, 32_000), undefined);
});

test("project config overrides global per key; bad keys are reported and ignored", () => {
	const dir = mkdtempSync(join(tmpdir(), "segue-config-"));
	const global = join(dir, "global.json");
	const project = join(dir, "project.json");
	writeFileSync(join(dir, "recovery.md"), "Recover from FILE.\n");
	writeFileSync(global, JSON.stringify({ threshold: "500k", maxRotations: 5, recoveryPromptFile: "recovery.md" }));
	writeFileSync(project, JSON.stringify({ threshold: "60%", checkpointFiles: ["docs/CHECKPOINT.md"], bogus: 1, headroom: -1 }));
	const loaded = loadConfig([global, project, join(dir, "missing.json")]);
	assert.equal(loaded.config.threshold, "60%");
	assert.equal(loaded.config.maxRotations, 5);
	assert.equal(loaded.config.recoveryPrompt, "Recover from FILE.");
	assert.deepEqual(loaded.config.checkpointFiles, ["docs/CHECKPOINT.md"]);
	assert.equal(loaded.config.headroom, DEFAULTS.headroom);
	assert.deepEqual(loaded.sources, [global, project]);
	assert.equal(loaded.errors.length, 2);
});

test("malformed JSON is an error, not a crash", () => {
	const dir = mkdtempSync(join(tmpdir(), "segue-config-"));
	writeFileSync(join(dir, "bad.json"), "{nope");
	const loaded = loadConfig([join(dir, "bad.json")]);
	assert.deepEqual(loaded.config, DEFAULTS);
	assert.equal(loaded.errors.length, 1);
});

function project() {
	const cwd = mkdtempSync(join(tmpdir(), "segue-ckpt-"));
	const note = "N".repeat(250);
	return { cwd, note };
}

test("a fresh, listed checkpoint file and a long note are accepted", () => {
	const { cwd, note } = project();
	const requestedAt = Date.now();
	writeFileSync(join(cwd, "CHECKPOINT.md"), "state");
	const result = validateCheckpoint({ status: "continue", note, updated: ["CHECKPOINT.md"], references: ["CHECKPOINT.md"] }, { cwd, requestedAt, requiredFiles: ["CHECKPOINT.md"], minNoteChars: 200 });
	assert.deepEqual(result.errors, []);
	assert.equal(result.files.length, 1);
});

test("a stale file, a missing file, an unlisted required file and a short note are all rejected", () => {
	const { cwd } = project();
	writeFileSync(join(cwd, "old.md"), "old");
	const past = new Date(Date.now() - 60_000);
	utimesSync(join(cwd, "old.md"), past, past);
	const result = validateCheckpoint(
		{ status: "continue", note: "too short", updated: ["old.md", "nope.md"], references: ["gone.md"] },
		{ cwd, requestedAt: Date.now(), requiredFiles: ["docs/CHECKPOINT.md"], minNoteChars: 200 },
	);
	assert.equal(result.errors.length, 5, result.errors.join("\n"));
	assert.match(result.errors.join("\n"), /reference gone.md does not exist/);
	assert.match(result.errors.join("\n"), /not modified after/);
	assert.match(result.errors.join("\n"), /does not exist/);
	assert.match(result.errors.join("\n"), /required checkpoint file docs\/CHECKPOINT.md/);
	assert.match(result.errors.join("\n"), /at least 200/);
});

test("files Pi writes itself (the session directory) don't count as updated checkpoint files", () => {
	const { cwd, note } = project();
	const sessionDir = mkdtempSync(join(tmpdir(), "segue-sessions-"));
	const outside = mkdtempSync(join(tmpdir(), "segue-notes-"));
	const requestedAt = Date.now();
	writeFileSync(join(sessionDir, "session.jsonl"), "{}");
	writeFileSync(join(sessionDir, "session.segue.md"), "old checkpoint");
	writeFileSync(join(outside, "NOTES.md"), "progress");
	const result = validateCheckpoint(
		{ status: "continue", note, updated: [join(sessionDir, "session.jsonl"), join(sessionDir, "session.segue.md"), join(outside, "NOTES.md")] },
		{ cwd, requestedAt, requiredFiles: [], minNoteChars: 200, sessionDir },
	);
	assert.equal(result.errors.length, 2, result.errors.join("\n"));
	for (const error of result.errors) assert.match(error, /written by Pi/);
	assert.deepEqual(
		result.files.map((file) => file.path),
		[join(outside, "NOTES.md")],
	);
});

test("the session-directory rule is skipped when the project is inside the session directory", () => {
	const { cwd, note } = project();
	writeFileSync(join(cwd, "CHECKPOINT.md"), "state");
	const result = validateCheckpoint({ status: "continue", note, updated: ["CHECKPOINT.md"] }, { cwd, requestedAt: Date.now() - 1, requiredFiles: [], minNoteChars: 200, sessionDir: cwd });
	assert.deepEqual(result.errors, []);
});

test("complete and blocked need only a short note", () => {
	const { cwd } = project();
	const result = validateCheckpoint({ status: "complete", note: "All tasks done and verified." }, { cwd, requestedAt: Date.now(), requiredFiles: [], minNoteChars: 200 });
	assert.deepEqual(result.errors, []);
});

const baseRender = {
	input: { status: "continue" as const, note: "Next: step 5." },
	files: [],
	createdAt: new Date("2026-12-17T00:00:00Z"),
	rotation: 2,
};

test("the checkpoint records the model and thinking level in use", () => {
	const doc = renderCheckpointDocument({ ...baseRender, facts: { cwd: "/w", repos: [] }, model: "openai-codex/gpt-6.3-astra", thinking: "medium" });
	assert.match(doc, /- Model when checkpointed: openai-codex\/gpt-6.3-astra · thinking medium/);
	assert.doesNotMatch(renderCheckpointDocument({ ...baseRender, facts: { cwd: "/w", repos: [] } }), /Model when checkpointed/);
});

test("the checkpoint records git state for every repository it names, working directory first", () => {
	const doc = renderCheckpointDocument({
		...baseRender,
		facts: {
			cwd: "/w/main",
			repos: [
				{ root: "/w/main", workingDirectory: true, branch: "main", head: "5a2402f", changed: [" M .scratch/next.md"] },
				{ root: "/w/slice", branch: "v1-sweep", head: "d5185a8", changed: [] },
				{ root: "/w/private", head: "9596d3c" },
			],
		},
	});
	assert.match(doc, /- Git \(working directory\): main @ 5a2402f\n {2}- Uncommitted changes \(git status, recorded by pi-segue\): 1\n {4}- ` M .scratch\/next.md`/);
	assert.match(doc, /- Git \/w\/slice: v1-sweep @ d5185a8\n {2}- Uncommitted changes \(git status, recorded by pi-segue\): none/);
	assert.match(doc, /- Git \/w\/private: \(detached\) @ 9596d3c\n/);
	assert.ok(doc.indexOf("/w/slice") < doc.indexOf("/w/private"));
});

test("git is probed in the working directory and each named file's directory, once each", () => {
	assert.deepEqual(gitProbeDirs("/w/main", ["notes.md", "/w/slice/a/x.md", "/w/slice/a/y.md", "../private/R.md", "/tmp/s.py"]), [
		"/w/main",
		"/w/slice/a",
		"/w/private",
		"/tmp",
	]);
});

test("the default checkpoint prompt asks for running background jobs and lasting locations", () => {
	assert.match(DEFAULT_CHECKPOINT_PROMPT, /background processes/);
	assert.match(DEFAULT_CHECKPOINT_PROMPT, /PID, log path/);
	assert.match(DEFAULT_CHECKPOINT_PROMPT, /\/tmp/);
});

test("the default recovery prompt reads only what the next action needs and never relaunches running jobs", () => {
	assert.doesNotMatch(DEFAULT_RECOVERY_PROMPT, /any files the checkpoint names/);
	assert.match(DEFAULT_RECOVERY_PROMPT, /only as the next action needs them/);
	assert.match(DEFAULT_RECOVERY_PROMPT, /never relaunch/);
});

test("a custom checkpoint prompt still gets the few-references rule; the kickoff carries the checkpoint", () => {
	const request = buildCheckpointRequest("Custom project prompt.", { requiredFiles: [], minNoteChars: 200, reason: "r" });
	assert.match(request, /Custom project prompt\./);
	assert.match(request, /about five at most/);
	assert.match(buildKickoff("Custom recovery.", { path: "/s.segue.md", document: "DOC" }), /Custom recovery\.[\s\S]*<checkpoint file="\/s.segue.md">\nDOC/);
});

test("named files are offered to open as needed, not to read first", () => {
	const doc = renderCheckpointDocument({ ...baseRender, facts: { cwd: "/w", repos: [] }, references: ["/w/spec.md"] });
	assert.match(doc, /- Files for the next action \(open as needed\):\n {2}- \/w\/spec.md/);
	assert.doesNotMatch(doc, /Read first/);
});
