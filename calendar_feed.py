"""Calendar subscription: every account can create a secret link under which
calendar apps fetch its dates as iCalendar (RFC 5545).

Calendar apps cannot log in, so the link itself is the key. It only reads dates,
and creating a new one or removing it ends the old one at once. The upper part is
pure, the lower part reads and writes the database.
"""

import re
import secrets
from collections.abc import Iterable
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from flask import Response
from sqlalchemy import delete
from sqlmodel import select

import db
import events
from concert import Concert, Event, Festival, Tour
from models import CalendarFeed, User
from validation import ApiError, clean_flag

KINDS = ("tickets", "watchlist", "untagged")

TIME_ZONE = ZoneInfo("Europe/Berlin")
DURATION = timedelta(hours=3)  # the app only knows when a concert starts

_TIME_RE = re.compile(r"([01]?\d|2[0-3]):([0-5]\d)")
_CONTROL_RE = re.compile(r"[\x00-\x09\x0b-\x1f\x7f]")


# ── iCalendar ─────────────────────────────────────────────────────────────────


def _escape(value: str) -> str:
    value = _CONTROL_RE.sub(" ", value.replace("\r\n", "\n"))
    for char in "\\;,":
        value = value.replace(char, "\\" + char)
    return value.replace("\n", "\\n")


def _fold(line: str) -> str:
    """Lines are at most 75 bytes long; the rest continues after a space."""
    parts, size = [""], 0
    for char in line:
        width = len(char.encode("utf-8"))
        if size + width > 75:
            parts.append(" ")
            size = 1
        parts[-1] += char
        size += width
    return "\r\n".join(parts)


def _utc(value: datetime) -> str:
    return value.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")


def _when(day: str, end_day: str | None, time: str | None) -> list[str]:
    """Start and end. Without a usable time, or over several days, the entry covers
    whole days; its end is the day after the last one."""
    first = date.fromisoformat(day)
    last = max(first, date.fromisoformat(end_day)) if end_day else first
    clock = _TIME_RE.fullmatch((time or "").strip())
    if clock and last == first:
        hour, minute = map(int, clock.groups())
        start = datetime(first.year, first.month, first.day, hour, minute, tzinfo=TIME_ZONE)
        # Added in UTC: the night of a clock change must not alter the duration.
        return [f"DTSTART:{_utc(start)}", f"DTEND:{_utc(start.astimezone(UTC) + DURATION)}"]
    return [
        f"DTSTART;VALUE=DATE:{first:%Y%m%d}",
        f"DTEND;VALUE=DATE:{last + timedelta(days=1):%Y%m%d}",
    ]


def _kind(tags: list[str]) -> str:
    return next((kind for kind in ("tickets", "watchlist") if kind in tags), "untagged")


def _entry(ev: Event, target: Festival | Concert) -> list[str]:
    kind = _kind(target.tags)
    if isinstance(ev, Tour):
        prefix, time = "concert", target.time
        title = " + ".join(ev.artist) or "Konzert"
        if ev.tour_name:
            title += f" – {ev.tour_name}"
        acts = ("Support", target.support_present)
    else:
        # A festival fills its days, its time is only when it begins.
        prefix, time = "festival", None
        title = ev.name or "Festival"
        acts = ("Bands", target.bands_to_watch)
    details = [
        {"tickets": "Tickets gekauft", "watchlist": "Merkliste"}.get(kind, ""),
        f"Beginn: {target.time}" if target.time else "",
        f"{acts[0]}: {', '.join(acts[1])}" if acts[1] else "",
        f"Tickets: {target.ticket_link}" if target.ticket_link else "",
    ]
    changed = _utc(datetime.fromisoformat(ev.meta["rev"]).replace(tzinfo=UTC))
    place = ", ".join(filter(None, (target.venue, target.city)))
    description = "\n".join(filter(None, details))
    return [
        "BEGIN:VEVENT",
        f"UID:{prefix}-{target.id}@konzertplaner",
        f"DTSTAMP:{changed}",
        f"LAST-MODIFIED:{changed}",
        *_when(target.date, target.end_date, time),
        f"SUMMARY:{_escape(title)}",
        *([f"LOCATION:{_escape(place)}"] if place else []),
        *([f"DESCRIPTION:{_escape(description)}"] if description else []),
        # Only a ticket makes a date certain and blocks the time.
        f"STATUS:{'CONFIRMED' if kind == 'tickets' else 'TENTATIVE'}",
        f"TRANSP:{'OPAQUE' if kind == 'tickets' else 'TRANSPARENT'}",
        "END:VEVENT",
    ]


