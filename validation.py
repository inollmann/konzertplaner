"""Validation of client input.

Events can be shared between accounts, so everything a client sends is treated
as hostile: unknown types are dropped or rejected here before anything reaches
the database. All event writes go through `event_from_payload`.
"""

import math
import re
import uuid
from datetime import date
from urllib.parse import urlsplit

from concert import Event, Festival, Tour

ALLOWED_TAGS = ("tickets", "watchlist")
MAX_ITEMS = 500  # concerts per tour, names per list, acts per schedule

_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_TIME_RE = re.compile(r"([01]?[0-9]|2[0-3]):[0-5][0-9]")
_PRICE_RE = re.compile(r"[0-9]{1,9}([.,][0-9]{1,2})?")
_USERNAME_RE = re.compile(r"[a-z0-9._-]{2,32}")
_EVENTIM_ID_RE = re.compile(r"[0-9]{1,20}")
MAX_EVENTIM_IDS = 50  # Eventim-Produkte pro Festival
# Ticketlink eines Eventim-Termins: …/event/<name>-<productId>/ (eventim.de/.at/.ch).
_EVENTIM_HOST_RE = re.compile(r"(www\.)?eventim\.(de|at|ch)")
_EVENTIM_PATH_RE = re.compile(r"(/[a-z]{2})?/event/[^/]*-([0-9]{6,20})/?")
# Control characters and lone surrogates (which no database can store).
_BAD_CHARS_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")


class ApiError(Exception):
    """An error with a German message that is safe to show to the client."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# ── Scalars ───────────────────────────────────────────────────────────────────


def clean_text(value, limit: int = 300) -> str:
    """Return `value` without control characters; "" for anything but strings."""
    if not isinstance(value, str):
        return ""
    return _BAD_CHARS_RE.sub("", value)[:limit].strip()


def clean_note(value) -> str:
    return clean_text(value, 10_000)


def clean_flag(value) -> bool:
    """A yes/no setting: only true or false are accepted."""
    if not isinstance(value, bool):
        raise ApiError(400, "Ungültige Anfrage")
    return value


def clean_names(value) -> list[str]:
    """Normalise a list of names. A single string counts as a one-item list."""
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    return [name for name in map(clean_text, value[:MAX_ITEMS]) if name]


def clean_tags(value) -> list[str]:
    return [t for t in ALLOWED_TAGS if t in value] if isinstance(value, list) else []


def clean_date(value) -> str:
    """Return an ISO date or "" when empty; anything else is rejected."""
    if value is None or value == "":
        return ""
    if isinstance(value, str) and _DATE_RE.fullmatch(value):
        try:
            return date.fromisoformat(value).isoformat()
        except ValueError:
            pass
    raise ApiError(400, "Ungültiges Datum")


def clean_price(value):
    """Return a finite number, or the number contained in a string, else None."""
    if isinstance(value, str):
        match = _PRICE_RE.search(value)
        return match.group() if match else None
    if isinstance(value, bool) or not isinstance(value, int | float):
        return None
    return value if math.isfinite(value) else None


def clean_link(value) -> str | None:
    """Return an http(s) URL, else None (e.g. for `javascript:` links)."""
    link = clean_text(value, 2000)
    if not link.lower().startswith(("http://", "https://")) or re.search(r"[\s\"'<>\\]", link):
        return None
    try:
        return link if urlsplit(link).hostname else None
    except ValueError:
        return None


def clean_eventim_id(value) -> str | None:
    """Eine Eventim-productId (nur Ziffern) oder None; alles andere wird abgelehnt."""
    if value is None or value == "":
        return None
    if isinstance(value, int) and not isinstance(value, bool):
        value = str(value)
    if isinstance(value, str) and _EVENTIM_ID_RE.fullmatch(value):
        return value
    raise ApiError(400, "Ungültige Anfrage")


def clean_eventim_ids(value) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_EVENTIM_IDS:
        raise ApiError(400, "Ungültige Anfrage")
    return list(dict.fromkeys(i for i in map(clean_eventim_id, value) if i))


def eventim_id_from_link(link) -> str | None:
    """Die productId am Ende eines Eventim-Ticketlinks, sonst None. Für Events,
    die angelegt wurden, bevor die ID gespeichert wurde."""
    if not isinstance(link, str):
        return None
    try:
        parts = urlsplit(link.strip())
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not _EVENTIM_HOST_RE.fullmatch(
        parts.hostname or ""
    ):
        return None
    match = _EVENTIM_PATH_RE.fullmatch(parts.path.lower())
    return match.group(2) if match else None


def clean_image_id(value) -> str | None:
    try:
        return str(uuid.UUID(value)) if isinstance(value, str) else None
    except ValueError:
        return None


def image_mime(data: bytes) -> str | None:
    """MIME type of a PNG, JPEG or WebP image, judged by its first bytes."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def upload_mime(data: bytes) -> str | None:
    """Like `image_mime()`, plus what only posters, logos and photos may be. AVIF
    is accepted for backups: older versions stored some, declared as PNG."""
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[4:12] in (b"ftypavif", b"ftypavis"):
        return "image/avif"
    return image_mime(data)


