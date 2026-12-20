"""Ticket requests, notifications, merging duplicate events and parallel access."""

import uuid
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from threading import Barrier

import pytest
from sqlmodel import func, select

import auth
import db
import events
import main
import upgrade
from models import EventMember, EventRow, Notification, TicketRequest
from validation import ApiError

CONCERTS = [
    {"id": "c1", "date": "2026-09-01", "city": "Köln", "venue": "Palladium"},
    {"id": "c2", "date": "2026-09-02", "city": "Berlin", "venue": "Arena"},
]
FEST = {"event_type": "festival", "name": "Fest", "date": "2026-07-01", "end_date": "2026-07-03"}


def tour(client, *concerts, **fields):
    body = {"event_type": "tour", "artist": ["Band"], "concerts": list(concerts or CONCERTS)}
    resp = client.post("/api/events", json={**body, **fields})
    assert resp.status_code == 201
    return resp.get_json()


def own_events(client):
    return client.get("/api/events").get_json()


def inbox(client):
    return client.get("/api/notifications").get_json()


class People:
    def __init__(self, accounts):
        self.ids = accounts.ids
        self.ann, self.bob, self.eve = (accounts.join(n) for n in ("ann", "bob", "eve"))

    def ask(self, ev, to="bob", concert_id="c1", sender=None, **fields):
        body = {"user_id": self.ids[to], "concert_id": concert_id, **fields}
        return (sender or self.ann).post(f"/api/events/{ev['id']}/ticket-requests", json=body)


@pytest.fixture
def people(accounts):
    return People(accounts)


def answer(client, request_id, action="accept", **body):
    return client.post(f"/api/ticket-requests/{request_id}/{action}", json=body)


# ── Requests ──────────────────────────────────────────────────────────────────


def test_accepting_adds_the_event(people):
    ev = tour(people.ann, comment="Info", note="geheim")
    (req,) = people.ask(ev, message=" Hab eins für dich ").get_json()["requests"]
    assert own_events(people.bob) == []
    (n,) = inbox(people.bob)
    assert (n["type"], n["read"], n["actor"]["name"]) == ("ticket_request", False, "Ann")
    assert n["request"] == {
        "id": req["id"],
        "status": "pending",
        "message": "Hab eins für dich",
        "concert_id": "c1",
    }

    resp = answer(people.bob, req["id"])
    assert resp.status_code == 200
    mine = resp.get_json()
    assert own_events(people.bob) == [mine]
    assert [c["tags"] for c in mine["concerts"]] == [["tickets"], []]
    assert (mine["comment"], mine["note"], mine["requests"]) == ("Info", "", [])
    (n,) = inbox(people.bob)
    assert (n["read"], n["request"]["status"], n["event"]["visible"]) == (True, "accepted", True)
    (n,) = inbox(people.ann)
    assert (n["type"], n["actor"]["name"], n["read"]) == ("ticket_accepted", "Bob", False)
    assert own_events(people.ann)[0]["concerts"][0]["attendees"][0]["name"] == "Bob"
    for action in ("accept", "decline"):
        assert answer(people.bob, req["id"], action).status_code == 409
    assert people.ann.delete(f"/api/ticket-requests/{req['id']}").status_code == 409


def test_declining_changes_nothing_else(people):
    ev = tour(people.ann)
    (req,) = people.ask(ev).get_json()["requests"]
    assert answer(people.bob, req["id"], "decline").status_code == 200
    assert own_events(people.bob) == []
    assert own_events(people.ann) == [ev]
    assert inbox(people.ann)[0]["type"] == "ticket_declined"
    assert people.ask(ev).status_code == 201  # may be asked again


