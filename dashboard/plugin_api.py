"""Backend for the image-gen plugin: ``/api/plugins/image-gen/...``.

Runs one Codex image call at a time on the user's ChatGPT sign-in, the way Hermes's openai-codex
image provider does, and keeps every run on disk under ``<Hermes home>/plugin-data/image-gen/runs/<id>/``.

Routes (every body and reply is JSON):
- ``POST /runs`` starts a run and answers at once; the call itself runs in a worker thread.
- ``GET /runs/{id}`` reports ``running``, or the saved record once the run has ended.
- ``GET /history?limit=&before=`` lists one page of the saved records, newest first, as
  ``{items, next_before}``.
- ``GET /runs/{id}/files/{name}`` returns one image of a run as a data URL plus its path on disk.
- ``GET /quota`` returns the quota of the newest record that has one.
- ``POST /saves`` takes ``{name, data_url}``, a finished download (PNG, JPEG or WebP) and the name the
  tab gave it, and writes it under ``<Hermes home>/plugin-data/image-gen/saves/<id>/<name>``. The tab
  saves that path through the app's gateway download, which names the file after it on disk, and then
  calls ``DELETE /saves/{id}``. Leftovers older than an hour are swept when the next one is written and
  when this module loads. The folder is outside ``runs/``, so no history or record lists it.

A run survives a restart of the dashboard and a fresh load of this module (``hermes plugins update``):
its record is saved as failed when it starts and overwritten when it ends, and the one-run guard is a
flock on ``runs/.run.lock``, which a fresh module load cannot reset and the kernel drops when the
holding process dies.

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
import shutil
import tempfile
import threading
import time
import unicodedata
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Body
from fastapi.responses import JSONResponse, Response

try:
    import fcntl
except ImportError:  # no flock (Windows): the guard falls back to this module's memory alone
    fcntl = None

logger = logging.getLogger(__name__)

router = APIRouter()

PLUGIN_ID = "image-gen"
MODEL = "gpt-image-2"
# The shape is a ratio id, W:H. The endpoint takes the ratio from the prompt and ignores the size field,
# so the size sent is one of three, picked by orientation. The first round's names stay as aliases.
SQUARE_SIZE, LANDSCAPE_SIZE, PORTRAIT_SIZE = "1024x1024", "1536x1024", "1024x1536"
RATIOS = ("1:1", "5:4", "4:5", "4:3", "3:4", "3:2", "2:3", "16:10", "16:9", "9:16", "2:1", "1:2",
          "21:9", "3:1", "1:3")


def _orientation_size(ratio: str) -> str:
    width, height = (int(part) for part in ratio.split(":"))
    if width == height:
        return SQUARE_SIZE
    return LANDSCAPE_SIZE if width > height else PORTRAIT_SIZE


SIZES = {**{ratio: _orientation_size(ratio) for ratio in RATIOS},
         "square": SQUARE_SIZE, "portrait": PORTRAIT_SIZE, "landscape": LANDSCAPE_SIZE}
ASPECT_ERROR = ("aspect must be one of the ratios " + ", ".join(RATIOS)
                + " (square, portrait and landscape are still accepted)")
MAX_INPUT_NAME_CHARS = 255
QUALITIES = ("low", "medium", "high")
BACKGROUNDS = ("opaque", "transparent")
MAX_IMAGES = 16
MAX_IMAGE_BYTES = 25 * 1024 * 1024
EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}
FILE_MIMES = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
THUMB_EDGE = 256
MAX_ERROR_CHARS = 2000
HISTORY_LIMIT = 20
HISTORY_MAX_LIMIT = 100
LOCK_NAME = ".run.lock"
STOPPED_ERROR = "The dashboard stopped before this run ended, so its reply was not saved."
BUSY_ERROR = "Another run is still going; wait for it to end"
_LOCK_WAIT_S = 0.25  # steps over a reader's momentary shared lock; never long enough to wait out a run
_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{8}$")
_LIMIT_RE = re.compile(r"[0-9]{1,3}")
_FILE_RE = re.compile(r"^(output\.png|thumb\.png|input-[1-9]\d?\.(png|jpg|gif|webp))$")
_B64_RE = re.compile(r"^[A-Za-z0-9+/\r\n]+={0,2}$")
_LONE_SURROGATE_RE = re.compile("[\ud800-\udfff]")
_LONG_B64 = 512
# Downloads saved through the backend. Every output is about 1.57 megapixels (2172x724 at the widest),
# which is at most about 6.3 MB as an uncompressed RGBA PNG; 25 MB, the input limit, leaves room for a
# larger output and for a WebP or JPG at quality 100.
MAX_SAVE_BYTES = 25 * 1024 * 1024
SAVE_MAX_AGE_S = 3600
SAVE_STEM_CHARS = 180    # the tab's own limit on a name before its extension
SAVE_NAME_BYTES = 240    # under the 255 bytes a file name may take on the server's disk
SAVE_EXT_MIMES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp"}
_SAVE_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_SAVE_FORBIDDEN = set('<>:"|?*')
_WINDOWS_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}

# Test seams: the tests swap these for a fake credential and an httpx MockTransport.
_http_transport = None

# In-process guard and state of this module load. The file lock below is the guard that outlives it.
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


# --- the one-run guard -----------------------------------------------------------------------------
#
# An exclusive flock(2) on ``runs/.run.lock``, taken by POST /runs and held by the run's worker thread
# until the run's final record is saved. While held, the file names the run. flock belongs to the open
# file, so a fresh load of this module, which opens the file anew, cannot take it while an older load's
# worker holds it, and neither can another process serving the same runs folder. The kernel drops the
# flock when the holding process ends, however it ends, so a lock left by a dead process is one that
# nobody holds: a non-blocking flock gets it at once. The file and its text may stay on disk after a
# crash; without the flock they mean nothing. The descriptor is opened close-on-exec (Python's default),
# so a child program never inherits the lock.

class _RunLock:
    def __init__(self, fd: Optional[int]):
        self.fd = fd

    def name_run(self, run_id: str) -> None:
        if self.fd is None:
            return
        data = json.dumps({"run_id": run_id, "pid": os.getpid()}).encode("utf-8")
        os.pwrite(self.fd, data, 0)
        os.ftruncate(self.fd, len(data))

    def release(self) -> None:
        fd, self.fd = self.fd, None
        if fd is None:
            return
        try:
            os.ftruncate(fd, 0)
        except OSError:
            pass
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)


def _take_run_lock(root: Path) -> Optional[_RunLock]:
    """The guard for ``root``, or None when a live run holds it."""
    if fcntl is None:
        return _RunLock(None)
    fd = os.open(root / LOCK_NAME, os.O_RDWR | os.O_CREAT, 0o644)
    deadline = time.monotonic() + _LOCK_WAIT_S
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return _RunLock(fd)
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    os.close(fd)
                    return None
                time.sleep(0.02)
    except BaseException:
        os.close(fd)
        raise


def _live_run_id(root: Path) -> Optional[str]:
    """The id of the run a live process holds the guard for, or None. Reads only; takes no guard."""
    if fcntl is None:
        return None
    try:
        fd = os.open(root / LOCK_NAME, os.O_RDONLY)
    except OSError:
        return None
    try:
        text = os.read(fd, 4096)
        if not text.strip():
            return None
        try:
            fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            pass  # held: the run it names is going
        else:
            return None  # nobody holds it: the text was left by a process that died
        try:
            run_id = json.loads(text).get("run_id")
        except (ValueError, AttributeError):
            return None
        return run_id if isinstance(run_id, str) and _ID_RE.match(run_id) else None
    except OSError:
        return None
    finally:
        os.close(fd)


def _running_ids(root: Path) -> set[str]:
    """Ids of runs still going: this module load's own, plus the one any live holder of the guard names."""
    with _running_guard:
        ids = {run_id for run_id, entry in _running.items() if entry.get("record") is None}
    live = _live_run_id(root)
    if live:
        ids.add(live)
    return ids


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
    shown = _clean_input_name(name)  # cleaned, so an error reply never quotes a lone surrogate
    if shown:
        label = f"Image {index} ({shown})"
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


