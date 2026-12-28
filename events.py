"""Events and everything that depends on being a member of one: personal tags and
notes, ticket requests, notifications and merging duplicate events.

An event belongs equally to all its members. `_load_events` is the only query
that reads events for an account, so access is decided in one place: whoever is
not a member gets 404. The one exception is `list_notifications`, which shows a
few fields of an event to people who were asked about it.
"""

import unicodedata
import uuid
from collections import defaultdict
from collections.abc import Iterable
from datetime import UTC, datetime

from sqlalchemy import delete, or_, update
from sqlmodel import Session, select

import catalogue
import concert_changes
import db
import tickets
from catalogue import Names, name_key
from concert import Concert, Event, Festival, Tour
from concert_changes import eventim_ids
from models import (
    ArtistFollow,
    CalendarFeed,
    EventMember,
    EventRow,
    EventTag,
    Friendship,
    HomeAssistantAccess,
    Image,
    Notification,
    PushSubscription,
    SongHeard,
    SongPick,
    TicketFile,
    TicketRequest,
    User,
    UserInvite,
    UserKv,
    UserSession,
)
from validation import (
    MAX_ITEMS,
    ApiError,
    clean_flag,
    clean_note,
    clean_picks,
    clean_text,
    event_from_payload,
)

NOT_FOUND = "Event nicht gefunden"
MAX_NOTIFICATIONS = 100
MAX_MESSAGE = 300
# Types of the reminders of own concerts, see `reminders.py`.
REMINDERS = ("concert_tomorrow", "rate_concert")
EVENT_CHANGE = "event_change"  # from `concert_watch.py`
NOTIFIED = "notified"  # key in `Session.info`, for `push.py`


# ── Reading ───────────────────────────────────────────────────────────────────


def _load_events(s: Session, user_id: str, eid: str | None = None) -> list[Event]:
    """Events `user_id` is a member of, with the account's own tags and, in
    `meta`, what it may know about the other members."""
    query = (
        select(EventRow, EventMember)
        .join(EventMember, EventMember.event_id == EventRow.id)
        .where(EventMember.user_id == user_id)
        .order_by(EventRow.created_at, EventRow.id)
    )
    if eid is not None:
        query = query.where(EventRow.id == eid)
    rows = s.exec(query).all()
    if not rows:
        return []

    mine = select(EventMember.event_id).where(EventMember.user_id == user_id)
    if eid is not None:
        mine = mine.where(EventMember.event_id == eid)
    people = db.load_people(s)
    members: dict[str, list[str]] = defaultdict(list)
    for event_id, uid in s.exec(
        select(EventMember.event_id, EventMember.user_id)
        .where(EventMember.event_id.in_(mine))
        .order_by(EventMember.created_at, EventMember.user_id)
    ):
        if uid in people:
            members[event_id].append(uid)
    tags: dict[tuple[str, str], dict[str, list]] = defaultdict(dict)  # (event, account)
    for tag in s.exec(select(EventTag).where(EventTag.event_id.in_(mine))):
        tags[tag.event_id, tag.user_id][tag.concert_id] = tag.tags
    requests: dict[str, list[dict]] = defaultdict(list)
    for req in s.exec(
        select(TicketRequest)
        .where(TicketRequest.event_id.in_(mine), TicketRequest.status == "pending")
        .order_by(TicketRequest.created_at, TicketRequest.id)
    ):
        if req.from_user in people and req.to_user in people:
            requests[req.event_id].append(_request_json(req, people, user_id))

    own_tickets = tickets.load_tickets(s, user_id, eid)

    events = []
    for row, membership in rows:
        ev = db.row_to_event(row, tags[row.id, user_id])
        attendees: dict[str, list[dict]] = defaultdict(list)
        for uid in members[row.id]:
            for concert_id, values in tags[row.id, uid].items():
                if values:
                    status = "tickets" if "tickets" in values else "watchlist"
                    attendees[concert_id].append({**people[uid], "status": status})
        ev.meta = {
            "rev": row.updated_at.replace(tzinfo=None).isoformat(timespec="microseconds"),
            "note": membership.note,
            "friends_hidden": membership.friends_hidden,
            "schedule_picks": membership.schedule_picks or [],
            "schedule_shared": membership.schedule_shared,
            "members": [people[uid] for uid in members[row.id]],
            "attendees": attendees,
            "requests": requests[row.id],
            "tickets": own_tickets.get(row.id, {}),
        }
        events.append(ev)

    # Doppelte Events der eigenen Liste, damit sie sich zusammenlegen lassen.
    pool = events
    if eid is not None:
        pool = [
            db.row_to_event(row)
            for row in s.exec(
                select(EventRow)
                .join(EventMember, EventMember.event_id == EventRow.id)
                .where(EventMember.user_id == user_id)
            )
        ]
    names = catalogue.load_names(s)
    index = _signature_index(pool, names)
    watched = concert_changes.load_watched(s, events)
    for ev in events:
        ev.meta["changes"] = concert_changes.changes(ev, watched, names)
        ev.meta["duplicates"] = _duplicates(ev, index, names)
    return events


