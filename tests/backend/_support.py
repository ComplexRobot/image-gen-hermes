"""Shared setup for the backend tests.

Importing this module:
- points HERMES_HOME at a throwaway folder before any Hermes module loads,
- makes the Hermes source importable the way the Known Context describes,
- blocks every real network transport of httpx, so a test that forgets the fake fails loudly.

Each test case gets its own temporary Hermes home and its own fresh load of dashboard/plugin_api.py.
"""

from __future__ import annotations

import base64
import importlib.util
import io
import itertools
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

# The Hermes source folder: the installed Hermes on the VPS, or a checkout of the same commit (CI).
HERMES_SRC = os.environ.get("HERMES_AGENT_SRC") or "/usr/local/lib/hermes-agent"
REPO = Path(__file__).resolve().parents[2]
PLUGIN_API = REPO / "dashboard" / "plugin_api.py"
PREFIX = "/api/plugins/image-gen"
FAKE_TOKEN = "fake-token-7d1c9e0b"
FAKE_BASE = "https://chatgpt.com/backend-api/codex"

_BOOT_HOME = tempfile.mkdtemp(prefix="image-gen-test-home-")
os.environ["HERMES_HOME"] = _BOOT_HOME
if HERMES_SRC not in sys.path:
    sys.path.insert(0, HERMES_SRC)
sys._hermes_pin_default_home = True
import hermes_bootstrap  # noqa: E402,F401  (adds the Hermes venv to sys.path)

import httpx  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


def _no_network(self, request):  # pragma: no cover - only runs when a test leaks a real call
    raise AssertionError(f"real network call attempted: {request.method} {request.url}")


async def _no_network_async(self, request):  # pragma: no cover
    raise AssertionError(f"real network call attempted: {request.method} {request.url}")


httpx.HTTPTransport.handle_request = _no_network
httpx.AsyncHTTPTransport.handle_async_request = _no_network_async

_counter = itertools.count()


def load_plugin_api():
    """A fresh module object for dashboard/plugin_api.py, loaded by path as the dashboard does."""
    name = f"hermes_dashboard_plugin_image_gen_test_{next(_counter)}"
    spec = importlib.util.spec_from_file_location(name, PLUGIN_API)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def png_bytes(width: int = 300, height: int = 200, mode: str = "RGB") -> bytes:
    from PIL import Image

    color = (200, 30, 30, 255) if mode == "RGBA" else (200, 30, 30)
    buf = io.BytesIO()
    Image.new(mode, (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def jpeg_bytes(width: int = 64, height: int = 48) -> bytes:
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (width, height), (10, 120, 200)).save(buf, format="JPEG")
    return buf.getvalue()


def data_url(raw: bytes, mime: str = "image/png") -> str:
    return f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"


QUOTA_HEADERS = [
    ("x-codex-active-limit", "imagegen_premium"),
    ("x-codex-plan-type", "plus"),
    ("x-codex-primary-used-percent", "11"),
    ("x-codex-secondary-used-percent", "0"),
    ("x-codex-primary-window-minutes", "1440"),
    ("x-codex-secondary-window-minutes", "0"),
    ("x-codex-primary-reset-after-seconds", "45584"),
    ("x-codex-primary-reset-at", "1797177715"),
    ("x-codex-secondary-reset-at", ""),
]


def reply_headers(request_id: str = "8c9b077c-0139-423e-b440-f9e0d120c75b", quota=True) -> list:
    headers = [
        ("date", "Sun, 13 Dec 2026 03:22:20 GMT"),
        ("content-type", "application/json"),
        ("server", "cloudflare"),
    ]
    if quota:
        headers += QUOTA_HEADERS
    headers += [
        ("x-codex-imagegen-request-id", request_id),
        ("x-oai-request-id", request_id),
        ("set-cookie", "__cf_bm=SECRETCOOKIEVALUE1; path=/; expires=Sun, 13-Dec-26 03:52:20 GMT; HttpOnly"),
        ("set-cookie", "_cfuvid=SECRETCOOKIEVALUE2; path=/; HttpOnly; Secure"),
        ("cf-ray", "a691d7cd8d5f46f7-EWR"),
    ]
    return headers


def success_json(png: bytes, size: str = "1536x1024", quality: str = "low") -> dict:
    return {
        "created": 1797132140,
        "background": "opaque",
        "data": [{"b64_json": base64.b64encode(png).decode("ascii"),
                  "generation_id": "51b1c769-8282-4e2d-8aec-b16d397b8e18"}],
        "model": "gpt-image-2-codex",
        "output_format": "png",
        "quality": quality,
        "safety_identifier": None,
        "size": size,
        "usage": {"input_tokens": 19, "output_tokens": 343, "total_tokens": 362},
    }


def write_record(runs_dir: Path, run_id: str, **over) -> dict:
    """Save a finished run's folder straight to disk, as an earlier dashboard would have left it."""
    stamp = run_id[:15]
    created = (f"{stamp[0:4]}-{stamp[4:6]}-{stamp[6:8]}T{stamp[9:11]}:{stamp[11:13]}:{stamp[13:15]}-08:00")
    record = {
        "id": run_id, "created_at": created, "prompt": f"prompt of {run_id}", "aspect": "square",
        "quality": "high", "background": "opaque", "requested_size": "1024x1024",
        "endpoint": "images/generations", "inputs": [],
        "request_body": {"prompt": f"prompt of {run_id}", "model": "gpt-image-2", "n": 1, "quality": "high",
                         "size": "1024x1024", "background": "opaque"},
        "state": "done", "http_status": 200, "duration_s": 9.1, "reply_headers": [], "reply_json": None,
        "error": None, "request_id": None, "output": None,
        "reported": {"size": None, "quality": None, "background": None, "model": None}, "quota": None,
    }
    record.update(over)
    folder = runs_dir / run_id
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "record.json").write_text(json.dumps(record), encoding="utf-8")
    return record


