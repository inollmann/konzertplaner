"""Shared by the modules that ask public web services (`setlists.py`, `songs.py`):
requests, the short-lived cache and MusicBrainz.

Never hold a DB session during a request, and never put a key into an URL.
"""

import json
import re
import threading
import time
import urllib.parse
import urllib.request
from datetime import timedelta
from http.client import HTTPException
from typing import Any

from sqlalchemy import delete

import db
from models import SetlistCache

KEEP = timedelta(days=7)  # cached answers are deleted after this time
KEEP_VIDEOS = timedelta(days=30)  # the same for keys starting with VIDEOS
VIDEOS = "videos/"

_MUSICBRAINZ = "https://musicbrainz.org/ws/2/recording?fmt=json&limit=100&query="
_MUSICBRAINZ_TRIES = 5
_MAX_JSON = 5 * 1024 * 1024
_TIMEOUT = 15


# ── Requests ──────────────────────────────────────────────────────────────────


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(NoRedirect)


class Pace:
    """Keeps a minimum distance between the requests of all threads."""

    def __init__(self, seconds: float) -> None:
        self._seconds = seconds
        self._lock = threading.Lock()
        self._next = 0.0

    def wait(self) -> None:
        with self._lock:
            delay = self._next - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            self._next = time.monotonic() + self._seconds


def fetch(
    url: str, headers: dict[str, str], limit: int = _MAX_JSON, timeout: float = _TIMEOUT
) -> bytes:
    """The body of `url`; raises OSError (with `code` for HTTP errors), ValueError
    or HTTPException on failure."""
    headers = {"Accept": "application/json", "User-Agent": "concert-planner/1.0"} | headers
    with _opener.open(urllib.request.Request(url, headers=headers), timeout=timeout) as r:
        data = r.read(limit + 1)
        if len(data) > limit:
            raise OSError("response too large")
        return data


def dicts(value) -> list[dict]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def text(data: dict, *path: str) -> str:
    """A string in nested objects, "" if any part is missing."""
    value: object = data
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value.strip() if isinstance(value, str) else ""


# ── Cache ─────────────────────────────────────────────────────────────────────


def read_cache(key: str) -> tuple[Any, timedelta]:
    """The cached value, None if there is none, and its age."""
    with db.session() as s:
        row = s.get(SetlistCache, key)
        return (row.value, db.utcnow() - db.as_utc(row.fetched_at)) if row else (None, KEEP)


def write_cache(key: str, value: Any) -> None:
    now = db.utcnow()
    with db.write_session() as s:
        is_video = SetlistCache.key.startswith(VIDEOS)
        s.execute(delete(SetlistCache).where(~is_video, SetlistCache.fetched_at < now - KEEP))
        s.execute(delete(SetlistCache).where(SetlistCache.fetched_at < now - KEEP_VIDEOS))
        s.merge(SetlistCache(key=key, value=value, fetched_at=now))


# ── MusicBrainz ───────────────────────────────────────────────────────────────

_musicbrainz_pace = Pace(1.1)


def quoted(phrase: str) -> str:
    """A phrase for the search of MusicBrainz."""
    return '"' + re.sub(r'["\\]', " ", phrase) + '"'


def ask_musicbrainz(query: str) -> list[dict] | None:
    """The recordings found, None if there is no answer. MusicBrainz often
    replies 503 when it is busy."""
    url = _MUSICBRAINZ + urllib.parse.quote(query, safe="")
    for _ in range(_MUSICBRAINZ_TRIES):
        _musicbrainz_pace.wait()
        try:
            data = json.loads(fetch(url, {}))
        except (OSError, ValueError, HTTPException) as e:
            if getattr(e, "code", None) == 503:
                continue
            return None
        return dicts(data.get("recordings") if isinstance(data, dict) else None)
    return None