def _request_json(req: TicketRequest, people: dict[str, dict], user_id: str) -> dict:
    result = {
        "id": req.id,
        "concert_id": req.concert_id or None,
        "from": people[req.from_user],
        "to": people[req.to_user],
    }
    if user_id in (req.from_user, req.to_user):
        result["message"] = req.message
    return result


def event_json(ev: Event) -> dict:
    meta = dict(ev.meta)
    attendees, own_tickets = meta.pop("attendees"), dict(meta.pop("tickets"))
    changes, picks = meta.pop("changes"), set(meta.pop("schedule_picks"))
    schedule_shared = meta.pop("schedule_shared")
    result = {**ev.to_dict(), **meta}
    if isinstance(ev, Festival):
        result["attendees"] = attendees.get("", [])
        result["ticket"] = own_tickets.pop("", None)
        result["change"] = changes.get("")
        # Acts that were removed since are left out.
        result["schedule_picks"] = [act["id"] for act in ev.schedule if act["id"] in picks]
        result["schedule_shared"] = schedule_shared
    for concert in result.get("concerts", []):
        concert["attendees"] = attendees.get(concert["id"], [])
        concert["ticket"] = own_tickets.pop(concert["id"], None)
        concert["change"] = changes.get(concert["id"])
    # Files of concerts that somebody removed: only their owner deletes them.
    result["lost_tickets"] = [t for t in own_tickets.values() if t["files"]]
    return result


def _require_event(s: Session, eid: str, user_id: str) -> Event:
    found = _load_events(s, user_id, eid)
    if not found:
        raise ApiError(404, NOT_FOUND)
    return found[0]


def _reload_event(s: Session, eid: str, user_id: str) -> Event:
    s.flush()
    s.expire_all()
    return _load_events(s, user_id, eid)[0]


def list_events(user_id: str) -> list[Event]:
    with db.session() as s:
        return _load_events(s, user_id)


def get_event(eid: str, user_id: str) -> Event:
    with db.session() as s:
        return _require_event(s, eid, user_id)


# ── Writing ───────────────────────────────────────────────────────────────────


def _own_tags(ev: Event) -> dict[str, list]:
    """The tags on `ev` by concert id ("" = festival)."""
    if isinstance(ev, Tour):
        return {c.id: c.tags for c in ev.concerts}
    return {"": ev.tags} if isinstance(ev, Festival) else {}


def _save_tags(s: Session, ev: Event, user_id: str) -> None:
    """Store the tags on `ev` as those of `user_id`."""
    s.execute(delete(EventTag).where(EventTag.event_id == ev.id, EventTag.user_id == user_id))
    s.add_all(
        EventTag(event_id=ev.id, user_id=user_id, concert_id=cid, tags=tags)
        for cid, tags in _own_tags(ev).items()
        if tags
    )


def _drop_removed_concerts(s: Session, ev: Event) -> None:
    """Drop everybody's tags and open requests of concerts that no longer exist."""
    current = list(_own_tags(ev))
    s.execute(
        delete(EventTag).where(EventTag.event_id == ev.id, EventTag.concert_id.not_in(current))
    )
    _delete_requests(
        s,
        TicketRequest.event_id == ev.id,
        TicketRequest.concert_id.not_in(current),
        TicketRequest.status == "pending",
    )


def _delete_requests(s: Session, *conditions) -> None:
    ids = s.exec(select(TicketRequest.id).where(*conditions)).all()
    if ids:
        s.execute(delete(Notification).where(Notification.request_id.in_(ids)))
        s.execute(delete(TicketRequest).where(TicketRequest.id.in_(ids)))


def _set_note(s: Session, eid: str, user_id: str, note: str) -> None:
    _set_personal(s, eid, user_id, note=note)


def _set_personal(s: Session, eid: str, user_id: str, **values) -> None:
    """Set personal fields of the account's membership (note, friends_hidden, …)."""
    s.execute(
        update(EventMember)
        .where(EventMember.event_id == eid, EventMember.user_id == user_id)
        .values(**values)
    )


def _personal_fields(data: dict) -> dict:
    """The personal fields contained in a payload; they do not change `rev`.
    `schedule_shared` is left out on purpose: only `set_schedule_shared` turns it on,
    never a restored backup."""
    fields = {}
    if "note" in data:
        fields["note"] = clean_note(data["note"])
    if "friends_hidden" in data:
        fields["friends_hidden"] = clean_flag(data["friends_hidden"])
    if "schedule_picks" in data:
        fields["schedule_picks"] = clean_picks(data["schedule_picks"])
    return fields


def create_event(data: dict, user_id: str) -> Event:
    """Create an event in the list of `user_id`. The id is always generated here."""
    ev = event_from_payload(data)
    personal = _personal_fields(data)
    with db.write_session() as s:
        db.require_images(s, user_id, db.event_images(ev))
        catalogue.canonicalise(s, ev)
        s.add(db.event_to_row(ev))
        s.add(EventMember(event_id=ev.id, user_id=user_id, added_by=user_id, **personal))
        _save_tags(s, ev, user_id)
        return _reload_event(s, ev.id, user_id)


