"""Text that cannot be stored as UTF-8, and runs that fail to start, leave nothing broken behind.

A JSON body can carry half of an emoji pair, a lone surrogate, as an escape such as ``\\ud83d`` (which
JavaScript's JSON.stringify writes for a string cut inside an emoji) or as its raw three bytes. Python
reads either as a lone surrogate, which no UTF-8 file or reply can hold.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from unittest import mock

from _support import PREFIX, BackendCase, data_url, png_bytes

HALF = "\ud83d"         # the first half of the pair that makes 😀
HALF_ESCAPE = "\\ud83d"  # the same, as six characters of JSON text


class LoneSurrogateTest(BackendCase):

    def raw_post(self, path: str, text: str):
        """POST ``text`` as the body, unchanged: the escapes in it reach the server's JSON parser."""
        return self.client.post(f"{PREFIX}{path}", content=text.encode("utf-8"),
                                headers={"content-type": "application/json"})

    def run_folders(self):
        if not self.runs_dir.exists():
            return []
        return sorted(p.name for p in self.runs_dir.iterdir() if p.is_dir())

    def body_text(self, name: str, image: str) -> str:
        """A run body whose one input image has the name ``name``; ``name`` is JSON text, escapes kept."""
        body = json.dumps(self.body(images=[{"name": "NAME", "data_url": image}]))
        return body.replace('"NAME"', f'"{name}"')

    def assert_next_run_starts(self):
        data = self.run_to_end()
        self.assertEqual(data["state"], "done", data)

    def test_prompt_with_an_escaped_half_pair_is_refused_before_any_folder(self):
        text = json.dumps(self.body(prompt="PROMPT")).replace('"PROMPT"', f'"A red {HALF_ESCAPE} apple"')
        reply = self.raw_post("/runs", text)
        self.assertEqual(reply.status_code, 400, reply.text)
        self.assertIn("UTF-8", reply.json()["error"])
        self.assertIn("prompt", reply.json()["error"])
        self.assertEqual(self.run_folders(), [])
        self.assertEqual(self.fake.requests, [])
        self.assert_next_run_starts()

    def test_prompt_with_a_whole_escaped_emoji_pair_is_kept(self):
        text = json.dumps(self.body(prompt="PROMPT")).replace('"PROMPT"', '"A red \\ud83d\\ude00 apple"')
        reply = self.raw_post("/runs", text)
        self.assertEqual(reply.status_code, 200, reply.text)
        data = self.wait_done(reply.json()["id"])
        self.assertEqual(data["record"]["prompt"], "A red \U0001F600 apple")
        self.assertEqual(self.fake.requests[0]["json"]["prompt"], "A red \U0001F600 apple")

    def test_prompt_with_the_raw_bytes_of_a_half_pair_is_refused(self):
        text = json.dumps(self.body(prompt="PROMPT"))
        raw = text.encode("utf-8").replace(b'"PROMPT"', b'"A red \xed\xa0\xbd apple"')
        reply = self.client.post(f"{PREFIX}/runs", content=raw, headers={"content-type": "application/json"})
        self.assertEqual(reply.status_code, 400, reply.text)
        self.assertEqual(self.run_folders(), [])
        self.assert_next_run_starts()

    def test_input_name_with_a_half_pair_and_a_good_image_is_cleaned(self):
        png = png_bytes(8, 8)
        reply = self.raw_post("/runs", self.body_text(f"a{HALF_ESCAPE}b.png", data_url(png)))
        self.assertEqual(reply.status_code, 200, reply.text)
        data = self.wait_done(reply.json()["id"])
        self.assertEqual(data["state"], "done", data)
        entry = data["record"]["inputs"][0]
        self.assertEqual(entry["name"], "ab.png")
        folder = self.runs_dir / data["record"]["id"]
        self.assertEqual(json.loads((folder / "record.json").read_text(encoding="utf-8"))["inputs"], [entry])
        self.assertEqual([i["id"] for i in self.client.get(f"{PREFIX}/history").json()["items"]],
                         [data["record"]["id"]])

    def test_input_name_with_a_half_pair_and_a_bad_image_gives_a_400_naming_the_cleaned_name(self):
        reply = self.raw_post("/runs", self.body_text(f"a{HALF_ESCAPE}b.png", "data:image/png;base64,!!!"))
        self.assertEqual(reply.status_code, 400, reply.text)
        self.assertEqual(reply.json()["error"], "Image 1 (ab.png) is not valid base64")
        self.assertEqual(self.run_folders(), [])
        self.assert_next_run_starts()

    def test_input_name_with_only_half_pairs_keeps_no_name(self):
        reply = self.raw_post("/runs", self.body_text(HALF_ESCAPE * 2, data_url(png_bytes(8, 8))))
        self.assertEqual(reply.status_code, 200, reply.text)
        data = self.wait_done(reply.json()["id"])
        self.assertEqual(sorted(data["record"]["inputs"][0]), ["bytes", "file", "mime"])

    def test_save_name_with_a_half_pair_is_cleaned(self):
        png = png_bytes(8, 8)
        text = json.dumps({"name": "NAME", "data_url": data_url(png)}).replace('"NAME"', f'"n{HALF_ESCAPE}.png"')
        reply = self.raw_post("/saves", text)
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json()["name"], "n-.png")
        saves = self.home / "plugin-data" / "image-gen" / "saves" / reply.json()["id"]
        self.assertEqual([p.name for p in saves.iterdir()], ["n-.png"])
        self.assertEqual((saves / "n-.png").read_bytes(), png)

    def test_error_replies_never_carry_a_half_pair(self):
        """Every error reply goes through ``_error``, which swaps such a character for U+FFFD."""
        self.assertEqual(json.loads(self.api._error(400, f"a{HALF}b").body.decode("utf-8")), {"error": "a\ufffdb"})


