#!/usr/bin/env python3
"""pi-segue scripted integration tests.

Drives the real `pi` on PATH in RPC mode with the extension under test and a scripted local
model (tests/scripted/model.ts): no network, no credentials, no cost. Each scenario gets a
disposable agent directory, a disposable git project and its own session directory, and runs
in parallel. Assertions read the session files Pi wrote and the project state on disk.

    python3 tests/scripted/run.py            all scenarios
    python3 tests/scripted/run.py auto loop  named scenarios
    KEEP=1 python3 tests/scripted/run.py     keep the scenario directories
"""
import glob, json, os, shutil, subprocess, sys, tempfile, threading, time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = tempfile.mkdtemp(prefix="pi-segue-tests-")


class Failure(Exception):
    pass


class Run:
    def __init__(self, name, scenario="task", steps=12, config=None, project_config=None, env=None, extra=(), settings=None):
        self.name = name
        self.root = os.path.join(OUT, name)
        self.agent, self.project, self.sessions = (os.path.join(self.root, d) for d in ("agent", "project", "sessions"))
        for d in (self.agent, self.project):
            os.makedirs(d)
        json.dump({"radiusIntroShown": True, "lastChangelogVersion": "99", "quietStartup": True, **(settings or {})}, open(f"{self.agent}/settings.json", "w"))
        json.dump(config if config is not None else {"threshold": "20k"}, open(f"{self.agent}/segue.json", "w"))
        subprocess.run(["git", "init", "-q"], cwd=self.project, check=True)
        open(f"{self.project}/README.md", "w").write("disposable test project\n")
        subprocess.run(["git", "add", "."], cwd=self.project, check=True)
        subprocess.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], cwd=self.project, check=True)
        if project_config is not None:
            os.makedirs(f"{self.project}/.pi")
            json.dump(project_config, open(f"{self.project}/.pi/segue.json", "w"))
        environ = dict(os.environ, PI_CODING_AGENT_DIR=self.agent, PI_OFFLINE="1", SEGUE_SCENARIO=scenario, TASK_STEPS=str(steps), SEGUE_SESSION_DIR=self.sessions)
        for key in ("PI_CODING_AGENT", "PI_SESSION_FILE", "PI_SESSION_ID"):
            environ.pop(key, None)
        environ.update(env or {})
        self.events, self.notifications = [], []
        self.last_event = time.time()
        self.proc = subprocess.Popen(
            ["pi", "--mode", "rpc", "--approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
             "-e", f"{ROOT}/index.ts", "-e", f"{HERE}/model.ts", "--model", "segue-test/scripted", "--thinking", "high",
             "--session-dir", self.sessions, *extra],
            cwd=self.project, env=environ, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(f"{self.root}/stderr.log", "w"))
        self.on_event = None
        threading.Thread(target=self._read, daemon=True).start()
        # Wait until Pi answers: on a slow start, wait_quiet() could otherwise return before Pi has
        # processed anything (seen in CI: `manual` found no steps, `capped` no notification).
        self.send({"id": "ready", "type": "get_state"})
        end = time.time() + 60
        while not any(ev.get("type") == "response" and ev.get("id") == "ready" for ev in self.events):
            if time.time() > end or self.proc.poll() is not None:
                raise Failure("Pi did not answer get_state")
            time.sleep(0.05)

    def _read(self):
        buf = b""
        while True:
            chunk = self.proc.stdout.read1(65536)
            if not chunk:
                return
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                self.events.append(ev)
                self.last_event = time.time()
                if ev.get("type") == "extension_ui_request":
                    if ev.get("method") == "notify":
                        self.notifications.append(ev.get("message", ""))
                    elif ev.get("method") in ("select", "confirm", "input", "editor"):
                        self.send({"type": "extension_ui_response", "id": ev["id"], "cancelled": True})
                if self.on_event:
                    self.on_event(ev)

    def send(self, cmd):
        self.proc.stdin.write((json.dumps(cmd) + "\n").encode())
        self.proc.stdin.flush()

    def prompt(self, text, behavior=None):
        self.send({"type": "prompt", "message": text, **({"streamingBehavior": behavior} if behavior else {})})

    def wait_quiet(self, quiet=3.0, timeout=120):
        end = time.time() + timeout
        time.sleep(0.5)
        while time.time() < end:
            time.sleep(0.25)
            if time.time() - self.last_event > quiet:
                return
        raise Failure("timed out waiting for Pi to go quiet")

    def wait_notification(self, needle, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if any(needle in n for n in self.notifications):
                return True
            time.sleep(0.1)
        return False

    def close(self):
        try:
            self.proc.terminate()
            self.proc.wait(5)
        except Exception:
            self.proc.kill()

    # -- observations
    def session_files(self):
        files = sorted(glob.glob(f"{self.sessions}/**/*.jsonl", recursive=True))
        return [(f, [json.loads(l) for l in open(f) if l.strip()]) for f in files]

    def steps(self):
        path = f"{self.project}/steps.log"
        return [l.strip() for l in open(path)] if os.path.exists(path) else []

    def text_of(self, entries):
        out = []
        for e in entries:
            m = e.get("message") or {}
            c = m.get("content") if m else e.get("content")
            if isinstance(c, str):
                out.append(c)
            elif isinstance(c, list):
                out += [p.get("text", "") for p in c if isinstance(p, dict)]
        return "\n".join(out)


def expect(cond, message):
    if not cond:
        raise Failure(message)


def chain_checks(run, files):
    """Every rotated session links to its predecessor and is a genuinely new file."""
    for i, (path, entries) in enumerate(files[1:], 1):
        header = entries[0]
        expect(header.get("parentSession") == files[i - 1][0], f"{os.path.basename(path)} parentSession is {header.get('parentSession')}, expected {files[i - 1][0]}")
        expect(not any(e.get("type") == "message" and e.get("message", {}).get("role") == "user" for e in entries if False), "")
        carry = [e for e in entries if e.get("type") == "custom" and e.get("customType") == "pi-segue-carry"]
        expect(len(carry) == 1, f"{os.path.basename(path)} has {len(carry)} carry entries")
        # Fresh: no message from the previous conversation is replayed into the new one.
        prev_ids = {e.get("id") for e in files[i - 1][1]}
        expect(not prev_ids & {e.get("id") for e in entries[1:]}, "replacement session reuses entries from its predecessor")
    for path, entries in files[:-1]:
        states = [e["data"] for e in entries if e.get("type") == "custom" and e.get("customType") == "pi-segue-state"]
        expect(states and states[-1].get("rotatedOut") is True, f"{os.path.basename(path)} is not marked rotatedOut")


def models_in(entries):
    return [(e.get("provider"), e.get("modelId")) for e in entries if e.get("type") == "model_change"]


# ---------------------------------------------------------------------------- scenarios

def scenario_auto(run):
    """Threshold-triggered rotation, repeated, until the task completes; no duplicate work."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 24.")
    run.wait_quiet(4, 180)
    files = run.session_files()
    expect(len(files) >= 4, f"expected at least 3 rotations, got {len(files) - 1} ({run.notifications})")
    chain_checks(run, files)
    expect(run.steps() == [f"step-{k}" for k in range(1, 25)], f"steps.log {run.steps()}")
    final = files[-1][1]
    expect("ALL_DONE" in run.text_of(final), "final session did not report ALL_DONE")
    for path, entries in files[1:]:
        expect(("segue-test", "scripted") in models_in(entries), f"{os.path.basename(path)} lost the model: {models_in(entries)}")
        thinking = [e.get("thinkingLevel") for e in entries if e.get("type") == "thinking_level_change"]
        expect(not thinking or thinking[-1] == "high", f"{os.path.basename(path)} thinking {thinking}")
        names = [e.get("name") for e in entries if e.get("type") == "session_info"]
        expect(names and " · segue " in names[-1], f"{os.path.basename(path)} session name {names}")
        kick = run.text_of([e for e in entries if e.get("type") == "custom_message"])
        expect("<checkpoint" in kick and "DONE_THROUGH=" in kick, "kickoff lacks the checkpoint")
        expect("only as the next action needs them" in kick and "open as needed" in kick, "kickoff doesn't limit reading to the next action")
    request = run.text_of([e for e in files[0][1] if e.get("type") == "custom_message"])
    expect("background processes" in request and "about five at most" in request, "checkpoint request lacks the jobs / few-references rules")
    docs = glob.glob(f"{run.sessions}/**/*.segue.md", recursive=True)
    expect(len(docs) == len(files) - 1, f"{len(docs)} checkpoint documents for {len(files) - 1} rotations")
    doc = open(sorted(docs)[0]).read()
    expect("Uncommitted changes" in doc and "steps.log" in doc, "checkpoint document lacks git facts")
    expect(oct(os.stat(sorted(docs)[0]).st_mode & 0o777) == "0o600", "checkpoint document is not private")
    statuses = [ev.get("statusText") for ev in run.events if ev.get("method") == "setStatus" and ev.get("statusText")]
    expect(statuses and not any("\x1b" in s for s in statuses), f"RPC status text carries terminal escapes: {statuses[:3]}")
    return f"{len(files) - 1} rotations, 24 steps once each"


def scenario_manual(run):
    """/segue now with automatic rotation off: one rotation, recovery does not redo finished work."""
    run.prompt("Do the task: steps 1 to 3.")
    run.wait_quiet(2)
    expect(run.steps() == ["step-1", "step-2", "step-3"], f"steps {run.steps()}")
    run.prompt("/segue now")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 2, f"expected one rotation, got {len(files) - 1}")
    chain_checks(run, files)
    expect(run.steps() == ["step-1", "step-2", "step-3"], f"recovery redid work: {run.steps()}")
    expect("ALL_DONE" in run.text_of(files[1][1]), "recovered session did not detect completion")
    return "manual rotation, no duplicate work"


def scenario_manual_busy(run):
    """/segue now while the agent is working is steered in at the next step; no work is lost or repeated."""
    state = {"sent": False}

    def on_event(ev):
        if not state["sent"] and ev.get("type") == "tool_execution_end" and "ok-2" in json.dumps(ev.get("result", "")):
            state["sent"] = True
            run.prompt("/segue now")

    run.on_event = on_event
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(state["sent"], "never saw step 2 finish")
    expect(len(files) == 2, f"expected one rotation, got {len(files) - 1}")
    chain_checks(run, files)
    expect(run.steps() == [f"step-{k}" for k in range(1, 7)], f"steps {run.steps()}")
    return "steered rotation mid-run, steps once each"


def scenario_ignore(run):
    """The agent never checkpoints: two reminders, then the rotation is cancelled safely."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated without a checkpoint ({len(files)} sessions)")
    reminders = run.text_of(files[0][1]).count("still waiting for a checkpoint")
    expect(reminders == 2, f"{reminders} reminders")
    expect(any("without a valid checkpoint" in n for n in run.notifications), f"no failure notification: {run.notifications}")
    return "2 reminders, then paused, no rotation"


