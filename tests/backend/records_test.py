"""Phase 2: each run saves its folder and a record with the contract's fields."""

from __future__ import annotations

import base64
import json
import unittest
from datetime import datetime

import httpx

from _support import (FAKE_TOKEN, PREFIX, BackendCase, FakeCodex, data_url, png_bytes, reply_headers,
                      success_json, write_record)

RECORD_FIELDS = ["id", "created_at", "prompt", "aspect", "quality", "background", "requested_size",
                 "endpoint", "inputs", "request_body", "state", "http_status", "duration_s",
                 "reply_headers", "reply_json", "error", "request_id", "output", "reported", "quota"]


class DoneRunTest(BackendCase):

    def setUp(self):
        super().setUp()
        self.out_png = png_bytes(320, 200)
        self.fake.body = json.dumps(success_json(self.out_png, size="1536x1024", quality="low")).encode()
        self.in_png = png_bytes(40, 30)
        data = self.run_to_end(prompt="apple", aspect="landscape", quality="medium", background="opaque",
                               images=[{"name": "ref.png", "data_url": data_url(self.in_png)}])
        self.assertEqual(data["state"], "done", data)
        self.record = data["record"]
        self.folder = self.runs_dir / self.record["id"]

    def test_record_has_every_field(self):
        self.assertEqual(sorted(self.record), sorted(RECORD_FIELDS))
        on_disk = json.loads((self.folder / "record.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk, self.record)

    def test_record_values(self):
        r = self.record
        self.assertRegex(r["id"], r"^\d{8}-\d{6}-[0-9a-f]{8}$")
        created = datetime.fromisoformat(r["created_at"])
        self.assertIsNotNone(created.utcoffset())
        self.assertEqual(r["id"][:15], created.strftime("%Y%m%d-%H%M%S"))
        self.assertEqual((r["prompt"], r["aspect"], r["quality"], r["background"]),
                         ("apple", "landscape", "medium", "opaque"))
        self.assertEqual(r["requested_size"], "1536x1024")
        self.assertEqual(r["endpoint"], "images/edits")
        self.assertEqual(r["inputs"], [{"file": "input-1.png", "bytes": len(self.in_png), "mime": "image/png",
                                        "name": "ref.png"}])
        self.assertEqual(r["request_body"], {
            "prompt": "apple", "model": "gpt-image-2", "n": 1, "quality": "medium", "size": "1536x1024",
            "background": "opaque", "images": [{"image_url": f"<{len(self.in_png)} bytes, image/png>"}]})
        self.assertEqual(r["state"], "done")
        self.assertEqual(r["http_status"], 200)
        self.assertIsInstance(r["duration_s"], float)
        self.assertEqual(r["duration_s"], round(r["duration_s"], 1))
        self.assertIsNone(r["error"])
        self.assertEqual(r["request_id"], "8c9b077c-0139-423e-b440-f9e0d120c75b")
        self.assertEqual(r["output"], {"file": "output.png", "thumbnail": "thumb.png",
                                       "pixel_size": "320x200", "bytes": len(self.out_png)})
        self.assertEqual(r["reported"], {"size": "1536x1024", "quality": "low", "background": "opaque",
                                         "model": "gpt-image-2-codex"})
        self.assertEqual(r["quota"], {"limit": "imagegen_premium", "used_percent": 11,
                                      "window_minutes": 1440, "reset_at": 1797177715})

    def test_folder_files(self):
        names = sorted(p.name for p in self.folder.iterdir())
        self.assertEqual(names, ["input-1.png", "output.png", "record.json", "thumb.png"])
        self.assertEqual((self.folder / "output.png").read_bytes(), self.out_png)
        self.assertEqual((self.folder / "input-1.png").read_bytes(), self.in_png)
        from PIL import Image
        with Image.open(self.folder / "thumb.png") as thumb:
            self.assertEqual(thumb.format, "PNG")
            self.assertLessEqual(max(thumb.size), 256)

    def test_reply_headers_in_order_and_json_without_base64(self):
        # httpx's fake Response appends Content-Length itself; the real reply's headers are kept as sent.
        names = [pair[0] for pair in self.record["reply_headers"] if pair[0] != "Content-Length"]
        self.assertEqual(names, [name for name, _ in reply_headers()])
        self.assertTrue(all(isinstance(p, list) and len(p) == 2 for p in self.record["reply_headers"]))
        b64_len = len(base64.b64encode(self.out_png))
        self.assertEqual(self.record["reply_json"]["data"][0]["b64_json"], f"<base64 PNG, {b64_len} chars>")
        self.assertEqual(self.record["reply_json"]["usage"]["total_tokens"], 362)
        self.assertEqual(self.record["reply_json"]["data"][0]["generation_id"],
                         "51b1c769-8282-4e2d-8aec-b16d397b8e18")

    def test_cookies_are_masked(self):
        cookies = [v for k, v in self.record["reply_headers"] if k.lower() == "set-cookie"]
        self.assertEqual(cookies, ["__cf_bm=<masked>", "_cfuvid=<masked>"])
        text = (self.folder / "record.json").read_text(encoding="utf-8")
        self.assertNotIn("SECRETCOOKIEVALUE", text)

    def test_token_and_request_headers_never_stored(self):
        text = (self.folder / "record.json").read_text(encoding="utf-8")
        self.assertNotIn(FAKE_TOKEN, text)
        self.assertNotIn("Bearer", text)
        self.assertNotIn("authorization", text.lower())


class InputNameTest(BackendCase):

    def test_name_is_cleaned_and_cut(self):
        png = png_bytes(8, 8)
        long_name = "\x00a\tb\nc\x1f\x7f\x85 " + "é" * 300 + ".png"
        names = [long_name, "Holiday photo (1).PNG", "", "\x01\x02\t", None, 7]
        images = [{"name": n, "data_url": data_url(png)} for n in names]
        data = self.run_to_end(images=images)
        self.assertEqual(data["state"], "done", data)
        inputs = data["record"]["inputs"]
        self.assertEqual([i["file"] for i in inputs], [f"input-{n}.png" for n in range(1, 7)])
        cleaned = "abc " + "é" * 300 + ".png"
        self.assertEqual(inputs[0]["name"], cleaned[:255])
        self.assertEqual(len(inputs[0]["name"]), 255)
        self.assertEqual(inputs[1]["name"], "Holiday photo (1).PNG")
        for entry in inputs[2:]:  # empty, all control characters, or not text: no name field
            self.assertEqual(sorted(entry), ["bytes", "file", "mime"])
        folder = self.runs_dir / data["record"]["id"]
        self.assertEqual(json.loads((folder / "record.json").read_text(encoding="utf-8"))["inputs"], inputs)
        self.assertEqual(sorted(p.name for p in folder.iterdir() if p.name.startswith("input-")),
                         [f"input-{n}.png" for n in range(1, 7)])

    def test_request_body_shows_no_names(self):
        png = png_bytes(8, 8)
        data = self.run_to_end(images=[{"name": "secret-name.png", "data_url": data_url(png)}])
        self.assertEqual(data["record"]["request_body"]["images"], [{"image_url": f"<{len(png)} bytes, image/png>"}])
        self.assertEqual(self.fake.requests[0]["json"]["images"][0], {"image_url": data_url(png)})

    def test_older_record_without_names_is_untouched(self):
        old = write_record(self.runs_dir, "20261201-101010-0123abcd", endpoint="images/edits",
                           inputs=[{"file": "input-1.png", "bytes": 3, "mime": "image/png"}])
        reply = self.client.get(f"{PREFIX}/runs/{old['id']}")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json()["record"], old)
        on_disk = json.loads((self.runs_dir / old["id"] / "record.json").read_text(encoding="utf-8"))
        self.assertEqual(on_disk, old)


class FailedRunTest(BackendCase):

    def test_http_error_saves_status_and_error_text(self):
        self.fake.status = 500
        self.fake.body = json.dumps({"error": {"message": "Image generation backend unavailable",
                                               "type": "server_error"}}).encode()
        data = self.run_to_end()
        self.assertEqual(data["state"], "failed")
        r = data["record"]
        self.assertEqual(r["state"], "failed")
        self.assertEqual(r["http_status"], 500)
        self.assertIn("Image generation backend unavailable", r["error"])
        self.assertIsNone(r["output"])
        self.assertEqual(r["reply_json"]["error"]["type"], "server_error")
        self.assertEqual(r["quota"]["used_percent"], 11)
        folder = self.runs_dir / r["id"]
        self.assertEqual(json.loads((folder / "record.json").read_text(encoding="utf-8")), r)
        self.assertFalse((folder / "output.png").exists())

    def test_non_json_error_reply(self):
        self.fake.status = 502
        self.fake.headers = [("content-type", "text/html"), ("set-cookie", "a=b; path=/")]
        self.fake.body = b"<html>Bad gateway</html>"
        r = self.run_to_end()["record"]
        self.assertEqual((r["state"], r["http_status"]), ("failed", 502))
        self.assertIn("Bad gateway", r["error"])
        self.assertIsNone(r["reply_json"])
        self.assertIsNone(r["quota"])
        self.assertIsNone(r["request_id"])
        self.assertEqual(r["reported"], {"size": None, "quality": None, "background": None, "model": None})
        self.assertEqual(r["reply_headers"], [["content-type", "text/html"], ["set-cookie", "a=<masked>"],
                                              ["Content-Length", "24"]])

    def test_reply_without_image_fails(self):
        self.fake.body = json.dumps({"data": [], "size": "1024x1024"}).encode()
        r = self.run_to_end()["record"]
        self.assertEqual((r["state"], r["http_status"]), ("failed", 200))
        self.assertTrue(r["error"])
        self.assertEqual(r["reported"]["size"], "1024x1024")

    def test_no_reply_keeps_null_status(self):
        fake = FakeCodex(raise_exc=httpx.ConnectError("connection refused"))
        api = self.make_api(fake)
        client = self.make_client(api)
        r = self.run_to_end(client)["record"]
        self.assertEqual(r["state"], "failed")
        self.assertIsNone(r["http_status"])
        self.assertIn("connection refused", r["error"])
        self.assertEqual(r["reply_headers"], [])
        self.assertIsNone(r["reply_json"])

    def test_no_token_fails_without_calling(self):
        self.api._codex_credential = lambda: (None, None)
        r = self.run_to_end()["record"]
        self.assertEqual(r["state"], "failed")
        self.assertIsNone(r["http_status"])
        self.assertTrue(r["error"])
        self.assertEqual(self.fake.requests, [])


if __name__ == "__main__":
    unittest.main()
