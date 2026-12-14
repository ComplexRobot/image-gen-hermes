"""Tab round 2: POST /saves and DELETE /saves/{id}, the temporary files a Download saves through.

The page sends the finished bytes and the pattern's name; the backend writes them under
``plugin-data/image-gen/saves/<id>/<cleaned name>``, and the app's gateway download fetches that file
through the dashboard's ``/api/fs/download``, which names the download after the file on disk.
"""

from __future__ import annotations

import inspect
import io
import mimetypes
import os
import time
import unittest

from _support import PREFIX, BackendCase, data_url, jpeg_bytes, png_bytes


def webp_bytes(width: int = 40, height: int = 30) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGBA", (width, height), (10, 200, 40, 128)).save(buf, format="WEBP", quality=80)
    return buf.getvalue()


def gif_bytes() -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (1, 2, 3)).save(buf, format="GIF")
    return buf.getvalue()


def served(path: str):
    """``(status, content type, content disposition, body)`` of ``path`` as the app's gateway download
    receives it: from the dashboard's own ``/api/fs/download`` route when it can be loaded here, else
    from a Starlette FileResponse built the way that route builds it (the file's name on disk)."""
    try:
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from hermes_cli.web_routers import files
    except Exception:  # the CI venv may lack a package the dashboard's router imports
        from starlette.applications import Starlette
        from starlette.responses import FileResponse
        from starlette.routing import Route
        from starlette.testclient import TestClient

        def download(_request):
            return FileResponse(path=path, media_type=mimetypes.guess_type(path)[0],
                                filename=os.path.basename(path), content_disposition_type="attachment")
        client = TestClient(Starlette(routes=[Route("/api/fs/download", download)]))
    else:
        app = FastAPI()
        app.include_router(files.router)
        client = TestClient(app)
    with client:
        reply = client.get("/api/fs/download", params={"path": path})
    return (reply.status_code, reply.headers.get("content-type"), reply.headers.get("content-disposition"),
            reply.content)


