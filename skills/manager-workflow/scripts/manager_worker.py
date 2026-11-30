import json
import os
import shlex
import subprocess
import sys
import tempfile
import termios
import tty
from pathlib import Path
from time import time_ns


KINDS = ("pi", "claude", "codex", "agy", "shell")
YOLO = {
    "claude": "--dangerously-skip-permissions",
    "codex": "--dangerously-bypass-approvals-and-sandbox",
    "agy": "--dangerously-skip-permissions",
}
HERE = Path(__file__).resolve().parent


def save(directory, data):
    stamp = time_ns()
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as out:
        json.dump(data, out, ensure_ascii=False)
    path = Path(out.name)
    path.rename(directory / f"{stamp}-{path.name}.json")


def stop_hook(directory):
    event = json.load(sys.stdin)
    reply = event.get("last_assistant_message")
    if isinstance(reply, str) and reply.strip():
        save(directory, {"text": reply})


def status(state, kind):
    print(f"\x1b]7501;state={state}:app={kind}\x1b\\", end="", flush=True)


def prompt():
    line = sys.stdin.readline()
    if not line:
        return None
    value = json.loads(line)
    if not isinstance(value, str):
        raise ValueError("worker expected a JSON string")
    return value


def shell(command):
    if not command:
        print("Ready for one shell command", flush=True)
        status("idle", "shell")
        terminal = termios.tcgetattr(sys.stdin)
        try:
            tty.setcbreak(sys.stdin)
            script = prompt()
        finally:
            termios.tcsetattr(sys.stdin, termios.TCSADRAIN, terminal)
        if script is None:
            return
        command = [os.environ.get("SHELL") or "sh", "-c", script]
    status("working", "shell")
    os.execvp(command[0], command)


def agy(directory, command):
    command += ["--input-format", "stream-json", "--output-format", "stream-json"]
    terminal = termios.tcgetattr(sys.stdin)
    try:
        tty.setcbreak(sys.stdin)
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8") as agent:
            try:
                status("idle", "antigravity")
                for message in iter(prompt, None):
                    status("working", "antigravity")
                    agent.stdin.write(json.dumps({"event": "user", "message": {"content": message}}) + "\n")
                    agent.stdin.flush()
                    for line in agent.stdout:
                        event = json.loads(line)
                        if event.get("event") != "result":
                            continue
                        reply = event.get("result", {}).get("response")
                        if isinstance(reply, str) and reply.strip():
                            save(directory, {"text": reply})
                            print(reply, flush=True)
                            status("done", "antigravity")
                        else:
                            print("agy returned no response", flush=True)
                            status("error", "antigravity")
                        break
                    else:
                        raise RuntimeError("agy result stream ended")
            finally:
                if agent.poll() is None:
                    agent.terminate()
    finally:
        termios.tcsetattr(sys.stdin, termios.TCSADRAIN, terminal)


def agent_command(kind, directory, command):
    switch = YOLO.get(kind)
    if switch and switch not in command:
        command = [*command, switch]
    hook = shlex.join([sys.executable, str(HERE / "manager_worker.py"), "hook", str(directory)])
    if kind == "pi" and Path(command[0]).name == "pi":
        command += ["-e", str(HERE / "manager-pi-reply.ts")]
    elif kind == "claude":
        if any(arg == "--settings" or arg.startswith("--settings=") for arg in command):
            raise ValueError("Claude worker settings are supplied by manager-tab; remove --settings")
        command += ["--settings", json.dumps({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": hook}]}]}})]
    elif kind == "codex":
        if "--dangerously-bypass-hook-trust" not in command:
            command += ["--dangerously-bypass-hook-trust"]
        command += ["-c", f'hooks.Stop=[{{hooks=[{{type="command",command={json.dumps(hook)}}}]}}]']
    return command


def launch(kind, directory, command):
    os.environ["MANAGER_REPLY_DIR"] = str(directory)
    if kind == "shell":
        shell(command)
        return
    command = agent_command(kind, directory, command)
    if kind == "agy":
        agy(directory, command)
        return
    os.execvp(command[0], command)


if __name__ == "__main__":
    try:
        mode, *args = sys.argv[1:]
        if mode == "hook":
            stop_hook(Path(args[0]))
        else:
            directory, *command = args
            launch(mode, Path(directory), command)
    except (OSError, ValueError, RuntimeError) as exc:
        print(exc, file=sys.stderr)
        sys.exit(1)