def scenario_invalid(run):
    """Checkpoints that fail validation are rejected; after 3 the rotation is cancelled."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated with an invalid checkpoint ({len(files)} sessions)")
    text = run.text_of(files[0][1])
    expect(text.count("Checkpoint rejected") >= 3, "rejections not reported to the model")
    expect(any("rejected 3 times" in n for n in run.notifications), f"notifications {run.notifications}")
    return "3 rejections, paused, no rotation"


def scenario_session_file(run):
    """A checkpoint that claims a Pi session file as its updated file is rejected (Pi writes it
    anyway, so its freshness proves nothing); the corrected checkpoint rotates."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 8.")
    run.wait_quiet(4)
    files = run.session_files()
    expect("written by Pi itself" in run.text_of(files[0][1]), "the session-file checkpoint was not rejected")
    expect(len(files) >= 2, f"no rotation after the corrected checkpoint ({run.notifications})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 9)], f"steps {run.steps()}")
    return "session file rejected as checkpoint evidence; corrected checkpoint rotated"


def scenario_complete(run):
    """status=complete: no rotation, automation paused, nothing resumes."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated a completed task ({len(files)} sessions)")
    expect(any("reported complete" in n for n in run.notifications), f"notifications {run.notifications}")
    expect("STOPPED Recorded (complete)" in run.text_of(files[0][1]), "the agent did not get to give its final reply")
    return "complete -> no rotation, final reply delivered"


def scenario_blocked(run):
    """status=blocked (e.g. pending approval): no rotation, no automatic continuation."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated a blocked task ({len(files)} sessions)")
    expect(any("reported blocked" in n for n in run.notifications), f"notifications {run.notifications}")
    expect("STOPPED Recorded (blocked)" in run.text_of(files[0][1]), "the agent did not get to give its final reply")
    return "blocked -> no rotation, final reply delivered"


