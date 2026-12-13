"""Child process for restart_test.py: a dashboard that starts one run and then hangs in the call.

Arguments: the parent's ``sys.path`` as JSON, the Hermes home to use, and the path of plugin_api.py.
It prints one JSON line with the POST /runs reply, then waits inside the fake Codex call until the
parent kills it, the way a dashboard dies while a run is going. It exits by itself after 60 s.
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading


def main() -> None:
    sys.path[:0] = json.loads(sys.argv[1])
    os.environ["HERMES_HOME"] = sys.argv[2]
    sys._hermes_pin_default_home = True
    import hermes_bootstrap  # noqa: F401

    import httpx

    def _no_network(self, request):
        raise AssertionError(f"real network call attempted: {request.method} {request.url}")

    httpx.HTTPTransport.handle_request = _no_network

    spec = importlib.util.spec_from_file_location("hermes_dashboard_plugin_image_gen_child", sys.argv[3])
    api = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = api
    spec.loader.exec_module(api)

    entered = threading.Event()

    def handler(request):
        entered.set()
        threading.Event().wait(60)
        raise AssertionError("the parent never killed the child")

    api._codex_credential = lambda: ("fake-token-child", "https://chatgpt.com/backend-api/codex")
    api._http_transport = httpx.MockTransport(handler)

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(api.router, prefix="/api/plugins/image-gen")
    client = TestClient(app)
    reply = client.post("/api/plugins/image-gen/runs", json={
        "prompt": "child run", "aspect": "square", "quality": "low", "background": "opaque", "images": []})
    entered.wait(15)
    print(json.dumps({"status": reply.status_code, "body": reply.json(), "entered": entered.is_set()}),
          flush=True)
    threading.Event().wait(60)
    os._exit(3)


if __name__ == "__main__":
    main()
