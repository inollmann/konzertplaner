"""Coordinates of venues and cities, shared by all accounts (map, favourites).

Only the server asks Nominatim, whose terms allow one request per second for the
whole installation and want the answers to be stored. A failed request is not
remembered, "not found" is for `SEARCH_AGAIN`.
"""

import json
import logging
import threading
import time
import urllib.parse
import uuid
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta
from http.client import HTTPException

from sqlalchemy import delete
from sqlmodel import Session, select

import catalogue
import db
import services
from models import CityLocation, VenueRow
from validation import ApiError, clean_text

_log = logging.getLogger(__name__)

SEARCH_AGAIN = timedelta(days=30)
MAX_CITIES = 500
_MAX_CITY = 100

_NOMINATIM = "https://nominatim.openstreetmap.org/search?format=json&limit=1&q="
_TIMEOUT = 10
_PAUSE = 60  # seconds without requests after a failure

_pace = services.Pace(1.1)
# One request asks, one waits. All others are refused at once, so that searches
# never occupy the few threads of the server.
_slots = threading.BoundedSemaphore(2)
_paused_until = 0.0


# ── Nominatim ─────────────────────────────────────────────────────────────────


def position(lat, lon) -> tuple[float, float] | None:
    """A valid pair of coordinates, None for anything else."""
    for value, limit in ((lat, 90), (lon, 180)):
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        if not -limit <= value <= limit:  # also false for NaN
            return None
    return float(lat), float(lon)


@contextmanager
def _turn() -> Iterator[None]:
    """Wait for the turn to send one request."""
    if not _slots.acquire(blocking=False):
        raise ApiError(429, "Die Ortssuche ist gerade ausgelastet.")
    try:
        _pace.wait()
        if time.monotonic() < _paused_until:
            raise ApiError(503, "Die Ortssuche ist gerade nicht erreichbar.")
        yield
    finally:
        _slots.release()


def _ask(query: str) -> tuple[float, float] | None:
    """The best match, None if there is none. Any failure raises ApiError."""
    global _paused_until
    url = _NOMINATIM + urllib.parse.quote(query, safe="")
    try:
        found = json.loads(services.fetch(url, {}, timeout=_TIMEOUT))
        if not isinstance(found, list):
            raise ValueError("not a list")
        if not found:
            return None
        coords = position(float(found[0]["lat"]), float(found[0]["lon"]))
        if not coords:
            raise ValueError("invalid coordinates")
        return coords
    except (OSError, ValueError, LookupError, TypeError, HTTPException) as e:
        code = getattr(e, "code", None)
        if code == 400:  # Nominatim cannot make sense of this text
            return None
        _log.warning("Nominatim failed: %s", f"HTTP {code}" if code else type(e).__name__)
        _paused_until = time.monotonic() + _PAUSE
        raise ApiError(502, "Die Ortssuche ist gerade nicht erreichbar.") from None


def _is_open(lat: float | None, searched_at: datetime | None) -> bool:
    """Whether a search makes sense: nothing known and none has failed lately."""
    recent = searched_at and db.utcnow() - db.as_utc(searched_at) < SEARCH_AGAIN
    return lat is None and not recent


# ── Venues ────────────────────────────────────────────────────────────────────


def _search_venue(row: VenueRow) -> bool:
    return row.geo_source != "removed" and _is_open(row.lat, row.geo_searched_at)


def _venue_json(row: VenueRow) -> dict:
    """`search` tells whether `locate_venue` should be called."""
    return {"id": str(row.id), "lat": row.lat, "lon": row.lon, "search": _search_venue(row)}


def _get_venue(s: Session, venue_id: str) -> VenueRow:
    uid = db.str_to_uuid(venue_id)
    row = s.get(VenueRow, uid) if uid else None
    if not row:
        raise ApiError(404, "Venue nicht gefunden")
    return row


def venue_locations(places: Iterable[tuple[str, str]]) -> list[dict]:
    """What is known about (venue, city) pairs as they are written in events.
    `id` is None if the catalogue has no such venue (e.g. it was deleted)."""
    with db.session() as s:
        names = catalogue.load_names(s)
        rows: dict[uuid.UUID, VenueRow] = {row.id: row for row in s.exec(select(VenueRow))}
        result = []
        for venue, city in sorted(places):
            entry = names.find_venue(venue, city)
            known = (
                _venue_json(rows[entry.id])
                if entry
                else {"id": None, "lat": None, "lon": None, "search": True}
            )
            result.append({"venue": venue, "city": city, **known})
        return result


def locate_venue(venue_id: str) -> dict:
    """Search the coordinates of a venue, unless they are known by now."""
    with _turn():
        with db.session() as s:
            row = _get_venue(s, venue_id)
            if not _search_venue(row):
                return _venue_json(row)
            name, city = row.name, row.city
        found = _ask(", ".join(filter(None, (name, city))))
    with db.write_session() as s:
        row = _get_venue(s, venue_id)
        # Placed by hand or renamed in the meantime? Then the answer is outdated.
        if (row.name, row.city) == (name, city) and _search_venue(row):
            row.geo_searched_at = db.utcnow()
            if found:
                (row.lat, row.lon), row.geo_source = found, "search"
        return _venue_json(row)


def place_venue(venue_id: str, data: dict) -> dict:
    """Coordinates set by hand. They replace all others."""
    coords = position(data.get("lat"), data.get("lon"))
    if not coords:
        raise ApiError(400, "Ungültige Position")
    with db.write_session() as s:
        row = _get_venue(s, venue_id)
        (row.lat, row.lon), row.geo_source = coords, "manual"
        return _venue_json(row)


def remove_location(venue_id: str) -> dict:
    """The coordinates are wrong. A search would find the same ones again, so the
    venue stays unknown until somebody places it by hand or renames it."""
    with db.write_session() as s:
        row = _get_venue(s, venue_id)
        row.lat = row.lon = None
        row.geo_source = "removed"
        return _venue_json(row)


# ── Cities ────────────────────────────────────────────────────────────────────


def _city_json(row: CityLocation) -> dict | None:
    return None if row.lat is None else {"lat": row.lat, "lon": row.lon}


def _clean_city(value) -> str:
    return " ".join(clean_text(value, _MAX_CITY).split())


def known_cities(cities) -> dict[str, dict | None]:
    """The coordinates of the given cities that are known, None for those that
    were not found. A missing one can be searched with `locate_city`."""
    if not isinstance(cities, list) or len(cities) > MAX_CITIES:
        raise ApiError(400, "Ungültige Anfrage")
    keys = {city: catalogue.name_key(_clean_city(city)) for city in cities if isinstance(city, str)}
    with db.session() as s:
        rows = {
            row.key: _city_json(row)
            for row in s.exec(select(CityLocation).where(CityLocation.key.in_(set(keys.values()))))
            if not _is_open(row.lat, row.searched_at)
        }
    return {city: rows[key] for city, key in keys.items() if key in rows}


def locate_city(value) -> dict | None:
    """The coordinates of a city, None if it is not found."""
    city = _clean_city(value)
    key = catalogue.name_key(city)
    if not key:
        raise ApiError(400, "Die Stadt fehlt")
    with _turn():
        known = known_cities([city])
        if city in known:
            return known[city]
        found = _ask(city)
    now = db.utcnow()
    with db.write_session() as s:
        s.execute(
            delete(CityLocation).where(
                CityLocation.lat.is_(None), CityLocation.searched_at < now - SEARCH_AGAIN
            )
        )
        lat, lon = found or (None, None)
        return _city_json(s.merge(CityLocation(key=key, lat=lat, lon=lon, searched_at=now)))