def _unusable(ch: str) -> bool:
    """True for a control character or a lone surrogate. A JSON body can carry half of an emoji pair as
    an escape (``\\ud83d``) or as its raw bytes, and Python reads either as a lone surrogate, which no
    UTF-8 file or reply can hold."""
    return unicodedata.category(ch) in ("Cc", "Cs")


def _storable(text: str) -> bool:
    """True when ``text`` can be written as UTF-8, that is, when it holds no lone surrogate."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _clean_input_name(name: str) -> str:
    """The tab's original file name as sent, without control characters or lone surrogates and cut to
    255 characters."""
    return "".join(ch for ch in name if not _unusable(ch))[:MAX_INPUT_NAME_CHARS]


def _parse_run_body(body: Any) -> dict:
    if not isinstance(body, dict):
        raise BadInput("The body must be a JSON object")
    prompt = body.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise BadInput("prompt must be non-empty text")
    if not _storable(prompt):
        raise BadInput("prompt holds half of an emoji pair (a lone surrogate), which cannot be stored as "
                       "UTF-8; remove it or complete the emoji")
    aspect = body.get("aspect")
    if not isinstance(aspect, str) or aspect not in SIZES:
        raise BadInput(ASPECT_ERROR)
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


def _worker(record: dict, folder: Path, body: dict, held: _RunLock) -> None:
    saved = False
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
            saved = True
        except Exception:
            logger.warning("image-gen: could not save the record of run %s", record["id"], exc_info=True)
            with _running_guard:
                _running[record["id"]]["record"] = record
                _running[record["id"]]["state"] = record["state"]
    finally:
        # Free the guards before the run leaves ``_running``: once a poll sees the run ended, a new run
        # can start at once.
        try:
            held.release()
        finally:
            _run_lock.release()
            if saved:
                with _running_guard:
                    _running.pop(record["id"], None)


def _error(status: int, message: str) -> JSONResponse:
    # An exception's text can quote what a request sent; a lone surrogate in it would make this reply
    # itself fail, so each one becomes U+FFFD.
    message = _LONE_SURROGATE_RE.sub("\ufffd", message)
    return JSONResponse({"error": message}, status_code=status)


@router.post("/runs")
def start_run(body: Any = Body(default=None)):
    try:
        parsed = _parse_run_body(body)
    except BadInput as exc:
        return _error(400, str(exc))
    if not _run_lock.acquire(blocking=False):
        return _error(409, BUSY_ERROR)
    held: Optional[_RunLock] = None
    run_id: Optional[str] = None
    folder: Optional[Path] = None
    made: Optional[Path] = None  # the run folder, once this call has created it
    record: Optional[dict] = None
    try:
        endpoint, send_body, shown_body = _build_bodies(parsed)
        root = _runs_root()
        root.mkdir(parents=True, exist_ok=True)
        held = _take_run_lock(root)
        if held is None:  # a run started by another load of this module or another process is going
            _run_lock.release()
            return _error(409, BUSY_ERROR)
        while True:
            now = _now()
            run_id = f"{now.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(4)}"
            folder = root / run_id
            try:
                folder.mkdir()
                made = folder
                break
            except FileExistsError:
                continue
        held.name_run(run_id)
        inputs = []
        for index, (name, raw, mime) in enumerate(parsed["images"], start=1):
            file_name = f"input-{index}.{EXTENSIONS[mime]}"
            (folder / file_name).write_bytes(raw)
            entry = {"file": file_name, "bytes": len(raw), "mime": mime}
            original = _clean_input_name(name)
            if original:
                entry["name"] = original
            inputs.append(entry)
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
        # Saved now, as a run the dashboard stopped before it ended; the worker overwrites it atomically.
        _write_json_atomic(folder / "record.json", {**record, "error": STOPPED_ERROR})
        with _running_guard:
            _running[run_id] = {"state": "running", "folder": folder}
        context = contextvars.copy_context()  # keeps a profile-scoped Hermes home in the worker
        thread = threading.Thread(target=context.run, args=(_worker, record, folder, send_body, held),
                                  name=f"image-gen-{run_id}", daemon=True)
        thread.start()
    except Exception as exc:
        message = f"Could not start the run: {type(exc).__name__}: {exc}"
        try:
            with _running_guard:
                _running.pop(run_id or "", None)
            saved = False
            if record is not None and made is not None:
                try:
                    _write_json_atomic(made / "record.json", {**record, "error": message[:MAX_ERROR_CHARS]})
                    saved = True
                except Exception:
                    logger.debug("image-gen: could not save the record of an unstarted run", exc_info=True)
            if made is not None and not saved:
                # No record could be saved, so no history lists this folder: remove it with its inputs.
                shutil.rmtree(made, ignore_errors=True)
        finally:
            try:
                if held is not None:
                    held.release()
            finally:
                _run_lock.release()
        logger.warning("image-gen: could not start a run: %s", type(exc).__name__, exc_info=True)
        return _error(500, message)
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
    root = _runs_root()
    if _live_run_id(root) == run_id:  # started by an earlier load of this module or another process
        return {"state": "running"}
    record = _read_record(root / run_id)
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


def _json_reply(data: Any) -> Response:
    """A JSON reply whose bytes are built here. Called from a sync route, which FastAPI runs in a worker
    thread, so neither FastAPI's encoder nor the response's rendering runs on the dashboard's event loop."""
    body = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    return Response(content=body, media_type="application/json")


