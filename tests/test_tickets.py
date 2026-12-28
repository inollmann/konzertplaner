"""The own ticket: status, place, files, and that nobody else learns about it."""

import io

import pytest
from sqlmodel import select

import db
import tickets
from models import Ticket, TicketFile

TOUR = {
    "event_type": "tour",
    "artist": ["Band"],
    "tour_name": "T",
    "concerts": [
        {"date": "2026-09-01", "city": "Berlin", "venue": "Arena", "tags": ["tickets"]},
        {"date": "2026-09-02", "city": "Hamburg", "venue": "Halle"},
    ],
}
FESTIVAL = {"event_type": "festival", "name": "Fest", "date": "2026-07-01", "city": "Köln"}
PNG = b"\x89PNG\r\n\x1a\n" + b"foto"
PDF = b"%PDF-1.7 geheimer-code"


def create(client, body=TOUR):
    return client.post("/api/events", json=body).get_json()


def add(client, ev, concert_id="", content=PDF, kind="entry", name="ticket.pdf", **more):
    return client.post(
        f"/api/events/{ev['id']}/ticket-files",
        data={"file": (io.BytesIO(content), name), "kind": kind, "concert_id": concert_id, **more},
        content_type="multipart/form-data",
    )


def note(client, ev, concert_id="", status="here", place="Schublade"):
    body = {"concert_id": concert_id, "status": status, "place": place}
    return client.put(f"/api/events/{ev['id']}/ticket", json=body)


def only_event(client):
    (ev,) = client.get("/api/events").get_json()
    return ev


def rows():
    with db.session() as s:
        return len(s.exec(select(Ticket)).all()), len(s.exec(select(TicketFile.id)).all())


# ── Own ticket ────────────────────────────────────────────────────────────────


def test_status_and_place(client):
    ev = create(client)
    first, second = (c["id"] for c in ev["concerts"])
    assert [c["ticket"] for c in ev["concerts"]] == [None, None]
    saved = note(client, ev, first).get_json()
    assert saved["concerts"][0]["ticket"] == {"status": "here", "place": "Schublade", "files": []}
    assert saved["concerts"][1]["ticket"] is None
    assert saved["rev"] == ev["rev"]  # personal: no conflict for the others
    # A place only makes sense for a ticket that is there.
    waiting = note(client, ev, second, "waiting").get_json()
    assert waiting["concerts"][1]["ticket"]["place"] == ""
    note(client, ev, first, "")
    assert only_event(client)["concerts"][0]["ticket"] is None


def test_files(client):
    ev = create(client, FESTIVAL)
    assert add(client, ev, content=PNG, kind="photo", name="a.png").status_code == 201
    files = add(client, ev).get_json()["ticket"]["files"]
    assert [(f["kind"], f["mime"], f["name"]) for f in files] == [
        ("photo", "image/png", "a.png"),
        ("entry", "application/pdf", "ticket.pdf"),
    ]
    url = f"/api/ticket-files/{files[1]['id']}"
    resp = client.get(url)
    assert (resp.data, resp.mimetype) == (PDF, "application/pdf")
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    assert client.delete(url).status_code == 200
    assert client.get(url).status_code == 404
    assert client.delete(url).status_code == 404
    assert len(only_event(client)["ticket"]["files"]) == 1


@pytest.mark.parametrize(
    ("content", "kind"),
    [(b"", "entry"), (b"<html>", "entry"), (b"<svg/>", "photo"), (PDF, "photo"), (PNG, "x")],
)
def test_bad_files(client, content, kind):
    assert add(client, create(client, FESTIVAL), content=content, kind=kind).status_code == 400
    assert rows() == (0, 0)


def test_limits(client, monkeypatch):
    ev = create(client, FESTIVAL)
    monkeypatch.setattr(tickets, "MAX_BYTES", 30)
    assert add(client, ev, content=PDF + b"x" * 30).status_code == 413
    monkeypatch.setattr(tickets, "MAX_FILES", 1)
    assert add(client, ev).status_code == 201
    assert add(client, ev).status_code == 400


def test_replace_a_photo(accounts):
    client = accounts.join("anna")
    ev = create(client)
    first, second = (c["id"] for c in ev["concerts"])
    for name in "ab":
        add(client, ev, first, PNG, "photo", name)
    a, b = only_event(client)["concerts"][0]["ticket"]["files"]

    done = add(client, ev, first, PNG + b"neu", "photo", "a", replaces=a["id"])
    files = done.get_json()["concerts"][0]["ticket"]["files"]
    assert [f["name"] for f in files] == ["a", "b"]  # keeps its place
    assert files[0]["id"] != a["id"]
    assert client.get(f"/api/ticket-files/{a['id']}").status_code == 404

    # Only the own file of the same concert and kind.
    assert add(client, ev, second, PNG, "photo", replaces=b["id"]).status_code == 404
    assert add(client, ev, first, PDF, replaces=b["id"]).status_code == 404
    other = accounts.join("bernd")
    theirs = create(other)
    foreign = add(other, theirs, theirs["concerts"][0]["id"], PNG, "photo", replaces=b["id"])
    assert foreign.status_code == 404
    assert client.get(f"/api/ticket-files/{b['id']}").status_code == 200


