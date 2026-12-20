"""Sharing events between accounts: access rights, tags, images, hostile input."""

import base64
import io
import json

import pytest
from sqlmodel import select

import db
from models import EventRow, EventShare, EventTag, Image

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
ROLES = ("owner", "edit", "view", "stranger", "admin")


def upload(client, content=b"PNG"):
    resp = client.post(
        "/api/upload-poster",
        data={"poster": (io.BytesIO(content), "p.png")},
        content_type="multipart/form-data",
    )
    return resp.get_json()["id"]


def events(client):
    return client.get("/api/events").get_json()


class Shared:
    """One event and a client per role. The admin is an unrelated account here."""

    def __init__(self, accounts):
        self.ids = accounts.ids
        self.clients = {name: accounts.join(name) for name in ("owner", "edit", "view", "stranger")}
        self.clients["admin"] = accounts.admin
        self.owner = self.clients["owner"]
        self.poster = upload(self.owner)
        self.event = self.owner.post("/api/events", json={**TOUR, "poster": self.poster}).get_json()
        self.url = f"/api/events/{self.event['id']}"
        self.concert_id = self.event["concerts"][0]["id"]
        resp = self.share(edit=True, view=False)
        assert resp.status_code == 200
        self.event = resp.get_json()

    def share(self, **access):
        shares = [{"user_id": self.ids[n], "can_edit": e} for n, e in access.items()]
        return self.owner.put(self.url + "/shares", json={"shares": shares})

    def __getitem__(self, role):
        return self.clients[role]


@pytest.fixture
def shared(accounts):
    return Shared(accounts)


# ── Authorization matrix ──────────────────────────────────────────────────────

# Expected status per role, in the order of ROLES.
MATRIX = {
    ("PUT", ""): (200, 200, 403, 404, 404),
    ("DELETE", ""): (200, 403, 403, 404, 404),
    ("PUT", "/tags"): (200, 200, 200, 404, 404),
    ("PUT", "/shares"): (200, 403, 403, 404, 404),
    ("DELETE", "/share"): (400, 200, 200, 404, 404),
    ("GET", "/invite"): (200, 200, 200, 404, 404),
}


@pytest.mark.parametrize("role", ROLES)
@pytest.mark.parametrize(("method", "suffix"), MATRIX)
def test_event_routes(shared, method, suffix, role):
    body = {
        "": {"tour_name": "Neu"},
        "/tags": {"concert_id": shared.concert_id, "tags": ["watchlist"]},
        "/shares": {"shares": []},
    }.get(suffix)
    expected = MATRIX[method, suffix][ROLES.index(role)]
    before = events(shared.owner)
    resp = shared[role].open(shared.url + suffix, method=method, json=body)
    assert resp.status_code == expected
    if expected >= 400:
        assert resp.get_json()["error"]
        assert events(shared.owner) == before


def test_matrix_covers_every_event_route():
    import main

    prefix = "/api/events/<eid>"
    routes = {
        (method, rule.rule.removeprefix(prefix))
        for rule in main.app.url_map.iter_rules()
        if rule.rule.startswith(prefix)
        for method in rule.methods - {"OPTIONS", "HEAD"}
    }
    assert routes == set(MATRIX)


def test_visibility_and_access_level(shared):
    for role in ("owner", "edit", "view"):
        (ev,) = events(shared[role])
        assert ev["access"] == role
        assert ev["owner"] == {"id": shared.ids["owner"], "name": "Owner"}
        assert ("shares" in ev) == (role == "owner")
    for role in ("stranger", "admin"):
        assert events(shared[role]) == []
    assert shared.event["shares"] == [
        {"user_id": shared.ids["edit"], "name": "Edit", "can_edit": True},
        {"user_id": shared.ids["view"], "name": "View", "can_edit": False},
    ]


def test_derived_names_only_from_visible_events(shared):
    for role in ROLES:
        visible = role in ("owner", "edit", "view")
        client = shared[role]
        assert ("Band" in client.get("/api/bands").get_json()) == visible
        for url in ("/api/venues", "/api/artists", "/api/venues-catalogue"):
            assert bool(client.get(url).get_json()) == visible, (role, url)