def _id_stamp(run_id: str) -> float:
    """The POSIX time of the local start time a run id holds, read in this server's time zone (in the
    hour that comes twice, as its first pass). 0.0 when the id holds no valid time."""
    try:
        return datetime.strptime(run_id[:15], "%Y%m%d-%H%M%S").timestamp()
    except (ValueError, OverflowError, OSError):
        return 0.0


def _created_key(run_id: str, record: Optional[dict]) -> tuple[float, str]:
    """``(POSIX time the run was made, id)``, the history's order. The time comes from the record's
    ``created_at``, which carries the UTC offset; a record without one, or with one that does not
    parse, falls back to the time in its id. The id breaks ties within one second."""
    created = record.get("created_at") if isinstance(record, dict) else None
    if isinstance(created, str):
        try:
            return datetime.fromisoformat(created).timestamp(), run_id
        except (ValueError, OverflowError, OSError):
            pass
    return _id_stamp(run_id), run_id


# Creation keys of the records the history has read, by run folder path, with the change time and size
# of the record.json they were read from. A record's created_at never changes once it is written, so a
# later page stats each record instead of reading it.
_history_keys: dict[str, tuple[tuple[int, int], tuple[float, str]]] = {}
_history_keys_guard = threading.Lock()


def _history_key(root: Path, name: str) -> Optional[tuple[float, str]]:
    """The creation key of run ``name``, or None when it has no readable record of its own."""
    folder = root / name
    try:
        info = os.stat(folder / "record.json")
    except OSError:
        return None
    signature = (info.st_mtime_ns, info.st_size)
    with _history_keys_guard:
        known = _history_keys.get(str(folder))
    if known is not None and known[0] == signature:
        return known[1]
    record = _read_record(folder)
    if record is None or record["id"] != name:
        return None
    key = _created_key(name, record)
    with _history_keys_guard:
        _history_keys[str(folder)] = (signature, key)
    return key


