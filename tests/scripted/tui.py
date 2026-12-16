#!/usr/bin/env python3
"""pi-segue TUI tests: the real interactive `pi` in a pseudo-terminal, rendered with pyte,
scripted local model (no network). Proves rotation in TUI mode (what Orca panes run), with
and without companion extensions.

    tests/scripted/tui.sh                  all variants
    tests/scripted/tui.sh plain lull orca  named variants
    PI_LULL_DIR=... ORCA_EXT_DIR=...       override where companions are copied from
"""
import glob, json, os, pty, select, shutil, signal, struct, subprocess, sys, tempfile, time
import fcntl, termios
from concurrent.futures import ThreadPoolExecutor

import pyte

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
OUT = tempfile.mkdtemp(prefix="pi-segue-tui-")
LULL = os.path.expanduser(os.environ.get("PI_LULL_DIR", "~/.pi/agent/git/github.com/ajsait/pi-lull"))
ORCA_EXT = os.path.expanduser(os.environ.get("ORCA_EXT_DIR", "~/.pi/agent/extensions"))


class Failure(Exception):
    pass


class Screen(pyte.Screen):
    """pyte drops SGR 2 (faint), which Pi's default theme uses for "dim". Record it in the otherwise
    unused blink attribute so tests can compare it."""
    def select_graphic_rendition(self, *attrs, **kwargs):
        mapped = []
        for a in attrs:
            mapped += [5] if a == 2 else [22, 25] if a == 22 else [a]
        super().select_graphic_rendition(*mapped, **kwargs)