# ── Managing shares ───────────────────────────────────────────────────────────


def test_unsharing_revokes_access_and_removes_tags(shared):
    for role in ("owner", "edit", "view"):
        body = {"concert_id": shared.concert_id, "tags": ["watchlist"]}
        assert shared[role].put(shared.url + "/tags", json=body).status_code == 200
    resp = shared.share(edit=False)
    assert [s["can_edit"] for s in resp.get_json()["shares"]] == [False]
    assert events(shared["view"]) == []
    assert shared["edit"].put(shared.url, json={"tour_name": "x"}).status_code == 403
    with db.session() as s:
        tagged = set(s.exec(select(EventTag.user_id)))
    assert tagged == {shared.ids["owner"], shared.ids["edit"]}

    shared.share(view=False)  # shared again: starts without tags
    assert events(shared["view"])[0]["concerts"][0]["tags"] == []


def test_leaving_affects_only_oneself(shared):
    shared["view"].delete(shared.url + "/share")
    assert events(shared["view"]) == []
    (ev,) = events(shared.owner)
    assert [s["name"] for s in ev["shares"]] == ["Edit"]


def test_invalid_shares(shared):
    uid = shared.ids["view"]
    for shares in (
        None,
        {},
        ["x"],
        [{}],
        [{"user_id": 1}],
        [{"user_id": uid, "can_edit": "true"}],
        [{"user_id": "unbekannt"}],
        [{"user_id": shared.ids["owner"]}],
    ):
        resp = shared.owner.put(shared.url + "/shares", json={"shares": shares})
        assert resp.status_code == 400, shares
    assert events(shared.owner)[0]["shares"] == shared.event["shares"]


def test_disabled_account_can_stay_but_not_be_added(shared):
    def disable(role):
        url = f"/api/users/{shared.ids[role]}"
        assert shared["admin"].put(url, json={"disabled": True}).status_code == 200

    disable("view")
    disable("stranger")
    assert shared.share(edit=True, view=True).status_code == 200
    assert shared.share(stranger=True).status_code == 400
    names = {u["name"] for u in shared.owner.get("/api/directory").get_json()}
    assert names == {"Admin", "Edit"}


def test_delete_cleans_up(shared):
    assert shared.owner.delete(shared.url).status_code == 200
    with db.session() as s:
        for model in (EventRow, EventShare, EventTag):
            assert s.exec(select(model)).all() == []


# ── Editing shared events ─────────────────────────────────────────────────────


def test_editor_update_keeps_owner_and_personal_tags(shared):
    (ev,) = events(shared["edit"])
    assert [c["tags"] for c in ev["concerts"]] == [[], []]
    ev["concerts"][0]["city"] = "Köln"
    ev["concerts"][0]["tags"] = ["watchlist"]
    resp = shared["edit"].put(shared.url, json={**ev, "owner_id": shared.ids["edit"]})
    assert resp.status_code == 200
    assert resp.get_json()["access"] == "edit"
    (mine,) = events(shared.owner)
    assert mine["access"] == "owner"
    assert mine["concerts"][0]["city"] == "Köln"
    assert mine["concerts"][0]["tags"] == ["tickets"]
    assert len(mine["shares"]) == 2
    with db.session() as s:
        assert "tags" not in json.dumps(s.exec(select(EventRow)).one().attrs)


def test_update_without_tags_keeps_them(shared):
    concerts = [{k: v for k, v in c.items() if k != "tags"} for c in shared.event["concerts"]]
    ev = shared.owner.put(shared.url, json={"concerts": concerts}).get_json()
    assert ev["concerts"][0]["tags"] == ["tickets"]


def test_removed_concert_drops_everybodys_tags(shared):
    body = {"concert_id": shared.concert_id, "tags": ["watchlist"]}
    shared["view"].put(shared.url + "/tags", json=body)
    concerts = shared.event["concerts"][1:]
    assert shared["edit"].put(shared.url, json={"concerts": concerts}).status_code == 200
    with db.session() as s:
        assert s.exec(select(EventTag)).all() == []


