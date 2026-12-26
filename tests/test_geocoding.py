"""Coordinates of venues and cities. Nominatim is replaced below `services.fetch`."""

import json
import re
import threading
import time
import urllib.error
import urllib.parse
from datetime import timedelta
from pathlib import Path

import pytest
from sqlmodel import select

import catalogue
import db
import events
import geocoding
import services
import upgrade
from models import CityLocation, UserKv, VenueRow

COLOGNE = (50.9333124, 6.9525467)
BY_HAND = (50.93820391240391, 6.974120912301923)


class Nominatim:
    def __init__(self):
        self.places = {}
        self.queries = []
        self.error = None
        self.before = lambda: None

    def fetch(self, url, headers, timeout=None):
        assert url.startswith("https://nominatim.openstreetmap.org/search?")
        self.queries.append(urllib.parse.parse_qs(url.split("?")[1])["q"][0])
        self.before()
        if isinstance(self.error, Exception):
            raise self.error
        if self.error is not None:
            return self.error
        found = self.places.get(self.queries[-1])
        return json.dumps([{"lat": str(found[0]), "lon": str(found[1])}] if found else []).encode()


@pytest.fixture
def web(monkeypatch):
    fake = Nominatim()
    monkeypatch.setattr(services, "fetch", fake.fetch)
    monkeypatch.setattr(services.Pace, "wait", lambda self: None)
    monkeypatch.setattr(geocoding, "_paused_until", 0.0)
    return fake


@pytest.fixture
def clock(monkeypatch):
    now = [db.utcnow()]
    monkeypatch.setattr(db, "utcnow", lambda: now[0])
    return now


def add_venue(client, name="Palladium", city="Köln"):
    return client.post("/api/venues-catalogue", json={"name": name, "city": city}).get_json()["id"]


def locate(client, vid):
    return client.post(f"/api/venues-catalogue/{vid}/locate")


def place(client, vid, coords=BY_HAND):
    body = {"lat": coords[0], "lon": coords[1]}
    return client.put(f"/api/venues-catalogue/{vid}/location", json=body)


def row(vid):
    with db.session() as s:
        return s.get(VenueRow, db.str_to_uuid(vid))


def state(vid):
    r = row(vid)
    return r.geo_source, r.lat, r.lon


def add_tour(client, *places):
    concerts = [
        {"id": f"c{i}", "date": "2025-01-01", "venue": v, "city": c}
        for i, (v, c) in enumerate(places)
    ]
    body = {"event_type": "tour", "artist": ["Band"], "concerts": concerts}
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


# ── Venues ────────────────────────────────────────────────────────────────────


def test_found_once_for_everybody(accounts, web):
    anna, bert = accounts.join("anna"), accounts.join("bert")
    web.places["Palladium, Köln"] = COLOGNE
    add_tour(anna, ("Palladium", "Köln"))
    add_tour(bert, ("palladium köln", "Köln"))
    [known] = anna.get("/api/venue-locations").get_json()
    assert known | {"id": ""} == {
        "venue": "Palladium",
        "city": "Köln",
        "id": "",
        "lat": None,
        "lon": None,
        "search": True,
    }
    found = locate(anna, known["id"]).get_json()
    assert (found["lat"], found["lon"], found["search"]) == (*COLOGNE, False)
    [seen] = bert.get("/api/venue-locations").get_json()
    assert (seen["lat"], seen["lon"], seen["search"]) == (*COLOGNE, False)
    locate(bert, known["id"])
    assert web.queries == ["Palladium, Köln"]


def test_all_venues_of_own_events_are_listed(accounts, web):
    """Festivals too, also venues that an admin deleted from the catalogue."""
    anna = accounts.join("anna")
    add_tour(anna, ("Arena", "Berlin"), ("Ohne Stadt", ""))
    fest = {"event_type": "festival", "name": "F", "date": "2025-07-01"}
    anna.post("/api/events", json=fest | {"venue": "Wiese", "city": "Dorf"})
    add_tour(accounts.admin, ("Fremd", "Bonn"))
    listed = anna.get("/api/venue-locations").get_json()
    assert [v["venue"] for v in listed] == ["Arena", "Wiese"]
    assert all(v["id"] for v in listed)
    accounts.admin.delete(f"/api/venues-catalogue/{listed[1]['id']}")
    wiese = anna.get("/api/venue-locations").get_json()[1]
    assert (wiese["id"], wiese["search"]) == (None, True)


def test_not_found_is_remembered_for_a_while(client, web, clock):
    vid = add_venue(client)
    assert locate(client, vid).get_json()["search"] is False
    locate(client, vid)
    assert len(web.queries) == 1
    clock[0] += geocoding.SEARCH_AGAIN + timedelta(minutes=1)
    web.places["Palladium, Köln"] = COLOGNE
    assert locate(client, vid).get_json()["lat"] == COLOGNE[0]


