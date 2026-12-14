"""Phase 2: GET /history reads records from disk newest first, GET /quota uses the newest quota."""

from __future__ import annotations

import asyncio
import base64
import json
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from _support import (PREFIX, BackendCase, FakeCodex, data_url, png_bytes, reply_headers, success_json,
                      write_record)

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
        page = reply.json()
        self.assertEqual(sorted(page), ["items", "next_before"])
        self.assertIsNone(page["next_before"])
        items = page["items"]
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
        page = self.client.get(f"{PREFIX}/history").json()
        self.assertEqual([i["id"] for i in page["items"]], [rec["id"]])
        self.assertIsNone(page["next_before"])

    def test_empty_history(self):
        reply = self.client.get(f"{PREFIX}/history")
        self.assertEqual((reply.status_code, reply.json()), (200, {"items": [], "next_before": None}))


def run_ids(count: int, start: datetime = datetime(2026, 12, 12, 8, 0, 0)) -> list[str]:
    """``count`` run ids one minute apart, oldest first."""
    return [f"{(start + timedelta(minutes=i)).strftime('%Y%m%d-%H%M%S')}-{i:08x}" for i in range(count)]


class HistoryPagingTest(BackendCase):
    """GET /history?limit=&before= answers {items, next_before}, newest first."""

    def page(self, **params):
        reply = self.client.get(f"{PREFIX}/history", params=params)
        self.assertEqual(reply.status_code, 200, reply.text)
        return reply.json()

    def test_default_page_is_the_20_newest(self):
        ids = run_ids(25)
        for run_id in ids:
            write_record(self.runs_dir, run_id)
        page = self.page()
        self.assertEqual(sorted(page), ["items", "next_before"])
        self.assertEqual([i["id"] for i in page["items"]], ids[::-1][:20])
        for item in page["items"]:
            self.assertEqual(sorted(item), sorted(ITEM_FIELDS))
        self.assertEqual(page["next_before"], ids[5])

    def test_walking_pages_with_before_lists_every_run_once(self):
        ids = run_ids(25)
        for run_id in ids:
            write_record(self.runs_dir, run_id)
        seen, before, pages = [], None, 0
        while True:
            params = {"limit": 10} if before is None else {"limit": 10, "before": before}
            page = self.page(**params)
            pages += 1
            seen += [i["id"] for i in page["items"]]
            if page["next_before"] is None:
                break
            self.assertEqual(page["next_before"], page["items"][-1]["id"])
            before = page["next_before"]
        self.assertEqual(pages, 3)
        self.assertEqual(seen, ids[::-1])

    def test_next_before_is_null_when_nothing_older_exists(self):
        ids = run_ids(5)
        for run_id in ids:
            write_record(self.runs_dir, run_id)
        self.assertIsNone(self.page(limit=5)["next_before"])
        self.assertEqual(self.page(limit=4)["next_before"], ids[1])
        last = self.page(limit=4, before=ids[1])
        self.assertEqual(([i["id"] for i in last["items"]], last["next_before"]), ([ids[0]], None))
        oldest = self.page(before=ids[0])
        self.assertEqual(oldest, {"items": [], "next_before": None})

    def test_broken_folders_do_not_count_toward_the_page(self):
        ids = run_ids(4)
        for run_id in ids[:3]:
            write_record(self.runs_dir, run_id)
        (self.runs_dir / ids[3]).mkdir()  # newest folder has no record
        page = self.page(limit=2)
        self.assertEqual(([i["id"] for i in page["items"]], page["next_before"]), (ids[2:0:-1], ids[1]))

    def test_bad_limit_or_unknown_before_is_400(self):
        ids = run_ids(3)
        for run_id in ids:
            write_record(self.runs_dir, run_id)
        cases = [{"limit": v} for v in ("0", "101", "-1", "abc", "", "1.5", "20x", "5\n", " 5")]
        cases += [{"before": v} for v in ("20261212-235959-deadbeef", "nope", "", "..")]
        for params in cases:
            with self.subTest(params=params):
                reply = self.client.get(f"{PREFIX}/history", params=params)
                self.assertEqual(reply.status_code, 400, reply.text)
                self.assertTrue(reply.json()["error"])
        for value in ("1", "100"):
            self.assertEqual(self.client.get(f"{PREFIX}/history", params={"limit": value}).status_code, 200)

    def test_reads_only_the_records_the_page_needs(self):
        """The first request reads each record once for its creation time and keeps that time; a later
        request reads only the records of its page and of the one run after it."""
        for run_id in run_ids(60):
            write_record(self.runs_dir, run_id)
        reads = []
        real = self.api._read_record

        def counting(folder):
            reads.append(folder.name)
            return real(folder)
        self.api._read_record = counting
        self.page(limit=5)
        self.assertLessEqual(len(reads), 60 + 6, f"{len(reads)} records read for a first page of 5")
        reads.clear()
        page = self.page(limit=5)
        self.assertLessEqual(len(reads), 6, f"{len(reads)} records read for a page of 5")
        self.assertEqual(len(page["items"]), 5)
        reads.clear()
        self.page(limit=5, before=page["next_before"])
        self.assertLessEqual(len(reads), 6, f"{len(reads)} records read for the next page of 5")

    def test_history_reply_is_encoded_off_the_event_loop(self):
        """The JSON is built in the worker thread: no JSON encoding of the reply runs on the loop."""
        import fastapi.routing

        for run_id in run_ids(30):
            write_record(self.runs_dir, run_id)
        calls = []

        def on_loop() -> bool:
            try:
                asyncio.get_running_loop()
                return True
            except RuntimeError:
                return False

        real_dumps, real_encoder = json.dumps, fastapi.routing.jsonable_encoder

        def dumps(*args, **kwargs):
            calls.append(("json.dumps", on_loop()))
            return real_dumps(*args, **kwargs)

        def encoder(*args, **kwargs):
            calls.append(("jsonable_encoder", on_loop()))
            return real_encoder(*args, **kwargs)

        with mock.patch.object(json, "dumps", dumps), mock.patch.object(fastapi.routing, "jsonable_encoder", encoder):
            reply = self.client.get(f"{PREFIX}/history")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual([c for c in calls if c[1]], [], "reply encoding ran on the event loop")
        self.assertIn(("json.dumps", False), calls)
        self.assertEqual(reply.headers["content-type"], "application/json")
        self.assertEqual(len(reply.json()["items"]), 20)