def update_event(eid: str, user_id: str, data: dict) -> Event:
    """Apply a (partial) update. If `data` contains a `rev` that is no longer
    current, nothing is written (409). Own tags and personal fields do not
    change `rev`."""
    personal = _personal_fields(data)
    with db.write_session() as s:
        ev = _require_event(s, eid, user_id)
        if data.get("rev") is not None and data["rev"] != ev.meta["rev"]:
            raise ApiError(409, "Das Event wurde inzwischen geändert. Bitte neu laden.")
        old_images, old_acts = db.event_images(ev), catalogue.act_names(ev)
        old_targets = list(_own_tags(ev))
        ev = event_from_payload(data, ev)
        # Images already on the event may have been uploaded by somebody else.
        db.require_images(s, user_id, db.event_images(ev) - old_images)
        names = catalogue.canonicalise(s, ev)
        _keep_ratings(s, eid, old_acts, names)
        db.store_event(s.get_one(EventRow, eid), ev)
        if personal:
            _set_personal(s, eid, user_id, **personal)
        _save_tags(s, ev, user_id)
        _drop_removed_concerts(s, ev)
        tickets.follow_concerts(s, eid, old_targets, _own_tags(ev))
        return _reload_event(s, eid, user_id)


def _keep_ratings(s: Session, eid: str, old_acts: set[str], names: Names) -> None:
    """Ratings are stored by act name: follow a change to the catalogue's spelling."""
    renamed = {
        act: entry.name
        for act in old_acts
        if (entry := names.find_artist(act)) and entry.name != act
    }
    if renamed:
        db.edit_ratings(
            s,
            lambda ratings: db.rename_acts(
                ratings, lambda e, act: renamed.get(act, act) if e == eid else act
            ),
        )


def set_event_tags(eid: str, user_id: str, concert_id: str | None, tags: list[str]) -> Event:
    """Set the account's own tags of one concert (None = festival)."""
    with db.write_session() as s:
        ev = _require_event(s, eid, user_id)
        _find_target(ev, concert_id).tags = tags
        _save_tags(s, ev, user_id)
        return _reload_event(s, eid, user_id)


def _find_target(ev: Event, concert_id: str | None) -> Festival | Concert:
    """The festival itself (None) or one of the tour's concerts."""
    if isinstance(ev, Festival) and concert_id is None:
        return ev
    for concert in ev.concerts if isinstance(ev, Tour) else []:
        if concert.id == concert_id:
            return concert
    raise ApiError(400, "Konzert nicht gefunden")


def apply_change(eid: str, user_id: str, concert_id: str | None) -> Event:
    """Take over the new date or place that Eventim names, for all members."""
    with db.write_session() as s:
        ev = _require_event(s, eid, user_id)
        target = _find_target(ev, concert_id)
        change = ev.meta["changes"].get(concert_id or "")
        if not change or change["cancelled"]:
            raise ApiError(409, "Es gibt keine Änderung zum Übernehmen.")
        for field in ("date", "end_date", "time"):
            if change[field]:
                setattr(target, field, change[field])
        if change["venue"]:
            target.venue, target.city = change["venue"], change["city"] or target.city
        catalogue.canonicalise(s, ev)
        db.store_event(s.get_one(EventRow, eid), ev)
        return _reload_event(s, eid, user_id)


def set_event_note(eid: str, user_id: str, note: str) -> Event:
    with db.write_session() as s:
        _require_event(s, eid, user_id)
        _set_note(s, eid, user_id, note)
        return _reload_event(s, eid, user_id)


def set_schedule_picks(eid: str, user_id: str, picks: list[str]) -> Event:
    """Set which acts of the schedule the account wants to see."""
    with db.write_session() as s:
        _require_event(s, eid, user_id)
        _set_personal(s, eid, user_id, schedule_picks=picks)
        return _reload_event(s, eid, user_id)


def set_schedule_shared(eid: str, user_id: str, shared: bool) -> Event:
    """Let the friends of the account see its picks in this festival, or stop it."""
    with db.write_session() as s:
        _require_event(s, eid, user_id)
        _set_personal(s, eid, user_id, schedule_shared=shared)
        return _reload_event(s, eid, user_id)


def set_ticket(eid: str, user_id: str, concert_id: str | None, status: str, place: str) -> Event:
    """Note whether the own ticket is there and where. Like the tags, this does not
    change `rev`."""
    with db.write_session() as s:
        _find_target(_require_event(s, eid, user_id), concert_id)
        tickets.save_ticket(s, eid, user_id, concert_id or "", status, place)
        return _reload_event(s, eid, user_id)


def add_ticket_file(
    eid: str,
    user_id: str,
    concert_id: str | None,
    file: TicketFile,
    replaces: str | None = None,
) -> Event:
    with db.write_session() as s:
        _find_target(_require_event(s, eid, user_id), concert_id)
        tickets.add_file(s, eid, user_id, concert_id or "", file, replaces)
        return _reload_event(s, eid, user_id)


# ── Members ───────────────────────────────────────────────────────────────────


def _is_member(s: Session, eid: str, user_id: str) -> bool:
    return s.get(EventMember, (eid, user_id)) is not None


