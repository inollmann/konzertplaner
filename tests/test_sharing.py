"""Sharing events between accounts: membership, tags, notes, images, hostile input."""

import io
import json

import pytest
from sqlmodel import SQLModel, select

import db
import main
from events import list_events
from models import EventMember, EventRow, EventTag, Image, Notification, TicketRequest

TOUR = {
    "event_type": "tour",
    "artist": ["Band"],
    "support": ["Op"],
    "tour_name": "T",
    "concerts": [
        {"date": "2026-09-01", "city": "Berlin", "venue": "Arena", "tags": ["tickets"]},
        {"date": "2026-09-02", "city": "Hamburg", "venue": "Halle"},
    ],
}
MEMBERS = ("owner", "friend")
# `asked` has an open ticket request but is not a member; nor is the admin.
OTHERS = ("asked", "stranger", "admin")
ROLES = MEMBERS + OTHERS


def upload(client, content=b"GIF89a"):
    resp = client.post(
        "/api/upload-poster",
        data={"poster": (io.BytesIO(content), "p.png")},
        content_type="multipart/form-data",
    )
    return resp.get_json()["id"]


def events(client):
    return client.get("/api/events").get_json()


class Shared:
    """One event and a client per role."""

    def __init__(self, accounts):
        self.ids = accounts.ids
        self.clients = {n: accounts.join(n) for n in ("owner", "friend", "asked", "stranger")}
        self.clients["admin"] = accounts.admin
        self.owner = self.clients["owner"]
        self.poster = upload(self.owner)
        body = {**TOUR, "poster": self.poster, "note": "geheim", "comment": "Info"}
        self.event = self.owner.post("/api/events", json=body).get_json()
        self.url = f"/api/events/{self.event['id']}"
        self.concert_id = self.event["concerts"][0]["id"]
        assert self.share("friend").status_code == 200
        resp = self.ask("asked")
        assert resp.status_code == 201
        self.event = resp.get_json()

    def share(self, *names):
        ids = [self.ids[n] for n in names]
        return self.owner.post(self.url + "/members", json={"user_ids": ids})

    def ask(self, name, sender="owner", message="Nachricht"):
        body = {"user_id": self.ids[name], "concert_id": self.concert_id, "message": message}
        return self[sender].post(self.url + "/ticket-requests", json=body)

    def __getitem__(self, role):
        return self.clients[role]


@pytest.fixture
def shared(accounts):
    return Shared(accounts)


def names(people):
    return [p["name"] for p in people]


# ── Who may do what ───────────────────────────────────────────────────────────

EVENT_ROUTES = {
    ("PUT", ""): {"tour_name": "Neu"},
    ("DELETE", ""): None,
    ("PUT", "/tags"): {"concert_id": "$concert", "tags": ["watchlist"]},
    ("PUT", "/note"): {"note": "x"},
    ("PUT", "/schedule-picks"): {"picks": ["x"]},
    ("PUT", "/schedule-shared"): {"shared": True},
    ("GET", "/schedule-friends"): None,
    ("POST", "/change"): {"concert_id": "$concert"},
    ("PUT", "/ticket"): {"concert_id": "$concert", "status": "here", "place": "x"},
    ("POST", "/members"): {"user_ids": ["$stranger"]},
    ("POST", "/ticket-requests"): {"user_id": "$stranger", "concert_id": "$concert"},
    ("POST", "/merge"): {"from": "$event"},
}


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize(("method", "suffix"), EVENT_ROUTES)
def test_event_routes(shared, method, suffix, role):
    body = json.dumps(EVENT_ROUTES[method, suffix])
    body = body.replace("$concert", shared.concert_id).replace("$event", shared.event["id"])
    body = json.loads(body.replace("$stranger", shared.ids["stranger"]))
    before = events(shared.owner)
    resp = shared[role].open(shared.url + suffix, method=method, json=body)
    if role in OTHERS:
        assert resp.status_code == 404
        assert resp.get_json() == {"error": "Event nicht gefunden"}
        assert events(shared.owner) == before
    elif suffix == "/merge":
        assert resp.status_code == 400  # an event is no duplicate of itself
    elif suffix == "/change":
        assert resp.status_code == 409  # Eventim has nothing new
    else:
        assert resp.status_code in (200, 201)


