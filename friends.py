"""Friendships between accounts and the feed of the friends' events.

A friendship is mutual: one asks, the other accepts. Friends see each other's
events, except those a friend hid from them (`EventMember.friends_hidden`, a
personal setting of each member). Of a shared event, a friend only sees the
members who are their friends and show it: no comment, notes, other members,
ticket requests or tags of anybody else. Picks in a festival's schedule are only
visible after somebody turned that on (`EventMember.schedule_shared`).
"""

from collections import defaultdict
from datetime import UTC, datetime

from sqlalchemy import and_, delete, or_, update
from sqlmodel import Session, select

import catalogue
import db
import events
from concert import Festival, Tour
from models import EventMember, EventRow, EventTag, Friendship, Notification, User
from validation import ApiError

NOT_FOUND = "Anfrage nicht gefunden"


def _pair(user_id: str, other_id: str) -> tuple[str, str]:
    a, b = sorted((user_id, other_id))
    return a, b


def _other(f: Friendship, user_id: str) -> str:
    return f.user_b if f.user_a == user_id else f.user_a


def _iso(value: datetime | None) -> str | None:
    return db.as_utc(value).isoformat(timespec="seconds") if value else None


# ── Reading ───────────────────────────────────────────────────────────────────


def list_friends(user_id: str) -> dict[str, list[dict]]:
    """Friends, open requests in both directions and all other active accounts."""
    with db.session() as s:
        people = db.load_people(s)
        active = set(s.exec(select(User.id).where(User.disabled.is_(False), User.id != user_id)))
        result: dict[str, list[dict]] = {"friends": [], "incoming": [], "outgoing": []}
        involved = or_(Friendship.user_a == user_id, Friendship.user_b == user_id)
        for f in s.exec(select(Friendship).where(involved)):
            other = _other(f, user_id)
            if other not in active:
                continue
            active.discard(other)
            if f.status == "accepted":
                result["friends"].append({**people[other], "since": _iso(f.accepted_at)})
            else:
                key = "outgoing" if f.requested_by == user_id else "incoming"
                result[key].append({**people[other], "requested_at": _iso(f.created_at)})
        result["others"] = [people[uid] for uid in active]
        for persons in result.values():
            persons.sort(key=lambda p: (p["name"].casefold(), p["id"]))
        return result


def _earliest_date(ev) -> str:
    if isinstance(ev, Festival):
        dates = [ev.date]
    else:
        dates = [c.date for c in ev.concerts] if isinstance(ev, Tour) else []
    return min((d for d in dates if d), default="9999-99-99")  # undated last


def friend_feed(user_id: str) -> list[dict]:
    """The events friends show, each with only those friends as people."""
    with db.session() as s:
        people = db.load_people(s)
        showing: dict[str, list[str]] = defaultdict(list)  # event → friends showing it
        for eid, uid in s.exec(
            select(EventMember.event_id, EventMember.user_id)
            .where(
                EventMember.user_id.in_(db.friends_of(user_id)),
                EventMember.friends_hidden.is_(False),
            )
            .order_by(EventMember.created_at, EventMember.user_id)
        ):
            showing[eid].append(uid)
        if not showing:
            return []
        mine = set(
            s.exec(
                select(EventMember.event_id).where(
                    EventMember.user_id == user_id, EventMember.event_id.in_(showing)
                )
            )
        )
        tags: dict[tuple[str, str], dict[str, list]] = defaultdict(dict)  # (event, friend)
        for tag in s.exec(select(EventTag).where(EventTag.event_id.in_(showing))):
            if tag.user_id in showing[tag.event_id]:
                tags[tag.event_id, tag.user_id][tag.concert_id] = tag.tags

        feed = []
        for row in s.exec(select(EventRow).where(EventRow.id.in_(showing))):
            ev = db.row_to_event(row)  # without tags
            friends = showing[row.id]
            attendees: dict[str, list[dict]] = defaultdict(list)
            for uid in friends:
                for concert_id, values in tags[row.id, uid].items():
                    if values:
                        status = "tickets" if "tickets" in values else "watchlist"
                        attendees[concert_id].append({**people[uid], "status": status})
            item = ev.to_dict()
            del item["comment"]
            item.pop("schedule", None)  # up to 500 acts that the feed does not show
            if isinstance(ev, Festival):
                item["attendees"] = attendees.get("", [])
            for concert in item.get("concerts", []):
                concert["attendees"] = attendees.get(concert["id"], [])
            item["friends"] = [people[uid] for uid in friends]
            item["in_my_list"] = row.id in mine
            feed.append((_earliest_date(ev), events.event_title(ev).casefold(), row.id, item))
        feed.sort(key=lambda entry: entry[:3])
        return [entry[3] for entry in feed]