def add_members(eid: str, user_id: str, user_ids: list[str]) -> Event:
    """Put the event into other accounts' lists and tell them."""
    with db.write_session() as s:
        ev = _require_event(s, eid, user_id)
        present = {person["id"] for person in ev.meta["members"]}
        new = list(dict.fromkeys(uid for uid in user_ids if uid not in present))
        active = set(s.exec(select(User.id).where(User.disabled.is_(False))))
        if not active.issuperset(new):
            raise ApiError(400, "Unbekanntes Konto")
        for uid in new:
            s.add(EventMember(event_id=eid, user_id=uid, added_by=user_id))
            _notify(s, uid, "share", user_id, eid)
        return _reload_event(s, eid, user_id)


def leave_event(eid: str, user_id: str) -> None:
    """Remove the event from the account's own list."""
    with db.write_session() as s:
        _require_event(s, eid, user_id)
        _leave(s, eid, user_id)


def _leave(s: Session, eid: str, user_id: str) -> None:
    """End a membership. The last member takes the event with them."""
    for model in (EventMember, EventTag):
        s.execute(delete(model).where(model.event_id == eid, model.user_id == user_id))
    tickets.delete_tickets(s, user_id, eid)
    db.edit_ratings(s, lambda ratings: ratings.pop(eid, None), user_id)
    if not s.exec(select(EventMember.user_id).where(EventMember.event_id == eid)).first():
        for model in (EventTag, TicketRequest, Notification):
            s.execute(delete(model).where(model.event_id == eid))
        s.execute(delete(EventRow).where(EventRow.id == eid))
        return
    # Old news about an event that is no longer theirs. Requests stay open.
    s.execute(
        delete(Notification).where(
            Notification.event_id == eid,
            Notification.user_id == user_id,
            Notification.type != "ticket_request",
        )
    )


def delete_user(user_id: str, acting_id: str) -> None:
    """Delete an account with everything that belongs only to it. Shared events
    stay with the others; images still in use are handed over to their users."""
    with db.write_session() as s:
        user = db.require_manageable(s, user_id, acting_id)
        for eid in s.exec(select(EventMember.event_id).where(EventMember.user_id == user_id)).all():
            _leave(s, eid, user_id)
        s.execute(
            delete(Friendship).where(
                or_(Friendship.user_a == user_id, Friendship.user_b == user_id)
            )
        )
        s.execute(
            delete(Notification).where(
                Notification.actor_id == user_id,
                Notification.type.in_(("friend_request", "friend_accepted")),
            )
        )
        _delete_requests(
            s, or_(TicketRequest.from_user == user_id, TicketRequest.to_user == user_id)
        )
        tickets.delete_tickets(s, user_id)
        for model in (
            EventTag,
            Notification,
            ArtistFollow,
            CalendarFeed,
            HomeAssistantAccess,
            PushSubscription,
            SongHeard,
            SongPick,
            UserKv,
            UserSession,
            UserInvite,
        ):
            s.execute(delete(model).where(model.user_id == user_id))
        s.execute(delete(SongHeard).where(SongHeard.owner_id == user_id))
        for model, column in (
            (Notification, "actor_id"),
            (EventMember, "added_by"),
            (UserInvite, "created_by"),
        ):
            s.execute(update(model).where(getattr(model, column) == user_id).values({column: None}))

        admin = db.first_admin(s)
        for image_id in s.exec(select(Image.id).where(Image.owner_id == user_id)).all():
            new_owner = s.exec(
                select(EventMember.user_id)
                .join(EventRow, EventRow.id == EventMember.event_id)
                .where(or_(EventRow.poster_id == image_id, EventRow.logo_id == image_id))
                .order_by(EventMember.created_at, EventMember.user_id)
            ).first()
            if not new_owner and s.exec(select(db.in_catalogue(image_id))).one():
                new_owner = admin.id
            if new_owner:
                s.execute(update(Image).where(Image.id == image_id).values(owner_id=new_owner))
            else:
                s.execute(delete(Image).where(Image.id == image_id))
        s.delete(user)


# ── Ticket requests ───────────────────────────────────────────────────────────


def create_ticket_request(
    eid: str, user_id: str, to_user: str, concert_id: str | None, message: str
) -> Event:
    """Ask `to_user` to confirm having a ticket. They need not be a member."""
    with db.write_session() as s:
        ev = _require_event(s, eid, user_id)
        target = _find_target(ev, concert_id)
        key = target.id if isinstance(target, Concert) else ""
        recipient = s.get(User, to_user)
        if not recipient or recipient.disabled or to_user == user_id:
            raise ApiError(400, "Unbekanntes Konto")
        if any(
            p["id"] == to_user and p["status"] == "tickets"
            for p in ev.meta["attendees"].get(key, [])
        ):
            raise ApiError(400, "Diese Person hat schon ein Ticket.")
        if any(
            r["to"]["id"] == to_user and (r["concert_id"] or "") == key for r in ev.meta["requests"]
        ):
            raise ApiError(409, "Für diese Person gibt es schon eine offene Anfrage.")
        req = TicketRequest(
            event_id=eid, concert_id=key, from_user=user_id, to_user=to_user, message=message
        )
        s.add(req)
        _notify(s, to_user, "ticket_request", user_id, eid, req.id)
        return _reload_event(s, eid, user_id)


