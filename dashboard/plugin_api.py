"""Backend for the image-gen plugin: ``/api/plugins/image-gen/...``.

Runs one Codex image call at a time on the user's ChatGPT sign-in, the way Hermes's openai-codex
image provider does, and keeps every run on disk under ``<Hermes home>/plugin-data/image-gen/runs/<id>/``.

Routes (every body and reply is JSON):
- ``POST /runs`` starts a run and answers at once; the call itself runs in a worker thread.
- ``GET /runs/{id}`` reports ``running``, or the saved record once the run has ended.
- ``GET /history`` lists the saved records, newest first.
- ``GET /runs/{id}/files/{name}`` returns one image of a run as a data URL plus its path on disk.
- ``GET /quota`` returns the quota of the newest record that has one.

The token comes from Hermes's Codex resolver and the headers from Hermes's Codex header helper. Neither the
token nor any request header is logged, stored or returned. Reply headers are stored with each
``set-cookie`` value masked. Authentication is the dashboard's own plugin route auth; this module adds none.
"""

from __future__ import annotations

import base64
import binascii
import contextvars
import io
import json
import logging
import os
import re
import secrets
import tempfile
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Body
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

router = APIRouter()

PLUGIN_ID = "image-gen"
MODEL = "gpt-image-2"
SIZES = {"square": "1024x1024", "portrait": "1024x1536", "landscape": "1536x1024"}
QUALITIES = ("low", "medium", "high")
BACKGROUNDS = ("opaque", "transparent")
MAX_IMAGES = 16
MAX_IMAGE_BYTES = 25 * 1024 * 1024
EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
FILE_MIMES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
THUMB_EDGE = 256
MAX_ERROR_CHARS = 2000
_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{8}$")
_FILE_RE = re.compile(r"^(output\.png|thumb\.png|input-[1-9]\d?\.(png|jpg|gif|webp))$")
_B64_RE = re.compile(r"^[A-Za-z0-9+/\r\n]+={0,2}$")
_LONG_B64 = 512

# Test seams: the tests swap these for a fake credential and an httpx MockTransport.
_http_transport = None

_run_lock = threading.Lock()
_running: dict[str, dict] = {}
_running_guard = threading.Lock()


def _now() -> datetime:
    return datetime.now().astimezone()


def _codex_credential() -> tuple[Optional[str], Optional[str]]:
    """``(token, base_url)`` from Hermes's Codex resolver, as the openai-codex provider reads it."""
    from agent.auxiliary_client import _resolve_codex_credential_and_base

    token, base_url = _resolve_codex_credential_and_base()
    if isinstance(token, str) and token.strip():
        return token.strip(), base_url
    return None, None


def _request_headers(token: str, base_url: str) -> dict[str, str]:
    from agent.codex_headers import codex_cloudflare_headers

    headers = codex_cloudflare_headers(token, base_url=base_url)
    headers.update({
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "x-codex-image-turn-id": str(uuid.uuid4()),
    })
    return headers


# --- storage ---------------------------------------------------------------------------------------

def _runs_root() -> Path:
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home()) / "plugin-data" / PLUGIN_ID / "runs"


