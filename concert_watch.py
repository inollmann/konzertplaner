"""Asks Eventim about the concerts in the lists and tells their members what changed.

Runs in the thread of `tour_watch.py`, about every six hours per date, for all events
with an Eventim id whose date is not long past. Dates of one artist share a request.
As there, dates are claimed before the request and no DB session is open during it.

What Eventim's answers are worth (checked with 1,235 products in December 2026):
- `status` is `Cancelled` for cancelled dates; nothing else counts as cancelled.
- A postponed date usually keeps its productId and gets a new `startDate`; likewise
  the place. Sometimes a new product replaces it. Then the old one just disappears,
  which tells nothing: dates also drop out of the search for other reasons.
"""

import logging
import uuid
from collections.abc import Callable
from datetime import date, datetime, timedelta
from typing import NamedTuple

from sqlmodel import Session, select

import catalogue
import db
import events
from catalogue import Names, eventim_search_name, name_key
from concert import Concert, Event, Tour
from concert_changes import changes, eventim_ids, targets
from eventim import EventimError, find_dates
from models import ArtistRow, EventimWatch, EventMember, EventRow
from validation import ApiError, clean_date, clean_link, clean_text

INTERVAL = timedelta(hours=6)
CLAIM = timedelta(minutes=15)  # ends by itself if the process died during the check
RETRY, MAX_RETRY = timedelta(minutes=30), timedelta(hours=24)
KEEP = timedelta(days=30)  # after the date: a new one may only be named later
MAX_FORMER = 10
_MAX_FAILURES = 3  # in a row: Eventim is down or blocks us, end the round

_log = logging.getLogger(__name__)


class Claim(NamedTuple):
    term: str
    ids: frozenset[str]
    token: str


class Wanted(NamedTuple):
    events: dict[str, Event]
    terms: dict[str, str]  # Eventim id → what to search for


def _load_wanted(s: Session, names: Names, today: date) -> Wanted:
    """All events with dates to check, whoever's they are."""
    limit = (today - KEEP).isoformat()
    artists = {a.id: a for a in s.exec(select(ArtistRow))}
    wanted = Wanted({}, {})
    for row in s.exec(select(EventRow).order_by(EventRow.created_at, EventRow.id)):
        ev = db.row_to_event(row)
        term = _search_term(ev, names, artists)
        for target in targets(ev).values():
            if term and target.date and max(target.date, target.end_date or "") >= limit:
                for i in eventim_ids(target):
                    wanted.events[ev.id] = ev
                    wanted.terms.setdefault(i, term)
    return wanted


def _search_term(ev: Event, names: Names, artists: dict[uuid.UUID, ArtistRow]) -> str:
    if not isinstance(ev, Tour):
        return ev.name
    name = next(filter(None, ev.artist), "")
    entry = names.find_artist(name)
    artist = artists.get(entry.id) if entry else None
    return eventim_search_name(artist) if artist else name


def claim_next(now: datetime) -> Claim | None:
    """Reserve the date that is due for the longest time, and all others that the
    same search finds."""
    with db.write_session() as s:
        terms = _load_wanted(s, catalogue.load_names(s), now.date()).terms
        states = {w.product_id: w for w in s.exec(select(EventimWatch))}
        for i in states.keys() - terms.keys():
            s.delete(states.pop(i))
        for i in terms.keys() - states.keys():
            states[i] = EventimWatch(product_id=i, next_check_at=now)
            s.add(states[i])
        due = [
            (db.as_utc(w.next_check_at), i)
            for i, w in states.items()
            if db.as_utc(w.next_check_at) <= now
        ]
        if not due:
            return None
        term = terms[min(due)[1]]
        token = str(uuid.uuid4())
        # Not those whose check is running elsewhere.
        ids = [
            i
            for i, w in states.items()
            if name_key(terms[i]) == name_key(term)
            and (not w.claim or db.as_utc(w.next_check_at) <= now)
        ]
        for i in ids:
            states[i].claim, states[i].next_check_at = token, now + CLAIM
        return Claim(term, frozenset(ids), token)


def _claimed(s: Session, claim: Claim) -> dict[str, EventimWatch]:
    rows = s.exec(select(EventimWatch).where(EventimWatch.claim == claim.token))
    return {w.product_id: w for w in rows}


