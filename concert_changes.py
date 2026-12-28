"""What Eventim says differently about the concerts in the lists: cancelled, another
date or another place.

`concert_watch.py` keeps the state of Eventim in the table `eventim_watch`; here it is
compared with an event. A difference only counts if Eventim changed something: the
event still has what Eventim said before. Whoever entered the new date by hand, or
calls the venue by another name, is not contradicted.
"""

from collections.abc import Iterable
from datetime import date, timedelta

from sqlmodel import Session, select

from catalogue import Names, name_key
from concert import Concert, Event, Festival, Tour
from models import EventimWatch
from validation import eventim_id_from_link

# Tickets of a festival often start the day before, when the camping opens.
_FESTIVAL_LEAD = timedelta(days=1)


def eventim_ids(target: Concert | Festival) -> set[str]:
    """Gespeicherte Eventim-IDs plus die aus dem Ticketlink (für ältere Events)."""
    stored = target.eventim_ids if isinstance(target, Festival) else [target.eventim_id]
    return {i for i in (*stored, eventim_id_from_link(target.ticket_link)) if i}


def targets(ev: Event) -> dict[str, Concert | Festival]:
    """The shows of an event by concert id ("" = festival)."""
    if isinstance(ev, Tour):
        return {c.id: c for c in ev.concerts}
    return {"": ev} if isinstance(ev, Festival) else {}


def load_watched(s: Session, events: Iterable[Event]) -> dict[str, EventimWatch]:
    ids = {i for ev in events for target in targets(ev).values() for i in eventim_ids(target)}
    if not ids:
        return {}
    query = select(EventimWatch).where(EventimWatch.seen_at.is_not(None))
    return {w.product_id: w for w in s.exec(query) if w.product_id in ids}


def changes(ev: Event, watched: dict[str, EventimWatch], names: Names) -> dict[str, dict]:
    """The changes by concert id ("" = festival), only where there is one."""
    found = {cid: change(target, watched, names) for cid, target in targets(ev).items()}
    return {cid: c for cid, c in found.items() if c}


def change(
    target: Concert | Festival, watched: dict[str, EventimWatch], names: Names
) -> dict | None:
    ids = eventim_ids(target)
    rows = [watched[i] for i in sorted(ids) if i in watched]
    if not rows or not target.date:
        return None
    on = [r for r in rows if not r.cancelled]
    if not on:
        # All products, and the date in the list is theirs: it may have been replaced
        # by hand with a new one.
        known = [day for r in rows for day in (r.date, *(f["date"] for f in r.former))]
        if len(rows) == len(ids) and any(_covers(target, day) for day in known):
            return _change(rows[0], cancelled=True)
        return None
    result: dict = {}
    row = next((r for r in on if _covers(target, r.date)), None)
    if not row:
        row, old = next(
            ((r, f["date"]) for r in on for f in reversed(r.former) if _covers(target, f["date"])),
            (None, ""),
        )
        if not row:
            return None  # about another date, so the place says nothing either
        result = _moved(target, row, old)
    if _has_new_place(target, row, names):
        result |= {"venue": row.venue, "city": row.city or None}
    return _change(row, **result) if result else None


def _change(row: EventimWatch, **fields) -> dict:
    empty = dict.fromkeys(("date", "end_date", "time", "venue", "city"))
    return {"cancelled": False, **empty, "link": row.link, **fields}


def _covers(target: Concert | Festival, day: str) -> bool:
    start = target.date
    if isinstance(target, Festival):
        start = (date.fromisoformat(start) - _FESTIVAL_LEAD).isoformat()
    return start <= day <= max(target.end_date or "", target.date)


def _moved(target: Concert | Festival, row: EventimWatch, old: str) -> dict:
    """The new dates. A festival keeps its distance to the date of the tickets."""
    shift = date.fromisoformat(row.date) - date.fromisoformat(old)

    def moved(day: str) -> str:
        return (date.fromisoformat(day) + shift).isoformat()

    return {
        "date": moved(target.date),
        "end_date": moved(target.end_date) if target.end_date else None,
        "time": (row.time or None) if isinstance(target, Concert) else None,
    }


def _has_new_place(target: Concert | Festival, row: EventimWatch, names: Names) -> bool:
    own = (target.venue, target.city)
    if not target.venue or not row.venue or _same_place(names, own, (row.venue, row.city)):
        return False
    return any(_same_place(names, own, (f["venue"], f["city"])) for f in row.former)


def _same_place(names: Names, a: tuple[str, str], b: tuple[str, str]) -> bool:
    first, second = names.find_venue(*a), names.find_venue(*b)
    if first and second:
        return first.id == second.id
    if name_key(a[0]) != name_key(b[0]):
        return False
    # "Frankfurt" and "Frankfurt am Main"
    cities = sorted((name_key(a[1]), name_key(b[1])), key=len)
    return cities[1].startswith(cities[0])