class FakeCodex:
    """An httpx MockTransport stand-in for the Codex images endpoint.

    ``reply`` is ``(status, headers, body_bytes)`` or an exception instance to raise.
    ``gate`` (a threading.Event), when set on the instance, makes the call wait until the test opens it.
    """

    def __init__(self, status=200, headers=None, body=None, raise_exc=None):
        self.status = status
        self.headers = headers if headers is not None else reply_headers()
        self.body = body if body is not None else json.dumps(success_json(png_bytes())).encode()
        self.raise_exc = raise_exc
        self.requests: list[dict] = []
        self.gate: threading.Event | None = None
        self.entered = threading.Event()

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append({
            "method": request.method,
            "url": str(request.url),
            "headers": {k.lower(): v for k, v in request.headers.items()},
            "json": json.loads(request.content.decode("utf-8")),
        })
        self.entered.set()
        if self.gate is not None and not self.gate.wait(15):
            raise AssertionError("test never released the fake call")
        if self.raise_exc is not None:
            raise self.raise_exc
        return httpx.Response(self.status, headers=self.headers, content=self.body)

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handler)


class BackendCase(unittest.TestCase):
    """Fresh Hermes home, fresh module load, fake credential and fake HTTP layer per test."""

    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="image-gen-test-"))
        self.addCleanup(shutil.rmtree, self.home, True)
        self._old_home = os.environ.get("HERMES_HOME")
        os.environ["HERMES_HOME"] = str(self.home)
        self.addCleanup(self._restore_home)
        self.fake = FakeCodex()
        self.api = self.make_api()
        self.client = self.make_client(self.api)

    def _restore_home(self):
        os.environ["HERMES_HOME"] = self._old_home or _BOOT_HOME

    def make_api(self, fake: FakeCodex | None = None):
        api = load_plugin_api()
        api._codex_credential = lambda: (FAKE_TOKEN, FAKE_BASE)
        api._http_transport = (fake or self.fake).transport()
        return api

    def make_client(self, api) -> TestClient:
        app = FastAPI()
        app.include_router(api.router, prefix=PREFIX)
        client = TestClient(app)
        self.addCleanup(client.close)
        return client

    @property
    def runs_dir(self) -> Path:
        return self.home / "plugin-data" / "image-gen" / "runs"

    def body(self, **over) -> dict:
        body = {"prompt": "A red apple on a plain white table, simple flat illustration.",
                "aspect": "square", "quality": "high", "background": "opaque", "images": []}
        body.update(over)
        return body

    def post_run(self, client=None, **over):
        return (client or self.client).post(f"{PREFIX}/runs", json=self.body(**over))

    def wait_done(self, run_id: str, client=None, timeout: float = 10.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            reply = (client or self.client).get(f"{PREFIX}/runs/{run_id}")
            self.assertEqual(reply.status_code, 200, reply.text)
            data = reply.json()
            if data["state"] != "running":
                return data
            time.sleep(0.05)
        self.fail(f"run {run_id} did not end within {timeout} s")

    def run_to_end(self, client=None, **over) -> dict:
        reply = self.post_run(client, **over)
        self.assertEqual(reply.status_code, 200, reply.text)
        return self.wait_done(reply.json()["id"], client)