def test_type_change_is_validated_and_keeps_access(shared):
    body = {"event_type": "festival", "name": "Fest", "date": "2026-07-01"}
    bad = {**body, "ticket_link": "javascript:alert(1)", "poster": upload(shared["stranger"])}
    assert shared["view"].put(shared.url, json=body).status_code == 403
    assert shared["edit"].put(shared.url, json=bad).status_code == 400
    assert shared["edit"].put(shared.url, json={**body, "date": "<b>"}).status_code == 400
    resp = shared["edit"].put(shared.url, json={**body, "ticket_link": "javascript:alert(1)"})
    assert resp.status_code == 200
    (ev,) = events(shared.owner)
    assert (ev["event_type"], ev["access"], ev["tags"]) == ("festival", "owner", [])
    assert (ev["id"], ev["poster"]) == (shared.event["id"], shared.poster)
    assert ev["ticket_link"] is None
    with db.session() as s:
        assert s.exec(select(EventTag)).all() == []  # the concerts are gone


def test_revision_conflict(shared):
    rev = shared.event["rev"]
    assert isinstance(rev, str)
    first = shared["edit"].put(shared.url, json={"tour_name": "A", "rev": rev})
    assert first.status_code == 200
    assert first.get_json()["rev"] != rev
    stale = shared.owner.put(shared.url, json={"tour_name": "B", "rev": rev})
    assert stale.status_code == 409
    assert stale.get_json()["error"]
    assert events(shared.owner)[0]["tour_name"] == "A"
    assert shared.owner.put(shared.url, json={"tour_name": "C"}).status_code == 200
    latest = events(shared["edit"])[0]["rev"]
    # Personal tags do not count as a change of the event.
    body = {"concert_id": shared.concert_id, "tags": []}
    assert shared["view"].put(shared.url + "/tags", json=body).get_json()["rev"] == latest
    assert shared["edit"].put(shared.url, json={"rev": latest}).status_code == 200


def test_parallel_updates_with_the_same_revision(tmp_path, monkeypatch):
    """Only one of several simultaneous writers wins (on a real database file)."""
    from concurrent.futures import ThreadPoolExecutor

    from validation import ApiError

    engine = db._make_engine(f"sqlite:///{tmp_path / 'x.db'}")
    monkeypatch.setattr(db, "engine", engine)
    db.init_db()
    admin = db.find_user("admin").id
    ev = db.create_event({"event_type": "festival", "name": "F"}, admin)

    def save(i):
        try:
            db.update_event(ev.id, admin, {"name": f"F{i}", "rev": ev.meta["rev"]})
            return 200
        except ApiError as e:
            return e.status

    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(save, range(8)))
    engine.dispose()
    assert sorted(results) == [200] + [409] * 7


# ── Tags ──────────────────────────────────────────────────────────────────────


def test_tags_are_personal(shared):
    body = {"concert_id": shared.concert_id, "tags": ["watchlist", "unsinn", 1]}
    ev = shared["view"].put(shared.url + "/tags", json=body).get_json()
    assert [c["tags"] for c in ev["concerts"]] == [["watchlist"], []]
    assert events(shared.owner)[0]["concerts"][0]["tags"] == ["tickets"]
    assert events(shared["edit"])[0]["concerts"][0]["tags"] == []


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
    expected = {"owner": 200, "edit": 200, "view": 200, "stranger": 404, "admin": 404}
    for role, status in expected.items():
        resp = shared[role].get(f"/api/img/{shared.poster}")
        assert resp.status_code == status, role
        assert resp.headers["X-Content-Type-Options"] == "nosniff"
    shared.share(edit=True)
    assert shared["view"].get(f"/api/img/{shared.poster}").status_code == 404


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
    assert shared["view"].get(f"/api/img/{logo}").status_code == 404
    shared["stranger"].post("/api/artists", json={"name": "X", "logo": logo})
    assert shared["view"].get(f"/api/img/{logo}").status_code == 200