def _open_request(s: Session, request_id: str, user_id: str, side: str) -> TicketRequest:
    """The request if `user_id` is on the given side of it and it is still open."""
    req = s.get(TicketRequest, request_id)
    if not req or getattr(req, side) != user_id:
        raise ApiError(404, "Anfrage nicht gefunden")
    if req.status != "pending":
        raise ApiError(409, "Die Anfrage wurde schon beantwortet.")
    return req


def _decide(s: Session, req: TicketRequest, status: str) -> None:
    req.status, req.decided_at = status, datetime.now(UTC)
    s.execute(
        update(Notification)
        .where(Notification.request_id == req.id, Notification.user_id == req.to_user)
        .values(read=True)
    )
    if s.get(User, req.from_user):
        _notify(s, req.from_user, f"ticket_{status}", req.to_user, req.event_id, req.id)


def accept_ticket_request(request_id: str, user_id: str, merge_from: str | None = None) -> Event:
    """Confirm the ticket, adding the event to the own list if necessary.
    `merge_from` is an own duplicate to be merged into it."""
    with db.write_session() as s:
        req = _open_request(s, request_id, user_id, "to_user")
        eid = req.event_id
        if not _is_member(s, eid, user_id):
            s.add(EventMember(event_id=eid, user_id=user_id, added_by=req.from_user))
        tag = s.get(EventTag, (eid, user_id, req.concert_id))
        if not tag:
            tag = EventTag(event_id=eid, user_id=user_id, concert_id=req.concert_id, tags=[])
            s.add(tag)
        tag.tags = ["tickets", *(t for t in tag.tags if t != "tickets")]
        _decide(s, req, "accepted")
        s.flush()
        if merge_from is not None:
            _merge(s, eid, merge_from, user_id)
        return _reload_event(s, eid, user_id)


def decline_ticket_request(request_id: str, user_id: str) -> None:
    with db.write_session() as s:
        _decide(s, _open_request(s, request_id, user_id, "to_user"), "declined")


def withdraw_ticket_request(request_id: str, user_id: str) -> None:
    with db.write_session() as s:
        req = _open_request(s, request_id, user_id, "from_user")
        _delete_requests(s, TicketRequest.id == req.id)


# ── Merging duplicate events ──────────────────────────────────────────────────


def _venue_key(names: Names, name: str, city: str) -> tuple[str, ...]:
    entry = names.find_venue(name, city)
    return (str(entry.id),) if entry else (name_key(name), name_key(city))


def _concert_key(names: Names, c: Concert) -> tuple:
    return (c.date, *_venue_key(names, c.venue, c.city))


def show_signatures(ev: Event, names: Names) -> dict[str, set[tuple]]:
    """What identifies each show of an event, by concert id ("" = festival). Eventim
    imports also match by their Eventim id, whatever was renamed since."""
    if isinstance(ev, Festival):
        result = {("eventim", i) for i in eventim_ids(ev)}
        if ev.date:
            result.add(("festival", name_key(ev.name), ev.date))
        return {"": result}
    if not isinstance(ev, Tour):
        return {}
    artists = {name_key(a) for a in ev.artist}
    shows = {}
    for c in ev.concerts:
        shows[c.id] = {("eventim", i) for i in eventim_ids(c)}
        if c.date and c.venue:
            shows[c.id] |= {("tour", artist, *_concert_key(names, c)) for artist in artists}
    return shows


def _signatures(ev: Event, names: Names) -> set[tuple]:
    """Two events are duplicates if they have a signature in common."""
    return set().union(*show_signatures(ev, names).values())


def _signature_index(events: Iterable[Event], names: Names) -> dict[tuple, list[Event]]:
    index: dict[tuple, list[Event]] = defaultdict(list)
    for ev in events:
        for signature in _signatures(ev, names):
            index[signature].append(ev)
    return index


def _duplicates(ev: Event, index: dict[tuple, list[Event]], names: Names) -> list[dict]:
    """The other events in `index` that `ev` duplicates, as {id, title}."""
    found: dict[str, dict] = {}
    for signature in _signatures(ev, names):
        for other in index.get(signature, []):
            if other.id != ev.id:
                found[other.id] = {"id": other.id, "title": event_title(other)}
    return list(found.values())


def without_own_dates(
    s: Session, user_id: str, artist: str, dates: list[dict], names: Names
) -> list[dict]:
    """The Eventim dates of `artist` that no event of the account contains yet."""
    own: set[tuple] = set()
    for row in s.exec(
        select(EventRow)
        .join(EventMember, EventMember.event_id == EventRow.id)
        .where(EventMember.user_id == user_id)
    ):
        own |= _signatures(db.row_to_event(row), names)

    def signatures(d: dict) -> set[tuple]:
        tour = Tour(artist=artist)
        tour.add_concert(d["date"], d["city"], d["venue"], eventim_id=d["productId"])
        return _signatures(tour, names)

    return [d for d in dates if not signatures(d) & own]


def merge_event(target_id: str, source_id: str, user_id: str) -> Event:
    """Merge the own duplicate `source_id` into `target_id`."""
    with db.write_session() as s:
        _merge(s, target_id, source_id, user_id)
        return _reload_event(s, target_id, user_id)


