import json
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path


@dataclass(frozen=True)
class SessionRef:
    id: str
    directory: Path
    default_layout: bool


def as_time(value):
    if isinstance(value, datetime):
        return value
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value / 1000, timezone.utc)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def session_ref(records, owner=None, until=None):
    candidates = []
    for record in records:
        argv = record["command"]
        if not argv or Path(argv[0]).name != "pi":
            continue
        if owner and record["owner"] != owner:
            continue
        if until and as_time(record["reported_at"]) > as_time(until):
            continue
        candidates.append(argv)
    if len(candidates) != 1:
        return None
    argv = candidates[0]

    def flag(name):
        return next((value for key, value in zip(argv, argv[1:]) if key == name), None)

    session_id = flag("--session")
    if not session_id or not re.fullmatch(r"[0-9a-fA-F-]{36}", session_id):
        return None
    session_dir = flag("--session-dir")
    if session_dir:
        directory = Path(session_dir)
    else:
        agent_dir = flag("--agent-dir") or os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent"
        directory = Path(agent_dir).expanduser() / "sessions"
    if not directory.is_absolute():
        return None
    return SessionRef(session_id, directory, not session_dir)


def transcript_text(ref, role, since=None, until=None):
    if ref is None:
        return None
    pattern = f"*_{ref.id}.jsonl"
    if ref.default_layout:
        pattern = "*/" + pattern
    files = list(ref.directory.glob(pattern))
    if len(files) != 1:
        return None
    return read_transcript(files[0], role, since, until, session_id=ref.id)


def read_transcript(path, role, since=None, until=None, *, session_id=None, entry_id=None):
    try:
        with path.open(encoding="utf-8") as file:
            header = json.loads(file.readline())
            if header.get("type") != "session" or (session_id is not None and header.get("id") != session_id):
                return None
            entries = {}
            entry = None
            for line in file:
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if item.get("id") and (not until or as_time(item["timestamp"]) <= as_time(until)):
                    entry = item
                    entries[item["id"]] = item
            if entry_id is not None:
                entry = entries.get(entry_id)
                if entry is None or entry.get("message", {}).get("role") != role:
                    return None
            while entry:
                message = entry.get("message", {})
                if entry.get("type") == "message" and message.get("role") == role:
                    if since and as_time(entry["timestamp"]) < as_time(since):
                        return None
                    content = message.get("content", [])
                    text = content if isinstance(content, str) else "".join(
                        part.get("text", "") for part in content if part.get("type") == "text"
                    )
                    if text.strip():
                        return text
                parent = entry.get("parentId")
                entry = entries.pop(parent, None)
    except (OSError, ValueError):
        return None
    return None