def scenario_blocked_resume(run):
    """After status=blocked, nothing continues on its own; once the user answers, automatic rotation is armed again."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated a blocked task ({len(files)} sessions)")
    expect("STOPPED Recorded (blocked)" in run.text_of(files[0][1]), "the agent did not report blocked")
    before = run.steps()
    expect(len(before) < 12, f"work continued without the user: {before}")
    run.prompt("approved, continue.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) >= 2, f"no rotation after the user answered ({run.notifications})")
    chain_checks(run, files)
    expect(run.steps() == [f"step-{k}" for k in range(1, 13)], f"steps {run.steps()}")
    return f"blocked -> waited; after the user's answer {len(files) - 1} rotation(s); steps once each"


def scenario_blocked_extension(run):
    """After status=blocked, a message from another extension (not the user) doesn't re-arm automatic rotation."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1 and "STOPPED Recorded (blocked)" in run.text_of(files[0][1]), "the agent did not report blocked")
    requests = lambda: sum(1 for e in run.session_files()[0][1] if e.get("type") == "custom_message" and e.get("customType") == "pi-segue")
    before, asked = len(run.steps()), requests()
    run.prompt("/ext-say carry on with the steps")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(run.steps()) > before, f"the extension's message did not resume work: {run.steps()}")
    expect(requests() == asked and len(files) == 1, f"checkpoint requested after another extension's message ({requests() - asked} new requests, {len(files)} sessions)")
    return f"blocked -> extension message ran {len(run.steps()) - before} more steps over the threshold, no rotation"