def _fill(target, source, fields: Iterable[str]) -> None:
    for field in fields:
        if not getattr(target, field) and getattr(source, field):
            setattr(target, field, getattr(source, field))


def _merge(s: Session, target_id: str, source_id: str, user_id: str) -> None:
    """Move one account from `source_id` to `target_id`. Other members of the
    source keep it unchanged; nothing already in the target is overwritten."""
    target = _require_event(s, target_id, user_id)
    source = _require_event(s, source_id, user_id)
    names = catalogue.load_names(s)
    if target_id == source_id or not _signatures(target, names) & _signatures(source, names):
        raise ApiError(400, "Diese Events sind nicht doppelt.")

    _fill(target, source, ("poster",))
    moved = {"": ""}  # concert id in the source → in the target
    if isinstance(target, Festival) and isinstance(source, Festival):
        _fill(target, source, ("logo", "price", "ticket_link", "time"))
        target.tags = _union(target.tags, source.tags)
        target.eventim_ids = _union(target.eventim_ids, source.eventim_ids)
        _fill(target, source, ("schedule",))
        # Picks nobody else could see so far stay that way.
        chosen = [ev.meta for ev in (target, source) if ev.meta["schedule_picks"]]
        shared = all(m["schedule_shared"] for m in chosen or [target.meta])
        picks = _merged_picks(target, source)
        _set_personal(s, target_id, user_id, schedule_picks=picks, schedule_shared=shared)
    elif isinstance(target, Tour) and isinstance(source, Tour):
        moved = _merge_concerts(target, source, names)

    _save_tags(s, target, user_id)
    db.store_event(s.get_one(EventRow, target_id), target)

    # The source's shared text was not visible to the target's members.
    parts = [target.meta["note"], source.meta["note"]]
    if source.comment != target.comment:
        parts.append(source.comment)
    _set_note(s, target_id, user_id, "\n\n".join(p for p in dict.fromkeys(parts) if p))

    def move_ratings(ratings: dict) -> None:
        own, into = ratings.get(source_id), ratings.get(target_id)
        if isinstance(own, dict):
            into = into if isinstance(into, dict) else {}
            ratings[target_id] = own | {act: v for act, v in into.items() if v is not None}

    db.edit_ratings(s, move_ratings, user_id)
    tickets.move_tickets(s, source_id, target_id, moved, user_id)
    if len(source.meta["members"]) == 1:
        _move_requests(s, source_id, target_id, moved)
    _leave(s, source_id, user_id)


def _act_key(act: dict) -> tuple[str, str]:
    """Day and band of an act, without accents and punctuation: the same line-up
    read from two pictures rarely agrees on those."""
    band = name_key(act["band"])
    letters = "".join(c for c in unicodedata.normalize("NFD", band) if c.isalnum())
    return act["day"], letters or band


def match_acts(acts: Iterable[dict], schedule: list[dict]) -> list[tuple[dict, str | None]]:
    """Each of `acts` with the id of the same act in `schedule`, another plan of the
    same festival. An act is the same if band and day are; if a band plays twice
    that day, the start decides."""
    known: dict[tuple[str, str], list[dict]] = defaultdict(list)
    for act in schedule:
        known[_act_key(act)].append(act)
    result = []
    for act in acts:
        same = known.get(_act_key(act), [])
        best = min(same, key=lambda a: a["start"] != act["start"], default=None)
        result.append((act, best["id"] if best else None))
    return result


def same_festival(a: Festival, b: Festival, names: Names) -> bool:
    """Whether two events are the same festival: like duplicates, or their schedules
    largely agree (names and first days differ between lists). A band may play two
    festivals on one day, so a few acts in common are not enough."""
    if _signatures(a, names) & _signatures(b, names):
        return True
    first, second = ({_act_key(act) for act in ev.schedule} for ev in (a, b))
    common = len(first & second)
    return common >= 3 and common * 2 >= min(len(first), len(second))


def _merged_picks(target: Festival, source: Festival) -> list[str]:
    """The own picks in both schedules."""
    picked = set(source.meta["schedule_picks"])
    chosen = [act for act in source.schedule if act["id"] in picked]
    moved = [act_id for _, act_id in match_acts(chosen, target.schedule) if act_id]
    return _union(target.meta["schedule_picks"], moved)


def _union(first: list, second: list) -> list:
    return list(dict.fromkeys([*first, *second]))