def test_event_routes_are_all_covered():
    prefix = "/api/events/<eid>"
    routes = {
        (method, rule.rule.removeprefix(prefix))
        for rule in main.app.url_map.iter_rules()
        if rule.rule.startswith(prefix)
        for method in rule.methods - {"OPTIONS", "HEAD"}
    }
    # Covered in test_setlists.py and (an upload) in test_tickets.py.
    others = {("GET", "/setlists"), ("POST", "/ticket-files")}
    assert routes == {*EVENT_ROUTES, *others}


def test_nothing_leaks_through_any_readable_route(shared):
    """Search the answers of every GET route for content that is not theirs."""
    shared.owner.put(shared.url + "/note", json={"note": "GEHEIMNOTIZ"})
    ticket = {"concert_id": shared.concert_id, "status": "here", "place": "TICKETORT"}
    assert shared.owner.put(shared.url + "/ticket", json=ticket).status_code == 200
    shared.owner.put(shared.url, json={"comment": "GEMEINSAM", "tour_name": "TOURNAME"})
    shared.owner.delete(f"/api/ticket-requests/{shared.event['requests'][0]['id']}")
    assert shared.ask("asked", message="NACHRICHT").status_code == 201
    shared.owner.post("/api/events", json={"event_type": "festival", "name": "PRIVATFEST"})
    shared["asked"].put("/api/account", json={"username": "loginname"})
    secrets = {
        "GEHEIMNOTIZ": {"owner"},
        "TICKETORT": {"owner"},
        "PRIVATFEST": {"owner"},
        "GEMEINSAM": set(MEMBERS),
        "TOURNAME": set(MEMBERS),
        "NACHRICHT": {"owner", "asked"},
        shared.poster: set(MEMBERS),
        shared.event["id"]: {*MEMBERS, "asked"},
        "loginname": {"asked", "admin"},
    }
    urls = ["/api/img/" + shared.poster, "/api/kv/ratings"]
    urls += [
        rule.rule
        for rule in main.app.url_map.iter_rules()
        if "GET" in rule.methods
        and rule.rule.startswith("/api/")
        and "<" not in rule.rule
        and "eventim" not in rule.rule
    ]
    assert "/api/notifications" in urls
    for role in ROLES:
        text = "".join(shared[role].get(url).text for url in urls)
        for secret, readers in secrets.items():
            assert (secret in text) == (role in readers), (role, secret)


def test_request_recipient_sees_only_the_listed_fields(shared):
    (n,) = shared["asked"].get("/api/notifications").get_json()
    assert n["event"] == {
        "id": shared.event["id"],
        "title": "Band",
        "event_type": "tour",
        "date": "2026-09-01",
        "end_date": None,
        "city": "Berlin",
        "venue": "Arena",
        "visible": False,
    }
    assert events(shared["asked"]) == []


def test_members_attendees_and_requests(shared):
    body = {"concert_id": shared.concert_id, "tags": ["watchlist"]}
    shared["friend"].put(shared.url + "/tags", json=body)
    body["tags"] = ["watchlist", "tickets"]
    shared.owner.put(shared.url + "/tags", json=body)
    for role in MEMBERS:
        (ev,) = events(shared[role])
        assert names(ev["members"]) == ["Owner", "Friend"]
        assert ev["members"][0] == {"id": shared.ids["owner"], "name": "Owner", "avatar": None}
        first, second = ev["concerts"]
        assert [(a["name"], a["status"]) for a in first["attendees"]] == [
            ("Owner", "tickets"),
            ("Friend", "watchlist"),
        ]
        assert second["attendees"] == []
        assert "attendees" not in ev
        (req,) = ev["requests"]
        assert (req["from"]["name"], req["to"]["name"]) == ("Owner", "Asked")
        assert req["concert_id"] == shared.concert_id
        assert req.get("message") == ("Nachricht" if role == "owner" else None)
        assert ("message" in req) == (role == "owner")
        assert not {"owner", "access", "shares"} & set(ev)


def test_festival_attendees(client):
    body = {"event_type": "festival", "name": "F", "tags": ["watchlist"]}
    ev = client.post("/api/events", json=body).get_json()
    assert [a["status"] for a in ev["attendees"]] == ["watchlist"]


# ── Members ───────────────────────────────────────────────────────────────────