class StartFailureTest(BackendCase):
    """A run that fails to start leaves no run folder without a record behind."""

    def run_folders(self):
        if not self.runs_dir.exists():
            return []
        return sorted(p.name for p in self.runs_dir.iterdir() if p.is_dir())

    def test_failure_before_the_record_removes_the_folder(self):
        """The disk fills up while the second input is copied: the first copy is in the folder, no record."""
        images = [{"name": f"{n}.png", "data_url": data_url(png_bytes(8, 8))} for n in "ab"]
        real = Path.write_bytes
        calls = []

        def second_write_fails(path, data):
            calls.append(path.name)
            if len(calls) == 2:
                raise OSError(28, "No space left on device")
            return real(path, data)
        with mock.patch.object(Path, "write_bytes", second_write_fails):
            reply = self.post_run(images=images)
        self.assertEqual(calls, ["input-1.png", "input-2.png"])
        self.assertEqual(reply.status_code, 500, reply.text)
        self.assertIn("Could not start the run", reply.json()["error"])
        self.assertEqual(self.run_folders(), [])
        self.assertEqual(self.run_to_end(images=images)["state"], "done")

    def test_failure_to_write_any_record_removes_the_folder(self):
        images = [{"name": "a.png", "data_url": data_url(png_bytes(8, 8))}]
        with mock.patch.object(self.api, "_write_json_atomic", side_effect=OSError(28, "No space left on device")):
            reply = self.post_run(images=images)
        self.assertEqual(reply.status_code, 500, reply.text)
        self.assertEqual(self.run_folders(), [])
        self.assertEqual(self.client.get(f"{PREFIX}/history").json(), {"items": [], "next_before": None})
        self.assertEqual(self.run_to_end()["state"], "done")

    def test_failure_after_the_record_keeps_a_failed_record(self):
        real = self.api._write_json_atomic
        calls = []

        def first_write_then_fail(path, data):
            calls.append(path)
            real(path, data)
            if len(calls) == 1:
                raise RuntimeError("late failure")
        with mock.patch.object(self.api, "_write_json_atomic", side_effect=first_write_then_fail):
            reply = self.post_run()
        self.assertEqual(reply.status_code, 500, reply.text)
        folders = self.run_folders()
        self.assertEqual(len(folders), 1)
        record = json.loads((self.runs_dir / folders[0] / "record.json").read_text(encoding="utf-8"))
        self.assertEqual(record["state"], "failed")
        self.assertIn("Could not start the run", record["error"])


if __name__ == "__main__":
    unittest.main()