def test_editor_keeps_foreign_image_and_owner_sees_editors_image(shared):
    (ev,) = events(shared["edit"])
    assert shared["edit"].put(shared.url, json=ev).get_json()["poster"] == shared.poster
    new = upload(shared["edit"])
    assert shared["edit"].put(shared.url, json={"poster": new}).status_code == 200
    assert shared.owner.get(f"/api/img/{new}").status_code == 200


# ── Deleting accounts ─────────────────────────────────────────────────────────


def test_deleting_an_account(shared):
    admin, editor = shared["admin"], shared["edit"]
    poster, logo, unused = (upload(editor, c) for c in (b"poster", b"logo", b"unused"))
    editor.put(shared.url, json={"poster": poster})
    editor.post("/api/artists", json={"name": "X", "logo": logo, "followed": True})
    editor.post("/api/events", json={"event_type": "festival", "name": "Weg"})
    editor.put("/api/kv/ratings", json={"a": 1})
    uid = shared.ids["edit"]

    assert admin.delete(f"/api/users/{uid}").status_code == 200
    assert editor.get("/api/events").status_code == 401
    (ev,) = events(shared.owner)
    assert [s["name"] for s in ev["shares"]] == ["View"]
    assert shared["view"].get(f"/api/img/{poster}").data == b"poster"
    assert shared["stranger"].get(f"/api/img/{logo}").data == b"logo"
    assert admin.get(f"/api/img/{poster}").status_code == 404  # still not the admin's business
    with db.session() as s:
        assert str(unused) not in {str(i) for i in s.exec(select(Image.id))}
        for table in db.SQLModel.metadata.sorted_tables:
            if "user_id" in table.c or "owner_id" in table.c:
                column = table.c["user_id" if "user_id" in table.c else "owner_id"]
                assert not s.execute(table.select().where(column == uid)).all(), table.name


def test_deleting_the_owner_removes_shared_events(shared):
    assert shared["admin"].delete(f"/api/users/{shared.ids['owner']}").status_code == 200
    assert events(shared["edit"]) == events(shared["view"]) == []
    with db.session() as s:
        for model in (EventRow, EventShare, EventTag, Image):
            assert s.exec(select(model)).all() == []


# ── Event invite links ────────────────────────────────────────────────────────


def test_imported_invite_belongs_to_the_importer(shared):
    link = shared["view"].get(shared.url + "/invite").get_json()["invite_url"]
    resp = shared["stranger"].post("/api/invite/import", json={"code": link})
    assert resp.get_json()["event"]["access"] == "owner"
    assert shared["admin"].get(link).status_code == 200
    for role in ("stranger", "admin"):
        (ev,) = events(shared[role])
        assert ev["owner"]["id"] == shared.ids[role]
        assert ev["id"] != shared.event["id"]
    assert len(events(shared.owner)) == 1


def test_hostile_invite(accounts):
    def code(payload):
        return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()

    fest = {"v": 2, "t": "festival", "n": "F", "tk": "javascript:alert(1)", "tg": ["tickets", "x"]}
    ev = accounts.admin.post("/api/invite/import", json={"code": code(fest)}).get_json()["event"]
    assert (ev["ticket_link"], ev["tags"]) == (None, ["tickets"])
    for payload in ([], "x", {"v": 2, "t": "tour", "c": [{"d": "<script>alert(1)</script>"}]}):
        resp = accounts.admin.get(f"/invite/x/{code(payload)}")
        assert resp.status_code == 400
        assert "<script" not in resp.text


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


def test_listing_events_needs_a_constant_number_of_queries(shared):
    from sqlalchemy import event

    def count():
        statements = []

        def record(*args):
            statements.append(args[2])

        event.listen(db.engine, "before_cursor_execute", record)
        db.list_events(shared.ids["owner"])
        event.remove(db.engine, "before_cursor_execute", record)
        return len(statements)

    before = count()
    for _ in range(5):
        create(shared.owner)
    assert count() == before