@pytest.mark.parametrize(
    "error",
    [
        TimeoutError(),
        urllib.error.HTTPError("u", 503, "", {}, None),  # type: ignore[arg-type]
        b"<html>",
        b"{}",
        b'[{"lat": "1"}]',
        b'[{"lat": "91", "lon": "0"}]',
        b'[{"lat": "nan", "lon": "0"}]',
        b"[null]",
    ],
)
def test_failure_is_not_remembered_and_pauses(client, web, error):
    vid, other = add_venue(client), add_venue(client, "Arena")
    web.error = error
    resp = locate(client, vid)
    assert (resp.status_code, "error" in resp.get_json()) == (502, True)
    assert locate(client, other).status_code == 503
    assert len(web.queries) == 1
    assert row(vid).geo_searched_at is None

    geocoding._paused_until = 0.0
    web.error, web.places["Palladium, Köln"] = None, COLOGNE
    assert locate(client, vid).get_json()["lat"] == COLOGNE[0]


def test_incomprehensible_text_is_not_a_failure(client, web):
    web.error = urllib.error.HTTPError("u", 400, "", {}, None)  # type: ignore[arg-type]
    vid = add_venue(client)
    assert locate(client, vid).status_code == 200
    assert row(vid).geo_searched_at


def test_by_hand(accounts, web):
    anna, bert = accounts.join("anna"), accounts.join("bert")
    vid = add_venue(anna)
    assert place(anna, vid).get_json()["search"] is False
    assert place(bert, vid, (1, 2)).status_code == 200
    assert state(vid) == ("manual", 1, 2)
    locate(anna, vid)
    assert state(vid) == ("manual", 1, 2) and not web.queries


@pytest.mark.parametrize(
    "body", [{}, {"lat": 1}, {"lat": "1", "lon": 2}, {"lat": 91, "lon": 0}, {"lat": True, "lon": 0}]
)
def test_invalid_positions(client, body):
    vid = add_venue(client)
    assert client.put(f"/api/venues-catalogue/{vid}/location", json=body).status_code == 400
    nan = client.put(
        f"/api/venues-catalogue/{vid}/location",
        data='{"lat": NaN, "lon": 1}',
        content_type="application/json",
    )
    assert nan.status_code == 400
    assert state(vid) == (None, None, None)


def test_a_removed_position_is_not_found_again(client, web, clock):
    web.places["Palladium, Köln"] = COLOGNE
    vid = add_venue(client)
    locate(client, vid)
    removed = client.delete(f"/api/venues-catalogue/{vid}/location").get_json()
    assert (removed["lat"], removed["search"]) == (None, False)
    clock[0] += 2 * geocoding.SEARCH_AGAIN
    locate(client, vid)
    assert state(vid) == ("removed", None, None) and len(web.queries) == 1
    place(client, vid)
    assert state(vid) == ("manual", *BY_HAND)


@pytest.mark.parametrize("vid", ["x", "00000000-0000-0000-0000-000000000000"])
def test_unknown_venue(client, web, vid):
    assert locate(client, vid).status_code == 404
    assert place(client, vid).status_code == 404
    assert client.delete(f"/api/venues-catalogue/{vid}/location").status_code == 404
    assert not web.queries


def test_changes_during_the_search_win(client, web):
    web.places["Palladium, Köln"] = COLOGNE
    vid = add_venue(client)
    web.before = lambda: place(client, vid)
    locate(client, vid)
    assert state(vid) == ("manual", *BY_HAND)

    web.places["Arena, Köln"] = COLOGNE
    vid = add_venue(client, "Arena")
    web.before = lambda: client.put(f"/api/venues-catalogue/{vid}", json={"name": "Halle"})
    assert locate(client, vid).get_json()["search"] is True
    assert state(vid) == (None, None, None)


def test_login_required(accounts, app, web):
    vid = add_venue(accounts.admin)
    stranger = app.test_client()
    for resp in (
        stranger.get("/api/venue-locations"),
        locate(stranger, vid),
        place(stranger, vid),
        stranger.delete(f"/api/venues-catalogue/{vid}/location"),
        stranger.post("/api/city-locations", json={"cities": []}),
        stranger.post("/api/city-locations/locate", json={"city": "Köln"}),
    ):
        assert resp.status_code == 401
    assert not web.queries


# ── Limits ────────────────────────────────────────────────────────────────────