def test_bad_requests(client):
    ev = create(client)
    assert note(client, ev, "unbekannt").status_code == 400
    assert note(client, ev).status_code == 400  # a tour has no ticket of its own
    assert note(client, ev, ev["concerts"][0]["id"], "xxx").status_code == 400
    assert add(client, ev, "unbekannt").status_code == 400
    assert note(client, {"id": "weg"}).status_code == 404


# ── Nobody else ───────────────────────────────────────────────────────────────


def test_nobody_else_sees_it(accounts):
    """Not a member of the shared event, not a friend, not the admin."""
    owner, member, friend = (accounts.join(n) for n in ("owner", "member", "friend"))
    ev = create(owner)
    concert_id = ev["concerts"][0]["id"]
    owner.post(f"/api/events/{ev['id']}/members", json={"user_ids": [accounts.ids["member"]]})
    for other, name in ((member, "member"), (friend, "friend")):
        owner.post("/api/friends/requests", json={"user_id": accounts.ids[name]})
        assert other.post(f"/api/friends/{accounts.ids['owner']}/accept").status_code == 200
    note(owner, ev, concert_id, place="Geheimfach")
    file = add(owner, ev, concert_id, name="geheim.pdf").get_json()["concerts"][0]["ticket"][
        "files"
    ][0]

    # The feed does show the event, with the status everybody could see before.
    assert friend.get("/api/friends/feed").get_json()[0]["concerts"][0]["attendees"]
    pages = ("/api/events", "/api/friends/feed", "/api/notifications", "/api/admin/storage")
    for other in (member, friend, accounts.admin):
        for page in pages:
            text = other.get(page).text
            assert "Geheimfach" not in text and "geheim.pdf" not in text and file["id"] not in text
        for url in (f"/api/ticket-files/{file['id']}", f"/api/img/{file['id']}"):
            assert other.get(url).status_code == 404
        assert other.delete(f"/api/ticket-files/{file['id']}").status_code == 404
    assert only_event(member)["concerts"][0]["ticket"] is None
    assert note(friend, ev, concert_id).status_code == 404
    assert add(friend, ev, concert_id).status_code == 404
    assert owner.get(f"/api/ticket-files/{file['id']}").status_code == 200


def test_login_required(accounts, app):
    owner = accounts.join("owner")
    ev = create(owner, FESTIVAL)
    file = add(owner, ev).get_json()["ticket"]["files"][0]
    assert app.test_client().get(f"/api/ticket-files/{file['id']}").status_code == 401


def test_each_member_has_an_own_ticket(accounts):
    owner, member = accounts.join("owner"), accounts.join("member")
    ev = create(owner, FESTIVAL)
    owner.post(f"/api/events/{ev['id']}/members", json={"user_ids": [accounts.ids["member"]]})
    note(owner, ev, place="A")
    note(member, ev, place="B")
    add(owner, ev)
    add(member, ev)
    assert [only_event(c)["ticket"]["place"] for c in (owner, member)] == ["A", "B"]
    owner.delete(f"/api/events/{ev['id']}")
    assert rows() == (1, 1)
    assert only_event(member)["ticket"]["place"] == "B"
    accounts.admin.delete(f"/api/users/{accounts.ids['member']}")
    assert rows() == (0, 0)


# ── Changes to the event ──────────────────────────────────────────────────────


def test_removed_concert_keeps_the_files(accounts):
    """Another member must not be able to delete somebody's collection."""
    owner, member = accounts.join("owner"), accounts.join("member")
    ev = create(owner)
    owner.post(f"/api/events/{ev['id']}/members", json={"user_ids": [accounts.ids["member"]]})
    add(owner, ev, ev["concerts"][0]["id"], PNG, "photo")
    changed = member.put(f"/api/events/{ev['id']}", json={"concerts": ev["concerts"][1:]})
    assert changed.get_json()["lost_tickets"] == []
    (lost,) = only_event(owner)["lost_tickets"]
    url = f"/api/ticket-files/{lost['files'][0]['id']}"
    assert owner.get(url).data == PNG
    owner.delete(url)
    assert only_event(owner)["lost_tickets"] == []


def test_conversion_takes_the_ticket_along(client):
    ev = create(client, {**TOUR, "concerts": TOUR["concerts"][:1]})
    note(client, ev, ev["concerts"][0]["id"])
    add(client, ev, ev["concerts"][0]["id"])
    url = f"/api/events/{ev['id']}"
    fest = client.put(url, json=FESTIVAL).get_json()
    assert (fest["ticket"]["place"], len(fest["ticket"]["files"])) == ("Schublade", 1)
    tour = client.put(url, json={**TOUR, "concerts": TOUR["concerts"][:1]}).get_json()
    ticket = tour["concerts"][0]["ticket"]
    assert (ticket["place"], len(ticket["files"]), tour["lost_tickets"]) == ("Schublade", 1, [])


def test_merge_moves_the_ticket(client):
    target, source = create(client), create(client)
    ids = [c["id"] for c in source["concerts"]]
    note(client, target, target["concerts"][0]["id"], place="bleibt")
    note(client, source, ids[0], place="verliert")
    note(client, source, ids[1], place="zieht um")
    add(client, source, ids[0])
    merged = client.post(f"/api/events/{target['id']}/merge", json={"from": source["id"]})
    first, second = (c["ticket"] for c in merged.get_json()["concerts"])
    assert (first["place"], len(first["files"])) == ("bleibt", 1)
    assert second["place"] == "zieht um"
    assert client.get(f"/api/ticket-files/{first['files'][0]['id']}").data == PDF
    assert rows() == (2, 1)