def shared_shows(user_id: str) -> list[dict]:
    """The shows of the own list that friends marked too, whether in the same event
    or in one of their own: `{event_id, concert_id, friends: [{id, status}]}`.

    `concert_id` is "" for a festival. Only ids of the account's own events are
    returned, and only friends who show their event (`friends_hidden`), even if
    both are members of the same one. If the own list contains a show twice, it
    counts once, preferably where the account has a ticket.
    """
    with db.session() as s:
        shown_by_friend = and_(
            EventMember.user_id.in_(db.friends_of(user_id)), EventMember.friends_hidden.is_(False)
        )
        members = s.exec(
            select(EventMember.event_id, EventMember.user_id).where(
                or_(EventMember.user_id == user_id, shown_by_friend)
            )
        ).all()
        if all(uid == user_id for _, uid in members):
            return []
        tags = {
            (tag.event_id, tag.user_id, tag.concert_id): tag.tags
            for tag in s.exec(
                select(EventTag).where(EventTag.event_id.in_({eid for eid, _ in members}))
            )
        }
        names = catalogue.load_names(s)
        signatures = {}  # event → concert id → signatures
        for row in s.exec(
            select(EventRow)
            .where(EventRow.id.in_({eid for eid, _ in members}))
            .order_by(EventRow.created_at, EventRow.id)
        ):
            shows = events.show_signatures(db.row_to_event(row), names)
            signatures[row.id] = {cid: sig | {(row.id, cid)} for cid, sig in shows.items()}

    marked: dict[tuple, dict[str, str]] = defaultdict(dict)  # signature → friend → status
    for eid, uid in members:
        if uid == user_id:
            continue
        for cid, sigs in signatures[eid].items():
            if not (values := tags.get((eid, uid, cid))):
                continue
            for sig in sigs:
                if "tickets" in values or uid not in marked[sig]:
                    marked[sig][uid] = "tickets" if "tickets" in values else "watchlist"

    mine = {eid for eid, uid in members if uid == user_id}
    own = [(eid, cid) for eid in signatures if eid in mine for cid in signatures[eid]]
    own.sort(key=lambda show: "tickets" not in tags.get((show[0], user_id, show[1]), []))
    seen: set[tuple] = set()
    result = []
    for eid, cid in own:
        sigs = signatures[eid][cid]
        if sigs & seen:
            continue
        found: dict[str, str] = {}
        for sig in sigs:
            for uid, status in marked.get(sig, {}).items():
                if status == "tickets" or uid not in found:
                    found[uid] = status
        if found:
            seen |= sigs
            friends = [{"id": uid, "status": found[uid]} for uid in sorted(found)]
            result.append({"event_id": eid, "concert_id": cid, "friends": friends})
    return result