def test_accepting_keeps_the_watchlist_tag_of_a_member(people):
    fest = people.ann.post("/api/events", json=FEST).get_json()
    people.ann.post(f"/api/events/{fest['id']}/members", json={"user_ids": [people.ids["bob"]]})
    url = f"/api/events/{fest['id']}/tags"
    people.bob.put(url, json={"concert_id": None, "tags": ["watchlist"]})
    (req,) = people.ask(fest, concert_id=None).get_json()["requests"]
    assert req["concert_id"] is None
    assert inbox(people.bob)[0]["event"]["end_date"] == "2026-07-03"
    ev = people.bob.post(f"/api/ticket-requests/{req['id']}/accept").get_json()  # no body
    assert ev["tags"] == ["tickets", "watchlist"]
    assert [a["status"] for a in ev["attendees"]] == ["tickets"]
    assert people.ask(fest, concert_id="").status_code == 400  # has a ticket already


def test_invalid_requests(people):
    ev = tour(people.ann)
    assert people.ask(ev, to="ann").status_code == 400
    assert people.ask(ev, concert_id="x").status_code == 400
    assert people.ask(ev, concert_id=None).status_code == 400
    assert people.ask(ev, concert_id=5).status_code == 400
    assert people.ask(ev, user_id="unbekannt").status_code == 400
    assert people.ask(ev, user_id=None).status_code == 400
    assert people.ask(ev, message="x" * 301).status_code == 400
    assert people.ask(ev, message="x" * 300).status_code == 201
    assert people.ask(ev).status_code == 409
    assert people.ask(ev, concert_id="c2").status_code == 201


def test_requests_belong_to_sender_and_recipient(people):
    ev = tour(people.ann)
    people.ann.post(f"/api/events/{ev['id']}/members", json={"user_ids": [people.ids["eve"]]})
    (req,) = people.ask(ev).get_json()["requests"]
    url = f"/api/ticket-requests/{req['id']}"
    for client in (people.ann, people.eve):
        assert answer(client, req["id"]).status_code == 404
        assert answer(client, req["id"], "decline").status_code == 404
    for client in (people.bob, people.eve):
        assert client.delete(url).status_code == 404
    assert people.ann.delete(url).status_code == 200
    assert inbox(people.bob) == []
    assert answer(people.bob, req["id"]).status_code == 404
    assert own_events(people.ann)[0]["requests"] == []


def test_request_survives_the_sender_leaving(people):
    ev = tour(people.ann)
    people.ann.post(f"/api/events/{ev['id']}/members", json={"user_ids": [people.ids["eve"]]})
    (req,) = people.ask(ev).get_json()["requests"]
    people.ann.delete(f"/api/events/{ev['id']}")
    assert answer(people.bob, req["id"]).status_code == 200
    (n,) = inbox(people.ann)
    assert (n["type"], n["event"]["visible"]) == ("ticket_accepted", False)

    (req,) = people.ask(ev, to="ann", sender=people.eve).get_json()["requests"]
    for client in (people.bob, people.eve):
        client.delete(f"/api/events/{ev['id']}")
    assert answer(people.ann, req["id"]).status_code == 404  # the event is gone
    assert inbox(people.ann) == []


# ── Notifications ─────────────────────────────────────────────────────────────


def test_marking_as_read(people):
    for _ in range(3):
        ev = tour(people.ann)
        people.ann.post(f"/api/events/{ev['id']}/members", json={"user_ids": [people.ids["bob"]]})
    newest = inbox(people.bob)[0]
    assert newest["event"]["id"] == ev["id"]
    url = "/api/notifications/read"
    assert people.eve.post(url, json={"ids": [newest["id"]]}).status_code == 200
    assert [n["read"] for n in inbox(people.bob)] == [False] * 3
    people.bob.post(url, json={"ids": [newest["id"], "x"]})
    assert [n["read"] for n in inbox(people.bob)] == [True, False, False]
    for body in ({}, {"ids": "x"}, {"ids": [1]}):
        assert people.bob.post(url, json=body).status_code == 400
    people.bob.post(url, json={"ids": None})
    assert all(n["read"] for n in inbox(people.bob))