def _history_page(root: Path, limit: int, before: Optional[str]) -> dict:
    """``{items, next_before}``: up to ``limit`` ended runs made before run ``before``, newest first.

    Runs are ordered by the time they were made, from each record's ``created_at``, which carries the
    UTC offset. The folder names hold the local time without it, so in the hour that comes twice when
    the clocks go back they sort in another order. Each record is read once for that time, which is
    kept; after that only the records of the page and of the one run after it are read.
    """
    try:
        with os.scandir(root) as entries:
            names = [e.name for e in entries if _ID_RE.match(e.name) and e.is_dir()]
    except OSError:
        names = []
    skip = _running_ids(root)
    keys = [key for key in (_history_key(root, name) for name in names if name not in skip) if key is not None]
    present = {str(root / name) for name in names}
    with _history_keys_guard:  # forget the runs of this folder that are gone
        for gone in [path for path in _history_keys if Path(path).parent == root and path not in present]:
            del _history_keys[gone]
    if before is not None:
        bound = _history_key(root, before) or (_id_stamp(before), before)
        keys = [key for key in keys if key < bound]
    keys.sort(reverse=True)
    items: list[dict] = []
    next_before = None
    for _stamp, name in keys:
        record = _read_record(root / name)
        if record is None or record["id"] != name:
            continue
        if len(items) == limit:
            next_before = items[-1]["id"]
            break
        items.append(_history_item(root / name, record))
    return {"items": items, "next_before": next_before}


