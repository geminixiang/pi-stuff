import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from manager_rex import Manager, Tab, Watcher
from manager_transcript import session_ref, transcript_text
from manager_worker import agent_command, stop_hook


class ScopeTests(unittest.TestCase):
    def test_scope_disambiguates_colliding_tab_numbers_and_rejects_duplicates(self):
        def block(owner, block_id):
            return {"label": f"manager:{owner}:1", "block_id": block_id, "creator_name": "com.superlogical.terminal"}

        manager = Manager.__new__(Manager)
        manager.prefix = "manager:a:"
        blocks = [block("a", "first"), block("b", "other")]
        view = {"revision": 1, "windows": [{"label": "1 job", "window_id": "window", "layers": [{"blocks": blocks}]}]}
        with patch.object(manager, "api", return_value=view):
            self.assertEqual(list(manager.snapshot()[1]), ["first"])
            blocks.append(block("a", "duplicate"))
            self.assertEqual(manager.snapshot()[1], {})

    def test_blob_offsets_use_utf8_bytes(self):
        manager = Manager.__new__(Manager)
        with patch.object(manager, "call", side_effect=[
            {"content": "回", "id": 4},
            {"data": "覆", "eof": False},
            {"data": "\n", "eof": True},
        ]) as call:
            self.assertEqual(manager.terminal_text("b"), "回覆\n")
            self.assertEqual(call.call_args_list[1].args[2], {"id": 4, "offset": 3})
            self.assertEqual(call.call_args_list[2].args[2], {"id": 4, "offset": 6})


class TranscriptTests(unittest.TestCase):
    def test_matches_session_header_process_and_event_time(self):
        session = "01234567-0123-0123-0123-0123456789ab"
        owner = {"pid": 100, "name": "node"}
        at = "2026-01-01T00:00:01Z"
        with tempfile.TemporaryDirectory() as tmp:
            args = ["pi", "--session-dir", tmp, "--session", session]
            records = [{"command": args, "owner": owner, "reported_at": at}]
            path = Path(tmp) / f"test_{session}.jsonl"
            lines = [
                {"type": "session", "id": session},
                {"type": "message", "id": "a", "timestamp": at, "message": {"role": "assistant", "content": [
                    {"type": "thinking", "thinking": "not part of the reply"},
                    {"type": "text", "text": "完整\n回覆"},
                ]}},
                {"type": "message", "id": "b", "parentId": "a", "timestamp": "2026-01-01T00:00:02Z",
                 "message": {"role": "assistant", "content": "later"}},
            ]
            path.write_text("\n".join(map(json.dumps, lines)), encoding="utf-8")
            self.assertIsNone(session_ref(records, {"pid": 101, "name": "node"}))
            ref = session_ref(records, owner)
            self.assertEqual(transcript_text(ref, "assistant", until=at), "完整\n回覆")
            self.assertEqual(transcript_text(ref, "assistant"), "later")
            lines[0]["id"] = "another session"
            path.write_text("\n".join(map(json.dumps, lines)), encoding="utf-8")
            self.assertIsNone(transcript_text(ref, "assistant"))


class WorkerTests(unittest.TestCase):
    def test_flags_and_hooks_are_worker_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            claude = agent_command("claude", directory, ["claude", "--model", "custom"])
            self.assertIn("--dangerously-skip-permissions", claude)
            settings = json.loads(claude[claude.index("--settings") + 1])
            self.assertIn(tmp, settings["hooks"]["Stop"][0]["hooks"][0]["command"])
            codex = agent_command("codex", directory, ["codex"])
            self.assertIn("--dangerously-bypass-approvals-and-sandbox", codex)
            self.assertIn("--dangerously-bypass-hook-trust", codex)
            self.assertTrue(codex[-3].startswith("projects="))
            self.assertTrue(codex[-1].startswith("hooks.Stop="))
            self.assertIn("--approve", agent_command("pi", directory, ["pi"]))
            self.assertEqual(list(directory.iterdir()), [])

    def test_hook_reports_are_consumed_in_order(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            watcher = Watcher.__new__(Watcher)
            watcher.used = {}
            watcher.boot = 0
            for text in ("first", "second"):
                with patch("manager_worker.json.load", return_value={"last_assistant_message": text}):
                    stop_hook(directory)
            tab = Tab(1, "b", "w", "job", "codex", directory)
            self.assertEqual(watcher.journal_reply(tab, consume=True), "first")
            self.assertEqual(watcher.journal_reply(tab, consume=True), "second")
            self.assertIsNone(watcher.journal_reply(tab, consume=True))


class WatchTests(unittest.TestCase):
    def test_reports_distinct_transitions_and_ignores_repeated_done(self):
        watcher = Watcher.__new__(Watcher)
        watcher.status = {}
        watcher.blocked = {}
        watcher.realert = 300
        with patch.object(watcher, "report") as report:
            for second, state in enumerate(["working", "done", "done", "working", "done", "blocked", "working"]):
                watcher.transition("b", {"state": state, "updated_at": f"2026-01-01T00:00:0{second}Z"})
            self.assertEqual([call.args[1]["state"] for call in report.call_args_list], ["done", "done", "blocked"])
            self.assertEqual(watcher.blocked, {})


if __name__ == "__main__":
    unittest.main()