def test_adding_members(shared):
    resp = shared.share("friend", "stranger", "stranger", "owner")
    assert names(resp.get_json()["members"]) == ["Owner", "Friend", "Stranger"]
    for role in ("friend", "stranger"):  # once each, not again for the existing member
        (n,) = shared[role].get("/api/notifications").get_json()
        assert (n["type"], n["actor"]["name"], n["read"]) == ("share", "Owner", False)
        assert (n["event"]["title"], n["event"]["visible"]) == ("Band", True)
        assert (n["event"]["date"], n["event"]["end_date"]) == ("2026-09-01", "2026-09-02")
        assert n["request"] is None
    assert events(shared["stranger"])[0]["note"] == ""


@pytest.mark.parametrize("user_ids", [None, {}, "x", [1], ["unbekannt"]])
def test_invalid_members(shared, user_ids):
    resp = shared.owner.post(shared.url + "/members", json={"user_ids": user_ids})
    assert resp.status_code == 400
    assert len(events(shared.owner)[0]["members"]) == 2


def test_disabled_account_can_stay_but_not_be_added(shared):
    for role in ("friend", "stranger"):
        url = f"/api/users/{shared.ids[role]}"
        assert shared["admin"].put(url, json={"disabled": True}).status_code == 200
    assert shared.share("friend").status_code == 200
    assert shared.share("stranger").status_code == 400
    assert shared.ask("stranger").status_code == 400
    assert names(shared.owner.get("/api/directory").get_json()) == ["Admin", "Asked"]


def test_removing_an_event_affects_only_oneself(shared):
    rating = {shared.event["id"]: {"Band": 7}, "anderes": {"Band": 3}}
    for role in MEMBERS:
        shared[role].put("/api/kv/ratings", json=rating)
        body = {"concert_id": shared.concert_id, "tags": ["watchlist"]}
        shared[role].put(shared.url + "/tags", json=body)
    assert shared.owner.delete(shared.url).status_code == 200
    assert events(shared.owner) == []
    assert shared.owner.get("/api/kv/ratings").get_json() == {"anderes": {"Band": 3}}
    assert shared.owner.put(shared.url, json={}).status_code == 404

    (ev,) = events(shared["friend"])
    assert names(ev["members"]) == ["Friend"]
    assert names(ev["concerts"][0]["attendees"]) == ["Friend"]
    assert ev["requests"]  # the request stays valid without its sender
    assert shared["friend"].get("/api/kv/ratings").get_json() == rating

    shared["friend"].post(shared.url + "/members", json={"user_ids": [shared.ids["owner"]]})
    (again,) = events(shared.owner)  # starts anew
    assert (again["note"], again["concerts"][0]["tags"]) == ("", [])


def test_last_member_deletes_the_event(shared):
    for role in MEMBERS:
        assert shared[role].delete(shared.url).status_code == 200
    with db.session() as s:
        for model in (EventRow, EventMember, EventTag, TicketRequest, Notification):
            assert s.exec(select(model)).all() == [], model


# ── Notes ─────────────────────────────────────────────────────────────────────


def test_notes_are_personal(shared):
    rev = shared.event["rev"]
    ev = shared["friend"].put(shared.url + "/note", json={"note": " meins "}).get_json()
    assert (ev["note"], ev["comment"], ev["rev"]) == ("meins", "Info", rev)
    ev = shared.owner.put(shared.url, json={"note": "neu", "rev": rev}).get_json()
    assert (ev["note"], ev["rev"]) == ("neu", rev)
    assert events(shared["friend"])[0]["note"] == "meins"
    assert shared.owner.put(shared.url, json={"tour_name": "x"}).get_json()["note"] == "neu"
    assert shared.owner.put(shared.url + "/note", json={}).status_code == 400


# ── Editing shared events ─────────────────────────────────────────────────────


def test_update_keeps_everybodys_own_tags(shared):
    (ev,) = events(shared["friend"])
    assert [c["tags"] for c in ev["concerts"]] == [[], []]
    ev["concerts"][0]["city"] = "Köln"
    ev["concerts"][0]["tags"] = ["watchlist"]
    resp = shared["friend"].put(shared.url, json={**ev, "members": [], "attendees": []})
    assert resp.status_code == 200
    (mine,) = events(shared.owner)
    assert mine["concerts"][0]["city"] == "Köln"
    assert mine["concerts"][0]["tags"] == ["tickets"]
    assert (len(mine["members"]), len(mine["requests"])) == (2, 1)
    with db.session() as s:
        stored = json.dumps(s.exec(select(EventRow)).one().attrs)
    assert "tags" not in stored and "attendees" not in stored