# ── Festival schedule ─────────────────────────────────────────────────────────


def _clean_clock(value, band: str) -> str:
    """A time as HH:MM, "" when empty; anything else is rejected."""
    if value is None or value == "":
        return ""
    if isinstance(value, str) and _TIME_RE.fullmatch(value.strip()):
        return value.strip().zfill(5)
    raise ApiError(400, f"Spielplan: Ungültige Uhrzeit bei „{band}“")


def clean_schedule(value) -> list[dict]:
    """The acts of a festival, sorted by day. Within a day the client's order stays:
    it decides the order of the stages."""
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(act, dict) for act in value):
        raise ApiError(400, "Ungültiger Spielplan")
    if len(value) > MAX_ITEMS:
        raise ApiError(400, f"Der Spielplan darf höchstens {MAX_ITEMS} Auftritte haben.")
    acts, seen = [], set()
    for act in value:
        band = clean_text(act.get("band"))
        if not band:
            raise ApiError(400, "Spielplan: Bei einem Auftritt fehlt die Band")
        try:
            day = clean_date(act.get("day"))
        except ApiError:
            raise ApiError(400, f"Spielplan: Ungültiger Tag bei „{band}“") from None
        if not day:
            raise ApiError(400, f"Spielplan: Bei „{band}“ fehlt der Tag")
        start = _clean_clock(act.get("start"), band)
        if not start:
            raise ApiError(400, f"Spielplan: Bei „{band}“ fehlt der Beginn")
        act_id = act.get("id")
        if not isinstance(act_id, str) or not _ID_RE.fullmatch(act_id) or act_id in seen:
            act_id = str(uuid.uuid4())
        seen.add(act_id)
        acts.append(
            {
                "id": act_id,
                "day": day,
                "stage": clean_text(act.get("stage")),
                "band": band,
                "start": start,
                "end": _clean_clock(act.get("end"), band),
            }
        )
    return sorted(acts, key=lambda act: act["day"])


def clean_picks(value) -> list[str]:
    """Ids of acts in a schedule. Unknown ones are ignored when reading."""
    if not isinstance(value, list) or len(value) > MAX_ITEMS:
        raise ApiError(400, "Ungültige Anfrage")
    if not all(isinstance(i, str) and _ID_RE.fullmatch(i) for i in value):
        raise ApiError(400, "Ungültige Anfrage")
    return list(dict.fromkeys(value))


# ── Accounts ──────────────────────────────────────────────────────────────────


def check_username(value) -> str:
    username = value.strip().lower() if isinstance(value, str) else ""
    if not _USERNAME_RE.fullmatch(username):
        raise ApiError(
            400,
            "Der Benutzername muss 2 bis 32 Zeichen haben (a–z, 0–9, Punkt, Binde- und "
            "Unterstrich).",
        )
    return username


def check_person_name(value, label: str) -> str:
    """Check a first or last name; `label` names the field in the error."""
    name = " ".join(clean_text(value).split())
    if not 1 <= len(name) <= 40:
        raise ApiError(400, f"Der {label} muss 1 bis 40 Zeichen haben.")
    return name


def check_new_password(value) -> str:
    if not isinstance(value, str) or not 10 <= len(value) <= 200:
        raise ApiError(400, "Das Passwort muss 10 bis 200 Zeichen haben.")
    return value


# ── Events ────────────────────────────────────────────────────────────────────