def save_failure(claim: Claim, now: datetime) -> None:
    with db.write_session() as s:
        for state in _claimed(s, claim).values():
            state.next_check_at = now + min(RETRY * 2 ** min(state.failures, 10), MAX_RETRY)
            state.failures += 1
            state.claim = None


def save_result(claim: Claim, dates: list[dict], now: datetime) -> None:
    """Store what Eventim says and notify about what is new, in one transaction."""
    found = {d["productId"]: d for d in map(_clean, dates) if d}
    with db.write_session() as s:
        states = _claimed(s, claim)
        names = catalogue.load_names(s)
        wanted = _load_wanted(s, names, now.date())
        concerned = [
            ev
            for ev in wanted.events.values()
            if any(eventim_ids(t) & states.keys() for t in targets(ev).values())
        ]
        watched = {w.product_id: w for w in s.exec(select(EventimWatch)) if w.seen_at}
        before = {ev.id: changes(ev, watched, names) for ev in concerned}
        for i, state in states.items():
            state.claim, state.failures = None, 0
            state.next_check_at = now + INTERVAL
            if i in found:
                _store(state, found[i], _own_dates(concerned, i), now)
                watched[i] = state
        for ev in concerned:
            for cid, change in changes(ev, watched, names).items():
                if change != before[ev.id].get(cid):
                    _notify_members(s, ev, cid, change, now.date())


def _clean(d: dict) -> dict | None:
    try:
        day = clean_date(d["date"])
    except ApiError:
        return None
    if not day:
        return None
    return {
        "productId": str(d["productId"]),
        "date": day,
        "time": clean_text(d["time"], 5),
        "venue": clean_text(d["venue"], 200),
        "city": clean_text(d["city"], 100),
        "link": clean_link(d["link"]),
        "cancelled": d["cancelled"],
    }


def _own_dates(concerned: list[Event], product_id: str) -> list[str]:
    """The dates of the concerts with this id. Not of festivals: they often have
    several products, for single days or with the day of arrival."""
    return [
        target.date
        for ev in concerned
        for target in targets(ev).values()
        if isinstance(target, Concert) and target.date and product_id in eventim_ids(target)
    ]


def _store(state: EventimWatch, d: dict, own_dates: list[str], now: datetime) -> None:
    former = list(state.former)
    if state.seen_at:
        if (state.date, state.venue, state.city) != (d["date"], d["venue"], d["city"]):
            former.append({"date": state.date, "venue": state.venue, "city": state.city})
    else:
        # Imported dates are Eventim's own: another one was postponed before this check.
        former += [
            {"date": day, "venue": "", "city": ""}
            for day in sorted(set(own_dates))
            if day != d["date"]
        ]
    state.former = former[-MAX_FORMER:]
    state.seen_at = now
    for field in ("date", "time", "venue", "city", "link", "cancelled"):
        setattr(state, field, d[field])


def _notify_members(s: Session, ev: Event, concert_id: str, change: dict, today: date) -> None:
    target = targets(ev)[concert_id]
    if change["cancelled"] and max(target.date, target.end_date or "") < today.isoformat():
        return
    payload = {
        "concert_id": concert_id,
        "change": {
            **{key: change[key] for key in ("cancelled", "date", "time", "venue", "city")},
            "old_date": target.date,
            "old_venue": target.venue or None,
            "old_city": target.city or None,
        },
    }
    for user_id in s.exec(select(EventMember.user_id).where(EventMember.event_id == ev.id)).all():
        events.create_notification(s, user_id, events.EVENT_CHANGE, event_id=ev.id, payload=payload)


# ── Rounds ────────────────────────────────────────────────────────────────────


def check(claim: Claim, wait: Callable[[], None]) -> bool:
    """Ask Eventim and store the answer; False if there was none to use."""
    try:
        save_result(claim, find_dates(claim.term, set(claim.ids), wait), db.utcnow())
        return True
    except EventimError as e:
        problem = str(e)
    except Exception as e:
        problem = type(e).__name__  # the message may contain data of the accounts
    _log.warning("Eventim check of %d concerts failed: %s", len(claim.ids), problem)
    save_failure(claim, db.utcnow())
    return False


def run_round(wait: Callable[[], None]) -> bool:
    """Check all dates that are due; False if Eventim does not answer at all."""
    failures = 0
    while failures < _MAX_FAILURES:
        claim = claim_next(db.utcnow())
        if not claim:
            return True
        failures = 0 if check(claim, wait) else failures + 1
    return False