PDT = timezone(timedelta(hours=-7))

# When the clocks go back on 2026-11-01 in Los Angeles, 01:00 to 01:59 comes twice: first in PDT, then in
# PST. These six runs were made in this order; their ids, which hold the local time without the offset,
# sort F, C, E, B, D, A.
REPEATED_HOUR = [
    datetime(2026, 11, 1, 0, 40, tzinfo=PDT),   # A
    datetime(2026, 11, 1, 1, 20, tzinfo=PDT),   # B
    datetime(2026, 11, 1, 1, 50, tzinfo=PDT),   # C
    datetime(2026, 11, 1, 1, 5, tzinfo=PST),    # D, 15 minutes after C
    datetime(2026, 11, 1, 1, 30, tzinfo=PST),   # E
    datetime(2026, 11, 1, 2, 10, tzinfo=PST),   # F
]


class RepeatedHourTest(BackendCase):
    """The history lists runs in the order they were made, also across the hour that comes twice."""

    def run_at(self, when: datetime) -> str:
        self.api._now = lambda: when
        data = self.run_to_end(prompt=f"made at {when.isoformat()}")
        self.assertEqual(data["record"]["created_at"], when.isoformat(timespec="seconds"))
        return data["record"]["id"]

    def page(self, client=None, **params):
        reply = (client or self.client).get(f"{PREFIX}/history", params=params)
        self.assertEqual(reply.status_code, 200, reply.text)
        return reply.json()

    def test_runs_in_the_repeated_hour_are_listed_newest_first(self):
        made = [self.run_at(when) for when in REPEATED_HOUR]
        self.assertNotEqual(sorted(made), made, "the ids should sort in another order than the runs were made")
        self.assertEqual([i["id"] for i in self.page()["items"]], made[::-1])
        fresh = self.make_client(self.make_api(FakeCodex()))
        self.assertEqual([i["id"] for i in self.page(fresh)["items"]], made[::-1])

    def test_paging_over_the_repeated_hour_lists_every_run_once(self):
        made = [self.run_at(when) for when in REPEATED_HOUR[:5]]  # A to E, E at 01:30 PST
        # Two older records from before the created_at field could be missing: ordered by their ids.
        old = ["20261030-120000-0000000a", "20261030-130000-0000000b"]
        for run_id in old:
            write_record(self.runs_dir, run_id, created_at=None)
        expected = made[::-1] + old[::-1]

        seen, before, pages, late = [], None, 0, None
        while True:
            params = {"limit": 2} if before is None else {"limit": 2, "before": before}
            page = self.page(**params)
            pages += 1
            seen += [i["id"] for i in page["items"]]
            if pages == 1:
                # A run ends between two page requests. It is the newest, and its id (01:45) sorts
                # among the ids of the hour, below C's (01:50).
                late = self.run_at(datetime(2026, 11, 1, 1, 45, tzinfo=PST))
            if page["next_before"] is None:
                break
            self.assertEqual(page["next_before"], page["items"][-1]["id"])
            before = page["next_before"]
        self.assertEqual(seen, expected)
        self.assertEqual(pages, 4)
        self.assertNotIn(late, seen)
        self.assertEqual(self.page(limit=1)["items"][0]["id"], late)

        # Walked again from the top with every page size, each run is listed once and in order.
        for limit in range(1, 10):
            seen, before = [], None
            while True:
                params = {"limit": limit} if before is None else {"limit": limit, "before": before}
                page = self.page(**params)
                seen += [i["id"] for i in page["items"]]
                if page["next_before"] is None:
                    break
                before = page["next_before"]
            self.assertEqual(seen, [late] + expected, f"limit {limit}")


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
