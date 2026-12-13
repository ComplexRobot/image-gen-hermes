"""Phase 2: POST /runs answers at once, one run at a time, GET /runs/{id} and the files route."""

from __future__ import annotations

import base64
import threading
import time
import unittest

from _support import PREFIX, BackendCase, data_url, png_bytes


class RunLifecycleTest(BackendCase):

    def test_post_answers_at_once_then_409_then_record(self):
        self.fake.gate = threading.Event()
        self.addCleanup(self.fake.gate.set)
        started = time.monotonic()
        first = self.post_run()
        elapsed = time.monotonic() - started
        self.assertEqual(first.status_code, 200, first.text)
        self.assertLess(elapsed, 3.0)
        run_id = first.json()["id"]
        self.assertTrue(self.fake.entered.wait(5), "the run never reached the HTTP layer")

        # The fake call is still held open: the run is going.
        status = self.client.get(f"{PREFIX}/runs/{run_id}")
        self.assertEqual(status.status_code, 200)
        self.assertEqual(status.json(), {"state": "running"})

        second = self.post_run(prompt="another")
        self.assertEqual(second.status_code, 409, second.text)
        self.assertTrue(second.json()["error"])

        self.fake.gate.set()
        done = self.wait_done(run_id)
        self.assertEqual(done["state"], "done")
        self.assertEqual(done["record"]["id"], run_id)
        self.assertEqual(len(self.fake.requests), 1)

        # The lock is free again once the run has ended.
        third = self.post_run(prompt="third")
        self.assertEqual(third.status_code, 200, third.text)
        self.wait_done(third.json()["id"])

    def test_failed_run_frees_the_lock(self):
        self.fake.status = 500
        self.fake.body = b'{"error": {"message": "boom"}}'
        self.assertEqual(self.run_to_end()["state"], "failed")
        self.fake.status = 200
        from _support import success_json
        import json
        self.fake.body = json.dumps(success_json(png_bytes())).encode()
        self.assertEqual(self.run_to_end()["state"], "done")

    def test_unknown_run_is_404(self):
        for run_id in ("20261212-195157-3f9a01c2", "nope", "..%2F..%2Fetc"):
            with self.subTest(run_id=run_id):
                reply = self.client.get(f"{PREFIX}/runs/{run_id}")
                self.assertEqual(reply.status_code, 404)


class FilesRouteTest(BackendCase):

    def test_files_answer_data_url_and_path(self):
        out = png_bytes(64, 32)
        import json
        from _support import success_json
        self.fake.body = json.dumps(success_json(out)).encode()
        inp = png_bytes(10, 10)
        rec = self.run_to_end(images=[{"name": "i.png", "data_url": data_url(inp)}])["record"]
        folder = self.runs_dir / rec["id"]
        for name, raw in (("output.png", out), ("input-1.png", inp), ("thumb.png", None)):
            with self.subTest(name=name):
                reply = self.client.get(f"{PREFIX}/runs/{rec['id']}/files/{name}")
                self.assertEqual(reply.status_code, 200, reply.text)
                data = reply.json()
                self.assertEqual(data["name"], name)
                self.assertEqual(data["path"], str((folder / name).resolve()))
                disk = (folder / name).read_bytes()
                self.assertEqual(data["bytes"], len(disk))
                self.assertEqual(data["data_url"], "data:image/png;base64," + base64.b64encode(disk).decode())
                if raw is not None:
                    self.assertEqual(disk, raw)

    def test_unknown_files_are_404(self):
        rec = self.run_to_end()["record"]
        # A bare ".." is folded away by the client's URL normalisation, so only the encoded form reaches us.
        for name in ("input-1.png", "record.json", "missing.png", "input-1.svg", "%2e%2e%2frecord.json"):
            with self.subTest(name=name):
                reply = self.client.get(f"{PREFIX}/runs/{rec['id']}/files/{name}")
                self.assertEqual(reply.status_code, 404, reply.text)
        reply = self.client.get(f"{PREFIX}/runs/20261212-195157-3f9a01c2/files/output.png")
        self.assertEqual(reply.status_code, 404)


if __name__ == "__main__":
    unittest.main()
