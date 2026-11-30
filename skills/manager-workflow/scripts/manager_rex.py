import json
import os
import re
import selectors
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from manager_transcript import as_time, read_transcript, session_ref, transcript_text
from manager_worker import HERE, KINDS, LINE_WORKERS


class ManagerError(Exception):
    pass


class RexError(ManagerError):
    pass


@dataclass(frozen=True)
class Tab:
    number: int
    block: str
    window: str
    label: str
    kind: str = "pi"
    journal: Path | None = None


TERMINAL = "com.superlogical.terminal"
MANAGED = "manager:"
FINAL = {"done", "blocked", "error"}
UTC = timezone.utc


def rex(*args, payload=None):
    result = subprocess.run(
        ["rex", *args, *(["-"] if payload is not None else [])],
        input=json.dumps(payload) if payload is not None else "",
        capture_output=True,
        text=True,
    )
    if result.returncode:
        raise RexError(result.stderr.strip() or f"rex {args[0]} failed")
    return result.stdout


class Manager:
    def __init__(self):
        self.owner = os.environ.get("MANAGER_OWNER_BLOCK") or os.environ.get("REX_BLOCK", "")
        if not re.fullmatch(r"block:[0-9a-fA-F-]{36}", self.owner):
            raise ManagerError("set MANAGER_OWNER_BLOCK to your manager pane's full Rex block ID")
        self.scope = ["-s", os.environ.get("MANAGER_AGENT_SESSION", "worker")]
        self.session = self.api("session.view")["session_id"]
        self.scope = ["-s", self.session]
        self.prefix = f"{MANAGED}{self.owner}:"
        self.runtime = Path(os.environ.get("MANAGER_RUNTIME_DIR", "~/.pi/manager-runtime")).expanduser().resolve()
        self.runtime = self.runtime / self.owner.removeprefix("block:") / self.session.removeprefix("session:")

    def api(self, method, payload=None):
        return json.loads(rex("api", "call", *self.scope, method, payload=payload))

    def call(self, block, method, payload=None):
        return json.loads(rex("block", "call", *self.scope, "-b", block, method, payload=payload))

    def write(self, block, data):
        if self.call(block, "write", {"data": data})["bytes_written"] != len(data.encode()):
            raise RexError("Rex did not queue the complete write")

    def snapshot(self):
        view = self.api("session.view")
        tabs = {}
        for window, block in self.blocks(view):
            if not block["label"].startswith(self.prefix) or block.get("creator_name") != TERMINAL:
                continue
            suffix = block["label"].removeprefix(self.prefix)
            match = re.fullmatch(r"([0-9]{1,12})(?::([a-z]+):([a-zA-Z0-9_]+))?", suffix)
            if not match:
                continue
            number = int(match[1])
            kind = match[2] or "pi"
            if kind not in KINDS:
                continue
            journal = self.runtime / match[3] if match[3] else None
            bid = block["block_id"]
            label = window["label"].removeprefix(f"{number} ")
            tabs[bid] = Tab(number, bid, window["window_id"], label, kind, journal)
        counts = Counter(tab.number for tab in tabs.values())
        return view["revision"], {bid: tab for bid, tab in tabs.items() if counts[tab.number] == 1}

    @staticmethod
    def blocks(view):
        for window in view["windows"] or []:
            for layer in window["layers"]:
                for block in layer["blocks"]:
                    yield window, block

    def tab(self, number):
        for tab in self.snapshot()[1].values():
            if tab.number == number:
                return tab
        raise ManagerError(f"tab {number} is not uniquely owned by this manager")

    def status(self, block):
        return next((record for record in self.call(block, "program_status")["records"] if not record.get("id")), {})

    def resume(self, block):
        return self.call(block, "program_resume_records")["records"]

    def screen(self, block):
        return rex("block", "capture", *self.scope, "-b", block, "--trim", "--unwrap")

    def terminal_text(self, block):
        result = self.call(block, "format", {"format": "text", "trim": True, "unwrap": True, "max_bytes": 49152})
        chunks = [result["content"]]
        if "id" in result and result["id"] is not None:
            offset = len(chunks[0].encode())
            while True:
                part = self.call(block, "blob_read", {"id": result["id"], "offset": offset})
                data = part["data"]
                chunks.append(data)
                if part["eof"]:
                    break
                if not data:
                    raise RexError("Rex blob read stopped before EOF")
                offset += len(data.encode())
        return "".join(chunks)