def test_update_without_tags_keeps_them(shared):
    concerts = [{k: v for k, v in c.items() if k != "tags"} for c in shared.event["concerts"]]
    ev = shared.owner.put(shared.url, json={"concerts": concerts}).get_json()
    assert ev["concerts"][0]["tags"] == ["tickets"]


def test_removed_concert_drops_everybodys_tags(shared):
    body = {"concert_id": shared.concert_id, "tags": ["watchlist"]}
    shared["friend"].put(shared.url + "/tags", json=body)
    concerts = shared.event["concerts"][1:]
    assert shared["friend"].put(shared.url, json={"concerts": concerts}).status_code == 200
    with db.session() as s:
        assert s.exec(select(EventTag)).all() == []
        assert s.exec(select(TicketRequest)).all() == []
    assert shared["asked"].get("/api/notifications").get_json() == []


def test_type_change_is_validated_and_keeps_access(shared):
    body = {"event_type": "festival", "name": "Fest", "date": "2026-07-01"}
    bad = {**body, "ticket_link": "javascript:alert(1)", "poster": upload(shared["stranger"])}
    assert shared["friend"].put(shared.url, json=bad).status_code == 400
    assert shared["friend"].put(shared.url, json={**body, "date": "<b>"}).status_code == 400
    resp = shared["friend"].put(shared.url, json={**body, "ticket_link": "javascript:alert(1)"})
    assert resp.status_code == 200
    (ev,) = events(shared.owner)
    assert (ev["event_type"], len(ev["members"]), ev["tags"]) == ("festival", 2, [])
    assert (ev["id"], ev["poster"]) == (shared.event["id"], shared.poster)
    assert ev["ticket_link"] is None
    with db.session() as s:
        assert s.exec(select(EventTag)).all() == []  # the concerts are gone
        assert s.exec(select(TicketRequest)).all() == []


def test_revision_conflict(shared):
    rev = shared.event["rev"]
    assert isinstance(rev, str)
    first = shared["friend"].put(shared.url, json={"tour_name": "A", "rev": rev})
    assert first.status_code == 200
    assert first.get_json()["rev"] != rev
    stale = shared.owner.put(shared.url, json={"tour_name": "B", "rev": rev})
    assert stale.status_code == 409
    assert stale.get_json()["error"]
    assert events(shared.owner)[0]["tour_name"] == "A"
    assert shared.owner.put(shared.url, json={"tour_name": "C"}).status_code == 200
    latest = events(shared["friend"])[0]["rev"]
    # Personal tags do not count as a change of the event.
    body = {"concert_id": shared.concert_id, "tags": []}
    assert shared["friend"].put(shared.url + "/tags", json=body).get_json()["rev"] == latest
    assert shared["friend"].put(shared.url, json={"rev": latest}).status_code == 200


# ── Tags ──────────────────────────────────────────────────────────────────────


def test_tags_are_personal(shared):
    body = {"concert_id": shared.concert_id, "tags": ["watchlist", "unsinn", 1]}
    ev = shared["friend"].put(shared.url + "/tags", json=body).get_json()
    assert [c["tags"] for c in ev["concerts"]] == [["watchlist"], []]
    assert events(shared.owner)[0]["concerts"][0]["tags"] == ["tickets"]
    assert events(shared["friend"])[0]["concerts"][0]["tags"] == ["watchlist"]


def test_invalid_tag_targets(shared, accounts):
    fest = accounts.admin.post("/api/events", json={"event_type": "festival", "name": "F"})
    fest_url = f"/api/events/{fest.get_json()['id']}/tags"
    for body in ({"concert_id": None}, {"concert_id": "x"}, {"concert_id": ""}, {"concert_id": 1}):
        resp = shared.owner.put(shared.url + "/tags", json={**body, "tags": []})
        assert resp.status_code == 400
    assert accounts.admin.put(fest_url, json={"concert_id": "x", "tags": []}).status_code == 400
    assert accounts.admin.put(fest_url, json={"concert_id": None, "tags": "x"}).status_code == 400
    ok = accounts.admin.put(fest_url, json={"concert_id": None, "tags": ["tickets"]})
    assert ok.get_json()["tags"] == ["tickets"]


# ── Images ────────────────────────────────────────────────────────────────────


def test_image_access(shared):
    expected = {role: 200 if role in MEMBERS else 404 for role in ROLES}
    for role, status in expected.items():
        resp = shared[role].get(f"/api/img/{shared.poster}")
        assert resp.status_code == status, role
        assert resp.headers["X-Content-Type-Options"] == "nosniff"
    shared["friend"].delete(shared.url)
    assert shared["friend"].get(f"/api/img/{shared.poster}").status_code == 404