@router.get("/history")
def get_history(limit: Optional[str] = None, before: Optional[str] = None):
    if limit is None:
        count = HISTORY_LIMIT
    elif _LIMIT_RE.fullmatch(limit) and 1 <= int(limit) <= HISTORY_MAX_LIMIT:
        count = int(limit)
    else:
        return _error(400, f"limit must be an integer from 1 to {HISTORY_MAX_LIMIT}")
    root = _runs_root()
    if before is not None and not (_ID_RE.match(before) and (root / before).is_dir()):
        return _error(400, "before must be the id of a saved run")
    return _json_reply(_history_page(root, count, before))


@router.get("/quota")
def get_quota():
    for record in _all_records(_runs_root()):
        quota = record.get("quota")
        if isinstance(quota, dict) and quota:
            return {**quota, "observed_at": record.get("created_at")}
    return {}


# --- downloads saved through the backend ------------------------------------------------------------
#
# The app's gateway download saves a file that exists on the server and names it after the file, and
# its save dialog opens in the folder the user last saved to and ends with the app's own Saved toast.
# A link save from the page has neither. So the tab sends the bytes it built here, and each one gets a
# folder of its own under ``saves/``, holding one file under the cleaned name.

def _saves_root() -> Path:
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home()) / "plugin-data" / PLUGIN_ID / "saves"


def _sweep_saves(root: Optional[Path] = None, max_age_s: float = SAVE_MAX_AGE_S) -> None:
    """Delete what is left under ``saves/`` from saves more than ``max_age_s`` seconds old. Never raises."""
    root = root or _saves_root()
    cutoff = time.time() - max_age_s
    try:
        entries = list(os.scandir(root))
    except OSError:
        return
    for entry in entries:
        try:
            if entry.stat(follow_symlinks=False).st_mtime >= cutoff:
                continue
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path, ignore_errors=True)
            else:
                os.unlink(entry.path)
        except OSError:
            logger.debug("image-gen: could not sweep %s", entry.name, exc_info=True)


def _clean_save_name(name: Any) -> tuple[str, str]:
    """``(file name, mime its extension names)``, or BadInput. Path parts are refused, not cleaned."""
    if not isinstance(name, str):
        raise BadInput("name must be text")
    if "/" in name or "\\" in name or name.strip() in ("", ".", ".."):
        raise BadInput("name must be a file name, without folders")
    stem, dot, ext = name.rpartition(".")
    mime = SAVE_EXT_MIMES.get(ext.lower()) if dot else None
    if mime is None:
        raise BadInput("name must end in .png, .jpg, .jpeg or .webp")
    stem = "".join("-" if ch in _SAVE_FORBIDDEN or _unusable(ch) else ch for ch in stem)
    stem = stem.lstrip(".").rstrip(" .")
    if stem.split(".", 1)[0].upper() in _WINDOWS_RESERVED:
        stem = stem.split(".", 1)[0] + "_" + stem[len(stem.split(".", 1)[0]):]
    stem = stem[:SAVE_STEM_CHARS]
    ext = ext.lower()
    while stem and len(f"{stem}.{ext}".encode("utf-8")) > SAVE_NAME_BYTES:
        stem = stem[:-1]
    stem = stem.rstrip(" .")
    if not stem:
        raise BadInput("name is empty once cleaned")
    return f"{stem}.{ext}", mime