def _merge_concerts(target: Tour, source: Tour, names: Names) -> dict[str, str]:
    """Match concerts by Eventim id, else by date and venue, filling gaps and
    adding missing ones."""
    existing: dict[tuple, Concert] = {}
    for c in target.concerts:
        for i in eventim_ids(c):
            existing.setdefault(("eventim", i), c)
    for c in target.concerts:
        existing.setdefault(_concert_key(names, c), c)
    used_ids = {c.id for c in target.concerts}
    moved = {}
    for c in source.concerts:
        keys = [("eventim", i) for i in sorted(eventim_ids(c))]
        keys.append(_concert_key(names, c))
        match = next((existing[k] for k in keys if k in existing), None)
        if match:
            _fill(match, c, ("price", "ticket_link", "time", "eventim_id", "no_support"))
            match.tags = _union(match.tags, c.tags)
            moved[c.id] = match.id
            continue
        new = Concert.from_dict(
            {
                **c.to_dict(),
                "id": c.id if c.id not in used_ids else str(uuid.uuid4()),
                "tour_id": target.id,
                "tour_name": target.tour_name,
                "artist": target.name,
            }
        )
        used_ids.add(new.id)
        target.concerts.append(new)
        target.support = _union(target.support, new.support_present)
        moved[c.id] = new.id
    target.clean_no_support()
    if len(target.concerts) > MAX_ITEMS:
        raise ApiError(400, "Das Event hätte zu viele Konzerte.")
    return moved


def _move_requests(s: Session, source_id: str, target_id: str, moved: dict[str, str]) -> None:
    """Keep open requests of a source event that is about to be deleted."""
    pending = TicketRequest.status == "pending"
    taken = set(
        s.exec(
            select(TicketRequest.concert_id, TicketRequest.to_user).where(
                TicketRequest.event_id == target_id, pending
            )
        ).all()
    )
    for req in s.exec(
        select(TicketRequest).where(TicketRequest.event_id == source_id, pending)
    ).all():
        concert_id = moved.get(req.concert_id)
        if concert_id is None or (concert_id, req.to_user) in taken:
            continue  # deleted together with the source
        taken.add((concert_id, req.to_user))
        req.event_id, req.concert_id = target_id, concert_id
        s.execute(
            update(Notification).where(Notification.request_id == req.id).values(event_id=target_id)
        )
    s.flush()


# ── Notifications ─────────────────────────────────────────────────────────────


def _notify(
    s: Session,
    user_id: str,
    kind: str,
    actor_id: str | None,
    event_id: str | None,
    request_id: str | None = None,
    month: str | None = None,
) -> None:
    create_notification(
        s,
        user_id,
        kind,
        actor_id=actor_id,
        event_id=event_id,
        request_id=request_id,
        month=month,
    )


def create_notification(s: Session, user_id: str, kind: str, **fields) -> Notification:
    """The only place where notifications are created. `fields` are further columns
    of `Notification`. Part of the caller's transaction, which may still fail;
    `push.py` sends it to the account's devices after the commit."""
    notification = Notification(user_id=user_id, type=kind, push_pending=True, **fields)
    s.add(notification)
    s.flush()
    s.info[NOTIFIED] = True
    # Keep the list short: oldest read ones go first, open requests never. Those
    # about songs and own concerts do not count: `songs.py` and `reminders.py` would
    # create them again.
    rows = s.exec(
        select(Notification.id, Notification.read, TicketRequest.status, Notification.type)
        .outerjoin(TicketRequest, TicketRequest.id == Notification.request_id)
        .where(
            Notification.user_id == user_id,
            Notification.month.is_(None),
            Notification.type.not_in(REMINDERS),
        )
        .order_by(Notification.created_at, Notification.id)
    ).all()
    excess = len(rows) - MAX_NOTIFICATIONS
    if excess > 0:
        closed = [r for r in rows if not (r[3] == "ticket_request" and r[2] == "pending")]
        closed.sort(key=lambda r: not r[1])  # stable: stays ordered by age
        s.execute(delete(Notification).where(Notification.id.in_([r[0] for r in closed[:excess]])))
    return notification


def event_title(ev: Event) -> str:
    if isinstance(ev, Tour):
        return " + ".join(ev.artist) or ev.tour_name
    return ev.name


def _event_summary(ev: Event, concert_id: str, visible: bool) -> dict:
    """The few fields of an event that a notification may show to a non-member."""
    start = end = city = venue = None
    if isinstance(ev, Festival):
        start, end, city, venue = ev.date, ev.end_date, ev.city, ev.venue
    elif isinstance(ev, Tour):
        concerts = [c for c in ev.concerts if c.id == concert_id] or ev.concerts
        if len(concerts) == 1:
            c = concerts[0]
            start, end, city, venue = c.date, c.end_date, c.city, c.venue
        elif dated := [c for c in concerts if c.date]:
            start = min(c.date for c in dated)
            end = max(c.end_date or c.date for c in dated)
    return {
        "id": ev.id,
        "title": event_title(ev),
        "event_type": ev.event_type,
        "date": start or None,
        "end_date": end if end and end != start else None,
        "city": city or None,
        "venue": venue or None,
        "visible": visible,
    }


