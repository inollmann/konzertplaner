"""The public Eventim API, asked by the server because browsers may not (CORS).

Used by the routes `/api/eventim/*`, `tour_watch.py` and `concert_watch.py`. The
functions return the answer for the client and its HTTP status.
"""

import json
import threading
from collections.abc import Callable
from datetime import date
from typing import NamedTuple

# Uses the requests library for proper session handling, cookie support,
# and automatic decompression which urllib lacks.
try:
    import requests as _requests  # type: ignore[import]

    _REQUESTS_AVAILABLE = True
except ImportError:
    _REQUESTS_AVAILABLE = False

EVENTIM_BASE = "https://public-api.eventim.com"
_PRODUCTS = "/websearch/search/api/exploration/v1/products"
_MAX_PAGES = 3

# Full browser-like headers — Eventim checks Sec-Fetch-* and sec-ch-ua
EVENTIM_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
    # Accept-Encoding intentionally omitted — requests handles gzip/br automatically
    "Referer": "https://www.eventim.de/",
    "Origin": "https://www.eventim.de",
    "Connection": "keep-alive",
    # Sec-Fetch headers that Chrome sends automatically
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
    # Client hints
    "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
}


# ── Requests ──────────────────────────────────────────────────────────────────

# Persistent session so cookies (e. g. consent) are preserved across requests
_session: "_requests.Session | None" = None  # type: ignore[valid-type]
_session_lock = threading.Lock()


def _get_session() -> "_requests.Session | None":  # type: ignore[valid-type]
    global _session
    with _session_lock:  # the others wait until the cookies are there
        if _REQUESTS_AVAILABLE and _session is None:
            session = _requests.Session()
            session.headers.update(EVENTIM_HEADERS)
            # Prime the session: visit the main page once to pick up any cookies
            try:
                session.get("https://www.eventim.de/", timeout=8)
            except Exception:
                pass
            _session = session
        return _session


