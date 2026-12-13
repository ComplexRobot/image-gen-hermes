"""Phase 2: the request each run sends, and the input checks on POST /runs."""

from __future__ import annotations

import base64
import unittest

from _support import (FAKE_BASE, FAKE_TOKEN, PREFIX, BackendCase, data_url, jpeg_bytes, png_bytes)

SIZES = {"square": "1024x1024", "portrait": "1024x1536", "landscape": "1536x1024"}

# The fifteen ratio ids of the shared contract, with the size each one sends: chosen by orientation.
RATIO_SIZES = {
    "1:1": "1024x1024",
    "5:4": "1536x1024", "4:3": "1536x1024", "3:2": "1536x1024", "16:10": "1536x1024",
    "16:9": "1536x1024", "2:1": "1536x1024", "21:9": "1536x1024", "3:1": "1536x1024",
    "4:5": "1024x1536", "3:4": "1024x1536", "2:3": "1024x1536", "9:16": "1024x1536",
    "1:2": "1024x1536", "1:3": "1024x1536",
}


class RequestTest(BackendCase):

    def test_run_without_inputs_posts_to_generations_with_exact_body(self):
        prompt = "  A red apple on a plain white table.\nAspect ratio: 1:1, square canvas.  "
        data = self.run_to_end(prompt=prompt, aspect="square", quality="high", background="opaque")
        self.assertEqual(data["state"], "done", data)
        self.assertEqual(len(self.fake.requests), 1)
        sent = self.fake.requests[0]
        self.assertEqual(sent["method"], "POST")
        self.assertEqual(sent["url"], f"{FAKE_BASE}/images/generations")
        self.assertEqual(sent["json"], {"prompt": prompt, "model": "gpt-image-2", "n": 1,
                                        "quality": "high", "size": "1024x1024", "background": "opaque"})
        self.assertEqual(list(sent["json"]), ["prompt", "model", "n", "quality", "size", "background"])
        self.assertEqual(sent["headers"]["authorization"], f"Bearer {FAKE_TOKEN}")
        self.assertEqual(sent["headers"]["content-type"], "application/json")
        self.assertIn("originator", sent["headers"])  # from Hermes's Codex header helper
        self.assertTrue(sent["headers"].get("x-codex-image-turn-id"))

    def test_run_with_inputs_posts_to_edits_with_data_urls(self):
        png = png_bytes(40, 30)
        jpg = jpeg_bytes()
        images = [{"name": "a.png", "data_url": data_url(png)},
                  {"name": "b.jpg", "data_url": data_url(jpg, "image/jpeg")}]
        data = self.run_to_end(images=images, aspect="portrait", quality="low", background="transparent")
        self.assertEqual(data["state"], "done", data)
        sent = self.fake.requests[0]
        self.assertEqual(sent["url"], f"{FAKE_BASE}/images/edits")
        body = sent["json"]
        self.assertEqual(body["model"], "gpt-image-2")
        self.assertEqual(body["n"], 1)
        self.assertEqual(body["size"], "1024x1536")
        self.assertEqual(body["quality"], "low")
        self.assertEqual(body["background"], "transparent")
        self.assertEqual(body["images"], [
            {"image_url": "data:image/png;base64," + base64.b64encode(png).decode()},
            {"image_url": "data:image/jpeg;base64," + base64.b64encode(jpg).decode()},
        ])

    def test_each_aspect_sends_its_size(self):
        for aspect, size in SIZES.items():
            with self.subTest(aspect=aspect):
                before = len(self.fake.requests)
                data = self.run_to_end(aspect=aspect, quality="medium")
                self.assertEqual(data["state"], "done")
                self.assertEqual(self.fake.requests[before]["json"]["size"], size)
                self.assertEqual(data["record"]["requested_size"], size)

    def test_each_ratio_sends_its_orientation_size(self):
        self.assertEqual(len(RATIO_SIZES), 15)
        for aspect, size in RATIO_SIZES.items():
            with self.subTest(aspect=aspect):
                before = len(self.fake.requests)
                data = self.run_to_end(aspect=aspect, quality="medium")
                self.assertEqual(data["state"], "done", data)
                self.assertEqual(self.fake.requests[before]["json"]["size"], size)
                self.assertEqual(data["record"]["requested_size"], size)
                self.assertEqual(data["record"]["request_body"]["size"], size)
                self.assertEqual(data["record"]["aspect"], aspect)

    def test_old_names_are_kept_in_the_record_as_sent(self):
        for aspect in SIZES:
            with self.subTest(aspect=aspect):
                data = self.run_to_end(aspect=aspect)
                self.assertEqual(data["record"]["aspect"], aspect)

    def test_post_reply_carries_masked_request_body(self):
        png = png_bytes(40, 30)
        reply = self.post_run(images=[{"name": "a.png", "data_url": data_url(png)}], aspect="landscape")
        self.assertEqual(reply.status_code, 200, reply.text)
        data = reply.json()
        self.assertRegex(data["id"], r"^\d{8}-\d{6}-[0-9a-f]{8}$")
        self.assertRegex(data["started_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?[+-]\d\d:\d\d$")
        self.assertEqual(data["endpoint"], "images/edits")
        self.assertEqual(data["request_body"]["size"], "1536x1024")
        self.assertEqual(data["request_body"]["images"], [{"image_url": f"<{len(png)} bytes, image/png>"}])
        self.wait_done(data["id"])


class ValidationTest(BackendCase):

    def assert_rejected(self, **over):
        reply = self.post_run(**over)
        self.assertEqual(reply.status_code, 400, reply.text)
        self.assertIsInstance(reply.json().get("error"), str)
        self.assertTrue(reply.json()["error"])
        return reply

    def test_bad_pickers_and_prompt_are_rejected(self):
        for over in ({"aspect": "wide"}, {"quality": "auto"}, {"background": "auto"},
                     {"prompt": "   "}, {"prompt": 5}, {"images": "x"}):
            with self.subTest(over=over):
                self.assert_rejected(**over)
        self.assertEqual(self.fake.requests, [])

    def test_bad_shape_error_asks_for_a_ratio(self):
        for aspect in ("wide", "16x9", "16:9 ", "9:21", "0:0", "Square", 1, None, ["1:1"]):
            with self.subTest(aspect=aspect):
                error = self.assert_rejected(aspect=aspect).json()["error"]
                self.assertIn("ratio", error)
                for ratio in RATIO_SIZES:
                    self.assertIn(ratio, error)
        self.assertEqual(self.fake.requests, [])

    def test_more_than_sixteen_images_are_rejected(self):
        url = data_url(png_bytes(8, 8))
        self.assert_rejected(images=[{"name": f"{i}.png", "data_url": url} for i in range(17)])
        reply = self.post_run(images=[{"name": f"{i}.png", "data_url": url} for i in range(16)])
        self.assertEqual(reply.status_code, 200, reply.text)
        self.wait_done(reply.json()["id"])

    def test_oversized_image_is_rejected(self):
        raw = png_bytes(8, 8)
        big = raw + b"\0" * (25 * 1024 * 1024 + 1 - len(raw))
        self.assert_rejected(images=[{"name": "big.png", "data_url": data_url(big)}])

    def test_unsupported_or_broken_images_are_rejected(self):
        svg = b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"
        for item in ({"name": "a.svg", "data_url": data_url(svg, "image/svg+xml")},
                     {"name": "a.txt", "data_url": data_url(b"hello world", "image/png")},
                     {"name": "a.png", "data_url": "data:image/png;base64,@@@not-base64@@@"},
                     {"name": "a.png", "data_url": "https://example.com/a.png"},
                     {"name": "a.png"}):
            with self.subTest(item=item.get("data_url", "")[:30]):
                self.assert_rejected(images=[item])
        self.assertEqual(self.fake.requests, [])

    def test_gif_and_webp_are_accepted(self):
        import io
        from PIL import Image

        for fmt, mime in (("GIF", "image/gif"), ("WEBP", "image/webp")):
            with self.subTest(fmt=fmt):
                buf = io.BytesIO()
                Image.new("RGB", (8, 8), (1, 2, 3)).save(buf, format=fmt)
                data = self.run_to_end(images=[{"name": "x", "data_url": data_url(buf.getvalue(), mime)}])
                self.assertEqual(data["state"], "done", data)
                self.assertEqual(data["record"]["inputs"][0]["mime"], mime)

    def test_body_must_be_an_object(self):
        reply = self.client.post(f"{PREFIX}/runs", json=["prompt"])
        self.assertEqual(reply.status_code, 400)
        self.assertIn("error", reply.json())


if __name__ == "__main__":
    unittest.main()