def list_notifications(user_id: str) -> list[dict]:
    with db.session() as s:
        rows = s.exec(
            select(Notification)
            .where(Notification.user_id == user_id)
            .order_by(Notification.created_at.desc(), Notification.id)
        ).all()
        if not rows:
            return []
        people = db.load_people(s)
        requests = {
            r.id: r
            for r in s.exec(
                select(TicketRequest).where(TicketRequest.id.in_({n.request_id for n in rows}))
            )
        }
        events = {
            r.id: db.row_to_event(r)
            for r in s.exec(select(EventRow).where(EventRow.id.in_({n.event_id for n in rows})))
        }
        own = {
            row.id: db.row_to_event(row)
            for row in s.exec(
                select(EventRow)
                .join(EventMember, EventMember.event_id == EventRow.id)
                .where(EventMember.user_id == user_id)
                .order_by(EventRow.created_at, EventRow.id)
            )
        }
        # Open requests to the account, by who asked, and accepted friendships.
        friends = {
            (f.user_b if f.user_a == user_id else f.user_a): f.status
            for f in s.exec(
                select(Friendship).where(
                    or_(Friendship.user_a == user_id, Friendship.user_b == user_id),
                    or_(Friendship.status == "accepted", Friendship.requested_by != user_id),
                )
            )
        }
        names = catalogue.load_names(s)
        by_signature = _signature_index(own.values(), names)

        result = []
        for n in rows:
            req = requests.get(n.request_id)
            ev = events.get(n.event_id)
            concert_id = req.concert_id if req else ""
            if n.type in (*REMINDERS, EVENT_CHANGE):
                concert_id = n.payload["concert_id"]
            duplicates: list[dict] = []
            # Only worth suggesting where the account has, or is offered, the event.
            if (
                ev
                and n.type in ("share", "ticket_request")
                and (ev.id in own or (req and req.status == "pending"))
            ):
                duplicates = _duplicates(ev, by_signature, names)
            item = {
                "id": n.id,
                "type": n.type,
                "read": n.read,
                "created_at": db.as_utc(n.created_at).isoformat(timespec="seconds"),
                "actor": people.get(n.actor_id),
                "event": _event_summary(ev, concert_id, ev.id in own) if ev else None,
                "request": {
                    "id": req.id,
                    "status": req.status,
                    "message": req.message,
                    "concert_id": req.concert_id or None,
                }
                if req
                else None,
                "duplicates": duplicates,
            }
            if n.type == "friend_request":
                item["friend_status"] = friends.get(n.actor_id)
            if n.month:
                item["month"] = n.month
            if n.type == "new_dates":
                item |= _new_dates_json(n.payload, names)
            if n.type == EVENT_CHANGE:
                item["change"] = n.payload["change"]
            if n.type in REMINDERS:
                item |= {"concert_id": concert_id, "reminder_date": n.payload["date"]}
            result.append(item)
        return result


def _new_dates_json(payload, names: Names) -> dict:
    """The artist as the catalogue calls it now, also after renaming or merging, and
    the dates as stored by `tour_watch.py`."""
    payload = payload if isinstance(payload, dict) else {}
    name = payload.get("artist", "")
    entry = names.get_artist(payload.get("artist_id")) or names.find_artist(name)
    dates = payload.get("dates") or []
    return {
        "artist": {"id": str(entry.id) if entry else None, "name": entry.name if entry else name},
        "dates": dates,
        "total": payload.get("total") or len(dates),
    }


def mark_notifications_read(user_id: str, ids: list[str] | None) -> None:
    """Mark the given own notifications as read, or all of them (None)."""
    query = update(Notification).where(Notification.user_id == user_id)
    if ids is not None:
        query = query.where(Notification.id.in_(ids))
    with db.write_session() as s:
        s.execute(query.values(read=True))


# ── Ratings ───────────────────────────────────────────────────────────────────


def _merge_ratings(row: UserKv | None, changes: dict) -> dict:
    ratings = dict(row.value) if row and isinstance(row.value, dict) else {}
    for eid, acts in changes.items():
        old = ratings.get(eid)
        merged = {**(old if isinstance(old, dict) else {}), **acts}
        ratings[eid] = {act: value for act, value in merged.items() if value is not None}
    return ratings


def set_ratings(user_id: str, ratings: dict, *, partial: bool = False) -> None:
    """Store the account's ratings. Outdated names, e.g. from a device that was
    offline during a merge, are replaced by the ones used in the event.
    With `partial`, `ratings` only holds changes (None removes a rating)."""
    with db.write_session() as s:
        names = catalogue.load_names(s)
        rows = s.exec(
            select(EventRow)
            .join(EventMember, EventMember.event_id == EventRow.id)
            .where(EventMember.user_id == user_id)
        )
        acts = {r.id: catalogue.act_names(db.row_to_event(r)) for r in rows if r.id in ratings}

        def current_name(eid: str, act: str) -> str:
            known = acts.get(eid, set())
            entry = names.find_artist(act)
            if act in known or not entry:
                return act
            by_key = {name_key(k): k for k in known}
            return by_key.get(name_key(entry.name), entry.name)

        ratings = {k: dict(v) if isinstance(v, dict) else v for k, v in ratings.items()}
        db.rename_acts(ratings, current_name)
        if partial:
            ratings = _merge_ratings(s.get(UserKv, (user_id, "ratings")), ratings)
        s.merge(UserKv(user_id=user_id, key="ratings", value=ratings, updated_at=datetime.now(UTC)))


def clean_message(value) -> str:
    """Rejects long messages instead of silently sending only a part."""
    message = clean_text(value, MAX_MESSAGE + 1)
    if len(message) > MAX_MESSAGE:
        raise ApiError(400, f"Die Nachricht darf höchstens {MAX_MESSAGE} Zeichen haben.")
    return message