def test_notifications_are_limited(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    ev = tour(people.ann)
    (req,) = people.ask(ev).get_json()["requests"]  # the oldest one
    with db.write_session() as s:
        for i in range(99):
            s.add(Notification(id=f"n{i}", user_id=bob, type="share", actor_id=ann, read=i == 50))
    for _ in range(2):
        with db.write_session() as s:
            events._notify(s, bob, "share", ann, ev["id"])
    left = {n["id"]: n for n in inbox(people.bob)}
    assert len(left) == 100
    assert not {"n50", "n0"} & set(left)  # first the read one, then the oldest
    assert req["id"] in {n["request"]["id"] for n in left.values() if n["request"]}


def test_notification_query_count_is_constant(people):
    from sqlalchemy import event

    def count():
        statements = []
        event.listen(db.engine, "before_cursor_execute", lambda *a: statements.append(a[2]))
        events.list_notifications(people.ids["bob"])
        return len(statements)

    people.ask(tour(people.ann))
    before = count()
    for _ in range(4):
        people.ask(tour(people.ann))
    assert len(inbox(people.bob)) == 5
    assert count() == before


# ── Merging duplicates ────────────────────────────────────────────────────────


def merge(client, target, source):
    return client.post(f"/api/events/{target['id']}/merge", json={"from": source["id"]})


def test_accept_and_merge(people):
    """Both planned the same tour; Bob's own event is merged into Ann's."""
    shared = tour(people.ann, CONCERTS[0], comment="Anns Info")
    own = tour(
        people.bob,
        {
            **CONCERTS[0],
            "id": "x1",
            "venue": "Palladium Köln",
            "price": 40,
            "tags": ["watchlist"],
        },
        {**CONCERTS[1], "id": "x2", "tags": ["tickets"]},
        artist=["Andere", "BAND"],
        comment="Bobs Info",
        note="Bobs Notiz",
    )
    people.bob.put("/api/kv/ratings", json={own["id"]: {"Band": 8}})
    (req,) = people.ask(shared).get_json()["requests"]
    assert inbox(people.bob)[0]["duplicates"] == [{"id": own["id"], "title": "Andere + Band"}]
    for_eve = people.ask(own, to="eve", concert_id="x2", sender=people.bob).get_json()["requests"]

    resp = answer(people.bob, req["id"], merge_from=own["id"])
    assert resp.status_code == 200
    (ev,) = own_events(people.bob)
    assert ev == resp.get_json()
    assert ev["id"] == shared["id"]
    first, second = ev["concerts"]
    assert (first["id"], first["tags"], first["price"]) == ("c1", ["tickets", "watchlist"], 40)
    assert (second["id"], second["tags"], second["venue"]) == ("x2", ["tickets"], "Arena")
    assert second["tour_id"] == shared["id"]
    assert (ev["artist"], ev["comment"]) == (["Band"], "Anns Info")
    assert ev["note"] == "Bobs Notiz\n\nBobs Info"
    assert people.bob.get("/api/kv/ratings").get_json() == {shared["id"]: {"Band": 8}}

    (anns,) = own_events(people.ann)
    assert anns["note"] == ""
    assert "Bobs" not in str(anns)
    assert anns["concerts"][1]["tags"] == []
    # The request from the merged event is still open, now for the other one.
    assert [r["id"] for r in anns["requests"]] == [for_eve[0]["id"]]
    assert inbox(people.eve)[0]["event"]["id"] == shared["id"]
    assert answer(people.eve, for_eve[0]["id"]).get_json()["concerts"][1]["tags"] == ["tickets"]


def test_failed_merge_does_not_accept(people):
    shared = tour(people.ann)
    other = tour(people.bob, artist=["Andere"])
    (req,) = people.ask(shared).get_json()["requests"]
    assert inbox(people.bob)[0]["duplicates"] == []
    assert answer(people.bob, req["id"], merge_from=other["id"]).status_code == 400
    assert answer(people.bob, req["id"], merge_from=5).status_code == 400
    assert own_events(people.bob) == [other]
    assert inbox(people.bob)[0]["request"]["status"] == "pending"


def test_merge_leaves_the_source_to_its_other_members(people):
    source, target = tour(people.ann, comment="Alt"), tour(people.ann, CONCERTS[0])
    for ev, who in ((source, "bob"), (target, "eve")):
        url = f"/api/events/{ev['id']}/members"
        people.ann.post(url, json={"user_ids": [people.ids[who]]})
    people.ask(source, to="eve", concert_id="c2")
    before = own_events(people.bob)[0]
    merged = merge(people.ann, target, source).get_json()
    assert len(merged["concerts"]) == 2
    assert merged["requests"] == []  # stays with the source
    (bobs,) = own_events(people.bob)
    assert [m["name"] for m in bobs["members"]] == ["Bob"]
    assert bobs["concerts"] == before["concerts"]
    assert len(bobs["requests"]) == 1
    assert own_events(people.eve)[0]["comment"] == ""


def test_merging_festivals(people):
    body = {**FEST, "tags": ["tickets"], "price": 99, "ticket_link": "https://a.de", "note": "1"}
    target = people.ann.post("/api/events", json={**FEST, "price": 50, "note": "2"}).get_json()
    source = people.ann.post("/api/events", json={**body, "name": "FEST "}).get_json()
    people.ann.put("/api/kv/ratings", json={source["id"]: {"A": 1, "B": 2}, target["id"]: {"A": 5}})
    ev = merge(people.ann, target, source).get_json()
    assert (ev["price"], ev["ticket_link"], ev["tags"]) == (50, "https://a.de", ["tickets"])
    assert ev["note"] == "2\n\n1"
    ratings = people.ann.get("/api/kv/ratings").get_json()
    assert ratings == {target["id"]: {"A": 5, "B": 2}}


def test_merge_needs_two_own_duplicates(people):
    ev = tour(people.ann)
    cases = [
        (tour(people.ann, artist=["Andere"]), 400),
        (tour(people.ann, {**CONCERTS[0], "date": "2026-10-01"}), 400),
        (tour(people.ann, {**CONCERTS[0], "city": "Wien"}), 400),
        (tour(people.ann, {"date": "2026-09-01"}), 400),
        (people.ann.post("/api/events", json=FEST).get_json(), 400),
        (tour(people.bob), 404),
        (ev, 400),
    ]
    for other, status in cases:
        assert merge(people.ann, ev, other).status_code == status
        assert merge(people.ann, other, ev).status_code == status
    assert merge(people.eve, ev, ev).status_code == 404
    assert len(own_events(people.ann)) == 6


# ── Parallel requests (on a real database file) ───────────────────────────────

WORKERS = 8


@pytest.fixture
def file_db(tmp_path, monkeypatch):
    engine = db._make_engine(f"sqlite:///{tmp_path / 'x.db'}")
    monkeypatch.setattr(db, "engine", engine)
    upgrade.init_db()
    auth.configure_auth(main.app, None)
    ids = [db.find_user("admin").id]
    for name in ("bob", "eve"):
        db.create_user_invite(name)
        ids.append(db.redeem_user_invite(name, "x", username=name, first_name=name).id)
    yield ids
    engine.dispose()


def in_parallel(*jobs):
    """Run all jobs at the same moment; returns their status codes, sorted."""
    barrier = Barrier(len(jobs))

    def run(job):
        barrier.wait()
        try:
            job()
            return 200
        except ApiError as e:
            return e.status

    with ThreadPoolExecutor(len(jobs)) as pool:
        return sorted(pool.map(run, jobs))


def count(model):
    with db.session() as s:
        return s.exec(select(func.count()).select_from(model)).one()


def new_event(user_id, **fields):
    data = {"event_type": "tour", "artist": ["Band"], "concerts": CONCERTS, **fields}
    return events.create_event(data, user_id)


def test_parallel_updates_with_the_same_revision(file_db):
    ev = new_event(file_db[0])
    jobs = [
        lambda i=i: events.update_event(
            ev.id, file_db[0], {"tour_name": f"T{i}", "rev": ev.meta["rev"]}
        )
        for i in range(WORKERS)
    ]
    assert in_parallel(*jobs) == [200] + [409] * (WORKERS - 1)


def test_parallel_requests_for_the_same_ticket(file_db):
    admin, bob, _ = file_db
    ev = new_event(admin)

    def ask():
        events.create_ticket_request(ev.id, admin, bob, "c1", "")

    assert in_parallel(*[ask] * WORKERS) == [200] + [409] * (WORKERS - 1)
    assert count(TicketRequest) == count(Notification) == 1


def test_database_refuses_a_second_open_request(file_db):
    from sqlalchemy.exc import IntegrityError

    def add(status):
        with db.write_session() as s:
            s.add(TicketRequest(event_id="e", to_user="u", status=status))

    for status in ("declined", "declined", "pending"):
        add(status)
    with pytest.raises(IntegrityError):
        add("pending")


def test_parallel_answers(file_db):
    admin, bob, _ = file_db
    for _ in range(5):
        ev = new_event(admin)
        rid = events.create_ticket_request(ev.id, admin, bob, "c1", "").meta["requests"][0]["id"]
        jobs = [partial(events.accept_ticket_request, rid, bob)] * 3
        jobs += [partial(events.decline_ticket_request, rid, bob)] * 3
        assert in_parallel(*jobs) == [200] + [409] * 5
        (n, *_) = events.list_notifications(admin)
        accepted = any(e.id == ev.id for e in events.list_events(bob))
        assert n["type"] == ("ticket_accepted" if accepted else "ticket_declined")


def test_last_member_leaves_while_another_is_added(file_db):
    """Either the new member has the event, or it is gone entirely."""
    admin, bob, _ = file_db
    for _ in range(10):
        ev = new_event(admin)
        result = in_parallel(
            partial(events.leave_event, ev.id, admin),
            partial(events.add_members, ev.id, admin, [bob]),
        )
        kept = [e.id for e in events.list_events(bob)]
        assert (result, kept) in (([200, 200], [ev.id]), ([200, 404], []))
        assert count(EventRow) == count(EventMember) == len(kept)
        if kept:
            events.leave_event(ev.id, bob)
        assert count(EventRow) == 0


def test_last_member_leaves_while_a_request_is_accepted(file_db):
    admin, bob, _ = file_db
    for _ in range(10):
        ev = new_event(admin)
        rid = events.create_ticket_request(ev.id, admin, bob, "c1", "").meta["requests"][0]["id"]
        in_parallel(
            partial(events.leave_event, ev.id, admin),
            partial(events.accept_ticket_request, rid, bob),
        )
        assert count(EventRow) == count(EventMember) == len(events.list_events(bob))
        for e in events.list_events(bob):
            events.leave_event(e.id, bob)
        assert count(TicketRequest) == 0


def test_parallel_merges(file_db):
    admin = file_db[0]
    a, b = new_event(admin), new_event(admin)
    statuses = in_parallel(
        lambda: events.merge_event(a.id, b.id, admin), lambda: events.merge_event(b.id, a.id, admin)
    )
    assert statuses == [200, 404]
    assert count(EventRow) == count(EventMember) == 1


def test_parallel_creation_makes_no_duplicates(file_db):
    admin = file_db[0]
    spellings = ["Band", "BAND", "band", "bAnd", "Neue", "NEUE", "neue", "nEue"]
    jobs = [lambda n=n: new_event(admin, artist=[n]) for n in spellings]
    assert in_parallel(*jobs) == [200] * len(spellings)
    artists = [a.name for a in main.list_artists(admin)]
    assert len(artists) == 2
    assert {e.artist[0] for e in events.list_events(admin)} == set(artists)
    assert len(main.list_venues()) == 2


def test_unknown_ids(people):
    assert answer(people.bob, str(uuid.uuid4())).status_code == 404
    assert people.bob.delete("/api/ticket-requests/x").status_code == 404
