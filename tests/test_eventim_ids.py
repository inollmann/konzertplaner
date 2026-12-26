"""Eventim-IDs: gespeichert, beim Bearbeiten erhalten, aus Ticketlinks abgeleitet,
und als Merkmal für doppelte Events."""

import io

import pytest

from validation import eventim_id_from_link

FEST = {
    "event_type": "festival",
    "name": "Vainstream Rockfest 2027",
    "date": "2027-06-25",
    "city": "Münster",
    "venue": "Festivalgelände am Hawerkamp",
    "eventim_ids": ["20145678"],
}
CONCERT = {"id": "c1", "date": "2026-09-01", "city": "Köln", "venue": "Palladium"}


@pytest.fixture
def ann(accounts):
    return accounts.join("ann")


@pytest.fixture
def bob(accounts):
    return accounts.join("bob")


def post(client, body):
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def tour(client, *concerts, **fields):
    return post(
        client, {"event_type": "tour", "artist": ["Band"], "concerts": list(concerts), **fields}
    )


def own_events(client):
    return {e["id"]: e for e in client.get("/api/events").get_json()}


def upload(client):
    resp = client.post(
        "/api/upload-poster",
        data={"poster": (io.BytesIO(b"GIF89a"), "p.png")},
        content_type="multipart/form-data",
    )
    return resp.get_json()["id"]


def merge(client, target, source):
    return client.post(f"/api/events/{target['id']}/merge", json={"from": source["id"]})


# ── Speichern ─────────────────────────────────────────────────────────────────


def test_ids_are_stored_and_returned(client):
    fest = post(client, {**FEST, "eventim_ids": ["20145678", 20145679, "20145678"]})
    assert fest["eventim_ids"] == ["20145678", "20145679"]
    ev = tour(client, {**CONCERT, "eventim_id": "123456"}, {**CONCERT, "id": "c2"})
    assert [c["eventim_id"] for c in ev["concerts"]] == ["123456", None]
    assert own_events(client)[fest["id"]]["eventim_ids"] == fest["eventim_ids"]


def test_old_events_load_without_ids(client):
    fest = post(client, {k: v for k, v in FEST.items() if k != "eventim_ids"})
    assert fest["eventim_ids"] == []
    assert tour(client, CONCERT)["concerts"][0]["eventim_id"] is None


def test_ids_survive_an_edit_without_them(client):
    fest = post(client, FEST)
    edit = {k: v for k, v in FEST.items() if k != "eventim_ids"}
    resp = client.put(f"/api/events/{fest['id']}", json={**edit, "venue": "Am Hawerkamp"})
    assert resp.get_json()["eventim_ids"] == ["20145678"]

    ev = tour(client, {**CONCERT, "eventim_id": "123456"})
    resp = client.put(
        f"/api/events/{ev['id']}",
        json={"concerts": [{**CONCERT, "venue": "Anderswo"}, {**CONCERT, "id": "neu"}]},
    )
    assert [c["eventim_id"] for c in resp.get_json()["concerts"]] == ["123456", None]
    # Ausdrücklich leer gesendet: gelöscht.
    resp = client.put(f"/api/events/{ev['id']}", json={"concerts": [{**CONCERT, "eventim_id": ""}]})
    assert resp.get_json()["concerts"][0]["eventim_id"] is None


def test_ids_survive_conversion(client):
    ev = tour(client, {**CONCERT, "eventim_id": "123456"}, {**CONCERT, "id": "c2"})
    url = f"/api/events/{ev['id']}"
    fest = client.put(url, json={"event_type": "festival", "name": "X", "date": "2026-09-01"})
    assert fest.get_json()["eventim_ids"] == ["123456"]
    back = client.put(url, json={"event_type": "tour", "artist": ["X"], "concerts": [CONCERT]})
    assert back.get_json()["concerts"][0]["eventim_id"] == "123456"


@pytest.mark.parametrize(
    "body",
    [
        {**FEST, "eventim_ids": ["12ab"]},
        {**FEST, "eventim_ids": "20145678"},
        {**FEST, "eventim_ids": [True]},
        {**FEST, "eventim_ids": ["1" * 21]},
        {**FEST, "eventim_ids": [str(i) for i in range(51)]},
        {"event_type": "tour", "artist": ["B"], "concerts": [{**CONCERT, "eventim_id": "-1"}]},
        {"event_type": "tour", "artist": ["B"], "concerts": [{**CONCERT, "eventim_id": ["1"]}]},
    ],
)
def test_invalid_ids_are_rejected(client, body):
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 400
    assert client.get("/api/events").get_json() == []


