// Default prompts and the fixed mechanism text pi-segue appends to every prompt.
// The configurable part says *what* to capture; the fixed part says *how* to report it,
// so a custom prompt can never lose the completion mechanism.

export const DEFAULT_CHECKPOINT_PROMPT = `This conversation is close to its context limit. pi-segue will continue the task in a fresh conversation.

Reach a safe stopping point: finish or cleanly pause the step you are on and don't start anything new. Don't commit, push or do anything destructive just because of the rotation, and don't ask the user for approval just because of it.

If the project has its own checkpoint, progress or handoff file (its instructions say so), update that and link to it rather than duplicating it.

Write the note for someone who has none of this conversation: the objective and agreed scope, what is done, what remains, decisions and assumptions, verification results, known issues, pending approvals, and the exact next action. Include paths to the relevant files, specs and instructions.

List any background processes you started that are still running or may still be (servers, test runs, builds, evaluations): the command, PID, log path and how to check on it. Say so if none are running. Anything the next conversation needs must be in a lasting place: move scripts or notes out of /tmp and other temporary locations first.`;

export const DEFAULT_RECOVERY_PROMPT = `You are continuing a task in a fresh conversation after an automatic session rotation. The previous conversation's checkpoint is below.

Read the project's instructions and the checkpoint below, and check the real project state (for example git status) against it. Open other files only as the next action needs them; don't re-read finished work. Check on any background processes the checkpoint lists and never relaunch one that is still running. Then continue with the next action. Don't redo completed work, don't reopen settled decisions, and keep anything waiting for approval waiting. If the task turns out to be complete, say so and stop.`;

export function checkpointMechanism(opts: { requiredFiles: string[]; minNoteChars: number }): string {
	const lines = [
		"How to finish (required): call the segue_checkpoint tool once, on its own, as your last action, with:",
		'- status: "continue" if authorised work remains that you can do without the user; "blocked" if what remains needs the user (an approval, a decision, access) and nothing else safe is left; "complete" only if all requested work is done and nothing awaits the user',
		`- note: the self-contained handoff described above (at least ${opts.minNoteChars} characters for "continue")`,
		"- updated: checkpoint or progress files you wrote for this checkpoint, if any (pi-segue checks they were modified after this request)",
		"- references: the few files the next conversation needs for its next action, such as the spec or plan it works from (must exist; about five at most, not everything you read)",
	];
	if (opts.requiredFiles.length) {
		lines.push(`This project requires these checkpoint files to be updated and listed in updated: ${opts.requiredFiles.join(", ")}`);
	}
	lines.push("Don't call any other tool after segue_checkpoint.");
	return lines.join("\n");
}

export function buildCheckpointRequest(prompt: string, opts: { requiredFiles: string[]; minNoteChars: number; reason: string }): string {
	return `[pi-segue] ${opts.reason}\n\n${prompt}\n\n${checkpointMechanism(opts)}`;
}

export function buildReminder(opts: { requiredFiles: string[]; minNoteChars: number; attempt: number }): string {
	return `[pi-segue] The session rotation is still waiting for a checkpoint (reminder ${opts.attempt}). ${checkpointMechanism(opts)}`;
}

/** After a user message arrives mid-checkpoint: models were seen taking "carry on" as cancelling it. */
export function buildUserInterjection(): string {
	return "[pi-segue] The user's message above doesn't cancel the session rotation. Take it into account (if it affects the remaining work, include it in the checkpoint note), reach a safe stopping point and call segue_checkpoint. (The user can cancel the rotation with /segue off.)";
}

export function buildKickoff(prompt: string, checkpoint: { path?: string; document: string }): string {
	const where = checkpoint.path ? ` file="${checkpoint.path}"` : "";
	return `[pi-segue] ${prompt}\n\n<checkpoint${where}>\n${checkpoint.document.trim()}\n</checkpoint>`;
}
