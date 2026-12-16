// Configuration: defaults < global (<agentDir>/segue.json) < project (<cwd>/.pi/segue.json,
// only when the project is trusted). Pure apart from the file reads in loadConfig().
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DEFAULT_CHECKPOINT_PROMPT, DEFAULT_RECOVERY_PROMPT } from "./prompts.ts";

export interface SegueConfig {
	/** "70%", "500k", "1.2m" or a token count. */
	threshold: string;
	/** Tokens kept free between the rotation threshold and Pi's own compaction trigger. */
	headroom: number;
	/** Automatic rotations allowed in one chain before pi-segue stops. */
	maxRotations: number;
	checkpointPrompt: string;
	recoveryPrompt: string;
	/** Project files that must be updated (relative to the project root) before a checkpoint is accepted. */
	checkpointFiles: string[];
	/** Minimum length of the checkpoint note. */
	minNoteChars: number;
}

export const DEFAULTS: SegueConfig = {
	threshold: "70%",
	headroom: 32_000,
	maxRotations: 20,
	checkpointPrompt: DEFAULT_CHECKPOINT_PROMPT,
	recoveryPrompt: DEFAULT_RECOVERY_PROMPT,
	checkpointFiles: [],
	minNoteChars: 200,
};

export const MAX_NOTE_CHARS = 30_000;

export interface LoadedConfig {
	config: SegueConfig;
	/** Files that contributed, in precedence order. */
	sources: string[];
	/** Human-readable problems; invalid keys fall back to the lower layer. */
	errors: string[];
}

type Layer = Record<string, unknown>;

export function loadConfig(files: string[]): LoadedConfig {
	let config: SegueConfig = { ...DEFAULTS };
	const sources: string[] = [];
	const errors: string[] = [];
	for (const file of files) {
		if (!existsSync(file)) continue;
		let layer: Layer;
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
			layer = parsed as Layer;
		} catch (error) {
			errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		sources.push(file);
		config = mergeLayer(config, layer, dirname(file), (message) => errors.push(`${file}: ${message}`));
	}
	return { config, sources, errors };
}

export function mergeLayer(base: SegueConfig, layer: Layer, baseDir: string, error: (message: string) => void): SegueConfig {
	const next = { ...base };
	for (const [key, value] of Object.entries(layer)) {
		switch (key) {
			case "threshold":
				if ((typeof value === "string" || typeof value === "number") && parseThreshold(String(value))) next.threshold = String(value);
				else error(`threshold must look like "70%", "500k" or 500000`);
				break;
			case "headroom":
			case "maxRotations":
			case "minNoteChars":
				if (typeof value === "number" && Number.isInteger(value) && value >= 0) next[key] = value;
				else error(`${key} must be a non-negative integer`);
				break;
			case "checkpointPrompt":
			case "recoveryPrompt":
				if (typeof value === "string" && value.trim()) next[key] = value.trim();
				else error(`${key} must be a non-empty string`);
				break;
			case "checkpointPromptFile":
			case "recoveryPromptFile": {
				const target = key === "checkpointPromptFile" ? "checkpointPrompt" : "recoveryPrompt";
				if (typeof value !== "string" || !value.trim()) {
					error(`${key} must be a path`);
					break;
				}
				const path = isAbsolute(value) ? value : join(baseDir, value);
				try {
					const text = readFileSync(path, "utf8").trim();
					if (!text) throw new Error("file is empty");
					next[target] = text;
				} catch (e) {
					error(`${key} ${path}: ${e instanceof Error ? e.message : String(e)}`);
				}
				break;
			}
			case "checkpointFiles":
				if (Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim())) next.checkpointFiles = value.map((v) => v.trim());
				else error("checkpointFiles must be an array of paths");
				break;
			case "$schema":
				break;
			default:
				error(`unknown key "${key}"`);
		}
	}
	return next;
}

export type Threshold = { kind: "tokens"; tokens: number } | { kind: "percent"; fraction: number };

export function parseThreshold(raw: string): Threshold | undefined {
	const text = raw.trim().toLowerCase().replace(/[_,\s]/g, "");
	let match = /^(\d+(?:\.\d+)?)%$/.exec(text);
	if (match) {
		const percent = Number(match[1]);
		return percent > 0 && percent < 100 ? { kind: "percent", fraction: percent / 100 } : undefined;
	}
	match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(text);
	if (!match) return undefined;
	const tokens = Math.round(Number(match[1]) * (match[2] === "k" ? 1_000 : match[2] === "m" ? 1_000_000 : 1));
	return tokens >= 1_000 ? { kind: "tokens", tokens } : undefined;
}

/** Pi's built-in compaction.reserveTokens default (docs/compaction.md). */
const PI_RESERVE_TOKENS = 16_384;

/**
 * Pi's auto-compaction settings for a model ("provider/modelId"), resolved as Pi documents it:
 * the model override, then the ordinary setting, then the built-in default; `enabled` is global.
 * Values Pi would reject fall back instead of feeding the threshold maths.
 */
export function compactionSettings(settings: unknown, modelKey: string): { enabled: boolean; reserveTokens: number } {
	const compaction = (settings as { compaction?: Record<string, unknown> } | undefined)?.compaction ?? {};
	const valid = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
	const override = (compaction.modelOverrides as Record<string, { reserveTokens?: unknown }> | undefined)?.[modelKey]?.reserveTokens;
	const reserveTokens = valid(override) ? override : valid(compaction.reserveTokens) ? compaction.reserveTokens : PI_RESERVE_TOKENS;
	return { enabled: compaction.enabled !== false, reserveTokens };
}

export interface EffectiveThreshold {
	/** Rotation starts when context tokens reach this value. */
	tokens: number;
	/** What the configuration asked for. */
	requested: number;
	/** Highest safe value: below native compaction, minus headroom. */
	limit: number;
	capped: boolean;
}

/**
 * Resolve a threshold against the active model. Native auto-compaction starts at
 * contextWindow - reserveTokens; rotation must start `headroom` tokens earlier so the
 * checkpoint turn fits. Returns undefined when the window is too small to rotate safely.
 */
export function effectiveThreshold(
	threshold: Threshold,
	contextWindow: number,
	compaction: { enabled: boolean; reserveTokens: number },
	headroom: number,
): EffectiveThreshold | undefined {
	if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
	const requested = threshold.kind === "tokens" ? threshold.tokens : Math.floor(threshold.fraction * contextWindow);
	const limit = contextWindow - (compaction.enabled ? compaction.reserveTokens : 0) - headroom;
	if (limit < 1_000) return undefined;
	return { tokens: Math.min(requested, limit), requested, limit, capped: requested > limit };
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${+(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}