def scenario_loop(run):
    """A fresh session already over the threshold pauses instead of rotating forever."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) == 2, f"expected exactly one rotation, got {len(files) - 1}")
    expect(any("avoid a loop" in n for n in run.notifications), f"notifications {run.notifications}")
    return "1 rotation, then loop guard"


def scenario_loop_late(run):
    """A fresh session that crosses the threshold after a turn or two (not the first) also pauses,
    instead of rotating every couple of steps until maxRotations."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) == 2, f"expected exactly one rotation, got {len(files) - 1} ({run.notifications})")
    expect(any("avoid a loop" in n for n in run.notifications), f"notifications {run.notifications}")
    expect(run.steps() == [f"step-{k}" for k in range(1, 13)], f"steps {run.steps()}")
    return "1 rotation, then late loop guard; work continued"


def scenario_max(run):
    """maxRotations bounds an unattended chain."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) == 3, f"expected 2 rotations, got {len(files) - 1}")
    expect(any("maxRotations" in n for n in run.notifications), f"notifications {run.notifications}")
    expect("ALL_DONE" in run.text_of(files[-1][1]), "work did not continue in the last session after the cap")
    return "capped at 2 rotations, work continued without rotating"


def scenario_project_file(run):
    """A project-level checkpoint file requirement (.pi/segue.json) is honoured."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, f"no rotation ({run.notifications})")
    doc = open(sorted(glob.glob(f"{run.sessions}/**/*.segue.md", recursive=True))[0]).read()
    expect("CHECKPOINT.md" in doc, "checkpoint document does not list the project checkpoint file")
    expect(run.steps() == [f"step-{k}" for k in range(1, 7)], f"steps {run.steps()}")
    return "project checkpoint file required and recorded"


def scenario_worktree(run):
    """Work spans the project and a second worktree: the checkpoint records git state for both, and the
    model and thinking level in use."""
    slice_dir = f"{run.root}/slice"
    subprocess.run(["git", "worktree", "add", "-q", "-b", "slice", slice_dir], cwd=run.project, check=True)
    open(f"{slice_dir}/NOTES.md", "w").write("slice work in progress\n")
    slice_head = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=slice_dir, capture_output=True, text=True, check=True).stdout.strip()
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, f"no rotation ({run.notifications})")
    doc = open(sorted(glob.glob(f"{run.sessions}/**/*.segue.md", recursive=True))[0]).read()
    expect("- Git (working directory): " in doc and "steps.log" in doc, f"working-directory git facts missing:\n{doc}")
    slice_real = os.path.realpath(slice_dir)
    expect(f"- Git {slice_real}: slice @ {slice_head}" in doc, f"second worktree not recorded:\n{doc}")
    expect("?? NOTES.md" in doc, f"second worktree's uncommitted file not recorded:\n{doc}")
    expect("- Model when checkpointed: segue-test/scripted · thinking high" in doc, f"model/thinking not recorded:\n{doc}")
    expect(run.steps() == [f"step-{k}" for k in range(1, 7)], f"steps {run.steps()}")
    return "both worktrees and the model recorded in the checkpoint"