def _eventim_get(path: str, params: dict) -> tuple[dict | list, int]:
    """Fetch from Eventim public API, return (data, status_code)."""
    url = f"{EVENTIM_BASE}{path}"
    if _REQUESTS_AVAILABLE:
        sess = _get_session()
        try:
            r = sess.get(url, params=params, timeout=12)  # type: ignore[union-attr]
            # r.json() uses requests' built-in decompression — never touch raw bytes
            if r.status_code != 200:
                try:
                    body = r.json()
                except Exception:
                    body = {"error": f"HTTP {r.status_code}", "detail": r.text[:300]}
                return body, r.status_code
            return r.json(), 200
        except Exception as e:
            return {"error": str(e)}, 502
    else:
        # Fallback: urllib
        import urllib.parse
        import urllib.request

        qs = urllib.parse.urlencode(params, doseq=True)
        req = urllib.request.Request(f"{url}?{qs}", headers=EVENTIM_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                return json.loads(r.read()), r.status
        except Exception as e:
            return {"error": str(e)}, 502


def _find_products(term: str, page: str, **extra: str) -> tuple[dict | list, int]:
    return _eventim_get(
        _PRODUCTS,
        {
            "webId": "web__eventim-de",
            "language": "de",
            "page": page,
            "top": "50",
            "search_term": term,
            "categories": "Konzerte",
            **extra,
        },
    )


# ── Artists ───────────────────────────────────────────────────────────────────


def search_artists(q: str) -> tuple[dict | list, int]:
    """Unique attraction names matching `q`, best match first."""
    # NOTE: no in_stock filter — sold-out events still show artist info
    data, status = _find_products(q, "1")
    if "error" in data:
        return data, status

    # Collect unique artist names from two sources:
    # 1. attractions[] field (large/verified artists)
    # 2. product name itself (small artists often appear here without attractions)
    seen: dict[str, dict] = {}
    q_lower = q.lower()

    def _add(name: str, group_id: str):
        key = name.lower()
        if not name:
            return
        if key not in seen:
            seen[key] = {"name": name, "group_id": group_id, "event_count": 0}
        seen[key]["event_count"] += 1

    for p in data.get("products", []):  # type: ignore[union-attr]
        gid = p.get("productGroupId", "")
        atts = p.get("attractions", [])
        if atts:
            for att in atts:
                _add(att.get("name", ""), gid)
        else:
            # No attractions — use product name if it looks like an artist search hit
            pname = p.get("name", "")
            if pname and q_lower in pname.lower():
                _add(pname, gid)

    # Sort: exact match first, then starts-with, then by event count
    def _rank(item):
        n = item["name"].lower()
        if n == q_lower:
            return (0, -item["event_count"])
        if n.startswith(q_lower):
            return (1, -item["event_count"])
        if q_lower in n:
            return (2, -item["event_count"])
        return (3, -item["event_count"])

    artists_list = sorted(seen.values(), key=_rank)
    return {"artists": artists_list[:15], "total": len(seen)}, 200


class EventimError(Exception):
    """Eventim refused or could not be reached; `data` is its answer."""

    def __init__(self, data: dict | list, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.data = data
        self.status = status


def _date_entry(p: dict) -> dict:
    live = p.get("typeAttributes", {}).get("liveEntertainment", {})
    loc = live.get("location", {})
    start = live.get("startDate", "")
    return {
        "productId": p.get("productId"),
        "name": p.get("name", ""),
        "date": start[:10] if start else "",
        "time": start[11:16] if len(start) > 10 else "",
        "city": loc.get("city", ""),
        "venue": loc.get("name", ""),
        "link": p.get("link", ""),
    }


class ArtistConcerts(NamedTuple):
    concerts: list[dict]  # upcoming ones, by date
    exact: bool  # False: only artists whose name contains the one asked for
    valid: bool  # False: an answer in an unexpected form, may be incomplete
    page: int
    total_pages: int


def find_artist_concerts(
    name: str, start_page: int = 1, wait: Callable[[], None] | None = None
) -> ArtistConcerts:
    """Upcoming concerts of an artist. `wait` is called before every request.
    Raises EventimError."""
    today = date.today().isoformat()
    name_lower = name.casefold()
    exact: list[dict] = []
    partial: list[dict] = []
    valid = True
    data: dict | list = {}
    for pg in range(start_page, start_page + _MAX_PAGES):
        if wait:
            wait()
        # no in_stock filter — artist may have future sold-out events
        # NO date_from: the parameter turns off the sorting by relevance, so that
        # real hits drop off page 1 → filtered below in Python.
        data, status = _find_products(name, str(pg))
        if "error" in data:
            raise EventimError(data, status)
        valid = valid and status == 200 and isinstance(data.get("products"), list)  # type: ignore[union-attr]

        # Sorted by relevance: real hits come first → stop at the first page without any
        found = False
        for p in data.get("products", []):  # type: ignore[union-attr]
            atts = [a["name"] for a in p.get("attractions", [])]
            is_exact = any(a.casefold() == name_lower for a in atts)
            if not is_exact and not any(name_lower in a.casefold() for a in atts):
                continue
            found = True
            concert = {**_date_entry(p), "inStock": p.get("inStock", False), "attractions": atts}
            if concert["date"] >= today:
                (exact if is_exact else partial).append(concert)
        total_pages = data.get("totalPages", 1)  # type: ignore[union-attr]
        if not found or pg >= total_pages:
            break
    # Exact hits replace those by substring, which are only the fallback
    concerts = exact or partial
    concerts.sort(key=lambda c: (c["date"], c["time"]))
    return ArtistConcerts(
        concerts,
        bool(exact),
        valid,
        data.get("page", 1),  # type: ignore[union-attr]
        data.get("totalPages", 1),  # type: ignore[union-attr]
    )


def find_dates(term: str, ids: set[str], wait: Callable[[], None] | None = None) -> list[dict]:
    """The dates with the given productIds, as far as a search for `term` finds them.

    A missing one means nothing: the search is sorted by relevance and its pages
    overlap. `cancelled` is only what Eventim says itself (`status`). VIP packages are
    products of their own; if only the package was cancelled, the date is not.
    Raises EventimError."""
    products: dict[str, dict] = {}
    for pg in range(1, _MAX_PAGES + 1):
        if wait:
            wait()
        data, status = _find_products(term, str(pg))
        if "error" in data:
            raise EventimError(data, status)
        if status != 200 or not isinstance(data.get("products"), list):  # type: ignore[union-attr]
            raise EventimError(data, status)
        products |= {str(p.get("productId")): p for p in data["products"]}  # type: ignore[call-overload]
        found = ids & products.keys()
        complete = found == ids and not any(_is_cancelled(products[i]) for i in found)
        if complete or pg >= data.get("totalPages", 1):  # type: ignore[union-attr]
            break
    still_on = {_show_key(p) for p in products.values() if not _is_cancelled(p)}
    return [
        {**_date_entry(p), "cancelled": _is_cancelled(p) and _show_key(p) not in still_on}
        for i, p in products.items()
        if i in ids
    ]


def _is_cancelled(p: dict) -> bool:
    return p.get("status") == "Cancelled"


def _show_key(p: dict) -> tuple:
    """The same for all products of one show, e.g. tickets and VIP packages."""
    d = _date_entry(p)
    group = p.get("productGroupId") or p.get("productId")
    return (group, d["date"], d["time"], d["city"], d["venue"])


def artist_events(name: str, page: str) -> tuple[dict | list, int]:
    try:
        start_page = int(page)
    except ValueError:
        start_page = 1
    try:
        found = find_artist_concerts(name, start_page)
    except EventimError as e:
        return e.data, e.status
    return {
        "artist": name,
        "concerts": found.concerts,
        "total": len(found.concerts),
        "page": found.page,
        "totalPages": found.total_pages,
    }, 200


# ── Tours & prices ────────────────────────────────────────────────────────────


def search_tours(q: str, page: str) -> tuple[dict | list, int]:
    """Concerts matching `q`, grouped into tours."""
    data, status = _find_products(q, page, in_stock="true")
    if "error" in data:
        return data, status

    # Group products by attraction (artist) → tour- like structure
    # Each unique attraction+productGroupId combination = one "tour entry"
    tours: dict[str, dict] = {}
    for p in data.get("products", []):  # type: ignore[union-attr]
        attractions = p.get("attractions", [])
        artist_name = attractions[0]["name"] if attractions else p.get("name", "")
        group_id = p.get("productGroupId") or p.get("productId", "")
        key = f"{artist_name}|{group_id}"

        live = p.get("typeAttributes", {}).get("liveEntertainment", {})
        location = live.get("location", {})
        start_raw = live.get("startDate", "")
        end_raw = live.get("endDate", "") or ""
        end_date = end_raw[:10] if end_raw[:10] != start_raw[:10] else ""
        cats = p.get("categories", []) or []
        is_fest = any((c or {}).get("name") == "Festivals" for c in cats)

        concert_entry = {
            "productId": p.get("productId"),
            "name": p.get("name", ""),
            "date": start_raw[:10] if start_raw else "",
            "time": start_raw[11:16] if len(start_raw) > 10 else "",
            "city": location.get("city", ""),
            "venue": location.get("name", ""),
            "end_date": end_date,
            "attractions": [a.get("name", "") for a in attractions if a.get("name")],
            "link": p.get("link", ""),
            "inStock": p.get("inStock", False),
            "status": p.get("status", ""),
        }

        if key not in tours:
            tours[key] = {
                "artist": artist_name,
                "tour_name": p.get("name", ""),
                "group_id": group_id,
                "is_festival": False,
                "concerts": [],
            }
        if is_fest:
            tours[key]["is_festival"] = True
        tours[key]["concerts"].append(concert_entry)
        # Use shortest product name as tour name (usually the tour title)
        if len(p.get("name", "")) < len(tours[key]["tour_name"]):
            tours[key]["tour_name"] = p.get("name", "")

    tour_list = list(tours.values())
    for t in tour_list:
        t["concerts"].sort(key=lambda c: (c["date"], c["time"]))
    tour_list.sort(key=lambda t: (t["concerts"][0]["date"], t["concerts"][0]["time"]))
    return {
        "tours": tour_list,
        "totalResults": data.get("totalResults", 0),  # type: ignore[union-attr]
        "page": data.get("page", 1),  # type: ignore[union-attr]
        "totalPages": data.get("totalPages", 1),  # type: ignore[union-attr]
    }, 200


def min_prices(product_id: str, city: str, day: str) -> tuple[dict | list, int]:
    return _eventim_get(
        "/travel/flexhub/prod/api/v2/min-prices/",
        {
            "city": city,
            "firstEventDate": day,
            "lastEventDate": day,
            "language": "de",
            "ids": product_id,
        },
    )