def manage_tab(manager, args):
    command, *args = args or ["list"]
    if command == "list" and not args:
        for tab in sorted(manager.snapshot()[1].values(), key=lambda tab: tab.number):
            try:
                state = manager.status(tab.block).get("state")
                if state is None:
                    info = manager.call(tab.block, "process").get("last_exit")
                    state = ("done" if info["exit_code"] == 0 else "error") if info is not None else "-"
            except RexError:
                state = "gone"
            print(f"{tab.number}\t{state}\t{tab.label}")
        return
    if not args or not re.fullmatch(r"[0-9]{1,12}", args[0]) or (number := int(args[0])) == 0:
        raise ManagerError("expected a positive tab number")
    rest = args[1:]
    if (command == "new" and rest) or (command == "adopt" and len(rest) == 1):
        if any(tab.number == number for tab in manager.snapshot()[1].values()):
            raise ManagerError(f"tab {number} already registered")
        tag = f"{manager.prefix}{number}"
        if command == "adopt":
            for window, block in manager.blocks(manager.api("session.view")):
                if block["block_id"] != rest[0]:
                    continue
                if block["label"].startswith(MANAGED) or block.get("creator_name") != TERMINAL:
                    raise ManagerError("can only adopt an unregistered terminal block")
                manager.api("session.set_block_label", {"block_id": rest[0], "label": tag})
                print(f"tab {number}: {window['window_id']} {rest[0]}")
                return
            raise ManagerError("provide the exact block ID of a legacy worker in this session")
        label, *rest = rest
        cwd = os.getcwd()
        kind = "pi"
        while rest and rest[0] in {"--cwd", "--kind"}:
            if len(rest) < 2:
                raise ManagerError(f"missing value after {rest[0]}")
            option, value, *rest = rest
            if option == "--cwd":
                cwd = os.path.abspath(value)
            else:
                kind = value
        if kind not in KINDS:
            raise ManagerError(f"unknown worker kind: {kind}")
        if rest[:1] == ["--"]:
            rest = rest[1:]
        configured = os.environ.get(f"MANAGER_{kind.upper()}_CMD")
        if configured is None and kind == "pi":
            configured = os.environ.get("MANAGER_WORKER_CMD", "")
        worker = rest or shlex.split(configured or "") or ([] if kind == "shell" else [kind])
        if worker and (executable := shutil.which(worker[0])):
            worker[0] = os.path.abspath(executable)
        manager.runtime.mkdir(parents=True, mode=0o700, exist_ok=True)
        directory = Path(tempfile.mkdtemp(dir=manager.runtime))
        tag = f"{tag}:{kind}:{directory.name}"
        command = [sys.executable, str(HERE / "manager_worker.py"), kind, str(directory), *worker]
        try:
            result = manager.api("session.new_window", {
                "window_label": f"{number} {label}",
                "focus": False,
                "layout": {"block": {
                    "flavor": f"{TERMINAL}.shell",
                    "label": tag,
                    "options": {"cwd": cwd, "command": command, "exit": {"on_completion": False}},
                }},
            })
        except RexError:
            if not any(directory.iterdir()):
                directory.rmdir()
            raise
        print(f"tab {number}: {result['window_id']} {result['block_ids'][0]} ({label})")
    elif command == "rename" and len(rest) == 1:
        tab = manager.tab(number)
        rex("window", "rename", *manager.scope, tab.window, f"{number} {rest[0]}")
        print(f"tab {number}: {rest[0]}")
    elif command == "close" and not rest:
        rex("block", "close", *manager.scope, manager.tab(number).block)
        print(f"tab {number} closed")
    else:
        raise ManagerError("usage: manager-tab.sh list | new N LABEL [--cwd DIR] [--kind pi|claude|codex|agy|shell] [-- COMMAND...] | rename N LABEL | close N | adopt N BLOCK")


