"""Phase 2: GET /history reads records from disk newest first, GET /quota uses the newest quota."""

from __future__ import annotations

import base64
import json
import unittest
from datetime import datetime, timedelta, timezone

from _support import PREFIX, BackendCase, FakeCodex, data_url, png_bytes, reply_headers, success_json

ITEM_FIELDS = ["id", "created_at", "prompt", "aspect", "quality", "background", "input_count", "state",
               "http_status", "pixel_size", "reported_size", "reported_quality", "thumbnail_data_url"]

PST = timezone(timedelta(hours=-8))


def clock(start: datetime):
    """A fake ``_now`` that moves one minute per run, so ids and times are distinct and ordered."""
    state = {"t": start}

    def now():
        state["t"] = state["t"] + timedelta(minutes=1)
        return state["t"]
    return now


class HistoryTest(BackendCase):

    def setUp(self):
        super().setUp()
        self.api._now = clock(datetime(2026, 12, 12, 19, 0, 0, tzinfo=PST))

    def test_history_lists_runs_newest_first_after_fresh_module_load(self):
        first = self.run_to_end(prompt="first", aspect="square")["record"]
        second = self.run_to_end(prompt="second", aspect="portrait", quality="low",
                                 images=[{"name": "a.png", "data_url": data_url(png_bytes(8, 8))}])["record"]
        self.fake.status = 500
        self.fake.body = b'{"error": {"message": "nope"}}'
        third = self.run_to_end(prompt="third", aspect="landscape")["record"]

        # A restarted dashboard: a new module object with no memory of the runs above.
        fresh = self.make_api(FakeCodex())
        client = self.make_client(fresh)
        reply = client.get(f"{PREFIX}/history")
        self.assertEqual(reply.status_code, 200)
        items = reply.json()
        self.assertIsInstance(items, list)
        self.assertEqual([i["id"] for i in items], [third["id"], second["id"], first["id"]])
        for item in items:
            self.assertEqual(sorted(item), sorted(ITEM_FIELDS))

        top, mid, low = items
        self.assertEqual((top["prompt"], top["state"], top["http_status"]), ("third", "failed", 500))
        self.assertIsNone(top["pixel_size"])
        self.assertIsNone(top["thumbnail_data_url"])
        self.assertEqual(mid["input_count"], 1)
        self.assertEqual((mid["aspect"], mid["quality"], mid["background"]), ("portrait", "low", "opaque"))
        self.assertEqual(mid["pixel_size"], "300x200")
        self.assertEqual(mid["reported_size"], "1536x1024")
        self.assertEqual(mid["reported_quality"], "low")
        thumb = (self.runs_dir / second["id"] / "thumb.png").read_bytes()
        self.assertEqual(mid["thumbnail_data_url"], "data:image/png;base64," + base64.b64encode(thumb).decode())
        self.assertEqual(low["created_at"], first["created_at"])

        # The fresh module also answers GET /runs/{id} from disk.
        old = client.get(f"{PREFIX}/runs/{first['id']}")
        self.assertEqual(old.status_code, 200)
        self.assertEqual(old.json(), {"state": "done", "record": first})

    def test_history_skips_broken_folders(self):
        rec = self.run_to_end()["record"]
        (self.runs_dir / "20261212-100000-deadbeef").mkdir()
        bad = self.runs_dir / "20261212-100001-deadbeef"
        bad.mkdir()
        (bad / "record.json").write_text("{not json", encoding="utf-8")
        (self.runs_dir / "stray.txt").write_text("x", encoding="utf-8")
        items = self.client.get(f"{PREFIX}/history").json()
        self.assertEqual([i["id"] for i in items], [rec["id"]])

    def test_empty_history(self):
        reply = self.client.get(f"{PREFIX}/history")
        self.assertEqual((reply.status_code, reply.json()), (200, []))


class QuotaTest(BackendCase):

    def setUp(self):
        super().setUp()
        self.api._now = clock(datetime(2026, 12, 12, 19, 0, 0, tzinfo=PST))

    def test_no_record_gives_empty_object(self):
        reply = self.client.get(f"{PREFIX}/quota")
        self.assertEqual((reply.status_code, reply.json()), (200, {}))

    def test_newest_record_with_quota_wins(self):
        older = self.run_to_end()["record"]
        headers = [(k, "42" if k == "x-codex-primary-used-percent" else v) for k, v in reply_headers()]
        self.fake.headers = headers
        newer = self.run_to_end()["record"]
        # The newest run has no reply headers at all, so it carries no quota.
        self.fake.headers = reply_headers(quota=False)
        newest = self.run_to_end()["record"]
        self.assertIsNone(newest["quota"])
        self.assertEqual(older["quota"]["used_percent"], 11)

        fresh_client = self.make_client(self.make_api(FakeCodex()))
        quota = fresh_client.get(f"{PREFIX}/quota").json()
        self.assertEqual(quota, {"limit": "imagegen_premium", "used_percent": 42, "window_minutes": 1440,
                                 "reset_at": 1797177715, "observed_at": newer["created_at"]})

    def test_only_quota_less_records_give_empty_object(self):
        self.fake.headers = reply_headers(quota=False)
        self.run_to_end()
        self.assertEqual(self.client.get(f"{PREFIX}/quota").json(), {})

    def test_fractional_used_percent_is_kept(self):
        self.fake.headers = [(k, "11.5" if k == "x-codex-primary-used-percent" else v) for k, v in reply_headers()]
        self.fake.body = json.dumps(success_json(png_bytes())).encode()
        rec = self.run_to_end()["record"]
        self.assertEqual(rec["quota"]["used_percent"], 11.5)


if __name__ == "__main__":
    unittest.main()
