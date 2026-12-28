"""Reminders of the own concerts: the day before with the expected setlist, and the
day after with the question how it was.

Only concerts the account has tickets for count. `due()` holds all rules. `push.py`
asks once an hour for the accounts that want push messages, and again right before
sending, so nothing is sent about a concert that was moved, sold or rated meanwhile.
"""

import logging
from collections.abc import Iterable
from datetime import date, timedelta
from typing import NamedTuple

from sqlalchemy import delete
from sqlmodel import select

import db
import events
import setlists
from concert import Event, Festival, Tour
from models import Notification
from validation import ApiError

TOMORROW, RATE = events.REMINDERS
KEEP = timedelta(days=30)  # in the list of the app

_log = logging.getLogger(__name__)


class Reminder(NamedTuple):
    type: str
    event_id: str
    concert_id: str  # "" = festival
    date: str  # another date is a new reminder


# ── Rules (pure) ──────────────────────────────────────────────────────────────


def _is_rated(ratings, eid: str) -> bool:
    own = ratings.get(eid) if isinstance(ratings, dict) else None
    return isinstance(own, dict) and any(value is not None for value in own.values())


def due(ev: Event, ratings, today: date) -> set[Reminder]:
    """The reminders of one event that apply on `today`. `ratings` are all of the
    account; they belong to the event, so one is enough for a whole tour."""
    if isinstance(ev, Tour):
        places = [(c.id, c, [*ev.artist, *c.support_present]) for c in ev.concerts]
    elif isinstance(ev, Festival):
        places = [("", ev, ev.bands_to_watch)]
    else:
        return set()
    tomorrow = (today + timedelta(days=1)).isoformat()
    yesterday = (today - timedelta(days=1)).isoformat()
    found = set()
    for concert_id, place, acts in places:
        if "tickets" not in place.tags or not place.date:
            continue
        change = ev.meta.get("changes", {}).get(concert_id)
        if change and (change["cancelled"] or change["date"]):
            continue  # it does not take place on that day
        if place.date == tomorrow:
            found.add(Reminder(TOMORROW, ev.id, concert_id, place.date))
        last = place.end_date or place.date
        if last == yesterday and any(acts) and not _is_rated(ratings, ev.id):
            found.add(Reminder(RATE, ev.id, concert_id, last))
    return found


# ── Creating ──────────────────────────────────────────────────────────────────


def create_due(user_id: str, types: Iterable[str], today: date) -> None:
    """Create the missing notifications of the given types."""
    types = set(types)
    if not types:
        return
    ratings = db.get_user_kv(user_id, "ratings")
    wanted = {
        r for ev in events.list_events(user_id) for r in due(ev, ratings, today) if r.type in types
    }
    if not wanted:
        return
    own = (Notification.user_id == user_id, Notification.type.in_(events.REMINDERS))
    with db.write_session() as s:
        s.execute(delete(Notification).where(*own, Notification.created_at < db.utcnow() - KEEP))
        stored = {
            Reminder(n.type, n.event_id, n.payload["concert_id"], n.payload["date"])
            for n in s.exec(select(Notification).where(*own))
        }
        for r in sorted(wanted - stored):
            # Inside the transaction: the account may have left the event meanwhile.
            if events._is_member(s, r.event_id, user_id):
                payload = {"concert_id": r.concert_id, "date": r.date}
                events.create_notification(s, user_id, r.type, event_id=r.event_id, payload=payload)


# ── Sending ───────────────────────────────────────────────────────────────────


def details(user_id: str, n: dict, today: date) -> dict | None:
    """What a push message adds to an entry of `events.list_notifications()`; None if
    the reminder no longer applies. The songs are looked up here and not stored: the
    terms of setlist.fm only allow short-term caching."""
    if not n["event"]:
        return None
    reminder = Reminder(n["type"], n["event"]["id"], n["concert_id"], n["reminder_date"])
    try:
        ev = events.get_event(reminder.event_id, user_id)
    except ApiError:
        return None
    if reminder not in due(ev, db.get_user_kv(user_id, "ratings"), today):
        return None
    if reminder.type != TOMORROW:
        return {}
    if isinstance(ev, Festival):
        return {"time": ev.time, "bands": ev.bands_to_watch}
    concert = next(c for c in ev.concerts if c.id == reminder.concert_id)
    return {"time": concert.time, "setlists": _expected_songs(ev, concert.id)}


def _expected_songs(ev: Event, concert_id: str) -> list[tuple[str, list[str]]]:
    """Headliners and their songs, as far as known. The reminder never fails because
    of them."""
    if not setlists.enabled():
        return []
    try:
        acts = setlists.event_setlists(ev, concert_id, headliners_only=True)
    except Exception as e:
        # Without the message, which may contain data of the accounts.
        _log.warning("No setlist for a reminder: %s", type(e).__name__)
        return []
    return [(act["name"], [song["name"] for song in act["songs"]]) for act in acts if act["songs"]]