def send(manager, args):
    if len(args) < 2 or not args[0].isascii() or not args[0].isdecimal():
        raise ManagerError("usage: manager-send.sh N MESSAGE | @FILE")
    tab = manager.tab(int(args[0]))
    msg = " ".join(args[1:])
    if msg.startswith("@"):
        msg = Path(msg[1:]).read_text(encoding="utf-8")
    msg = msg.rstrip() if tab.kind == "shell" else msg.rstrip("。. \t\n\r")
    if not msg or any((ord(char) < 32 and char not in "\t\n") or ord(char) == 127 for char in msg):
        raise ManagerError("message is empty or contains terminal control characters")
    before = manager.status(tab.block)
    line_worker = tab.kind in LINE_WORKERS
    accepted = {"idle", "done", "error"}
    if tab.kind == "pi":
        accepted.add("working")
    if before.get("state") not in accepted:
        raise ManagerError("worker is not accepting messages")
    prefix = msg.splitlines()[0].strip()[:30]

    def queued():
        screen = manager.screen(tab.block)
        if "to edit all queued messages" not in screen:
            return 0
        return sum(line.lstrip().startswith((f"Steering: {prefix}", f"Follow-up: {prefix}"))
                   for line in screen.splitlines()) if prefix else 0

    busy = before.get("state") == "working"
    old_queue = queued() if busy else 0
    if manager.tab(tab.number).block != tab.block:
        raise ManagerError("worker's ownership changed before submit")
    submitted = datetime.now(UTC)
    submitted = submitted.replace(microsecond=submitted.microsecond // 1000 * 1000)
    if line_worker:
        manager.write(tab.block, json.dumps(msg) + "\n")
    else:
        manager.write(tab.block, f"\x1b[200~{msg}\x1b[201~\r")
    for _ in range(24):
        time.sleep(0.5)
        now = manager.status(tab.block)
        if now.get("state") == "working" and not busy and now != before:
            print(f"tab {tab.number}: sent, working")
            return
        if busy and queued() > old_queue:
            print(f"tab {tab.number}: queued (agent busy: {before.get('state')})")
            return
        if tab.kind == "shell":
            exit_info = manager.call(tab.block, "process").get("last_exit")
            if exit_info is not None:
                print(f"tab {tab.number}: sent, already exited ({exit_info['exit_code']})")
                return
        if now and now != before:
            matched_pi = tab.kind == "pi" and transcript_text(
                session_ref(manager.resume(tab.block), now.get("owner")), "user", since=submitted
            ) == msg
            fast = tab.kind != "pi" and now.get("state") in FINAL and as_time(now["updated_at"]) >= submitted
            if matched_pi or fast:
                print(f"tab {tab.number}: sent, already {now['state']}")
                return
    raise ManagerError(f"tab {tab.number}: NOT CONFIRMED; check the worker before retrying")


def permission_prompt(screen):
    title = "Confirm external or irreversible action"
    if title not in screen:
        return "", ""
    lines = screen.rsplit(title, 1)[1].splitlines()
    return (lines[1], " ".join(" ".join(lines[2:40]).split())) if len(lines) >= 2 else ("", "")


def allowed(question, body):
    if "Allow git push?" in question:
        return not re.search(r"push[^|;&]*(origin|-u)[^|;&]* (main|master)( |$)|:main|--force( |$)|--delete", body)
    if "Allow GitHub pull-request mutation?" in question:
        return not re.search(r"gh pr (merge|close)|--admin", body)
    if "Allow recursive deletion?" in question:
        return bool(re.search(r"(rm -rf[^;&|]*|git worktree remove[^;&|]*)(~/wt/|/tmp/|\.terraform( |$))", body)
                    and not re.search(r"rm -rf +(~|/|\$HOME)( |/?$)", body))
    return False


def autoapprove(manager, args):
    fixed = {int(arg) for arg in args}
    noticed = {}
    while True:
        _, tabs = manager.snapshot()
        for block, tab in tabs.items():
            if tab.kind != "pi" or (fixed and tab.number not in fixed):
                continue
            try:
                record = manager.status(block)
                if (record.get("state"), record.get("kind")) != ("blocked", "permission"):
                    noticed.pop(block, None)
                    continue
                question, body = permission_prompt(manager.screen(block))
                key = (question, body.split("→ Yes", 1)[0])
                if ("→ Yes" in body and allowed(question, body)
                        and manager.tab(tab.number).block == block and manager.status(block) == record):
                    manager.write(block, "\r")
                    print(f"{datetime.now().isoformat()} tab {tab.number} approved: {question} {body[:160]}", flush=True)
                elif noticed.get(block) != key:
                    print(f"{datetime.now().isoformat()} tab {tab.number} NEEDS MANAGER: {question} {body[:200]}", flush=True)
                    noticed[block] = key
            except RexError as exc:
                print(f"tab {tab.number}: {exc}", file=sys.stderr)
        noticed = {block: key for block, key in noticed.items() if block in tabs}
        time.sleep(10)


class Watcher:
    def __init__(self, manager):
        self.manager = manager
        self.revision = -1
        self.tabs = {}
        self.status = {}
        self.resume = {}
        self.blocked = {}
        self.exited = set()
        self.used = {}
        self.boot = time.time_ns()
        self.realert = float(os.environ.get("REALERT_SECONDS", "300"))
        if not self.realert > 0:
            raise ManagerError("REALERT_SECONDS must be positive")
        reports = Path(os.environ.get("MANAGER_REPORTS", "~/.pi/manager-reports")).expanduser()
        session = manager.session.removeprefix("session:")
        self.reports = reports / manager.owner.removeprefix("block:") / session
        self.reports.mkdir(parents=True, mode=0o700, exist_ok=True)

    def refresh(self, seed=None):
        revision, tabs = self.manager.snapshot()
        for block in self.tabs.keys() - tabs.keys():
            self.status.pop(block, None)
            self.resume.pop(block, None)
            self.blocked.pop(block, None)
            self.exited.discard(block)
            self.used.pop(block, None)
        new = tabs.keys() - self.tabs.keys()
        self.revision, self.tabs = revision, tabs
        for block in new:
            try:
                if seed is None:
                    continue
                record = self.manager.status(block)
                exit_info = self.manager.call(block, "process").get("last_exit")
                if tabs[block].kind == "pi" and (exit_info is None or not seed):
                    self.resume[block] = self.manager.resume(block)
                if record.get("state") == "blocked" or not seed:
                    if record:
                        self.transition(block, record)
                    if exit_info is not None:
                        self.exit(block, exit_info)
                else:
                    if record:
                        self.status[block] = record
                    if exit_info is not None:
                        self.exited.add(block)
            except RexError as exc:
                print(f"tab {tabs[block].number}: {exc}", file=sys.stderr)

    def journal_reply(self, tab, consume):
        if tab.journal is None:
            return None
        paths = sorted(tab.journal.glob("*.json"))
        if consume:
            paths = [path for path in paths if path.stat().st_mtime_ns >= self.boot
                     and path.name > self.used.get(tab.block, "")]
        else:
            paths = paths[-1:]
        for path in paths:
            if consume:
                self.used[tab.block] = path.name
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data.get("text"), str):
                    return data["text"]
                if isinstance(data.get("session"), str) and isinstance(data.get("entry"), str):
                    return read_transcript(Path(data["session"]), "assistant", entry_id=data["entry"])
            except (OSError, ValueError):
                continue
        return None

    def report(self, block, record, state=None, *, consume=False):
        tab = self.manager.snapshot()[1].get(block)
        if tab is None:
            return
        state = state or record["state"]
        stamp = record.get("updated_at") or datetime.now(UTC).isoformat()
        reply = self.journal_reply(tab, consume)
        if not reply and tab.kind == "pi":
            ref = session_ref(self.resume.get(block, []), record.get("owner"), until=stamp)
            reply = transcript_text(ref, "assistant", until=stamp)
        if not reply:
            try:
                reply = "[Rex terminal fallback — no matching worker reply]\n\n" + self.manager.terminal_text(block)
            except RexError:
                reply = "[Rex terminal fallback unavailable — no matching worker reply and terminal output could not be read]"
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=f"tab{tab.number}-", suffix=".md",
                                         dir=self.reports, delete=False) as file:
            file.write(reply.rstrip("\n") + "\n")
        kind = f" kind={record['kind']}" if record.get("kind") else ""
        msg = f" msg={' '.join(record['msg'].splitlines())[:120]}" if record.get("msg") else ""
        print(f"\n===== tab {tab.number} state={state}{kind}{msg} at {stamp} ({tab.label}) report={file.name}", flush=True)

    def transition(self, block, record):
        previous = self.status.get(block, {})
        if previous and as_time(previous["updated_at"]) >= as_time(record["updated_at"]):
            return
        self.status[block] = record
        if record.get("state") != "blocked":
            self.blocked.pop(block, None)
        if record.get("state") not in FINAL:
            return
        keys = ("state", "kind", "msg", "owner") if record["state"] == "blocked" else ("state", "owner")
        if any(previous.get(key) != record.get(key) for key in keys):
            self.report(block, record, consume=record["state"] == "done")
            if record["state"] == "blocked":
                now = time.monotonic()
                self.blocked[block] = (now + self.realert, now, record)

    def exit(self, block, info):
        if block in self.exited:
            return
        self.exited.add(block)
        self.blocked.pop(block, None)
        previous = self.status.get(block, {})
        state = "done" if info["exit_code"] == 0 else "error"
        if previous.get("state") != state:
            if self.tabs[block].kind == "pi" and not self.resume.get(block):
                self.resume[block] = self.manager.resume(block)
            self.report(block, {"state": state, "msg": f"child exited ({info['exit_code']})", "owner": previous.get("owner")})

    def event(self, event):
        data = event.get("payload", {})
        if event["type"] == "session_view_changed" and data["revision"] > self.revision:
            self.refresh()
        if event["type"] != "block_event" or data["block_id"] not in self.tabs:
            return
        block, name, payload = data["block_id"], data["name"], data["payload"]
        pi = self.tabs[block].kind == "pi"
        if name == "program_resume_changed" and pi:
            if payload["reason"] != "owner_exited":
                self.resume[block] = self.manager.resume(block) if payload["records"] else []
        elif name == "program_status_changed" and payload["id"] == "":
            self.exited.discard(block)
            if pi and not self.resume.get(block):
                self.resume[block] = self.manager.resume(block)
            self.transition(block, payload["record"])
        elif name == "program_status_removed" and "" in payload["ids"]:
            if payload["reason"] != "child_exited":
                self.status.pop(block, None)
            self.blocked.pop(block, None)
        elif name == "child_exited":
            self.exit(block, payload)

    def tick(self):
        now = time.monotonic()
        for block, (deadline, since, record) in self.blocked.copy().items():
            if deadline <= now:
                self.report(block, record, f"blocked-still({int((now - since) / 60)}m)")
                self.blocked[block] = (now + self.realert, since, record)

    def timeout(self):
        now = time.monotonic()
        return min((max(0, deadline - now) for deadline, _, _ in self.blocked.values()), default=None)

    def follow(self):
        command = ["rex", "events", *self.manager.scope, "--json"]
        with subprocess.Popen(command, stdout=subprocess.PIPE, bufsize=0) as events, selectors.DefaultSelector() as poll:
            try:
                assert events.stdout is not None
                poll.register(events.stdout, selectors.EVENT_READ)
                self.refresh(seed=True)
                buffer = b""
                while True:
                    if not poll.select(self.timeout()):
                        self.tick()
                        continue
                    chunk = events.stdout.read(65536)
                    if not chunk:
                        raise RexError("Rex event stream ended; restart the watcher")
                    *lines, buffer = (buffer + chunk).split(b"\n")
                    for line in lines:
                        envelope = json.loads(line)
                        if envelope["type"] == "session_event":
                            try:
                                self.event(envelope["payload"]["event"])
                            except RexError as exc:
                                print(exc, file=sys.stderr)
                    self.tick()
            finally:
                if events.poll() is None:
                    events.terminate()


def watch(manager, args):
    watcher = Watcher(manager)
    if args == ["--follow"]:
        watcher.follow()
    elif args == ["--init"]:
        print("The watcher seeds existing non-blocked states automatically on --follow")
    elif not args:
        watcher.refresh(seed=False)
    else:
        raise ManagerError("usage: manager-watch.sh [--init | --follow]")


def main():
    command, *args = sys.argv[1:]
    try:
        {"tab": manage_tab, "send": send, "watch": watch, "autoapprove": autoapprove}[command](Manager(), args)
    except (ManagerError, OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