def event_from_payload(data: dict, current: Event | None = None) -> Event:
    """Build a new event, or apply a (partial) update to `current`.

    Fields missing in `data` keep their value, including the tags. A changed
    `event_type` yields a new object with the same id.
    """
    event_type = data.get("event_type")
    if event_type not in ("tour", "festival"):
        event_type = current.event_type if current else "tour"

    ev = current
    if ev is None or ev.event_type != event_type:
        ev = Festival(name="") if event_type == "festival" else Tour()
        if current:
            ev.id, ev.poster, ev.comment = current.id, current.poster, current.comment
            # Die Eventim-IDs gehen beim Umwandeln nicht verloren.
            if isinstance(ev, Festival) and isinstance(current, Tour):
                ev.eventim_ids = list(
                    dict.fromkeys(c.eventim_id for c in current.concerts if c.eventim_id)
                )
            # Fallback when the client does not send a new name.
            if isinstance(ev, Tour):
                ev.artist = [current.name]
            ev.name = current.name

    if "comment" in data:
        ev.comment = clean_note(data["comment"])
    if "poster" in data:
        ev.poster = clean_image_id(data["poster"])
    if isinstance(ev, Festival):
        _apply_festival(ev, data)
    elif isinstance(ev, Tour):
        _apply_tour(ev, data)
        if isinstance(current, Festival) and current.eventim_ids and len(ev.concerts) == 1:
            ev.concerts[0].eventim_id = ev.concerts[0].eventim_id or current.eventim_ids[0]
    return ev


def _apply_festival(ev: Festival, data: dict) -> None:
    if "name" in data or not ev.name:
        ev.name = clean_text(data.get("name"))
        if not ev.name:
            raise ApiError(400, "Der Name fehlt")
    for key, clean in (
        ("city", clean_text),
        ("venue", clean_text),
        ("date", clean_date),
        ("end_date", lambda v: clean_date(v) or None),
        ("time", lambda v: clean_text(v, 40) or None),
        ("price", clean_price),
        ("ticket_link", clean_link),
        ("bands_to_watch", clean_names),
        ("tags", clean_tags),
        ("logo", clean_image_id),
        ("eventim_ids", clean_eventim_ids),
        ("schedule", clean_schedule),
    ):
        if key in data:
            setattr(ev, key, clean(data[key]))


def _apply_tour(ev: Tour, data: dict) -> None:
    if data.get("artist") is not None:
        ev.artist = clean_names(data["artist"])
    ev.name = ev.artist[0] if ev.artist else ""
    if "support" in data:
        ev.support = clean_names(data["support"])
    if "tour_name" in data:
        ev.tour_name = clean_text(data["tour_name"])
    if "concerts" in data:
        _apply_concerts(ev, data["concerts"])
    ev.clean_no_support()


def _apply_concerts(ev: Tour, concerts) -> None:
    if not isinstance(concerts, list) or len(concerts) > MAX_ITEMS:
        raise ApiError(400, "Ungültige Konzertliste")
    old_tags = {c.id: c.tags for c in ev.concerts}
    old_eventim = {c.id: c.eventim_id for c in ev.concerts}
    old_no_support = {c.id: c.no_support for c in ev.concerts}
    seen: set[str] = set()
    ev.concerts = []
    for c in concerts:
        if not isinstance(c, dict):
            raise ApiError(400, "Ungültige Konzertliste")
        present = c.get("support_present")
        concert = ev.add_concert(
            date=clean_date(c.get("date")),
            city=clean_text(c.get("city")),
            venue=clean_text(c.get("venue")),
            price=clean_price(c.get("price")),
            time=clean_text(c.get("time"), 40) or None,
            end_date=clean_date(c.get("end_date")) or None,
            support_present=None if present is None else clean_names(present),
            ticket_link=clean_link(c.get("ticket_link")),
            no_support=c.get("no_support") is True,
        )
        cid = c.get("id")
        if isinstance(cid, str) and _ID_RE.fullmatch(cid) and cid not in seen:
            concert.id = cid
        seen.add(concert.id)
        concert.tags = clean_tags(c["tags"]) if "tags" in c else old_tags.get(concert.id, [])
        # Der Editor kennt die Eventim-ID nicht: fehlt sie, bleibt die gespeicherte.
        concert.eventim_id = (
            clean_eventim_id(c["eventim_id"]) if "eventim_id" in c else old_eventim.get(concert.id)
        )
        # Clients from before this field do not send it.
        if "no_support" not in c:
            concert.no_support = old_no_support.get(concert.id, False)
