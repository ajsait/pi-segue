// Checkpoint validation and the checkpoint document. Validation is mechanical on purpose:
// the model's claim is accepted only if the files it names exist and were modified after
// the checkpoint was requested, and the note is long enough to be a real handoff.
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { MAX_NOTE_CHARS } from "./config.ts";

export type CheckpointStatus = "continue" | "complete" | "blocked";

export interface CheckpointInput {
	status: CheckpointStatus;
	note: string;
	/** Checkpoint/progress files written for this checkpoint: must exist and be freshly modified. */
	updated?: string[];
	/** Other files the next conversation should read: must exist. */
	references?: string[];
}

export interface CheckedFile {
	path: string;
	absolute: string;
	modifiedAt: number;
	bytes: number;
}

export interface ValidationResult {
	errors: string[];
	files: CheckedFile[];
	references: string[];
}

/** Clock tolerance for file mtimes (coarse filesystems, clock skew). */
const MTIME_SLACK_MS = 2_000;

export function validateCheckpoint(
	input: CheckpointInput,
	opts: {
		cwd: string;
		requestedAt: number;
		requiredFiles: string[];
		minNoteChars: number;
		/** Pi's session directory: its files change on their own, so freshness there proves nothing. */
		sessionDir?: string;
	},
): ValidationResult {
	const errors: string[] = [];
	const note = (input.note ?? "").trim();
	const minChars = input.status === "continue" ? opts.minNoteChars : Math.min(opts.minNoteChars, 20);
	if (note.length < minChars) errors.push(`note is ${note.length} characters; at least ${minChars} are needed for status "${input.status}".`);
	if (note.length > MAX_NOTE_CHARS) errors.push(`note is ${note.length} characters; keep it under ${MAX_NOTE_CHARS} and link to files instead of copying them.`);

	// Skip the rule when the project lives inside the session directory (e.g. --session-dir .).
	const sessionDir = opts.sessionDir && !isInside(opts.cwd, opts.sessionDir) && resolve(opts.cwd) !== resolve(opts.sessionDir) ? opts.sessionDir : undefined;
	const files: CheckedFile[] = [];
	const seen = new Set<string>();
	for (const path of input.updated ?? []) {
		const absolute = isAbsolute(path) ? path : resolve(opts.cwd, path);
		if (seen.has(absolute)) continue;
		seen.add(absolute);
		let stat;
		try {
			stat = statSync(absolute);
		} catch {
			errors.push(`${path} does not exist.`);
			continue;
		}
		if (!stat.isFile()) {
			errors.push(`${path} is not a file.`);
			continue;
		}
		if (sessionDir && isInside(absolute, sessionDir)) {
			errors.push(`${path} is written by Pi itself, so it can't show checkpoint progress. Update a project file instead, or list it under references.`);
			continue;
		}
		if (stat.size === 0) errors.push(`${path} is empty.`);
		if (stat.mtimeMs + MTIME_SLACK_MS < opts.requestedAt) {
			errors.push(`${path} was not modified after the checkpoint was requested (list files you only want the next conversation to read under references instead).`);
		}
		files.push({ path, absolute, modifiedAt: stat.mtimeMs, bytes: stat.size });
	}
	for (const required of opts.requiredFiles) {
		const absolute = resolve(opts.cwd, required);
		if (!seen.has(absolute)) errors.push(`required checkpoint file ${required} must be updated and listed in updated.`);
	}
	const references: string[] = [];
	for (const path of input.references ?? []) {
		const absolute = isAbsolute(path) ? path : resolve(opts.cwd, path);
		try {
			statSync(absolute);
			references.push(absolute);
		} catch {
			errors.push(`reference ${path} does not exist.`);
		}
	}
	return { errors, files, references };
}

function isInside(path: string, dir: string): boolean {
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return resolve(p);
		}
	};
	const rel = relative(real(dir), real(path));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export interface RepoFacts {
	/** Repository or worktree root (git rev-parse --show-toplevel). */
	root: string;
	/** The repository containing the working directory. */
	workingDirectory?: boolean;
	branch?: string;
	head?: string;
	changed?: string[];
}

export interface ProjectFacts {
	cwd: string;
	/** The working directory's repository first (if any), then each other repository a checkpoint file is in. */
	repos: RepoFacts[];
}

/** Directories to look for git repositories in: the working directory, then each named file's directory. */
export function gitProbeDirs(cwd: string, paths: string[]): string[] {
	const dirs = [resolve(cwd)];
	for (const path of paths) {
		const dir = dirname(isAbsolute(path) ? path : resolve(cwd, path));
		if (!dirs.includes(dir)) dirs.push(dir);
	}
	return dirs;
}

export function renderCheckpointDocument(opts: {
	input: CheckpointInput;
	files: CheckedFile[];
	references?: string[];
	facts: ProjectFacts;
	createdAt: Date;
	sessionFile?: string;
	rotation: number;
	contextTokens?: number;
	/** provider/id of the model in use. */
	model?: string;
	thinking?: string;
}): string {
	const { input, files, facts } = opts;
	const lines = [
		`# pi-segue checkpoint`,
		``,
		`- Created: ${opts.createdAt.toISOString()}`,
		`- Status: ${input.status}`,
		`- Rotation: ${opts.rotation}`,
		`- Working directory: ${facts.cwd}`,
	];
	if (opts.sessionFile) lines.push(`- Previous conversation: ${opts.sessionFile}`);
	if (opts.contextTokens != null) lines.push(`- Context when checkpointed: ${opts.contextTokens} tokens`);
	if (opts.model) lines.push(`- Model when checkpointed: ${opts.model}${opts.thinking ? ` · thinking ${opts.thinking}` : ""}`);
	for (const repo of facts.repos) {
		const label = repo.workingDirectory ? "(working directory)" : repo.root;
		lines.push(`- Git ${label}: ${repo.branch ?? "(detached)"} @ ${repo.head ?? "?"}`);
		if (!repo.changed) continue;
		const shown = repo.changed.slice(0, 30);
		lines.push(`  - Uncommitted changes (git status, recorded by pi-segue): ${repo.changed.length === 0 ? "none" : repo.changed.length}`);
		for (const entry of shown) lines.push(`    - \`${entry}\``);
		if (repo.changed.length > shown.length) lines.push(`    - … ${repo.changed.length - shown.length} more`);
	}
	if (files.length) {
		lines.push(`- Checkpoint files updated by the agent:`);
		for (const file of files) lines.push(`  - ${file.absolute}`);
	}
	if (opts.references?.length) {
		lines.push(`- Files for the next action (open as needed):`);
		for (const ref of opts.references) lines.push(`  - ${ref}`);
	}
	lines.push(``, `## Handoff note`, ``, input.note.trim(), ``);
	return lines.join("\n");
}

/** Path for the checkpoint document: next to the session file, so it shares its location and permissions. */
export function checkpointPathFor(sessionFile: string | undefined): string | undefined {
	if (!sessionFile) return undefined;
	return sessionFile.replace(/\.jsonl$/, "") + ".segue.md";
}

export function displayPath(path: string, cwd: string): string {
	const rel = relative(cwd, path);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}