def _decode_save(value: Any) -> tuple[bytes, str]:
    """``(bytes, mime)`` of a base64 PNG, JPEG or WebP data URL, or BadInput (the size check raises
    ``_TooLarge``)."""
    if not isinstance(value, str) or "," not in value:
        raise BadInput("data_url must be a base64 data URL")
    header, data = value.split(",", 1)
    header_lc = header.strip().lower()
    if not header_lc.startswith("data:image/") or ";base64" not in header_lc:
        raise BadInput("data_url must be a base64 PNG, JPEG or WebP data URL")
    if len(data) > (MAX_SAVE_BYTES // 3 + 2) * 4 + 64:
        raise _TooLarge()
    try:
        raw = base64.b64decode(data.strip(), validate=True)
    except (binascii.Error, ValueError):
        raise BadInput("data_url is not valid base64") from None
    if len(raw) > MAX_SAVE_BYTES:
        raise _TooLarge()
    mime = _sniff_mime(raw)
    if mime not in ("image/png", "image/jpeg", "image/webp"):
        raise BadInput("The image is not a PNG, JPEG or WebP")
    return raw, mime


class _TooLarge(BadInput):
    pass


def _write_save(name: str, raw: bytes) -> tuple[str, Path]:
    """``(id, path)`` of ``raw`` written as ``saves/<id>/<name>``, after sweeping old leftovers."""
    root = _saves_root()
    root.mkdir(parents=True, exist_ok=True)
    _sweep_saves(root)
    while True:
        save_id = secrets.token_hex(16)
        folder = root / save_id
        try:
            folder.mkdir()
            break
        except FileExistsError:
            continue
    path = folder / name
    try:
        with open(path, "xb") as handle:
            handle.write(raw)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return save_id, path


@router.post("/saves")
def save_file(body: Any = Body(default=None)):
    if not isinstance(body, dict):
        return _error(400, "The body must be a JSON object with name and data_url")
    try:
        name, ext_mime = _clean_save_name(body.get("name"))
        raw, mime = _decode_save(body.get("data_url"))
    except _TooLarge:
        return _error(413, f"The image is larger than {MAX_SAVE_BYTES // (1024 * 1024)} MB")
    except BadInput as exc:
        return _error(400, str(exc))
    if mime != ext_mime:
        kind = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP"}[mime]
        return _error(400, f"The name's extension does not match the image, which is a {kind}")
    try:
        save_id, path = _write_save(name, raw)
    except OSError as exc:
        logger.warning("image-gen: could not write a save: %s", type(exc).__name__, exc_info=True)
        return _error(500, f"Could not write the file: {type(exc).__name__}: {exc}"[:MAX_ERROR_CHARS])
    return {"id": save_id, "path": str(path.resolve()), "name": name, "bytes": len(raw)}


@router.delete("/saves/{save_id}")
def delete_save(save_id: str):
    if not _SAVE_ID_RE.match(save_id):
        return _error(404, "Unknown save")
    folder = _saves_root() / save_id
    if not folder.is_dir():
        return _error(404, "Unknown save")
    shutil.rmtree(folder, ignore_errors=True)
    if folder.exists():
        return _error(500, "Could not delete the file")
    return {"deleted": True}


def _start_sweep() -> Optional[threading.Thread]:
    """Sweep the leftovers of earlier saves in a worker thread once this module loads, so the
    dashboard's start does not wait on the disk. The folder is resolved here, in the loading thread."""
    try:
        root = _saves_root()
    except Exception:
        logger.debug("image-gen: no Hermes home to sweep saves in", exc_info=True)
        return None
    thread = threading.Thread(target=_sweep_saves, args=(root,), name="image-gen-sweep-saves", daemon=True)
    thread.start()
    return thread


_startup_sweep = _start_sweep()
