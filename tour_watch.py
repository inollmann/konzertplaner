"""Looks for new Eventim dates of followed artists and tells their followers.

A daemon thread checks every artist about every six hours, whoever follows it.
The state is in the table `tour_watch`, so several processes may run: an artist is
claimed in a write session before the request, and the result only counts while
the claim still holds. No DB session is open during a request.

The first successful check of an artist is the baseline and tells nobody. Known
dates are kept when they disappear, so an empty answer does no harm.

The same thread lets `concert_watch.py` check the concerts in the lists.
"""

import logging
import os
import threading
import uuid
from datetime import date, datetime, timedelta
from typing import NamedTuple

from sqlalchemy import delete
from sqlmodel import Session, select

import catalogue
import concert_watch
import db
import events
from catalogue import eventim_search_name, name_key
from eventim import ArtistConcerts, EventimError, find_artist_concerts
from models import ArtistFollow, ArtistRow, TourWatch, User
from services import Pace
from validation import ApiError, clean_date, clean_eventim_id, clean_link, clean_text

INTERVAL = timedelta(hours=6)
# A claim ends by itself if the process died during the check.
CLAIM = timedelta(minutes=15)
RETRY, MAX_RETRY = timedelta(minutes=30), timedelta(hours=24)
KEEP_KNOWN = timedelta(days=365)  # after the date itself
MAX_DATES = 30  # stored in one notification

_START_DELAY = 60  # seconds
_ROUND_DELAY = 5 * 60
_MAX_ROUND_DELAY = 6 * 60 * 60
_MAX_FAILURES = 3  # in a row: Eventim is down or blocks us, end the round

_log = logging.getLogger(__name__)
_pace = Pace(5)


# ── Dates (pure) ──────────────────────────────────────────────────────────────


def clean_dates(concerts: list[dict]) -> list[dict]:
    """The usable ones, in the form the frontend imports them."""
    result = []
    for c in concerts:
        try:
            item = {
                "productId": clean_eventim_id(c.get("productId")),
                "date": clean_date(c["date"]),
            }
        except ApiError:
            continue
        if not item["productId"] or not item["date"]:
            continue
        for key, limit in (("name", 200), ("time", 5), ("city", 100), ("venue", 200)):
            item[key] = clean_text(c.get(key), limit)
        item["link"] = clean_link(c.get("link"))
        result.append(item)
    return result


def _place(d: dict) -> str:
    return "|".join((d["time"], name_key(d["venue"]), name_key(d["city"])))


def new_dates(known: dict, dates: list[dict]) -> list[dict]:
    """Dates that are not known yet. Eventim sells some twice (e.g. VIP packages),
    so the same time and place counts as the same date."""
    seen = {(k["date"], k["place"]) for k in known.values()}
    result = []
    for d in dates:
        key = (d["date"], _place(d))
        if d["productId"] not in known and key not in seen:
            seen.add(key)
            result.append(d)
    return result


def add_known(known: dict, dates: list[dict], today: date) -> dict:
    limit = (today - KEEP_KNOWN).isoformat()
    known = known | {d["productId"]: {"date": d["date"], "place": _place(d)} for d in dates}
    return {k: v for k, v in known.items() if v["date"] >= limit}


# ── Checking one artist ───────────────────────────────────────────────────────


class Claim(NamedTuple):
    artist_id: uuid.UUID
    search_name: str
    token: str


def _followers():
    return (
        select(ArtistFollow.artist_id, ArtistFollow.user_id)
        .join(User, User.id == ArtistFollow.user_id)
        .where(User.disabled.is_(False))
    )


def claim_next(now: datetime) -> Claim | None:
    """Reserve the artist whose check is due for the longest time."""
    with db.write_session() as s:
        followed = {artist_id for artist_id, _ in s.exec(_followers())}
        # Somebody who follows it again later gets a new baseline.
        s.execute(delete(TourWatch).where(TourWatch.artist_id.not_in(followed)))
        states = {w.artist_id: w for w in s.exec(select(TourWatch))}
        due = []
        for artist in s.exec(select(ArtistRow).where(ArtistRow.id.in_(followed))):
            name = eventim_search_name(artist)
            state = states.get(artist.id)
            if not name:
                continue
            if not state or name_key(state.search_name) != name_key(name):
                state = _start_over(s, state, artist.id, name, now)
            if db.as_utc(state.next_check_at) <= now:
                due.append((db.as_utc(state.next_check_at), str(artist.id), name, state))
        if not due:
            return None
        _, _, name, state = min(due, key=lambda d: d[:2])
        state.claim = str(uuid.uuid4())
        state.next_check_at = now + CLAIM
        return Claim(state.artist_id, name, state.claim)


def _start_over(
    s: Session, state: TourWatch | None, artist_id: uuid.UUID, name: str, now: datetime
) -> TourWatch:
    if not state:
        state = TourWatch(artist_id=artist_id, known={})
        s.add(state)
    state.search_name, state.known, state.exact = name, {}, False
    state.checked_at, state.next_check_at = None, now
    state.failures, state.claim = 0, None
    return state