def test_unreadable_images_cannot_be_referenced(shared):
    stranger = shared["stranger"]
    fest = {"event_type": "festival", "name": "F"}
    for body in ({**fest, "poster": shared.poster}, {**fest, "logo": shared.poster}):
        assert stranger.post("/api/events", json=body).status_code == 400
    for key in ("logo", "photo", "logo_mono"):
        resp = stranger.post("/api/artists", json={"name": "X", key: shared.poster})
        assert resp.status_code == 400
    own = stranger.post("/api/events", json=fest).get_json()["id"]
    resp = stranger.put(f"/api/events/{own}", json={"poster": shared.poster})
    assert resp.status_code == 400
    assert stranger.get(f"/api/img/{shared.poster}").status_code == 404


def test_catalogue_images_are_public_to_accounts(shared):
    logo = upload(shared["stranger"])
    assert shared["friend"].get(f"/api/img/{logo}").status_code == 404
    shared["stranger"].post("/api/artists", json={"name": "X", "logo": logo})
    assert shared["friend"].get(f"/api/img/{logo}").status_code == 200


def test_editor_keeps_foreign_image_and_owner_sees_editors_image(shared):
    (ev,) = events(shared["friend"])
    assert shared["friend"].put(shared.url, json=ev).get_json()["poster"] == shared.poster
    new = upload(shared["friend"])
    assert shared["friend"].put(shared.url, json={"poster": new}).status_code == 200
    assert shared.owner.get(f"/api/img/{new}").status_code == 200


# ── Deleting accounts ─────────────────────────────────────────────────────────


def test_deleting_an_account(shared):
    admin, friend = shared["admin"], shared["friend"]
    poster, logo, unused = (upload(friend, c) for c in (b"GIF89aposter", b"GIF89alogo", b"GIF89a"))
    friend.put(shared.url, json={"poster": poster})
    friend.post("/api/artists", json={"name": "X", "logo": logo, "followed": True})
    friend.post("/api/events", json={"event_type": "festival", "name": "Weg"})
    friend.put("/api/kv/ratings", json={"a": {"x": 1}})
    avatar = {"avatar": (io.BytesIO(b"\x89PNG\r\n\x1a\n"), "a")}
    friend.post("/api/account/avatar", data=avatar)
    shared.ask("friend")
    shared.ask("stranger", sender="friend")
    uid = shared.ids["friend"]

    assert admin.delete(f"/api/users/{uid}").status_code == 200
    assert friend.get("/api/events").status_code == 401
    (ev,) = events(shared.owner)
    assert names(ev["members"]) == ["Owner"]
    assert [r["to"]["name"] for r in ev["requests"]] == ["Asked"]
    assert shared["stranger"].get("/api/notifications").get_json() == []
    assert shared.owner.get(f"/api/img/{poster}").data == b"GIF89aposter"
    assert shared["stranger"].get(f"/api/img/{logo}").data == b"GIF89alogo"
    assert admin.get(f"/api/img/{poster}").status_code == 404  # still not the admin's business
    with db.session() as s:
        assert str(unused) not in {str(i) for i in s.exec(select(Image.id))}
        assert not s.exec(select(Image).where(Image.kind == "avatar")).all()
        for table in SQLModel.metadata.sorted_tables:
            for row in s.execute(table.select()).mappings():
                assert uid not in row.values(), table.name


def test_deleting_the_last_member_deletes_the_event(shared):
    shared["friend"].delete(shared.url)
    assert shared["admin"].delete(f"/api/users/{shared.ids['owner']}").status_code == 200
    with db.session() as s:
        for model in (EventRow, EventMember, EventTag, TicketRequest, Notification, Image):
            assert s.exec(select(model)).all() == []


# ── Hostile input ─────────────────────────────────────────────────────────────


def create(client, **fields):
    return client.post("/api/events", json={**TOUR, **fields})


def test_hostile_ids_are_replaced(client):
    concert = TOUR["concerts"][0]
    bad = ["');alert(1)//", "x" * 65, "", 5, None, "a b"]
    ev = create(client, id="');alert(1)//").get_json()
    assert ev["id"].replace("-", "").isalnum()
    url = f"/api/events/{ev['id']}"
    concerts = [{**concert, "id": i} for i in [*bad, "gut_1", "gut_1"]]
    ids = [c["id"] for c in client.put(url, json={"concerts": concerts}).get_json()["concerts"]]
    assert "gut_1" in ids
    assert len(set(ids)) == len(ids)
    assert not set(ids) & set(bad)