def _write_json_atomic(path: Path, data: Any) -> None:
    fd, tmp = tempfile.mkstemp(prefix=".record-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _read_record(folder: Path) -> Optional[dict]:
    try:
        data = json.loads((folder / "record.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and isinstance(data.get("id"), str) else None


def _sort_key(record: dict) -> tuple:
    try:
        stamp = datetime.fromisoformat(str(record.get("created_at"))).timestamp()
    except (TypeError, ValueError):
        stamp = 0.0
    return stamp, str(record.get("id", ""))


def _all_records(root: Path) -> list[dict]:
    """Every readable record under ``root``, newest first."""
    try:
        folders = [p for p in root.iterdir() if p.is_dir() and _ID_RE.match(p.name)]
    except OSError:
        return []
    records = [r for r in (_read_record(f) for f in folders) if r is not None]
    records.sort(key=_sort_key, reverse=True)
    return records


def _file_data_url(path: Path) -> str:
    mime = FILE_MIMES.get(path.suffix.lstrip(".").lower(), "application/octet-stream")
    return f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode('ascii')}"


# --- input checks ----------------------------------------------------------------------------------

class BadInput(ValueError):
    pass


def _sniff_mime(raw: bytes) -> Optional[str]:
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def _decode_input(index: int, item: Any) -> tuple[str, bytes, str]:
    """``(name, raw bytes, mime)`` of one ``{name, data_url}`` entry, checked against the provider's limits."""
    label = f"Image {index}"
    if not isinstance(item, dict):
        raise BadInput(f"{label} must be an object with name and data_url")
    name = item.get("name")
    name = name if isinstance(name, str) else ""
    if name:
        label = f"Image {index} ({name})"
    value = item.get("data_url")
    if not isinstance(value, str) or "," not in value:
        raise BadInput(f"{label} has no data URL")
    header, data = value.split(",", 1)
    header_lc = header.strip().lower()
    if not header_lc.startswith("data:image/") or ";base64" not in header_lc:
        raise BadInput(f"{label} must be a base64 data:image URL")
    # A base64 string longer than 4/3 of the cap cannot decode to an allowed size; refuse it unread.
    if len(data) > (MAX_IMAGE_BYTES // 3 + 2) * 4 + 64:
        raise BadInput(f"{label} is larger than 25 MB")
    try:
        raw = base64.b64decode(data.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise BadInput(f"{label} is not valid base64") from None
    if not raw:
        raise BadInput(f"{label} is empty")
    if len(raw) > MAX_IMAGE_BYTES:
        raise BadInput(f"{label} is larger than 25 MB")
    mime = _sniff_mime(raw)
    if mime is None:
        raise BadInput(f"{label} is not a PNG, JPEG, GIF or WebP image")
    return name, raw, mime


def _parse_run_body(body: Any) -> dict:
    if not isinstance(body, dict):
        raise BadInput("The body must be a JSON object")
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise BadInput("prompt must be non-empty text")
    aspect = body.get("aspect")
    if aspect not in SIZES:
        raise BadInput("aspect must be square, portrait or landscape")
    quality = body.get("quality")
    if quality not in QUALITIES:
        raise BadInput("quality must be low, medium or high")
    background = body.get("background")
    if background not in BACKGROUNDS:
        raise BadInput("background must be opaque or transparent")
    images = body.get("images", [])
    if images is None:
        images = []
    if not isinstance(images, list):
        raise BadInput("images must be a list of {name, data_url}")
    if len(images) > MAX_IMAGES:
        raise BadInput(f"At most {MAX_IMAGES} input images are allowed, got {len(images)}")
    decoded = [_decode_input(i, item) for i, item in enumerate(images, start=1)]
    return {"prompt": prompt, "aspect": aspect, "quality": quality, "background": background,
            "images": decoded}


def _build_bodies(parsed: dict) -> tuple[str, dict, dict]:
    """``(endpoint, body to send, body to show)``; the shown body has each image as ``<N bytes, mime>``."""
    body: dict[str, Any] = {
        "prompt": parsed["prompt"], "model": MODEL, "n": 1, "quality": parsed["quality"],
        "size": SIZES[parsed["aspect"]], "background": parsed["background"],
    }
    shown = dict(body)
    if not parsed["images"]:
        return "images/generations", body, shown
    body["images"] = [{"image_url": f"data:{mime};base64,{base64.b64encode(raw).decode('ascii')}"}
                      for _name, raw, mime in parsed["images"]]
    shown["images"] = [{"image_url": f"<{len(raw)} bytes, {mime}>"} for _name, raw, mime in parsed["images"]]
    return "images/edits", body, shown


# --- reply processing ------------------------------------------------------------------------------

def _mask_cookie(value: str) -> str:
    name = value.split(";", 1)[0].split("=", 1)[0].strip()
    return f"{name}=<masked>"


def _reply_header_pairs(response) -> list[list[str]]:
    pairs = []
    for raw_name, raw_value in response.headers.raw:
        name = raw_name.decode("latin-1")
        value = raw_value.decode("latin-1")
        if name.lower() == "set-cookie":
            value = _mask_cookie(value)
        pairs.append([name, value])
    return pairs


def _b64_label(text: str) -> str:
    try:
        head = base64.b64decode(text[:64] + "=" * (-len(text[:64]) % 4))
    except (binascii.Error, ValueError):
        head = b""
    kind = {"image/png": "PNG", "image/jpeg": "JPEG", "image/gif": "GIF", "image/webp": "WebP"}.get(
        _sniff_mime(head) or "", "PNG")
    return f"<base64 {kind}, {len(text)} chars>"


def _strip_base64(value: Any, key: str = "") -> Any:
    """The reply JSON with each base64 string replaced by ``<base64 PNG, N chars>``."""
    if isinstance(value, dict):
        return {k: _strip_base64(v, str(k)) for k, v in value.items()}
    if isinstance(value, list):
        return [_strip_base64(v, key) for v in value]
    if isinstance(value, str) and (
            (key == "b64_json" and value) or (len(value) >= _LONG_B64 and _B64_RE.match(value))):
        return _b64_label(value)
    return value


def _number(text: Optional[str]) -> Optional[float | int]:
    if text is None or not str(text).strip():
        return None
    try:
        number = float(text)
    except ValueError:
        return None
    return int(number) if number.is_integer() else number


def _integer(text: Optional[str]) -> Optional[int]:
    number = _number(text)
    return int(number) if number is not None else None


def _quota(headers) -> Optional[dict]:
    quota = {
        "limit": (headers.get("x-codex-active-limit") or None),
        "used_percent": _number(headers.get("x-codex-primary-used-percent")),
        "window_minutes": _integer(headers.get("x-codex-primary-window-minutes")),
        "reset_at": _integer(headers.get("x-codex-primary-reset-at")),
    }
    return quota if any(v is not None for v in quota.values()) else None


def _error_text(status: int, payload: Any, text: str) -> str:
    message = None
    if isinstance(payload, dict):
        err = payload.get("error")
        if isinstance(err, dict) and isinstance(err.get("message"), str) and err["message"].strip():
            message = err["message"].strip()
        elif isinstance(err, str) and err.strip():
            message = err.strip()
        elif isinstance(payload.get("detail"), str):
            message = payload["detail"].strip()
    if not message:
        message = (text or "").strip() or "(empty reply)"
    return f"HTTP {status}: {message[:MAX_ERROR_CHARS]}"


def _pixel_size(raw: bytes) -> Optional[str]:
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw)) as image:
            return f"{image.width}x{image.height}"
    except Exception:
        if len(raw) >= 24 and raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[12:16] == b"IHDR":
            return f"{int.from_bytes(raw[16:20], 'big')}x{int.from_bytes(raw[20:24], 'big')}"
        return None


def _write_thumbnail(raw: bytes, path: Path) -> None:
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            if image.mode not in ("RGB", "RGBA", "L", "LA"):
                image = image.convert("RGBA")
            image.thumbnail((THUMB_EDGE, THUMB_EDGE))
            image.save(path, format="PNG")
    except Exception:
        logger.debug("image-gen: thumbnail failed, keeping a copy of the output", exc_info=True)
        path.write_bytes(raw)


# --- the run ---------------------------------------------------------------------------------------

def _post(url: str, headers: dict, body: dict):
    import httpx

    timeout = httpx.Timeout(300.0, connect=30.0, read=300.0, write=60.0, pool=30.0)
    with httpx.Client(timeout=timeout, transport=_http_transport) as http:
        return http.post(url, json=body, headers=headers)


def _execute(record: dict, folder: Path, body: dict) -> None:
    """Make the call and fill in the reply fields of ``record``. Never raises."""
    try:
        token, base_url = _codex_credential()
    except Exception as exc:
        logger.debug("image-gen: Codex credential lookup failed: %s", type(exc).__name__)
        token, base_url = None, None
    if not token:
        record["error"] = ("No Codex/ChatGPT sign-in is available to Hermes. Sign in with "
                           "`hermes auth add openai-codex`.")
        return
    base_url = (base_url or "").strip().rstrip("/")
    url = f"{base_url}/{record['endpoint']}"
    try:
        headers = _request_headers(token, base_url)
    except Exception as exc:
        record["error"] = f"Could not build the Codex request headers: {type(exc).__name__}"
        return
    del token

    started = time.monotonic()
    try:
        response = _post(url, headers, body)
    except Exception as exc:
        record["duration_s"] = round(time.monotonic() - started, 1)
        record["error"] = f"No reply from {url}: {type(exc).__name__}: {exc}"[:MAX_ERROR_CHARS]
        return
    finally:
        headers = None  # drop the auth header as early as possible
    record["duration_s"] = round(time.monotonic() - started, 1)
    record["http_status"] = response.status_code
    record["reply_headers"] = _reply_header_pairs(response)
    record["request_id"] = response.headers.get("x-codex-imagegen-request-id") or None
    record["quota"] = _quota(response.headers)

    text = response.text
    try:
        payload = json.loads(text)
    except ValueError:
        payload = None
    record["reply_json"] = _strip_base64(payload) if payload is not None else None
    if isinstance(payload, dict):
        record["reported"] = {k: payload.get(k) for k in ("size", "quality", "background", "model")}

    if response.status_code >= 400:
        record["error"] = _error_text(response.status_code, payload, text)
        return
    if not isinstance(payload, dict):
        record["error"] = "The reply was not a JSON object"
        return
    data = payload.get("data")
    b64 = data[0].get("b64_json") if isinstance(data, list) and data and isinstance(data[0], dict) else None
    if not isinstance(b64, str) or not b64:
        record["error"] = "The reply contained no image data"
        return
    try:
        raw = base64.b64decode(b64)
    except (binascii.Error, ValueError):
        record["error"] = "The reply's image data is not valid base64"
        return
    (folder / "output.png").write_bytes(raw)
    _write_thumbnail(raw, folder / "thumb.png")
    record["output"] = {"file": "output.png", "thumbnail": "thumb.png",
                        "pixel_size": _pixel_size(raw), "bytes": len(raw)}
    record["state"] = "done"


def _worker(record: dict, folder: Path, body: dict) -> None:
    try:
        try:
            _execute(record, folder, body)
        except Exception as exc:  # a bug must still leave a record behind and free the lock
            logger.warning("image-gen: run %s crashed: %s", record["id"], type(exc).__name__, exc_info=True)
            record["state"] = "failed"
            record["error"] = record.get("error") or f"Internal error: {type(exc).__name__}: {exc}"
            record["output"] = None
        if record["state"] != "done":
            record["state"] = "failed"
        try:
            _write_json_atomic(folder / "record.json", record)
        except Exception:
            logger.warning("image-gen: could not save the record of run %s", record["id"], exc_info=True)
            with _running_guard:
                _running[record["id"]]["record"] = record
                _running[record["id"]]["state"] = record["state"]
                return
        with _running_guard:
            _running.pop(record["id"], None)
    finally:
        _run_lock.release()


def _error(status: int, message: str) -> JSONResponse:
    return JSONResponse({"error": message}, status_code=status)


@router.post("/runs")
def start_run(body: Any = Body(default=None)):
    try:
        parsed = _parse_run_body(body)
    except BadInput as exc:
        return _error(400, str(exc))
    if not _run_lock.acquire(blocking=False):
        return _error(409, "Another run is still going; wait for it to end")
    try:
        endpoint, send_body, shown_body = _build_bodies(parsed)
        root = _runs_root()
        root.mkdir(parents=True, exist_ok=True)
        while True:
            now = _now()
            run_id = f"{now.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(4)}"
            folder = root / run_id
            try:
                folder.mkdir()
                break
            except FileExistsError:
                continue
        inputs = []
        for index, (_name, raw, mime) in enumerate(parsed["images"], start=1):
            file_name = f"input-{index}.{EXTENSIONS[mime]}"
            (folder / file_name).write_bytes(raw)
            inputs.append({"file": file_name, "bytes": len(raw), "mime": mime})
        created_at = now.isoformat(timespec="seconds")
        record = {
            "id": run_id,
            "created_at": created_at,
            "prompt": parsed["prompt"],
            "aspect": parsed["aspect"],
            "quality": parsed["quality"],
            "background": parsed["background"],
            "requested_size": SIZES[parsed["aspect"]],
            "endpoint": endpoint,
            "inputs": inputs,
            "request_body": shown_body,
            "state": "failed",
            "http_status": None,
            "duration_s": None,
            "reply_headers": [],
            "reply_json": None,
            "error": None,
            "request_id": None,
            "output": None,
            "reported": {"size": None, "quality": None, "background": None, "model": None},
            "quota": None,
        }
        with _running_guard:
            _running[run_id] = {"state": "running", "folder": folder}
        context = contextvars.copy_context()  # keeps a profile-scoped Hermes home in the worker
        thread = threading.Thread(target=context.run, args=(_worker, record, folder, send_body),
                                  name=f"image-gen-{run_id}", daemon=True)
        thread.start()
    except Exception as exc:
        try:
            with _running_guard:
                _running.pop(locals().get("run_id", ""), None)
        finally:
            _run_lock.release()
        logger.warning("image-gen: could not start a run: %s", type(exc).__name__, exc_info=True)
        return _error(500, f"Could not start the run: {type(exc).__name__}: {exc}")
    return {"id": run_id, "started_at": created_at, "endpoint": endpoint, "request_body": shown_body}


@router.get("/runs/{run_id}")
def get_run(run_id: str):
    if not _ID_RE.match(run_id):
        return _error(404, "Unknown run")
    with _running_guard:
        entry = _running.get(run_id)
        if entry is not None:
            if entry.get("record") is not None:
                return {"state": entry["state"], "record": entry["record"]}
            return {"state": "running"}
    record = _read_record(_runs_root() / run_id)
    if record is None:
        return _error(404, "Unknown run")
    return {"state": record.get("state", "failed"), "record": record}


@router.get("/runs/{run_id}/files/{name}")
def get_file(run_id: str, name: str):
    if not _ID_RE.match(run_id) or not _FILE_RE.match(name):
        return _error(404, "Unknown file")
    path = _runs_root() / run_id / name
    try:
        if not path.is_file():
            return _error(404, "Unknown file")
        return {"data_url": _file_data_url(path), "path": str(path.resolve()), "name": name,
                "bytes": path.stat().st_size}
    except OSError:
        return _error(404, "Unknown file")


def _history_item(folder: Path, record: dict) -> dict:
    output = record.get("output") if isinstance(record.get("output"), dict) else None
    reported = record.get("reported") if isinstance(record.get("reported"), dict) else {}
    thumb = None
    if output and isinstance(output.get("thumbnail"), str) and _FILE_RE.match(output["thumbnail"]):
        try:
            thumb = _file_data_url(folder / output["thumbnail"])
        except OSError:
            thumb = None
    inputs = record.get("inputs")
    return {
        "id": record.get("id"),
        "created_at": record.get("created_at"),
        "prompt": record.get("prompt"),
        "aspect": record.get("aspect"),
        "quality": record.get("quality"),
        "background": record.get("background"),
        "input_count": len(inputs) if isinstance(inputs, list) else 0,
        "state": record.get("state"),
        "http_status": record.get("http_status"),
        "pixel_size": output.get("pixel_size") if output else None,
        "reported_size": reported.get("size"),
        "reported_quality": reported.get("quality"),
        "thumbnail_data_url": thumb,
    }


@router.get("/history")
def get_history():
    root = _runs_root()
    return [_history_item(root / r["id"], r) for r in _all_records(root) if _ID_RE.match(r["id"])]


@router.get("/quota")
def get_quota():
    for record in _all_records(_runs_root()):
        quota = record.get("quota")
        if isinstance(quota, dict) and quota:
            return {**quota, "observed_at": record.get("created_at")}
    return {}
