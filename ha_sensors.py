"""The next concert as sensors for Home Assistant.

Home Assistant fetches `GET /api/homeassistant` with its RESTful integration. It
cannot log in like a browser, so each account can create one access of its own: a
random token sent as `Authorization: Bearer …`. It only opens this one answer, only
its hash is stored, and it is independent of the login sessions. Without an active
login the answer is open like everything else.
"""

from collections.abc import Iterable
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

from sqlalchemy import delete, update
from sqlmodel import select

import db
from concert import Concert, Event, Festival, Tour
from events import event_title
from models import HomeAssistantAccess, User

_ZONE = ZoneInfo("Europe/Berlin")

FIELDS = (
    "title",
    "days",
    "date",
    "end_date",
    "time",
    "start",
    "venue",
    "city",
    "tour",
    "support",
    "tickets",
    "festival",
)

# ── Next concert (pure) ───────────────────────────────────────────────────────


def _parse(kind, value):
    try:
        return kind.fromisoformat(value or "")
    except ValueError:
        return None


def _shows(events: Iterable[Event]) -> Iterable[tuple[Event, Concert | Festival]]:
    for ev in events:
        if isinstance(ev, Tour):
            yield from ((ev, c) for c in ev.concerts)
        elif isinstance(ev, Festival):
            yield ev, ev


def next_concert(events: Iterable[Event], today: date, only_tickets: bool = False) -> dict:
    """The first show that is not over yet, on its last day until midnight. Shows
    that are only on the watchlist do not count, nobody has decided to go there.
    Without one all fields are None: Home Assistant expects the same ones always."""
    found = []
    for ev, show in _shows(events):
        start = _parse(date, show.date)
        if not start or max(start, _parse(date, show.end_date) or start) < today:
            continue
        has_tickets = "tickets" in show.tags
        if not has_tickets and (only_tickets or "watchlist" in show.tags):
            continue
        found.append((start, show.time or "99", show.id, ev, show))
    if not found:
        return dict.fromkeys(FIELDS)
    start, _, _, ev, show = min(found, key=lambda f: f[:3])
    clock = _parse(time, show.time)
    return {
        "title": event_title(ev),
        "days": max((start - today).days, 0),
        "date": show.date,
        "end_date": show.end_date or None,
        "time": show.time or None,
        # With the time zone, for automations relative to the beginning.
        "start": datetime.combine(start, clock, _ZONE).isoformat() if clock else None,
        "venue": show.venue or None,
        "city": show.city or None,
        "tour": ev.tour_name or None if isinstance(ev, Tour) else None,
        "support": show.support_present if isinstance(show, Concert) else [],
        "tickets": "tickets" in show.tags,
        "festival": isinstance(ev, Festival),
    }


def today() -> date:
    return datetime.now(_ZONE).date()


# ── Access ────────────────────────────────────────────────────────────────────


def get_access(user_id: str) -> HomeAssistantAccess | None:
    with db.session() as s:
        return s.get(HomeAssistantAccess, user_id)


def set_access(user_id: str, token_hash: str) -> None:
    """Allow access with a new token; the previous one ends."""
    with db.write_session() as s:
        s.execute(delete(HomeAssistantAccess).where(HomeAssistantAccess.user_id == user_id))
        s.add(HomeAssistantAccess(user_id=user_id, token_hash=token_hash))


def delete_access(user_id: str) -> None:
    with db.write_session() as s:
        s.execute(delete(HomeAssistantAccess).where(HomeAssistantAccess.user_id == user_id))


def resolve_access(token_hash: str) -> User | None:
    """The active account behind a token. Records when it was last used."""
    with db.session() as s:
        user = s.exec(
            select(User)
            .join(HomeAssistantAccess, HomeAssistantAccess.user_id == User.id)
            .where(HomeAssistantAccess.token_hash == token_hash, User.disabled.is_(False))
        ).first()
        if user:
            # An UPDATE by hash: must not touch an access created meanwhile.
            s.execute(
                update(HomeAssistantAccess)
                .where(HomeAssistantAccess.token_hash == token_hash)
                .values(last_used_at=db.utcnow())
            )
            s.commit()
        return user
