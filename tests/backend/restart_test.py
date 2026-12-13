"""A run survives a restart or a fresh load of the module: the record is saved when the run starts, the
one-run guard lives in a lock file in the runs folder, and a lock left by a dead process does not block."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import unittest
from pathlib import Path

from _support import PLUGIN_API, PREFIX, BackendCase, FakeCodex, write_record

RECORD_FIELDS = ["id", "created_at", "prompt", "aspect", "quality", "background", "requested_size",
                 "endpoint", "inputs", "request_body", "state", "http_status", "duration_s",
                 "reply_headers", "reply_json", "error", "request_id", "output", "reported", "quota"]

STOPPED = "dashboard stopped before"


def history_ids(client) -> list[str]:
    reply = client.get(f"{PREFIX}/history")
    assert reply.status_code == 200, reply.text
    return [item["id"] for item in reply.json()["items"]]


class HeldRunCase(BackendCase):
    """Starts one run whose fake call stays open until the test ends it."""

    def start_held_run(self) -> str:
        self.fake.gate = threading.Event()
        self.addCleanup(self.fake.gate.set)
        reply = self.post_run(prompt="held")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertTrue(self.fake.entered.wait(5), "the run never reached the HTTP layer")
        return reply.json()["id"]


class RecordAtStartTest(HeldRunCase):

    def test_record_saved_as_failed_when_run_starts_then_overwritten(self):
        run_id = self.start_held_run()
        folder = self.runs_dir / run_id
        self.assertTrue((folder / "record.json").is_file(), sorted(p.name for p in folder.iterdir()))
        saved = json.loads((folder / "record.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(saved), sorted(RECORD_FIELDS))
        self.assertEqual((saved["id"], saved["state"], saved["http_status"], saved["output"]),
                         (run_id, "failed", None, None))
        self.assertIn(STOPPED, saved["error"])
        self.assertEqual(saved["prompt"], "held")
        # The module that started the run still reports it as going.
        self.assertEqual(self.client.get(f"{PREFIX}/runs/{run_id}").json(), {"state": "running"})

        self.fake.gate.set()
        done = self.wait_done(run_id)
        self.assertEqual(done["state"], "done")
        self.assertIsNone(done["record"]["error"])
        on_disk = json.loads((folder / "record.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk, done["record"])
        self.assertEqual([p.name for p in folder.iterdir() if p.name.startswith(".")], [])


class FreshModuleLoadTest(HeldRunCase):
    """The reviewer's case: ``hermes plugins update`` loads the module afresh while a run is going."""

    def test_fresh_load_reports_the_run_as_running(self):
        run_id = self.start_held_run()
        fresh = self.make_client(self.make_api(FakeCodex()))
        reply = fresh.get(f"{PREFIX}/runs/{run_id}")
        self.assertEqual((reply.status_code, reply.json()), (200, {"state": "running"}))

        self.fake.gate.set()
        done = self.wait_done(run_id, fresh)
        self.assertEqual(done["state"], "done")

    def test_fresh_load_refuses_a_second_run_until_the_first_ends(self):
        run_id = self.start_held_run()
        fresh_fake = FakeCodex()
        fresh = self.make_client(self.make_api(fresh_fake))
        second = self.post_run(fresh, prompt="second")
        self.assertEqual(second.status_code, 409, second.text)
        self.assertTrue(second.json()["error"])
        self.assertEqual(fresh_fake.requests, [])

        self.fake.gate.set()
        self.wait_done(run_id, fresh)
        third = self.post_run(fresh, prompt="third")
        self.assertEqual(third.status_code, 200, third.text)
        self.assertEqual(self.wait_done(third.json()["id"], fresh)["state"], "done")

    def test_running_run_is_left_out_of_history(self):
        earlier = write_record(self.runs_dir, "20261212-100000-0000aaaa")
        run_id = self.start_held_run()
        fresh = self.make_client(self.make_api(FakeCodex()))
        self.assertEqual(history_ids(self.client), [earlier["id"]])
        self.assertEqual(history_ids(fresh), [earlier["id"]])

        self.fake.gate.set()
        self.wait_done(run_id)
        self.assertEqual(history_ids(fresh), [run_id, earlier["id"]])


class StaleLockTest(BackendCase):

    def test_lock_file_without_a_holder_does_not_block(self):
        # A dashboard that died mid-run leaves its lock file and its saved failed record behind.
        dead = write_record(self.runs_dir, "20261212-100000-0000dead", state="failed", http_status=None,
                            duration_s=None, error="The dashboard stopped before this run ended.")
        (self.runs_dir / ".run.lock").write_text(json.dumps({"run_id": dead["id"], "pid": 2 ** 22 + 1}),
                                                  encoding="utf-8")
        api = self.make_api()
        client = self.make_client(api)
        old = client.get(f"{PREFIX}/runs/{dead['id']}")
        self.assertEqual((old.status_code, old.json()), (200, {"state": "failed", "record": dead}))
        self.assertEqual(history_ids(client), [dead["id"]])
        self.assertEqual(self.run_to_end(client)["state"], "done")

    def test_killed_dashboard_blocks_while_alive_and_not_after_death(self):
        child = subprocess.Popen(
            [sys.executable, "-B", "-I", str(Path(__file__).with_name("_hold_run.py")),
             json.dumps(sys.path), str(self.home), str(PLUGIN_API)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            env={**os.environ, "HERMES_HOME": str(self.home)})
        self.addCleanup(lambda: (child.kill(), child.wait(), child.stdout.close(), child.stderr.close()))
        line = {}
        reader = threading.Thread(target=lambda: line.update(text=child.stdout.readline()), daemon=True)
        reader.start()
        reader.join(60)
        self.assertTrue(line.get("text"), f"the child printed nothing; exit {child.poll()}")
        started = json.loads(line["text"])
        self.assertEqual(started["status"], 200, started)
        self.assertTrue(started["entered"], started)
        run_id = started["body"]["id"]

        # Another dashboard process holds the run: this one sees it going and refuses a second run.
        fresh_fake = FakeCodex()
        client = self.make_client(self.make_api(fresh_fake))
        status = client.get(f"{PREFIX}/runs/{run_id}")
        self.assertEqual((status.status_code, status.json()), (200, {"state": "running"}))
        self.assertNotIn(run_id, history_ids(client))
        self.assertEqual(self.post_run(client).status_code, 409)

        child.kill()
        child.wait(10)

        # The holder died mid-call: its saved failed record answers, and its lock no longer blocks.
        status = client.get(f"{PREFIX}/runs/{run_id}")
        self.assertEqual(status.status_code, 200, status.text)
        self.assertEqual(status.json()["state"], "failed")
        record = status.json()["record"]
        self.assertEqual((record["id"], record["state"], record["prompt"]), (run_id, "failed", "child run"))
        self.assertIn(STOPPED, record["error"])
        self.assertEqual(history_ids(client), [run_id])
        after = self.run_to_end(client)
        self.assertEqual(after["state"], "done")
        self.assertEqual(len(fresh_fake.requests), 1)


if __name__ == "__main__":
    unittest.main()
