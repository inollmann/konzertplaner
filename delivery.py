"""How answers reach the browser: security headers, caching and compression.

`init_delivery()` registers one `after_request` hook for all of it.
"""

import gzip
import hashlib
import threading
from collections import OrderedDict
from functools import lru_cache
from pathlib import Path

from flask import Flask, Response, current_app, request

from auth import auth_enabled

# ── Security headers ──────────────────────────────────────────────────────────

# 'unsafe-inline' is needed for the inline handlers and styles of the frontend.
# Scripts come from this server only, and nothing may be sent to other hosts.
CONTENT_SECURITY_POLICY = "; ".join(
    (
        "default-src 'self'",
        # wasm-unsafe-eval: the text recognition is WebAssembly. Allows no JavaScript eval.
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self'",
        # blob: previews of chosen files; the tiles belong to the map.
        "img-src 'self' data: blob: https://*.tile.openstreetmap.org",
        "connect-src 'self'",
        # Google Maps is only loaded on a click, and maps.google.com redirects to
        # www.google.com; 'self' is the design tool.
        "frame-src 'self' https://www.youtube-nocookie.com https://maps.google.com"
        " https://www.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
    )
)

# With a login, other pages may embed the app, e.g. a dashboard of Home Assistant.
# The session cookie is SameSite=Lax: in a frame on another site only the login
# page appears; a logged-in frame needs the same site (same host with any port, or
# a subdomain of the same domain). Without a login nothing protects the frame. The
# links of /join are never embedded.
_NOT_EMBEDDED = "; frame-ancestors 'self'"

_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    # The tiles of OpenStreetMap and the YouTube player need the origin.
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
}

# ── Compression ───────────────────────────────────────────────────────────────

_COMPRESSIBLE = {
    "application/javascript",
    "application/json",
    "image/svg+xml",
    "text/css",
    "text/html",
    "text/javascript",
    "text/plain",
}
_MIN_SIZE = 1024
_LEVEL_FILES = 9  # compressed once
_LEVEL_ANSWERS = 5  # compressed for every request


class _FileCache:
    """Compressed files, the least recently used ones are dropped."""

    def __init__(self, max_bytes: int) -> None:
        self._lock = threading.Lock()
        self._items: OrderedDict[tuple[str, str], bytes] = OrderedDict()
        self._max, self._size = max_bytes, 0

    def get(self, key: tuple[str, str]) -> bytes | None:
        with self._lock:
            if key in self._items:
                self._items.move_to_end(key)
            return self._items.get(key)

    def put(self, key: tuple[str, str], data: bytes) -> None:
        with self._lock:
            self._size += len(data) - len(self._items.pop(key, b""))
            self._items[key] = data
            while self._size > self._max:
                self._size -= len(self._items.popitem(last=False)[1])


_files = _FileCache(4 * 1024 * 1024)


def _has_secrets(response: Response) -> bool:
    """BREACH: the length of a compressed answer reveals something about secrets
    in it if it also repeats input. Login pages and links are therefore sent as
    they are: they are marked `no-store` or belong to the account routes."""
    return response.cache_control.no_store or request.blueprint in ("account", "admin")


def _compress(response: Response) -> None:
    if response.mimetype not in _COMPRESSIBLE or _has_secrets(response):
        return
    response.vary.add("Accept-Encoding")
    etag, weak = response.get_etag()
    if etag and not weak:
        # One ETag for both forms, which are not identical byte by byte. It still
        # matches `If-None-Match`, which compares weakly.
        response.set_etag(etag, weak=True)
    if (
        response.status_code != 200
        or request.method == "HEAD"
        or "Content-Encoding" in response.headers
        or not request.accept_encodings["gzip"]
        or (response.content_length or _MIN_SIZE) < _MIN_SIZE
    ):
        return

    # Not `is_streamed`: waitress wraps files in something that looks like a list.
    if response.direct_passthrough:
        if not etag:
            return
        # A file: its ETag contains the modification time and size.
        key = (request.path, etag)
        data = _files.get(key)
        response.direct_passthrough = False
        if data is None:
            data = gzip.compress(response.get_data(), _LEVEL_FILES, mtime=0)
            _files.put(key, data)
        elif hasattr(response.response, "close"):
            response.call_on_close(response.response.close)
    elif response.is_streamed:
        return
    else:
        plain = response.get_data()
        if len(plain) < _MIN_SIZE:
            return
        data = gzip.compress(plain, _LEVEL_ANSWERS, mtime=0)
    response.set_data(data)
    response.headers["Content-Encoding"] = "gzip"
    response.headers.pop("Accept-Ranges", None)


# ── Caching ───────────────────────────────────────────────────────────────────


def _cache_vendor(response: Response) -> None:
    """Libraries never change: their version is part of the path. All other files
    keep Flask's `no-cache` and are checked by their ETag."""
    if (
        request.endpoint == "static"
        and (request.view_args or {}).get("filename", "").startswith("vendor/")
        and response.status_code in (200, 304)
    ):
        response.headers["Cache-Control"] = "private, max-age=31536000, immutable"


@lru_cache(maxsize=2)
def _digest(files: tuple[tuple[Path, int, int], ...]) -> str:
    digest = hashlib.sha256()
    for path, _, _ in files:
        digest.update(path.name.encode() + b"\0" + path.read_bytes())
    return digest.hexdigest()[:16]


def frontend_version(static: Path) -> str:
    """Changes with any file of the frontend. Unchanged files are not read again."""
    paths = sorted([static / "index.html", *static.glob("*.css"), *static.glob("js/*.js")])
    stats = [(path, path.stat()) for path in paths]
    return _digest(tuple((path, st.st_mtime_ns, st.st_size) for path, st in stats))


# ── Setup ─────────────────────────────────────────────────────────────────────


def _security_policy() -> str:
    if auth_enabled(current_app) and request.endpoint != "join":
        return CONTENT_SECURITY_POLICY
    return CONTENT_SECURITY_POLICY + _NOT_EMBEDDED


def _finish(response: Response) -> Response:
    response.headers.setdefault("Content-Security-Policy", _security_policy())
    for name, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)  # /join is stricter on its own
    _cache_vendor(response)
    _compress(response)
    return response


def init_delivery(app: Flask) -> None:
    app.after_request(_finish)