def scenario_project_missing(run):
    """A required project checkpoint file that is not updated blocks the rotation."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) == 1, f"rotated without the required file ({len(files)} sessions)")
    expect("docs/STATE.md" in run.text_of(files[0][1]), "rejection does not name the required file")
    return "missing required file -> no rotation"


def scenario_off(run):
    """/segue off pauses automation: crossing the threshold does nothing."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("/segue off")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 8.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated while off ({len(files)} sessions)")
    expect("[pi-segue]" not in run.text_of(files[0][1]), "a checkpoint was requested while off")
    return "off -> no request"


def scenario_abort(run):
    """Interrupting the checkpoint turn (Escape / RPC abort) cancels the rotation."""
    state = {"sent": False}

    def on_event(ev):
        if not state["sent"] and ev.get("type") == "tool_execution_start" and ev.get("toolName") == "write":
            state["sent"] = True
            run.send({"type": "abort"})

    run.on_event = on_event
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(state["sent"], "never saw the checkpoint request")
    expect(len(files) == 1, f"rotated after abort ({len(files)} sessions)")
    expect(any("interrupted" in n for n in run.notifications), f"notifications {run.notifications}")
    return "abort -> rotation cancelled"


def scenario_error(run):
    """A provider error during the checkpoint turn cancels the rotation instead of leaving it stuck;
    /segue now then rotates normally."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 12.")
    run.wait_quiet(3)
    expect(len(run.session_files()) == 1, "rotated despite the failed checkpoint turn")
    expect(any("run failed" in n for n in run.notifications), f"no failure notification: {run.notifications}")
    run.notifications.clear()
    run.prompt("/segue status")
    run.wait_quiet(1)
    expect(any("paused" in n for n in run.notifications), f"status after the error: {run.notifications}")
    run.prompt("/segue now")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, f"/segue now did not rotate after the error ({run.notifications})")
    chain_checks(run, files)
    expect(run.steps() == [f"step-{k}" for k in range(1, 13)], f"steps {run.steps()}")
    return "error -> paused, not stuck; /segue now rotates; steps once each"


def scenario_kickoff_error(run):
    """The recovery prompt's run fails in the new session (provider error): Pi stays up in the new
    session with the checkpoint in its context, and a plain "continue" resumes without redoing work."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 8.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 2, f"expected one rotation before the failure, got {len(files) - 1} ({run.notifications})")
    expect(run.proc.poll() is None, "Pi exited after the failed recovery run")
    errors = [e for e in files[1][1] if e.get("type") == "message" and e["message"].get("stopReason") == "error"]
    expect(errors, "the recovery run did not fail as scripted")
    before = run.steps()
    run.prompt("Continue.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(run.steps() == [f"step-{k}" for k in range(1, 9)], f"steps {run.steps()} (before continue: {before})")
    expect("ALL_DONE" in run.text_of(files[-1][1]), "work did not finish after continue")
    return f"recovery run failed, Pi stayed in the new session, continue finished the work ({len(files) - 1} rotations)"


def queued_input(when, behavior, rotates=True, must_hold=False):
    """The user sends a message around the checkpoint (when: start | end of segue_checkpoint, or
    write = during the checkpoint turn). It must reach a conversation that can act on it: never a
    turn whose tools are all blocked, and never lost."""
    def scenario(run):
        state = {"sent": False}
        event = {"start": "tool_execution_start", "end": "tool_execution_end", "write": "tool_execution_start"}[when]
        tool = "write" if when == "write" else "segue_checkpoint"

        def on_event(ev):
            if not state["sent"] and ev.get("type") == event and ev.get("toolName") == tool:
                state["sent"] = True
                run.send({"type": "prompt", "id": "note", "message": "USER_NOTE please also keep going", "streamingBehavior": behavior})

        run.on_event = on_event
        run.prompt("/segue on")
        run.wait_quiet(1)
        run.prompt("Do the task: steps 1 to 8.")
        run.wait_quiet(4)
        files = run.session_files()
        expect(state["sent"], "never reached the checkpoint")
        if rotates:
            expect(len(files) >= 2, f"no rotation ({run.notifications})")
        else:
            expect(len(files) == 1, f"rotated although the switch was cancelled ({len(files)} sessions)")
        blocked = sum(run.text_of(entries).count("about to rotate") for _, entries in files)
        expect(blocked == 0, f"{blocked} tool call(s) blocked: the user's message ran in a dead turn")
        users = [(i, e) for i, (_, entries) in enumerate(files) for e in entries
                 if e.get("type") == "message" and e["message"].get("role") == "user" and "USER_NOTE" in run.text_of([e])]
        expect(len(users) == 1, f"USER_NOTE delivered {len(users)} times ({run.notifications})")
        expect(run.steps() == [f"step-{k}" for k in range(1, 9)], f"steps {run.steps()}")
        held = any(ev.get("type") == "response" and ev.get("id") == "note" and (ev.get("data") or {}).get("disposition") == "handled" for ev in run.events)
        if must_hold:
            expect(held, "the message was not held by pi-segue (timing): this scenario does not test what it claims")
        if held and rotates:
            expect(any("sent your message" in n for n in run.notifications), f"held, but no notice in the new conversation: {run.notifications}")
        return f"{behavior} at {when}: delivered once in session {users[0][0] + 1}{' (held by pi-segue)' if held else ''}, no blocked turn, steps once each"
    return scenario


def scenario_extension_input(run):
    """Another extension sends a user message right after the checkpoint: delivered exactly once, never into a
    turn whose tools are blocked, and the work isn't repeated."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 8.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, f"no rotation ({run.notifications})")
    blocked = sum(run.text_of(entries).count("about to rotate") for _, entries in files)
    expect(blocked == 0, f"{blocked} tool call(s) blocked: the message ran in a dead turn")
    users = [i for i, (_, entries) in enumerate(files) for e in entries
             if e.get("type") == "message" and e["message"].get("role") == "user" and "EXT_NOTE" in run.text_of([e])]
    expect(len(users) == 1, f"EXT_NOTE delivered {len(users)} times ({run.notifications})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 9)], f"steps {run.steps()}")
    held = any("sent your message" in n for n in run.notifications)
    return f"extension message delivered once in session {users[0] + 1}{' (held by pi-segue)' if held else ''}, no blocked turn, steps once each"


def scenario_follow_user(run):
    """A user message during checkpointing doesn't cancel the rotation: a model that would follow the user
    and keep working is reminded right away and checkpoints within a few turns."""
    state = {"sent": False}

    def on_event(ev):
        if not state["sent"] and ev.get("type") == "tool_execution_start" and ev.get("toolName") == "write":
            state["sent"] = True
            run.prompt("Quick note: use 2-space indentation. Carry on.", "steer")

    run.on_event = on_event
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 16.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(state["sent"], "never reached the checkpoint")
    entries = files[0][1]
    steer = next(i for i, e in enumerate(entries) if e.get("type") == "message" and "Carry on." in run.text_of([e]))
    turns = 0
    for e in entries[steer + 1:]:
        m = e.get("message") or {}
        if e.get("type") == "message" and m.get("role") == "assistant":
            turns += 1
            if any(p.get("type") == "toolCall" and p.get("name") == "segue_checkpoint" for p in m.get("content", [])):
                break
    expect(turns <= 3, f"{turns} assistant turns after the user's message before the checkpoint")
    expect(len(files) >= 2, f"no rotation ({run.notifications})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 17)], f"steps {run.steps()}")
    return f"checkpoint {turns} turns after the user's message; rotated; steps once each"


def scenario_busy(run):
    """An agent that keeps working through the checkpoint request is reminded within a few turns,
    not only when it finally stops."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 24.")
    run.wait_quiet(4)
    files = run.session_files()
    entries = files[0][1]
    req = next(i for i, e in enumerate(entries) if e.get("type") == "custom_message" and (e.get("details") or {}).get("kind") == "request")
    turns = 0
    for e in entries[req + 1:]:
        m = e.get("message") or {}
        if e.get("type") == "message" and m.get("role") == "assistant":
            turns += 1
            if any(p.get("type") == "toolCall" and p.get("name") == "segue_checkpoint" for p in m.get("content", [])):
                break
    expect(turns <= 8, f"{turns} assistant turns between the request and the checkpoint")
    expect(len(files) >= 2, f"no rotation ({run.notifications})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 25)], f"steps {run.steps()}")
    return f"checkpoint {turns} turns after the request (reminded mid-run); steps once each"


def scenario_busy_forever(run):
    """An agent that ignores the request and every reminder: after 3 mid-run reminders pi-segue gives up,
    the work carries on in this conversation, nothing is rotated."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 30.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) == 1, f"rotated without a checkpoint ({len(files)} sessions)")
    expect(any("kept working for" in n for n in run.notifications), f"notifications {run.notifications}")
    reminders = run.text_of(files[0][1]).count("still waiting for a checkpoint")
    expect(reminders == 3, f"{reminders} reminders")
    expect(run.steps() == [f"step-{k}" for k in range(1, 31)], f"steps {run.steps()}")
    return "3 mid-run reminders ignored -> rotation abandoned, work continued"


def scenario_resume_old(run):
    """Re-opening a rotated-out session does not resume automation there."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, "no rotation")
    run.send({"type": "switch_session", "sessionPath": files[0][0]})
    run.wait_quiet(1.5)
    run.notifications.clear()
    run.prompt("/segue status")
    run.wait_quiet(1)
    expect(any(n.startswith("pi-segue: off") for n in run.notifications), f"status after resume: {run.notifications}")
    return "old session resumes with automation off"


def scenario_cancelled(run):
    """Another extension cancels the new session: no rotation, the conversation stays usable, the user is told."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 8.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"{len(files)} sessions")
    expect(any("cancelled the new session" in n for n in run.notifications), f"notifications {run.notifications}")
    states = [e["data"] for e in files[0][1] if e.get("type") == "custom" and e.get("customType") == "pi-segue-state"]
    expect(not states[-1].get("rotatedOut"), "session left marked as rotated out")
    run.prompt("/segue status")
    run.wait_quiet(1)
    expect(any("paused" in n for n in run.notifications), "status does not show paused")
    return "cancelled switch -> stays, paused, state restored"


def scenario_compaction(run):
    """Context jumps past Pi's own compaction trigger in one turn: Pi compacts, pi-segue still
    checkpoints and rotates, and the work continues once each."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 16.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(any(e.get("type") == "compaction" for _, entries in files for e in entries), f"no compaction happened ({run.notifications})")
    expect(len(files) >= 2, f"no rotation after compaction ({run.notifications})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 17)], f"steps {run.steps()}")
    return f"auto-compaction and {len(files) - 1} rotations, steps once each"


def scenario_capped(run):
    """A threshold above the compaction trigger is capped so rotation happens before compaction."""
    run.prompt("/segue on")
    expect(run.wait_notification("pi-segue on"), f"no response to /segue on: {run.notifications}")
    expect(any("capped" in n for n in run.notifications), f"no cap notice: {run.notifications}")
    run.prompt("Do the task: steps 1 to 16.")
    run.wait_quiet(4)
    files = run.session_files()
    expect(len(files) >= 2, "no rotation")
    expect(not any(e.get("type") == "compaction" for _, entries in files for e in entries), "compaction happened before rotation")
    return "95% capped below compaction; rotated, never compacted"



def scenario_override(run):
    """Pi's per-model compaction.reserveTokens override moves the cap (100k window - 60k - 32k headroom = 8k)."""
    run.prompt("/segue on")
    expect(run.wait_notification("pi-segue on"), f"no response to /segue on: {run.notifications}")
    expect(any("rotates at 8k" in n and "capped" in n for n in run.notifications), f"cap ignores the model override: {run.notifications}")
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(4)
    expect(len(run.session_files()) >= 2, "no rotation at the overridden cap")
    expect(run.steps() == [f"step-{k}" for k in range(1, 7)], f"steps {run.steps()}")
    return "model override honoured: capped at 8k, rotated"


def scenario_final_reply(run):
    """Threshold crossed by the run's final reply (no tool calls): no checkpoint then, so the answer stays on
    screen and no unrequested turn runs. The user's next run checkpoints and rotates at its first turn end."""
    run.prompt("/segue on")
    run.wait_quiet(1)
    run.prompt("Do the task: steps 1 to 4.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 1, f"rotated after the final reply ({len(files)} sessions, steps {run.steps()})")
    expect(run.steps() == [f"step-{k}" for k in range(1, 5)], f"steps {run.steps()}")
    text = run.text_of(files[0][1])
    expect("ALL_DONE steps=4" in text and "[pi-segue]" not in text, "checkpoint requested after the final reply")
    run.prompt("Do the task: steps 1 to 6.")
    run.wait_quiet(3)
    files = run.session_files()
    expect(len(files) == 2, f"expected one rotation in the next run, got {len(files) - 1} ({run.notifications})")
    chain_checks(run, files)
    expect(run.steps() == [f"step-{k}" for k in range(1, 7)], f"steps {run.steps()}")
    return "no checkpoint after the final reply; rotated in the next run; steps once each"


SCENARIOS = {
    "final-reply": (scenario_final_reply, {"steps": 6, "env": {"TOKENS_PER_TURN": "4500"}}),
    "auto": (scenario_auto, {"steps": 24}),
    "manual": (scenario_manual, {"steps": 3, "config": {"threshold": "90k"}}),
    "manual-busy": (scenario_manual_busy, {"steps": 6, "config": {"threshold": "90k"}, "env": {"TOKENS_PER_TURN": "4000"}}),
    "ignore": (scenario_ignore, {"scenario": "ignore"}),
    "invalid": (scenario_invalid, {"scenario": "invalid"}),
    "session-file": (scenario_session_file, {"scenario": "session-file", "steps": 8}),
    "complete": (scenario_complete, {"scenario": "complete"}),
    "blocked": (scenario_blocked, {"scenario": "blocked"}),
    "blocked-resume": (scenario_blocked_resume, {"scenario": "blocked-resume"}),
    "blocked-extension": (scenario_blocked_extension, {"scenario": "blocked-resume"}),
    "loop": (scenario_loop, {"scenario": "loop"}),
    "loop-late": (scenario_loop_late, {"env": {"BASE_AFTER_ROTATION": "17000"}}),
    "max": (scenario_max, {"steps": 24, "config": {"threshold": "20k", "maxRotations": 2}}),
    "project-file": (scenario_project_file, {"steps": 6, "project_config": {"checkpointFiles": ["CHECKPOINT.md"]}}),
    "worktree": (scenario_worktree, {"steps": 6, "env": {"SEGUE_EXTRA_REFERENCE": f"{OUT}/worktree/slice/NOTES.md"}}),
    "project-missing": (scenario_project_missing, {"project_config": {"checkpointFiles": ["docs/STATE.md"]}}),
    "off": (scenario_off, {"steps": 8}),
    "abort": (scenario_abort, {"env": {}}),
    "error": (scenario_error, {"env": {"FAIL_ON_REQUEST": "1"}}),
    "kickoff-error": (scenario_kickoff_error, {"steps": 8, "env": {"FAIL_ON_KICKOFF": "1"}}),
    "steer-end": (queued_input("end", "steer"), {"steps": 8}),
    "steer-start": (queued_input("start", "steer"), {"steps": 8}),
    "followup-write": (queued_input("write", "followUp"), {"steps": 8}),
    "steer-write": (queued_input("write", "steer"), {"steps": 8}),
    "steer-cancelled": (queued_input("end", "steer", rotates=False, must_hold=True), {"steps": 8, "env": {"SEGUE_CANCEL_SWITCH": "1", "SEGUE_CANCEL_DELAY_MS": "1500"}}),
    "extension-input": (scenario_extension_input, {"steps": 8, "env": {"SEGUE_EXT_INPUT": "1"}}),
    "follow-user": (scenario_follow_user, {"scenario": "follow-user", "steps": 16}),
    "busy": (scenario_busy, {"scenario": "busy", "steps": 24}),
    "busy-forever": (scenario_busy_forever, {"scenario": "busy-forever", "steps": 30}),
    "resume-old": (scenario_resume_old, {"steps": 6}),
    "cancelled": (scenario_cancelled, {"steps": 8, "env": {"SEGUE_CANCEL_SWITCH": "1"}}),
    "compaction": (scenario_compaction, {"steps": 16, "config": {"threshold": "40k"}, "env": {"JUMP_AT": "3"}, "settings": {"compaction": {"keepRecentTokens": 1}}}),
    "override": (scenario_override, {"steps": 6, "config": {"threshold": "95%"}, "settings": {"compaction": {"reserveTokens": 16384, "modelOverrides": {"segue-test/scripted": {"reserveTokens": 60000}}}}}),
    "capped": (scenario_capped, {"steps": 16, "config": {"threshold": "95%"}, "env": {"TOKENS_PER_TURN": "6000"}}),
}


def run_one(name):
    fn, kwargs = SCENARIOS[name]
    run = None
    start = time.time()
    try:
        run = Run(name, **kwargs)
        detail = fn(run)
        return name, True, f"{detail} ({time.time() - start:.0f}s)"
    except Exception as error:
        return name, False, f"{type(error).__name__}: {error}"
    finally:
        if run:
            run.close()


def main():
    names = sys.argv[1:] or list(SCENARIOS)
    print(f"pi {subprocess.run(['pi', '--version'], capture_output=True, text=True).stdout.strip()} · {ROOT}")
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(run_one, names))
    failed = 0
    for name, ok, detail in results:
        failed += not ok
        print(f"{'PASS' if ok else 'FAIL'}  {name:16} {detail}")
    if os.environ.get("KEEP") or failed:
        print(f"scenario directories: {OUT}")
    else:
        shutil.rmtree(OUT, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