class Pi:
    def __init__(self, name, companions=(), steps=24, cols=120, rows=50, env_override=None, config=None):
        self.root = os.path.join(OUT, name)
        self.agent, self.project, self.sessions = (os.path.join(self.root, d) for d in ("agent", "project", "sessions"))
        os.makedirs(f"{self.agent}/extensions")
        os.makedirs(self.project)
        json.dump({"radiusIntroShown": True, "lastChangelogVersion": "99", "quietStartup": True}, open(f"{self.agent}/settings.json", "w"))
        json.dump(config or {"threshold": "20k"}, open(f"{self.agent}/segue.json", "w"))
        if "lull" in companions:
            shutil.copytree(LULL, f"{self.agent}/extensions/lull", ignore=shutil.ignore_patterns("tests", ".git", "node_modules", "*.md"))
            open(f"{self.agent}/lull", "w").write("on\n")
        if "orca" in companions:
            for f in glob.glob(f"{ORCA_EXT}/orca-*.ts"):
                shutil.copy(f, f"{self.agent}/extensions/")
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=self.project, check=True)  # footer shows "(main)" on any git default
        open(f"{self.project}/README.md", "w").write("disposable test project\n")
        self.cols, self.rows = cols, rows
        self.screen = Screen(cols, rows)
        self.stream = pyte.ByteStream(self.screen)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ORCA_", "PI_SESSION", "PI_CODING_AGENT"))}
        env.update(PI_CODING_AGENT_DIR=self.agent, PI_OFFLINE="1", TERM="xterm-256color", SEGUE_SCENARIO="task", TASK_STEPS=str(steps))
        env.update(env_override or {})
        if "orca" in companions:
            # Orca's extensions only activate inside an Orca pane; give them a pane identity with
            # no reachable hook endpoint so they run their normal code paths without reporting anywhere.
            env.update(ORCA_PANE_KEY="test-pane:leaf", ORCA_AGENT_HOOK_PORT="1", ORCA_AGENT_HOOK_TOKEN="x", ORCA_TAB_ID="test-tab")
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(self.project)
            os.execvpe("pi", ["pi", "--approve", "--no-context-files", "--no-skills", "--no-prompt-templates", "--no-mcp",
                              "--session-dir", self.sessions, "-e", f"{ROOT}/index.ts", "-e", f"{HERE}/model.ts",
                              "--model", "segue-test/scripted", "--thinking", "high"], env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        t0 = time.time()
        self.wait_for("(auto)", 60, "Pi did not start")
        self.startup = time.time() - t0

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([self.fd], [], [], 0.05)
            if ready:
                try:
                    data = os.read(self.fd, 65536)
                except OSError:
                    raise Failure("pi exited")
                if b"\x1b[6n" in data:
                    os.write(self.fd, b"\x1b[1;1R")
                self.stream.feed(data)

    def text(self):
        return "\n".join("".join(self.screen.buffer[y][x].data for x in range(self.cols)).rstrip() for y in range(self.rows))

    def type(self, text):
        os.write(self.fd, text.encode())
        self.pump(0.3)
        os.write(self.fd, b"\r")
        self.pump(0.5)
        if text.startswith("/") and any(line.strip() == text for line in self.text().splitlines()[-8:]):
            os.write(self.fd, b"\r")  # the first Enter accepted the autocomplete suggestion
            self.pump(0.5)

    def wait_for(self, needle, timeout=30, message=None):
        end = time.time() + timeout
        while time.time() < end:
            self.pump(0.2)
            if needle in self.text():
                return
        raise Failure(message or f"timed out waiting for {needle!r}")

    def alive(self):
        return os.waitpid(self.pid, os.WNOHANG) == (0, 0)

    def close(self):
        open(f"{self.root}/screen.txt", "w").write(self.text())
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.kill(self.pid, sig)
            except ProcessLookupError:
                return
            end = time.time() + 5
            while time.time() < end:
                if os.waitpid(self.pid, os.WNOHANG) != (0, 0):
                    return
                time.sleep(0.1)


def colour_of(pi, needle):
    """(foreground, faint) of the first character of the last on-screen line containing needle."""
    for y in reversed(range(pi.rows)):
        line = "".join(pi.screen.buffer[y][x].data for x in range(pi.cols))
        if needle in line:
            cell = pi.screen.buffer[y][line.index(needle)]
            return cell.fg, cell.blink
    raise Failure(f"{needle!r} not on screen")


def footer(pi):
    lines = [line for line in pi.text().splitlines() if line.strip()]
    return "\n".join(lines[-3:])


def run_typing():
    """The user types into the real editor while pi-segue is checkpointing or rotating. Every
    message must reach a conversation exactly once, never a turn whose tools are blocked."""
    pi = None
    start = time.time()
    try:
        pi = Pi("typing", env_override={"RESPONSE_DELAY_MS": "400"})
        pi.type("/segue on")
        pi.wait_for("pi-segue on", 10)
        pi.type("Do the task: steps 1 to 24.")
        sent, last = [], None
        end = time.time() + 240
        while time.time() < end and "ALL_DONE" not in pi.text():
            pi.pump(0.05)
            status = "rotating" if "↻ rotating" in footer(pi) else "checkpointing" if "↻ checkpointing" in footer(pi) else None
            if status and status != last and len(sent) < 8:
                note = f"USER_NOTE_{len(sent) + 1}"
                os.write(pi.fd, f"{note}\r".encode())
                sent.append((note, status))
            last = status
        pi.pump(2)
        if not pi.alive():
            raise Failure("pi exited")
        if "ALL_DONE" not in pi.text():
            raise Failure("task did not finish")
        files = sorted(glob.glob(f"{pi.sessions}/*.jsonl"))
        entries = [json.loads(l) for f in files for l in open(f) if l.strip()]
        users = [json.dumps(e["message"]) for e in entries if e.get("type") == "message" and e["message"].get("role") == "user"]
        for note, _ in sent:
            n = sum(f'{note}"' in u or f"{note}\\n" in u for u in users)
            if n != 1:
                raise Failure(f"{note} delivered {n} times (sent: {sent})")
        blocked = sum(json.dumps(e).count("about to rotate") for e in entries)
        if blocked:
            raise Failure(f"{blocked} tool call(s) blocked (sent: {sent})")
        steps = [l.strip() for l in open(f"{pi.project}/steps.log")]
        if steps != [f"step-{k}" for k in range(1, 25)]:
            raise Failure(f"steps {steps}")
        if len(sent) < 4:
            raise Failure(f"only {len(sent)} messages typed during rotations: {sent}")
        kinds = ", ".join(f"{sum(s == k for _, s in sent)} while {k}" for k in ("checkpointing", "rotating"))
        return "typing", True, f"{len(files) - 1} rotations; {len(sent)} typed messages ({kinds}) each delivered once, none blocked; 24 steps once each ({time.time() - start:.0f}s)"
    except Exception as error:
        return "typing", False, f"{type(error).__name__}: {error}"
    finally:
        if pi:
            pi.close()


def run_paused():
    """When automatic rotation stops for a reason the user should notice (here maxRotations), the
    footer status shows "paused" in the theme's warning colour, the colour Pi uses for warnings."""
    pi = None
    start = time.time()
    try:
        pi = Pi("paused", steps=12, config={"threshold": "20k", "maxRotations": 1})
        pi.type("/segue on")
        pi.wait_for("pi-segue on", 10)
        pi.type("Do the task: steps 1 to 12.")
        pi.wait_for("reached maxRotations", 90, "never paused at maxRotations")
        pi.wait_for("↻ paused", 10, "footer status does not show paused")
        warning, status = colour_of(pi, "Warning:"), colour_of(pi, "↻ paused")
        if warning == ("default", False):
            raise Failure("the warning notice is unstyled: this test can't tell colours apart")
        if status != warning:
            raise Failure(f"paused status colour {status}, expected the warning colour {warning}")
        return "paused", True, f"paused status in the warning colour {warning[0]} ({time.time() - start:.0f}s)"
    except Exception as error:
        return "paused", False, f"{type(error).__name__}: {error}"
    finally:
        if pi:
            pi.close()


def run_blocked():
    """After the agent reports blocked, the pause is expected (the user's next message re-arms rotation):
    the footer status stays dim, not a warning."""
    pi = None
    start = time.time()
    try:
        pi = Pi("blocked", steps=12, env_override={"SEGUE_SCENARIO": "blocked"})
        pi.type("/segue on")
        pi.wait_for("pi-segue on", 10)
        pi.type("Do the task: steps 1 to 12.")
        pi.wait_for("reported blocked", 60, "the agent never reported blocked")
        pi.wait_for("↻ paused", 10, "footer status does not show paused")
        dim, status = colour_of(pi, "(main)"), colour_of(pi, "↻ paused")
        if status != dim:
            raise Failure(f"paused-after-blocked status colour {status}, expected the footer's dim {dim}")
        return "blocked", True, f"paused-after-blocked status dim ({time.time() - start:.0f}s)"
    except Exception as error:
        return "blocked", False, f"{type(error).__name__}: {error}"
    finally:
        if pi:
            pi.close()


def run_variant(name):
    if name == "typing":
        return run_typing()
    if name == "paused":
        return run_paused()
    if name == "blocked":
        return run_blocked()
    companions = {"plain": (), "lull": ("lull",), "orca": ("orca",), "orca+lull": ("orca", "lull")}[name]
    if "lull" in companions and not os.path.isfile(f"{LULL}/index.ts"):
        return name, None, f"pi-lull not found at {LULL} (set PI_LULL_DIR)"
    if "orca" in companions and not glob.glob(f"{ORCA_EXT}/orca-*.ts"):
        return name, None, f"Orca's Pi extensions not found in {ORCA_EXT} (set ORCA_EXT_DIR)"
    pi = None
    start = time.time()
    try:
        pi = Pi(name, companions)
        pi.type("/segue on")
        pi.wait_for("pi-segue on", 10)
        pi.type("Do the task: steps 1 to 24.")
        pi.wait_for("ALL_DONE", 90, "task did not finish")
        pi.pump(1)
        if not pi.alive():
            raise Failure("pi exited")
        files = sorted(glob.glob(f"{pi.sessions}/*.jsonl"))
        steps = [l.strip() for l in open(f"{pi.project}/steps.log")]
        if len(files) < 4:
            raise Failure(f"{len(files) - 1} rotations")
        if steps != [f"step-{k}" for k in range(1, 25)]:
            raise Failure(f"steps {steps}")
        screen = pi.text()
        if "↻ pi-segue: continued from checkpoint" not in screen:
            raise Failure("kickoff line not rendered")
        if "↻ 20k" not in screen:
            raise Failure("footer status not visible")
        # Pi draws the footer's path/session line with theme "dim"; the idle status should match it.
        dim, status = colour_of(pi, "(main)"), colour_of(pi, "↻ 20k")
        if status != dim:
            raise Failure(f"footer status colour {status}, expected the footer's dim {dim}")
        # The footer shows the session name ("<first prompt> · segue N"); only the chat area counts.
        if any("Do the task: steps 1 to 24." in line and "· segue" not in line for line in screen.splitlines()):
            raise Failure("the original prompt is still on screen: the view was not replaced by a fresh session")
        return name, True, f"{len(files) - 1} rotations in TUI, 24 steps once each ({time.time() - start:.0f}s)"
    except Exception as error:
        return name, False, f"{type(error).__name__}: {error}"
    finally:
        if pi:
            pi.close()


def main():
    names = sys.argv[1:] or ["plain", "lull", "orca", "orca+lull", "typing", "paused", "blocked"]
    print(f"pi {subprocess.run(['pi', '--version'], capture_output=True, text=True).stdout.strip()} · TUI")
    with ThreadPoolExecutor(max_workers=7) as pool:
        results = list(pool.map(run_variant, names))
    failed = 0
    for name, ok, detail in results:
        failed += ok is False
        print(f"{'SKIP' if ok is None else 'PASS' if ok else 'FAIL'}  {name:10} {detail}")
    if failed or os.environ.get("KEEP"):
        print(f"screens: {OUT}")
    else:
        shutil.rmtree(OUT, ignore_errors=True)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