def schedule_friends(eid: str, user_id: str) -> list[dict]:
    """The friends who show their picks in this festival, as acts of the own
    schedule. They may have the festival as an event of their own; what they chose
    there and the own schedule lacks is in `missing`. An event hidden from friends
    only counts if both are members of it, because then they know anyway."""
    with db.session() as s:
        own = events._require_event(s, eid, user_id)
        if not isinstance(own, Festival) or not own.schedule:
            return []
        rows = s.exec(
            select(EventRow, EventMember)
            .join(EventMember, EventMember.event_id == EventRow.id)
            .where(
                EventMember.user_id.in_(db.friends_of(user_id)),
                EventMember.schedule_shared.is_(True),
                or_(EventMember.event_id == eid, EventMember.friends_hidden.is_(False)),
            )
            .order_by(EventRow.created_at, EventRow.id)
        ).all()
        names = catalogue.load_names(s)
        festivals: dict[str, Festival | None] = {}  # those that are this festival
        picks: dict[str, dict[str, None]] = defaultdict(dict)  # friend → ids, ordered set
        missing: dict[str, list[dict]] = defaultdict(list)
        for row, member in rows:
            if not member.schedule_picks:
                continue
            if row.id not in festivals:
                ev = db.row_to_event(row)
                same = isinstance(ev, Festival) and (
                    ev.id == eid or events.same_festival(own, ev, names)
                )
                festivals[row.id] = ev if same else None
            ev = festivals[row.id]
            if ev is None:
                continue
            chosen = [act for act in ev.schedule if act["id"] in member.schedule_picks]
            if ev.id == eid:
                matched = [(act, act["id"]) for act in chosen]
            else:
                matched = events.match_acts(chosen, own.schedule)
            for act, act_id in matched:
                if act_id:
                    picks[member.user_id][act_id] = None
                else:
                    missing[member.user_id].append({k: v for k, v in act.items() if k != "id"})
        people = db.load_people(s)
        result = [
            {**people[uid], "picks": list(picks[uid]), "missing": missing[uid]}
            for uid in {**picks, **missing}
        ]
        return sorted(result, key=lambda p: (p["name"].casefold(), p["id"]))


# ── Requests ──────────────────────────────────────────────────────────────────


def _accept(s: Session, f: Friendship, user_id: str) -> None:
    """`user_id` accepts the open request of the other side."""
    f.status, f.accepted_at = "accepted", datetime.now(UTC)
    s.add(f)
    s.execute(
        update(Notification)
        .where(
            Notification.user_id == user_id,
            Notification.actor_id == f.requested_by,
            Notification.type == "friend_request",
        )
        .values(read=True)
    )
    events._notify(s, f.requested_by, "friend_accepted", user_id, None)


def _drop_request_notifications(s: Session, f: Friendship) -> None:
    """Remove the news about a request that is gone."""
    s.execute(
        delete(Notification).where(
            Notification.user_id == _other(f, f.requested_by),
            Notification.actor_id == f.requested_by,
            Notification.type == "friend_request",
        )
    )


def request_friend(user_id: str, other_id: str) -> str:
    """Ask `other_id` to become friends. If they already asked, both are friends
    at once. Returns the new status."""
    if other_id == user_id:
        raise ApiError(400, "Du kannst dich nicht selbst als Freund anfragen.")
    with db.write_session() as s:
        other = s.get(User, other_id)
        if not other or other.disabled:
            raise ApiError(404, "Unbekanntes Konto")
        f = s.get(Friendship, _pair(user_id, other_id))
        if f and f.status == "accepted":
            raise ApiError(400, "Ihr seid schon befreundet.")
        if f and f.requested_by == user_id:
            raise ApiError(400, "Du hast schon angefragt.")
        if f:
            _accept(s, f, user_id)
            return "accepted"
        a, b = _pair(user_id, other_id)
        s.add(Friendship(user_a=a, user_b=b, requested_by=user_id))
        events._notify(s, other_id, "friend_request", user_id, None)
        return "pending"


def _incoming(s: Session, user_id: str, other_id: str) -> Friendship:
    """The open request of `other_id` to `user_id`."""
    f = s.get(Friendship, _pair(user_id, other_id))
    if not f or f.status != "pending" or f.requested_by != other_id or other_id == user_id:
        raise ApiError(404, NOT_FOUND)
    return f


def accept_friend(user_id: str, other_id: str) -> None:
    with db.write_session() as s:
        _accept(s, _incoming(s, user_id, other_id), user_id)


def decline_friend(user_id: str, other_id: str) -> None:
    with db.write_session() as s:
        f = _incoming(s, user_id, other_id)
        _drop_request_notifications(s, f)
        s.delete(f)


def remove_friend(user_id: str, other_id: str) -> None:
    """Withdraw the own request or end the friendship."""
    with db.write_session() as s:
        f = s.get(Friendship, _pair(user_id, other_id))
        if not f or (f.status == "pending" and f.requested_by != user_id):
            raise ApiError(404, "Nicht befreundet")
        if f.status == "pending":
            _drop_request_notifications(s, f)
        s.delete(f)