def test_searches_occupy_at_most_two_threads(web, monkeypatch):
    started, release, results = threading.Barrier(3), threading.Event(), []

    def wait(_self):
        started.wait(5)
        release.wait(5)

    monkeypatch.setattr(services.Pace, "wait", wait)

    def search():
        with geocoding._turn():
            results.append("ok")

    threads = [threading.Thread(target=search) for _ in range(2)]
    [t.start() for t in threads]
    started.wait(5)
    with pytest.raises(geocoding.ApiError) as e, geocoding._turn():
        pass
    assert e.value.status == 429
    release.set()
    [t.join(5) for t in threads]
    assert results == ["ok", "ok"]
    monkeypatch.setattr(services.Pace, "wait", lambda self: None)
    with geocoding._turn():  # the places are free again
        pass


def test_requests_keep_their_distance(client, web, monkeypatch):
    assert geocoding._pace._seconds >= 1
    monkeypatch.undo()  # the real `Pace.wait`
    monkeypatch.setattr(services, "fetch", web.fetch)
    monkeypatch.setattr(geocoding, "_pace", services.Pace(0.2))
    times = []
    web.before = lambda: times.append(time.monotonic())
    for city in ("A", "B", "C"):
        client.post("/api/city-locations/locate", json={"city": city})
    assert all(b - a >= 0.19 for a, b in zip(times, times[1:], strict=False))


def test_no_database_session_during_the_request(client, web, monkeypatch):
    vid, is_open, real = add_venue(client), [0], db.session

    class Session:
        def __init__(self):
            self.inner = real()

        def __enter__(self):
            is_open[0] += 1
            return self.inner.__enter__()

        def __exit__(self, *args):
            is_open[0] -= 1
            return self.inner.__exit__(*args)

    monkeypatch.setattr(db, "session", Session)
    seen = []
    web.before = lambda: seen.append(is_open[0])
    locate(client, vid)
    client.post("/api/city-locations/locate", json={"city": "Köln"})
    assert seen == [0, 0]


# ── Cities ────────────────────────────────────────────────────────────────────


def test_cities(client, web, clock):
    web.places["Köln"] = COLOGNE
    find = {"lat": COLOGNE[0], "lon": COLOGNE[1]}
    assert client.post("/api/city-locations", json={"cities": ["köln"]}).get_json() == {}
    assert client.post("/api/city-locations/locate", json={"city": " Köln "}).get_json() == find
    assert client.post("/api/city-locations/locate", json={"city": "KÖLN"}).get_json() == find
    assert client.post("/api/city-locations/locate", json={"city": "Xyz"}).get_json() is None
    body = {"cities": ["köln", "xyz", "neu", 5, ""]}
    assert client.post("/api/city-locations", json=body).get_json() == {"köln": find, "xyz": None}
    assert web.queries == ["Köln", "Xyz"]

    clock[0] += geocoding.SEARCH_AGAIN + timedelta(minutes=1)
    assert client.post("/api/city-locations", json=body).get_json() == {"köln": find}
    client.post("/api/city-locations/locate", json={"city": "Abc"})
    with db.session() as s:
        assert set(s.exec(select(CityLocation.key))) == {"köln", "abc"}


def test_city_input_is_limited(client, web):
    for body in ({}, {"city": "  "}, {"city": 5}):
        assert client.post("/api/city-locations/locate", json=body).status_code == 400
    for cities in (None, "Köln", ["x"] * (geocoding.MAX_CITIES + 1)):
        assert client.post("/api/city-locations", json={"cities": cities}).status_code == 400
    client.post("/api/city-locations/locate", json={"city": "x" * 5000})
    assert web.queries == ["x" * 100]


# ── Catalogue ─────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("change", ["name", "city", "spelling"])
@pytest.mark.parametrize("source", ["search", "manual"])
def test_renaming(client, web, change, source):
    web.places["Palladium, Köln"] = COLOGNE
    vid = add_venue(client)
    if source == "search":
        locate(client, vid)
    else:
        place(client, vid)
    new = {"name": {"name": "E-Werk"}, "city": {"city": "Bonn"}, "spelling": {"name": "PALLADIUM"}}
    assert client.put(f"/api/venues-catalogue/{vid}", json=new[change]).status_code == 200
    kept = change == "spelling" or (change == "name" and source == "manual")
    assert state(vid)[0] == (source if kept else None)
    assert (row(vid).lat is not None) == kept
    if not kept:
        assert row(vid).geo_searched_at is None