class SavesTest(BackendCase):

    @property
    def saves_dir(self):
        return self.home / "plugin-data" / "image-gen" / "saves"

    def save(self, name, raw, mime="image/png", client=None):
        return (client or self.client).post(f"{PREFIX}/saves", json={"name": name, "data_url": data_url(raw, mime)})

    def saved_files(self):
        return sorted(p for p in self.saves_dir.rglob("*") if p.is_file()) if self.saves_dir.exists() else []

    def test_stores_and_serves_the_bytes_under_the_cleaned_name_with_the_right_type(self):
        cases = [
            ("2026-12-13_14-05-09_a1b2c3.png", png_bytes(30, 20), "image/png", "2026-12-13_14-05-09_a1b2c3.png"),
            ("a\x01b<c>:d\"e|f?g*h.webp", webp_bytes(), "image/webp", "a-b-c--d-e-f-g-h.webp"),
            ("photo ü.jpg", jpeg_bytes(), "image/jpeg", "photo ü.jpg"),
            ("CON.jpeg", jpeg_bytes(), "image/jpeg", "CON_.jpeg"),
            (".hidden. .png", png_bytes(4, 4), "image/png", "hidden.png"),
        ]
        for name, raw, mime, want in cases:
            with self.subTest(name=name):
                reply = self.save(name, raw, mime)
                self.assertEqual(reply.status_code, 200, reply.text)
                data = reply.json()
                self.assertEqual(data["name"], want)
                self.assertEqual(data["bytes"], len(raw))
                path = self.saves_dir / data["id"] / want
                self.assertEqual(data["path"], str(path.resolve()))
                self.assertEqual(path.read_bytes(), raw)
                status, ctype, disposition, body = served(data["path"])
                self.assertEqual(status, 200)
                self.assertEqual(body, raw)
                self.assertEqual(ctype.split(";")[0], mime)
                self.assertIn("attachment", disposition)
                from urllib.parse import quote
                self.assertTrue(f'filename="{want}"' in disposition or quote(want) in disposition, disposition)

    def test_a_long_name_is_cut_to_fit_a_file_name_on_disk(self):
        for stem, limit in (("x" * 300, 180), ("漢" * 300, None)):
            with self.subTest(stem=stem[:3]):
                reply = self.save(stem + ".png", png_bytes(4, 4))
                self.assertEqual(reply.status_code, 200, reply.text)
                name = reply.json()["name"]
                self.assertTrue(name.endswith(".png"))
                self.assertLessEqual(len(name.encode("utf-8")), 240)
                if limit:
                    self.assertEqual(name, "x" * limit + ".png")
                self.assertTrue(os.path.isfile(reply.json()["path"]))

    def test_refuses_a_wrong_type(self):
        cases = [
            ("gif.gif", gif_bytes(), "image/gif"),        # only PNG, JPG and WebP are saved
            ("a.webp", png_bytes(4, 4), "image/png"),     # the extension does not match the bytes
            ("a.png", jpeg_bytes(), "image/jpeg"),
            ("a.jpg", webp_bytes(), "image/webp"),
            ("a.txt", png_bytes(4, 4), "image/png"),
            ("noextension", png_bytes(4, 4), "image/png"),
            ("text.png", b"hello, not an image", "image/png"),
        ]
        for name, raw, mime in cases:
            with self.subTest(name=name):
                reply = self.save(name, raw, mime)
                self.assertEqual(reply.status_code, 400, reply.text)
                self.assertTrue(reply.json()["error"])
        for body in ({"name": "a.png"}, {"data_url": data_url(png_bytes(4, 4))}, {"name": 5, "data_url": "x"},
                     {"name": "a.png", "data_url": "data:text/plain;base64,aGVsbG8="}, [], None):
            with self.subTest(body=str(body)[:40]):
                reply = self.client.post(f"{PREFIX}/saves", json=body)
                self.assertEqual(reply.status_code, 400, reply.text)
        self.assertEqual(self.saved_files(), [])

    def test_refuses_an_oversize_body(self):
        limit = self.api.MAX_SAVE_BYTES
        self.assertGreaterEqual(limit, 20 * 1024 * 1024)  # fits the largest output with room to spare
        raw = b"\x89PNG\r\n\x1a\n" + bytes(limit - 7)
        reply = self.save("big.png", raw)
        self.assertEqual(reply.status_code, 413, reply.text[:200])
        self.assertTrue(reply.json()["error"])
        self.assertEqual(self.saved_files(), [])

    def test_refuses_a_name_with_path_parts(self):
        for name in ("../evil.png", "a/b.png", "a\\b.png", "/etc/x.png", "C:\\x\\y.png", "..", ".", "", "   .png"):
            with self.subTest(name=name):
                reply = self.save(name, png_bytes(4, 4))
                self.assertEqual(reply.status_code, 400, reply.text)
        self.assertEqual(self.saved_files(), [])
        self.assertFalse((self.home / "plugin-data" / "image-gen" / "evil.png").exists())

    def test_delete_removes_the_file_and_its_folder(self):
        data = self.save("a.png", png_bytes(4, 4)).json()
        folder = self.saves_dir / data["id"]
        self.assertTrue(folder.is_dir())
        reply = self.client.delete(f"{PREFIX}/saves/{data['id']}")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertFalse(folder.exists())
        self.assertEqual(self.client.delete(f"{PREFIX}/saves/{data['id']}").status_code, 404)
        for bad in ("..", "nope", "0" * 31, "..%2F..%2Fruns"):
            with self.subTest(bad=bad):
                self.assertEqual(self.client.delete(f"{PREFIX}/saves/{bad}").status_code, 404)

    def _age(self, folder, seconds):
        stamp = time.time() - seconds
        for p in [folder, *folder.rglob("*")]:
            os.utime(p, (stamp, stamp))

    def test_the_next_save_sweeps_leftovers_older_than_an_hour(self):
        old = self.save("old.png", png_bytes(4, 4)).json()
        recent = self.save("recent.png", png_bytes(4, 4)).json()
        self._age(self.saves_dir / old["id"], 3700)
        self._age(self.saves_dir / recent["id"], 1800)
        new = self.save("new.png", png_bytes(4, 4)).json()
        self.assertFalse((self.saves_dir / old["id"]).exists())
        self.assertTrue((self.saves_dir / recent["id"]).is_dir())
        self.assertTrue((self.saves_dir / new["id"]).is_dir())

    def test_a_fresh_backend_sweeps_leftovers_older_than_an_hour(self):
        old = self.save("old.png", png_bytes(4, 4)).json()
        recent = self.save("recent.png", png_bytes(4, 4)).json()
        self._age(self.saves_dir / old["id"], 7200)
        api = self.make_api()  # the dashboard starts and loads the module afresh
        api._startup_sweep.join(5)
        self.assertFalse(api._startup_sweep.is_alive())
        self.assertFalse((self.saves_dir / old["id"]).exists())
        self.assertTrue((self.saves_dir / recent["id"]).is_dir())

    def test_history_and_records_never_list_a_save(self):
        run = self.run_to_end()["record"]
        self.save("2026-12-13_14-05-09_a1b2c3.png", png_bytes(4, 4))
        items = self.client.get(f"{PREFIX}/history").json()["items"]
        self.assertEqual([i["id"] for i in items], [run["id"]])
        self.assertEqual(sorted(p.name for p in self.runs_dir.iterdir() if p.is_dir()), [run["id"]])
        self.assertFalse(str(self.saves_dir.resolve()).startswith(str(self.runs_dir.resolve())))
        self.assertEqual(self.client.get(f"{PREFIX}/quota").status_code, 200)

    def test_routes_run_off_the_event_loop(self):
        # FastAPI runs a plain def route in its worker threads; an async def would write on the loop.
        for name in ("save_file", "delete_save"):
            with self.subTest(route=name):
                self.assertFalse(inspect.iscoroutinefunction(getattr(self.api, name)))


if __name__ == "__main__":
    unittest.main()