def render_calendar(own_events: Iterable[Event], kinds: Iterable[str]) -> str:
    """The calendar with every date whose own tag is one of `kinds`."""
    kinds = set(kinds)
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Konzertplaner//Kalender-Abo//DE",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:Konzertplaner",
        "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
        "X-PUBLISHED-TTL:PT6H",
    ]
    for ev in own_events:
        for target in ev.concerts if isinstance(ev, Tour) else [ev]:
            if not target.date or _kind(target.tags) not in kinds:
                continue
            try:
                lines += _entry(ev, target)
            except OverflowError:  # year 1 or 9999: must not cost all other dates
                continue
    lines.append("END:VCALENDAR")
    return "".join(_fold(line) + "\r\n" for line in lines)


# ── Link of an account ────────────────────────────────────────────────────────


def _feed_json(feed: CalendarFeed | None) -> dict:
    if not feed:
        return {"url": None, "kinds": None}
    return {
        "url": f"/calendar/{feed.token}.ics",
        "kinds": {kind: getattr(feed, kind) for kind in KINDS},
    }


def get_feed(user_id: str) -> dict:
    with db.session() as s:
        return _feed_json(s.get(CalendarFeed, user_id))


def renew_feed(user_id: str) -> dict:
    """Create the link, or replace it, which ends the old one. Keeps the choice."""
    with db.write_session() as s:
        feed = s.get(CalendarFeed, user_id) or CalendarFeed(user_id=user_id)
        feed.token = secrets.token_urlsafe(32)
        feed.created_at = db.utcnow()
        s.add(feed)
        return _feed_json(feed)


def set_kinds(user_id: str, changes: dict) -> dict:
    """Choose which dates the calendar contains; only the changed ones."""
    if not set(changes) <= set(KINDS):
        raise ApiError(400, "Ungültige Anfrage")
    changes = {kind: clean_flag(on) for kind, on in changes.items()}
    with db.write_session() as s:
        feed = s.get(CalendarFeed, user_id)
        if not feed:
            raise ApiError(404, "Es gibt keinen Abo-Link.")
        for kind, on in changes.items():
            setattr(feed, kind, on)
        return _feed_json(feed)


def remove_feed(user_id: str) -> None:
    with db.write_session() as s:
        s.execute(delete(CalendarFeed).where(CalendarFeed.user_id == user_id))


# ── Public route ──────────────────────────────────────────────────────────────


def calendar_feed(token: str) -> Response:
    """The calendar itself, without a login. Unknown, replaced and removed links
    look the same, and so do those of disabled accounts."""
    with db.session() as s:
        feed = s.exec(
            select(CalendarFeed)
            .join(User, User.id == CalendarFeed.user_id)
            .where(CalendarFeed.token == token, User.disabled.is_(False))
        ).first()
    if feed:
        kinds = [kind for kind in KINDS if getattr(feed, kind)]
        body = render_calendar(events.list_events(feed.user_id), kinds)
        response = Response(body, content_type="text/calendar; charset=utf-8")
        response.headers["Content-Disposition"] = 'inline; filename="konzertplaner.ics"'
    else:
        response = Response("Kalender nicht gefunden", 404, content_type="text/plain")
    # The URL is a secret: do not store the answer or pass the address on.
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response