@pytest.mark.parametrize(
    ("kept", "others", "expected"),
    [
        (None, ["search"], "search"),
        ("search", ["manual", "search"], "manual"),
        ("search", ["search"], "keep"),
        ("manual", ["manual"], "keep"),
        ("removed", ["manual"], "manual"),
        (None, [None], None),
    ],
)
def test_merging(client, kept, others, expected):
    ids = [add_venue(client, f"V{i}") for i in range(len(others) + 1)]
    with db.write_session() as s:
        for i, (vid, source) in enumerate(zip(ids, [kept, *others], strict=True)):
            r = s.get_one(VenueRow, db.str_to_uuid(vid))
            r.geo_source = source
            if source in ("search", "manual"):
                r.lat = r.lon = float(i)
    catalogue.merge_entries("venue", ids[0], ids[1:])
    source, lat, _ = state(ids[0])
    if expected == "keep":
        assert (source, lat) == (kept, 0)
    else:
        assert source == expected
        assert lat == (None if expected is None else 1)


# ── Upgrade ───────────────────────────────────────────────────────────────────


def adopt():
    with db.write_session() as s:
        upgrade._adopt_venue_cache(s)


def pos(coords):
    return {"lat": coords[0], "lon": coords[1]}


def test_upgrade_takes_over_the_caches(accounts, web):
    anna, bert = accounts.join("anna"), accounts.join("bert")
    ids = {n: add_venue(anna, n) for n in ("Palladium", "Arena", "Alt", "Fertig", "Weg", "Leer")}
    catalogue.merge_entries("venue", ids["Palladium"], [ids["Alt"]])
    place(anna, ids["Fertig"], (1, 1))
    anna.delete(f"/api/venues-catalogue/{ids['Weg']}/location")
    caches = {
        "admin": {"Alt|Köln": pos(BY_HAND), "Arena|Köln": pos((50.1, 6.1))},
        "anna": {
            "palladium köln|KÖLN": pos(COLOGNE),  # newer, but only a search result
            "Arena|Köln": pos((50.2, 6.2)),
            "Fertig|Köln": pos(BY_HAND),
            "Weg|Köln": pos(BY_HAND),
            "Unbekannt|Köln": pos(BY_HAND),
        },
    }
    clients = {"admin": accounts.admin, "anna": anna}
    for name, cache in caches.items():
        # Still accepted: older clients keep writing it.
        assert clients[name].put("/api/kv/venueCache", json=cache).status_code == 200
        clients[name].put("/api/kv/cityCache", json={"köln": pos(COLOGNE)})
    bert.put("/api/kv/ratings", json={"e": {"Band": 5}})
    adopt()
    assert state(ids["Palladium"]) == ("manual", *BY_HAND)
    assert state(ids["Arena"]) == ("search", 50.2, 6.2)
    assert state(ids["Fertig"]) == ("manual", 1, 1)
    assert state(ids["Weg"])[0] == "removed"
    assert state(ids["Leer"])[0] is None
    with db.session() as s:
        assert set(s.exec(select(UserKv.key))) == {"ratings"}

    # An older client uploads its values again: nothing changes.
    anna.put("/api/kv/venueCache", json={"Palladium|Köln": pos((3, 3))})
    adopt()
    adopt()
    assert state(ids["Palladium"]) == ("manual", *BY_HAND)


@pytest.mark.parametrize(
    "value",
    [
        None,
        [1],
        "x",
        {"Palladium|Köln": None},
        {"Palladium|Köln": {"lat": "50", "lon": 6}},
        {"Palladium|Köln": {"lat": float("nan"), "lon": 6}},
        {"Palladium|Köln": {"lat": 10**400, "lon": 6}},
        {"Palladium|Köln": {"lat": 50}},
        {"": pos(COLOGNE), "|": pos(COLOGNE), "|||": pos(COLOGNE), "Palladium": pos(COLOGNE)},
    ],
)
def test_malformed_caches_do_not_matter(client, value):
    vid = add_venue(client)
    with db.write_session() as s:
        s.add(UserKv(user_id="u", key="venueCache", value=value))
    adopt()
    assert state(vid) == (None, None, None)
    with db.session() as s:
        assert not s.exec(select(UserKv)).all()


def test_the_browser_does_not_ask_nominatim():
    static = Path(geocoding.__file__).parent / "static"
    files = [static / "index.html", *(static / "js").glob("*.js")]
    assert not [f.name for f in files if re.search(r"nominatim\.", f.read_text("utf-8"))]


def test_events_of_a_merge_are_in_the_catalogue(client, web):
    """The map needs an id for the venues of every event write."""
    a = add_tour(client, ("Arena", "Berlin"))
    b = add_tour(client, ("Arena", "Berlin"), ("Halle", "Bonn"))
    uid = client.get("/api/auth/status").get_json()["user"]["id"]
    events.merge_event(a["id"], b["id"], uid)
    assert all(v["id"] for v in client.get("/api/venue-locations").get_json())
