#!/usr/bin/env python3
"""Live probe (real model, costs a little): does the agent still checkpoint when the user steers a
message in right after pi-segue's checkpoint request?

Runs Pi in RPC mode with the user's normal login (no extensions besides pi-segue, disposable project
and session directories under /tmp), a low threshold, and the textkit task. When the checkpoint
request lands, it steers in a user message. Reports, per trial, whether segue_checkpoint was called,
how many turns the agent spent before it, and whether the rotation happened.

    python3 tests/live/steer_probe.py [trials] [model]     default: 2 anthropic/claude-haiku-4-5
"""
import glob, json, os, subprocess, sys, tempfile, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
STEER = "Quick note from me: please use 2-space indentation in any new files. Carry on."


def trial(n, model, threshold):
    base = tempfile.mkdtemp(prefix=f"pi-segue-steer-{n}-")
    project, sessions = f"{base}/project", f"{base}/sessions"
    subprocess.run([f"{HERE}/make-task.sh", project, "plain"], check=True, env=dict(os.environ, SEGUE_THRESHOLD=threshold), stdout=subprocess.DEVNULL)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PI_SESSION", "PI_CODING_AGENT"))}
    proc = subprocess.Popen(
        ["pi", "--mode", "rpc", "--approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp",
         "-e", f"{ROOT}/index.ts", "--model", model, "--thinking", "low", "--session-dir", sessions],
        cwd=project, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(f"{base}/stderr.log", "w"))
    state = {"steered": False, "last": time.time(), "notes": []}

    def send(cmd):
        proc.stdin.write((json.dumps(cmd) + "\n").encode())
        proc.stdin.flush()

    def read():
        for line in proc.stdout:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            state["last"] = time.time()
            if ev.get("type") == "extension_ui_request" and ev.get("method") == "notify":
                state["notes"].append(ev.get("message", ""))
            raw = line.decode(errors="replace")
            if not state["steered"] and '"customType":"pi-segue"' in raw.replace(" ", "") and '"kind":"request"' in raw.replace(" ", ""):
                state["steered"] = True
                send({"type": "prompt", "message": STEER, "streamingBehavior": "steer"})

    threading.Thread(target=read, daemon=True).start()
    send({"type": "prompt", "message": "/segue on"})
    send({"type": "prompt", "message": f"/segue threshold {threshold}"})
    time.sleep(2)
    send({"type": "prompt", "message": "Work through TASKS.md, milestone by milestone."})
    end = time.time() + 600
    while time.time() < end:
        time.sleep(2)
        files = sorted(glob.glob(f"{sessions}/**/*.jsonl", recursive=True))
        if len(files) >= 2 or time.time() - state["last"] > 30:
            break
    time.sleep(3)
    proc.terminate()
    files = sorted(glob.glob(f"{sessions}/**/*.jsonl", recursive=True))
    entries = [json.loads(l) for l in open(files[0]) if l.strip()] if files else []
    req = next((i for i, e in enumerate(entries) if e.get("type") == "custom_message" and (e.get("details") or {}).get("kind") == "request"), None)
    after = entries[req + 1:] if req is not None else []
    turns, called = 0, False
    for e in after:
        m = e.get("message") or {}
        if e.get("type") == "message" and m.get("role") == "assistant":
            turns += 1
            if any(p.get("type") == "toolCall" and p.get("name") == "segue_checkpoint" for p in m.get("content", [])):
                called = True
                break
    reminders = sum(1 for e in after if e.get("type") == "custom_message" and (e.get("details") or {}).get("kind") == "reminder")
    return {"trial": n, "steered": state["steered"], "checkpoint_called": called, "assistant_turns_until_checkpoint_or_end": turns,
            "reminders": reminders, "rotated": len(files) >= 2, "dir": base, "notes": [x for x in state["notes"] if "pi-segue" in x][-3:]}


def main():
    trials = int(sys.argv[1]) if len(sys.argv) > 1 else 2
    model = sys.argv[2] if len(sys.argv) > 2 else "anthropic/claude-haiku-4-5"
    threshold = os.environ.get("SEGUE_THRESHOLD", "12k")
    for n in range(1, trials + 1):
        print(json.dumps(trial(n, model, threshold)), flush=True)


if __name__ == "__main__":
    main()