def test_client_cannot_choose_an_existing_event_id(shared):
    ev = create(shared["stranger"], id=shared.event["id"]).get_json()
    assert ev["id"] != shared.event["id"]


@pytest.mark.parametrize(
    ("link", "expected"),
    [
        ("https://www.eventim.de/x?a=1&b=2", "https://www.eventim.de/x?a=1&b=2"),
        ("HTTP://example.org", "HTTP://example.org"),
        ("javascript:alert(1)", None),
        (" java\nscript:alert(1)", None),
        ("data:text/html,x", None),
        ("//example.org", None),
        ("https://", None),
        ("https://x/\"onclick='alert(1)'", None),
        ("http://[", None),
        (5, None),
    ],
)
def test_ticket_links(client, link, expected):
    concert = {**TOUR["concerts"][0], "ticket_link": link}
    assert create(client, concerts=[concert]).get_json()["concerts"][0]["ticket_link"] == expected


@pytest.mark.parametrize(
    "value", ["01.09.2026", "2026-13-01", "2026-9-1", "20260901", "<b>", 5, []]
)
@pytest.mark.parametrize("field", ["date", "end_date"])
def test_invalid_dates_are_rejected(client, field, value):
    concert = {**TOUR["concerts"][0], field: value}
    assert create(client, concerts=[concert]).status_code == 400
    fest = {"event_type": "festival", "name": "F", field: value}
    assert client.post("/api/events", json=fest).status_code == 400
    assert events(client) == []


def test_wrong_types_are_dropped(client):
    concert = {
        "date": "2026-09-01",
        "city": {"x": 1},
        "venue": ["y"],
        "time": 5,
        "price": "<b>12,50 €",
        "support_present": ["Op", 1, None, {"a": 1}],
        "tags": {"tickets": 1},
    }
    ev = create(
        client,
        artist=["Band", {"x": 1}, 7],
        support="Op",
        tour_name=["x"],
        comment={"a": 1},
        poster="../../etc/passwd",
        concerts=[concert],
    ).get_json()
    assert (ev["artist"], ev["support"]) == (["Band"], ["Op"])
    assert (ev["tour_name"], ev["comment"], ev["poster"]) == ("", "", None)
    c = ev["concerts"][0]
    assert (c["city"], c["venue"], c["time"], c["price"]) == ("", "", None, "12,50")
    assert (c["support_present"], c["tags"]) == (["Op"], [])


def test_control_characters_are_removed(client):
    ev = create(client, artist=["A\x00\x1b\ud800B 👩‍🎤"], comment="a\nb\x00").get_json()
    assert (ev["artist"], ev["comment"]) == (["AB 👩‍🎤"], "a\nb")


@pytest.mark.parametrize("body", [[], "x", 5, {"concerts": "x"}, {"concerts": ["x"]}])
def test_invalid_bodies(client, body):
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 400
    assert resp.get_json()["error"]


def test_framework_errors_are_german_json(client):
    assert client.get("/api/unsinn").get_json() == {"error": "Nicht gefunden"}
    assert client.patch("/api/events").get_json() == {"error": "Methode nicht erlaubt"}
    assert client.post("/api/events", data="x").get_json() == {"error": "JSON erwartet"}


def test_listing_events_needs_a_constant_number_of_queries(shared, accounts):
    from sqlalchemy import event

    def count():
        statements = []

        def record(*args):
            statements.append(args[2])

        event.listen(db.engine, "before_cursor_execute", record)
        list_events(shared.ids["owner"])
        event.remove(db.engine, "before_cursor_execute", record)
        return len(statements)

    before = count()
    for i in range(5):
        accounts.join(f"gast{i}")
        eid = create(shared.owner, concerts=[{"id": "c", "tags": ["tickets"]}]).get_json()["id"]
        url = f"/api/events/{eid}"
        shared.owner.post(url + "/members", json={"user_ids": [accounts.ids[f"gast{i}"]]})
        body = {"user_id": accounts.ids[f"gast{i}"], "concert_id": "c"}
        assert shared.owner.post(url + "/ticket-requests", json=body).status_code == 201
    assert count() == before
