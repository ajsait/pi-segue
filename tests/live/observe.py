#!/usr/bin/env python3
"""Summarise a live pi-renew run from disk: session chain, checkpoints, renew events, git log.

    python3 tests/live/observe.py <project dir> <session dir>
"""
import glob, json, os, subprocess, sys

project, sessions = sys.argv[1], sys.argv[2]
files = sorted(glob.glob(f"{sessions}/**/*.jsonl", recursive=True))
print(f"sessions: {len(files)}")
for path in files:
    entries = [json.loads(l) for l in open(path) if l.strip()]
    header = entries[0]
    name = [e.get("name") for e in entries if e.get("type") == "session_info"]
    models = [f"{e.get('provider')}/{e.get('modelId')}" for e in entries if e.get("type") == "model_change"]
    thinking = [e.get("thinkingLevel") for e in entries if e.get("type") == "thinking_level_change"]
    renew = []
    for e in entries:
        if e.get("type") == "custom_message" and e.get("customType") == "pi-renew":
            renew.append((e.get("details") or {}).get("kind"))
        if e.get("type") == "message" and e["message"].get("role") == "assistant":
            for p in e["message"].get("content", []):
                if p.get("type") == "toolCall" and p.get("name") == "renew_checkpoint":
                    renew.append(f"checkpoint:{p['arguments'].get('status')}")
        if e.get("type") == "message" and e["message"].get("role") == "toolResult" and e["message"].get("toolName") == "renew_checkpoint":
            text = "".join(c.get("text", "") for c in e["message"].get("content", []))
            renew.append("REJECTED" if e["message"].get("isError") else "accepted")
    usage = [e["message"]["usage"] for e in entries if e.get("type") == "message" and e["message"].get("role") == "assistant" and e["message"].get("usage")]
    last = usage[-1] if usage else {}
    ctx = (last.get("input", 0) + last.get("cacheRead", 0) + last.get("cacheWrite", 0) + last.get("output", 0)) if last else 0
    print(f"- {os.path.basename(path)}  parent={'yes' if header.get('parentSession') else 'no'}  name={name[-1] if name else '-'}")
    print(f"    model={models[-1] if models else '-'} thinking={thinking[-1] if thinking else '-'} lastctx={ctx} renew={renew}")
for doc in sorted(glob.glob(f"{sessions}/**/*.renew.md", recursive=True)):
    print(f"checkpoint doc: {os.path.basename(doc)} ({os.path.getsize(doc)} bytes)")
print(subprocess.run(["git", "log", "--oneline"], cwd=project, capture_output=True, text=True).stdout)
print(subprocess.run(["git", "status", "--short"], cwd=project, capture_output=True, text=True).stdout or "(clean)")