def _claimed(s: Session, claim: Claim) -> TourWatch | None:
    """The state, unless the artist was deleted, merged or claimed again meanwhile."""
    state = s.get(TourWatch, claim.artist_id)
    return state if state and state.claim == claim.token else None


def save_failure(claim: Claim, now: datetime) -> None:
    with db.write_session() as s:
        if state := _claimed(s, claim):
            state.next_check_at = now + min(RETRY * 2 ** min(state.failures, 10), MAX_RETRY)
            state.failures += 1
            state.claim = None


def save_result(claim: Claim, found: ArtistConcerts, now: datetime) -> None:
    """Store the dates found and notify the followers, in one transaction."""
    dates = clean_dates(found.concerts)
    with db.write_session() as s:
        state = _claimed(s, claim)
        artist = s.get(ArtistRow, claim.artist_id)
        if not state or not artist:
            return
        state.claim = None
        if name_key(eventim_search_name(artist)) != name_key(claim.search_name):
            state.next_check_at = now  # the answer is about another artist
            return
        # Once the artist itself was found, others with a similar name (cover bands)
        # are not its dates, even if it has none at the moment.
        if state.exact and not found.exact:
            dates = []
        fresh = new_dates(state.known, dates) if state.checked_at else []
        state.known = add_known(state.known, dates, now.date())
        state.exact = state.exact or found.exact
        state.checked_at, state.next_check_at, state.failures = now, now + INTERVAL, 0
        if fresh:
            _notify_followers(s, artist, fresh)


def _notify_followers(s: Session, artist: ArtistRow, fresh: list[dict]) -> None:
    names = catalogue.load_names(s)
    for _, user_id in s.exec(_followers().where(ArtistFollow.artist_id == artist.id)).all():
        dates = events.without_own_dates(s, user_id, artist.name, fresh, names)
        if dates:
            events.create_notification(
                s,
                user_id,
                "new_dates",
                payload={
                    "artist_id": str(artist.id),
                    "artist": artist.name,
                    "dates": dates[:MAX_DATES],
                    "total": len(dates),
                },
            )


# ── Rounds ────────────────────────────────────────────────────────────────────


def _describe(e: Exception) -> str:
    """Without the message, which may contain data of the accounts."""
    tb = e.__traceback__
    while tb and tb.tb_next:
        tb = tb.tb_next
    where = f" ({os.path.basename(tb.tb_frame.f_code.co_filename)}:{tb.tb_lineno})" if tb else ""
    return type(e).__name__ + where


def check(claim: Claim) -> bool:
    """Ask Eventim and store the answer; False if there was none to use."""
    try:
        found = find_artist_concerts(claim.search_name, wait=_pace.wait)
        problem = None if found.valid else "unexpected answer"
    except EventimError as e:
        found, problem = None, str(e)
    except Exception as e:
        found, problem = None, _describe(e)
    if found and not problem:
        try:
            save_result(claim, found, db.utcnow())
            return True
        except Exception as e:
            problem = _describe(e)
    _log.warning("Eventim check of artist %s failed: %s", claim.artist_id, problem)
    save_failure(claim, db.utcnow())
    return False


def run_round() -> bool:
    """Check all artists that are due; False if Eventim does not answer at all."""
    failures = 0
    while failures < _MAX_FAILURES:
        claim = claim_next(db.utcnow())
        if not claim:
            return True
        failures = 0 if check(claim) else failures + 1
    return False


# ── Thread ────────────────────────────────────────────────────────────────────

_stop = threading.Event()  # only set by tests
_start_lock = threading.Lock()
_thread: threading.Thread | None = None


def _run() -> None:
    delay, aborted = _START_DELAY, 0
    while not _stop.wait(delay):
        try:
            answered = run_round() and concert_watch.run_round(_pace.wait)
            aborted = 0 if answered else aborted + 1
        except Exception as e:
            aborted += 1
            _log.error("Looking for new dates failed: %s", _describe(e))
        delay = min(_ROUND_DELAY * 2 ** min(aborted, 10), _MAX_ROUND_DELAY)


def _switched_off(name: str, default: str) -> bool:
    return os.environ.get(name, default) in ("0", "false", "False")


def _is_reloader_parent(app, script: bool) -> bool:
    """With automatic reload, Werkzeug runs the app in a child process and imports
    it in the parent only to start that."""
    reloading = app.debug or (script and not _switched_off("KP_DEBUG", "1"))
    return reloading and os.environ.get("WERKZEUG_RUN_MAIN") != "true"


def start(app, script: bool = False) -> bool:
    """Start the thread once per process. `script`: `main.py` itself is running, not
    imported by a WSGI server."""
    global _thread
    if (
        os.environ.get("KP_TESTING") == "1"
        or _switched_off("KP_TOUR_WATCH", "1")
        or _is_reloader_parent(app, script)
    ):
        return False
    with _start_lock:
        if _thread:
            return False
        _thread = threading.Thread(target=_run, name="tour-watch", daemon=True)
        _thread.start()
    return True