@pytest.mark.parametrize(
    ("link", "expected"),
    [
        (
            "https://www.eventim.de/event/vainstream-rockfest-2027-am-hawerkamp-20145678/",
            "20145678",
        ),
        ("https://www.eventim.de/event/vainstream-rockfest-2027-am-hawerkamp-20145678", "20145678"),
        ("https://www.eventim.at/event/band-wiener-stadthalle-123456789/?affiliate=X", "123456789"),
        ("http://eventim.ch/event/band-hallenstadion-12345678/#tickets", "12345678"),
        ("https://www.eventim.de/en/event/band-arena-12345678/", "12345678"),
        ("https://www.eventim.de/event/vainstream-2027/", None),  # Jahr, keine ID
        ("https://www.eventim.de/artist/band/band-tickets-12345678/", None),
        ("https://www.eventim.de.evil.com/event/x-12345678/", None),
        ("https://www.example.com/event/x-12345678/", None),
        ("https://www.eventim.de/x?a=1&b=2", None),
        ("javascript:alert(1)", None),
        (None, None),
    ],
)
def test_id_from_ticket_link(link, expected):
    assert eventim_id_from_link(link) == expected


# ── Doppelte Events ───────────────────────────────────────────────────────────


def test_festivals_with_the_same_id_are_duplicates(ann):
    """Umbenannt und mit anderer Venue: dieselbe Eventim-ID macht sie doppelt."""
    shared = post(ann, {**FEST, "name": "Vainstream 2027", "venue": "Am Hawerkamp"})
    old = post(ann, {**FEST, "eventim_ids": [], "poster": None})  # ohne ID: aus dem Ticketlink
    assert own_events(ann)[shared["id"]]["duplicates"] == []  # noch kein Ticketlink

    link = "https://www.eventim.de/event/vainstream-rockfest-2027-am-hawerkamp-20145678/"
    old = ann.put(f"/api/events/{old['id']}", json={"ticket_link": link}).get_json()
    assert old["duplicates"] == [{"id": shared["id"], "title": "Vainstream 2027"}]
    assert own_events(ann)[shared["id"]]["duplicates"] == [
        {"id": old["id"], "title": "Vainstream Rockfest 2027"}
    ]


def test_merging_by_id_fills_the_poster(accounts, ann, bob):
    poster = upload(ann)
    shared = post(
        ann, {**FEST, "name": "Vainstream 2027", "venue": "Am Hawerkamp", "poster": poster}
    )
    url = f"/api/events/{shared['id']}/members"
    resp = ann.post(url, json={"user_ids": [accounts.ids["bob"]]})
    assert resp.status_code == 200
    own = post(bob, FEST)
    mine = own_events(bob)
    assert mine[own["id"]]["duplicates"] == [{"id": shared["id"], "title": "Vainstream 2027"}]
    (note,) = bob.get("/api/notifications").get_json()
    assert note["duplicates"] == [{"id": own["id"], "title": "Vainstream Rockfest 2027"}]

    # Zusammenlegen in das geteilte Event; dessen Daten bleiben.
    resp = merge(bob, mine[shared["id"]], own)
    assert resp.status_code == 200
    (ev,) = own_events(bob).values()
    assert (ev["id"], ev["venue"], ev["poster"]) == (shared["id"], "Am Hawerkamp", poster)
    assert ev["duplicates"] == []


def test_poster_filled_into_the_target(ann):
    target = post(ann, {**FEST, "name": "Anders", "venue": "Anders"})
    source = post(ann, FEST)
    poster = upload(ann)
    ann.put(f"/api/events/{source['id']}", json={"poster": poster})
    ev = merge(ann, target, source).get_json()
    assert (ev["poster"], ev["name"], ev["eventim_ids"]) == (poster, "Anders", ["20145678"])


def test_tour_concerts_match_by_id(ann):
    target = tour(ann, {**CONCERT, "venue": "Palladium Köln", "eventim_id": "111111"})
    link = "https://www.eventim.de/event/band-e-werk-111111/"
    source = tour(
        ann,
        {**CONCERT, "id": "x1", "venue": "E-Werk", "price": 40, "ticket_link": link},
        {**CONCERT, "id": "x2", "date": "2026-09-05", "eventim_id": "222222"},
    )
    assert own_events(ann)[target["id"]]["duplicates"] == [{"id": source["id"], "title": "Band"}]
    ev = merge(ann, target, source).get_json()
    first, second = ev["concerts"]
    assert (first["id"], first["venue"], first["price"]) == ("c1", "Palladium Köln", 40)
    assert first["eventim_id"] == "111111"
    assert (second["id"], second["eventim_id"]) == ("x2", "222222")


def test_duplicates_only_among_own_events(ann, bob):
    post(bob, FEST)
    own = post(ann, FEST)
    assert own["duplicates"] == []
    assert own_events(ann)[own["id"]]["duplicates"] == []
