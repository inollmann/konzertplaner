"""Setlists: the rules for slots and predictions, and the requests to setlist.fm."""

import json
import uuid
from datetime import date, timedelta
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlmodel import select

import db
import services
import setlists
from concert import Festival, Tour
from models import ArtistRow, SetlistCache
from setlists import Show, Slot, Song

DAY = date(2026, 12, 7)
HEADLINER = Slot("H", "headliner", None)
SUPPORT = Slot("S", "main_support", 45)
OPENER = Slot("O", "opener", 30)
KEY = "geheimer-schluessel"


def songs(n, encore=0, prefix="Song"):
    return tuple(Song(f"{prefix} {i}", None, i >= n - encore) for i in range(n))


def show(days, count=10, **fields):
    """A show `days` after the concert; every song takes 4.5 minutes incl. pause."""
    fields.setdefault("songs", songs(count))
    return Show(day=DAY + timedelta(days=days), **fields)


def find(slot, shows, tour=(), city="", lengths=None):
    return setlists.find_setlist(slot, shows, list(tour), DAY, DAY, city, lengths or {})


def names(result):
    return [song["name"] for song in result["songs"]]


# ── Slots ─────────────────────────────────────────────────────────────────────


def test_slots_follow_the_support_order_and_who_is_present():
    tour = Tour(artist=["A", "B"], support=["C", "D", "E"])
    first = tour.add_concert("2026-12-07", "Köln", "X", support_present=["E", "D", "C"])
    second = tour.add_concert("2026-12-08", "Köln", "X", support_present=["E", "D"])
    assert setlists.slots(tour, first) == [
        ("A", "headliner", None),
        ("B", "headliner", None),
        ("C", "main_support", 45),
        ("D", "opener", 30),
        ("E", "opener", 30),
    ]
    assert setlists.slots(tour, second)[2:] == [("D", "main_support", 45), ("E", "opener", 30)]


def test_no_support_leaves_only_the_headliner():
    tour = Tour(artist=["A"], support=["C"])
    concert = tour.add_concert("2026-12-07", "Köln", "X", no_support=True)
    assert setlists.slots(tour, concert) == [("A", "headliner", None)]


def test_festival_slots():
    festival = Festival("F", bands_to_watch=["A", "B"])
    assert setlists.slots(festival) == [("A", "festival", 45), ("B", "festival", 45)]
    assert setlists.slots(festival, minutes=90)[0].minutes == 90


def test_estimated_minutes():
    three = (Song("Don’t"), Song("B"), Song("Unknown"))
    assert setlists.estimate_minutes(three, {}) == 13.5
    # Unknown songs take the median of the band.
    assert setlists.estimate_minutes(three, {"don't": 60, "b": 120}) == 1 + 2 + 1.5 + 1.5


# ── Sources ───────────────────────────────────────────────────────────────────


def test_played_wins_and_the_city_decides():
    tour = [show(-1)]
    shows = [
        show(0, 8, city="Bonn", url="bonn"),
        show(0, 3, city="KÖLN", url="köln", songs=(Song("X"), Song("Y", "Z", True), Song("X"))),
        *tour,
    ]
    result = find(HEADLINER, shows, tour, "Köln")
    assert (result["source"], result["based_on"], result["url"]) == ("played", 1, "köln")
    assert result["songs"][1] == {
        "name": "Y",
        "share": None,
        "count": None,
        "encore": True,
        "cover": "Z",
    }
    assert names(result) == ["X", "Y", "X"]
    # An empty setlist on that day does not count.
    assert find(HEADLINER, [show(0, 0), *tour], tour)["source"] == "tour"


def test_no_setlists():
    result = find(SUPPORT, [show(-1, 0), show(-2, 2)])
    assert (result["source"], result["songs"], result["estimated_minutes"]) == ("none", [], None)


@pytest.mark.parametrize(
    ("a", "b", "same"),
    [
        ("Tsunami Sea Tour 2026", "Tsunami Sea UK + Europe", True),
        ("European Tour", "European Tour 2026", True),
        ("Tour", "Tour", False),
        ("Live", "Live 2026", False),
        ("", "", False),
        ("Tour 2026", "US Tour 2026", False),
        ("Sea", "Season", False),
    ],
)
def test_tour_names(a, b, same):
    assert setlists._same_tour(a, b) is same


def test_headliner_tour_by_name():
    shows = [show(-200, tour="Doom"), show(-150, tour="Doom Tour"), show(-1), show(20, tour="doom")]
    assert setlists.headliner_tour(shows, DAY, "DOOM 2026") == [shows[1], shows[3]]


def test_headliner_tour_as_a_block_of_shows():
    block = [show(-14), show(-6), show(0, 0), show(9, 0)]
    others = [show(-40), show(-25), show(20)]
    found = setlists.headliner_tour(block + others, DAY, "Tour")
    assert sorted(found) == sorted(block)
    # Another tour name ends the block; the next show may be 10 days away.
    assert setlists.headliner_tour([show(-3), show(-5, tour="B")], DAY, "Tour") == [show(-3)]
    assert setlists.headliner_tour([show(-11)], DAY, "Tour") == []
    assert setlists.headliner_tour([], DAY, "Tour") == []


def test_support_tour_through_the_headliners_venue():
    headliner = [show(-1, 0, venue="v1"), show(-2, venue="v2")]
    same = show(-1, 7, venue="v1")
    shows = [same, show(-2, venue="other"), show(-5, venue="v1")]
    assert setlists.support_tour(shows, headliner) == [same]


# ── Reference shows ───────────────────────────────────────────────────────────


def test_incomplete_setlists_do_not_count():
    shows = [show(-1, 12), show(-2, 11), show(-3, 5), show(-4, 2), show(-5, 0)]
    assert setlists.complete_shows(shows) == shows[:2]
    assert find(HEADLINER, shows, shows)["based_on"] == 2


def test_age_limit_unless_there_are_too_few_shows():
    recent = [show(-100), show(-200), show(-300)]
    old = show(-900)
    assert setlists.pick_reference([*recent, old, show(5)], DAY, None, {})[0] == recent
    assert setlists.pick_reference([*recent[:2], old], DAY, None, {})[0] == [*recent[:2], old]
    many = [show(-i) for i in range(1, 40)]
    assert setlists.pick_reference(many, DAY, None, {})[0] == many[:20]


def test_headliner_without_festival_sets():
    shows = [show(-1, 11), show(-2, 11), show(-30, 20), show(-31, 20), show(-32, 19)]
    result = find(HEADLINER, shows)
    assert (result["source"], result["based_on"], len(result["songs"])) == ("recent", 3, 20)


def test_headliner_that_lately_played_support():
    own = [show(-200, 18), show(-201, 18), show(-202, 17)]
    result = find(HEADLINER, [show(-i, 8) for i in range(1, 60)] + own)
    assert (result["source"], result["based_on"], len(result["songs"])) == ("recent", 3, 18)


def test_support_prefers_sets_of_the_right_length():
    # Short sets count although they have less than half the songs of the others.
    short = [show(-50, 9), show(-51, 10), show(-52, 9)]
    result = find(SUPPORT, [show(-i, 22) for i in range(1, 9)] + short)
    assert (result["based_on"], result["shortened"], len(result["songs"])) == (3, False, 10)
    assert result["estimated_minutes"] == 45


@pytest.mark.parametrize(("slot", "count"), [(SUPPORT, 10), (OPENER, 7)])
def test_long_shows_are_shortened(slot, count):
    shows = [show(-i, songs=songs(20, encore=2)) for i in range(1, 6)]
    result = find(slot, shows)
    assert (result["shortened"], len(result["songs"])) == (True, count)
    assert abs(result["estimated_minutes"] - slot.minutes) <= 2.5
    assert not any(song["encore"] for song in result["songs"])
    # Of equally frequent songs, the closing ones stay.
    assert names(result)[-1] == "Song 19"


def test_short_songs_fill_the_slot():
    shows = [show(-i, 30) for i in range(1, 5)]
    lengths = {song.key: 90 for song in songs(30)}
    result = find(OPENER, shows, lengths=lengths)
    assert (len(result["songs"]), result["estimated_minutes"]) == (15, 30)


# ── Prediction ────────────────────────────────────────────────────────────────


def test_prediction_counts_orders_and_separates_the_encore():
    def played(days, *titles, encore=()):
        return show(days, songs=tuple(Song(t, None, t in encore) for t in titles))

    shows = [
        played(-182, "A", "Rare", "C", "Hit", encore=("Hit",)),
        played(-364, "A", "B", "C", "Hit", "C", encore=("Hit",)),
        played(0, "A", "b", "Hit", "C", encore=("C", "Hit")),
    ]
    result = setlists.predict(shows, DAY, None, {})
    assert [(s["name"], s["count"], s["encore"]) for s in result] == [
        ("A", 3, False),
        ("b", 2, False),
        ("Hit", 3, True),
        ("C", 3, True),
    ]
    # Weights 1, 1/2 and 1/4: the newer shows count more.
    assert [s["share"] for s in result] == [1, 0.71, 1, 1]
    assert setlists.predict(shows, DAY, None, {}) == result


# ── API ───────────────────────────────────────────────────────────────────────


def mbid(n):
    return str(uuid.UUID(int=n))


class Web:
    """Answers like the two services. `status` lets a host or a band fail."""

    def __init__(self):
        self.artists = {}  # mbid -> (name, setlists)
        self.lengths = {}
        self.status = {}
        self.asked = []

    def add(self, name, *shows, n=None):
        n = n or len(self.artists) + 1
        self.artists[mbid(n)] = (name, list(shows))
        return mbid(n)

    def fetch(self, url, headers):
        parts = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        self.asked.append(url)
        for text, status in self.status.items():
            if text in url:
                raise status if isinstance(status, Exception) else self.error(url, status)
        if parts.hostname == "musicbrainz.org":
            assert "x-api-key" not in headers
            return json.dumps(
                {"recordings": [{"title": t, "length": ms} for t, ms in self.lengths.items()]}
            ).encode()
        assert (parts.hostname, headers["x-api-key"]) == ("api.setlist.fm", KEY)
        path = parts.path.removeprefix("/rest/1.0/")
        if path == "search/artists":
            word = query["artistName"].casefold()
            key, items = (
                "artist",
                [
                    {"mbid": m, "name": name, "disambiguation": f"Band {m[-1]}"}
                    for m, (name, _) in self.artists.items()
                    if word in name.casefold()
                ],
            )
        else:
            key = "setlist"
            band = query.get("artistMbid") or path.split("/")[1]
            items = [
                s
                for s in self.artists[band][1]
                if s["eventDate"].endswith(query.get("year", ""))
                and query.get("date") in (None, s["eventDate"])
            ]
        page = int(query.get("p", 1))
        found = items[(page - 1) * 20 : page * 20]
        if not found:
            raise self.error(url, 404)
        return json.dumps({"total": len(items), key: found}).encode()

    def error(self, url, status):
        return HTTPError(url, status, KEY, {}, None)

    def count(self, text="api.setlist.fm"):
        return sum(text in url for url in self.asked)


def setlist(day, titles=(), **fields):
    return {
        "eventDate": day.strftime("%d-%m-%Y"),
        "venue": {"id": fields.pop("venue", "v"), "city": {"name": fields.pop("city", "Köln")}},
        "url": f"https://www.setlist.fm/setlist/{day}",
        "sets": {"set": [{"song": [{"name": t} for t in titles]}] if titles else []},
        **fields,
    }


@pytest.fixture
def web(monkeypatch):
    fake = Web()
    monkeypatch.setenv("SETLISTFM_API_KEY", KEY)
    monkeypatch.setattr(services, "fetch", fake.fetch)
    monkeypatch.setattr(services.Pace, "wait", lambda self: None)
    return fake


@pytest.fixture
def ask(client):
    """Create an event and return its acts."""

    def ask(artist, support=(), day=DAY, status=200, tour="Tour"):
        concert = {"date": day.isoformat(), "city": "Köln", "venue": "X"}
        event = client.post(
            "/api/events",
            json={"artist": artist, "support": support, "tour_name": tour, "concerts": [concert]},
        ).get_json()
        url = f"/api/events/{event['id']}/setlists?concert_id={event['concerts'][0]['id']}"
        response = client.get(url)
        assert response.status_code == status, response.text
        assert KEY not in response.text
        return response.get_json() if status != 200 else response.get_json()["acts"]

    return ask


def age_cache(**age):
    with db.write_session() as s:
        for row in s.exec(select(SetlistCache)):
            row.fetched_at = db.as_utc(row.fetched_at) - timedelta(**age)


def stored_mbid(name):
    with db.session() as s:
        return s.exec(select(ArtistRow.setlistfm_mbid).where(ArtistRow.name == name)).one()


ABC = ("A", "B", "C")


def test_acts_have_their_own_sources(web, ask):
    nights = [DAY - timedelta(days=i) for i in range(1, 4)]
    web.add("Head", *(setlist(d, ABC, venue=f"v{d.day}") for d in nights))
    web.add("Main", *(setlist(d, ABC, venue=f"v{d.day}") for d in nights[1:]))
    long = [f"S{i}" for i in range(20)]
    web.add("Opener", *(setlist(d, long, venue="other") for d in nights))
    web.add("Today", setlist(DAY, ("A",)))
    acts = ask("Head", ["Main", "Opener", "Today", "Nobody"])
    assert [(a["name"], a["slot"], a["source"], a["based_on"]) for a in acts] == [
        ("Head", "headliner", "tour", 3),
        ("Main", "main_support", "tour", 2),
        ("Opener", "opener", "recent", 3),
        ("Today", "opener", "played", 1),
        ("Nobody", "opener", "none", 0),
    ]
    assert acts[2]["shortened"] and acts[2]["target_minutes"] == 30
    assert acts[0]["url"] == f"https://www.setlist.fm/setlist/{nights[0]}"
    assert acts[4]["url"] == "https://www.setlist.fm/search?query=Nobody"
    assert all(a["artist_id"] and a["choices"] == [] for a in acts)
    # Everything is cached now, including the band that was not found.
    asked = len(web.asked)
    ask("Head", ["Main", "Opener", "Today", "Nobody"])
    assert len(web.asked) == asked


def test_only_the_headliners(web):
    web.add("H", setlist(DAY - timedelta(days=3), "ABC"))
    web.add("S", setlist(DAY - timedelta(days=3), "ABC"))
    tour = Tour(artist=["H"], support=["S"])
    tour.add_concert(DAY.isoformat(), "Köln", "X", support_present=["S"])
    acts = setlists.event_setlists(tour, tour.concerts[0].id, headliners_only=True)
    assert [(act["name"], len(act["songs"])) for act in acts] == [("H", 3)]


def test_tape_empty_names_foreign_links_and_lengths(web, ask):
    entry = setlist(DAY, url="javascript:alert(1)")
    entry["sets"]["set"] = [
        {"song": [{"name": "Intro", "tape": True}, {"name": ""}, {"name": "Don’t"}]},
        {"encore": 1, "song": [{"name": "End", "cover": {"name": "X"}}]},
    ]
    web.add("Head", entry)
    web.lengths = {"don't": 60_000, "End": 120_000, "Broken": None}
    [act] = ask("Head")
    assert [(s["name"], s["encore"], s["cover"]) for s in act["songs"]] == [
        ("Don’t", False, None),
        ("End", True, "X"),
    ]
    assert (act["estimated_minutes"], act["url"]) == (4, "https://www.setlist.fm/")


def test_failed_lengths_are_retried_soon(web, ask):
    web.add("Head", setlist(DAY, ("A", "B")))
    web.lengths = {"A": 60_000, "B": 60_000}
    web.status = {"musicbrainz": 503}
    assert ask("Head")[0]["estimated_minutes"] == 9
    assert web.count("musicbrainz") == 5
    web.status = {}
    assert ask("Head")[0]["estimated_minutes"] == 9
    age_cache(minutes=11)
    assert ask("Head")[0]["estimated_minutes"] == 3
    age_cache(hours=25)  # known lengths do not change
    ask("Head")
    assert web.count("musicbrainz") == 6


def test_shows_before_the_latest_pages(web, ask):
    latest = [setlist(DAY - timedelta(days=i)) for i in range(110)]
    old = date(2024, 5, 4)
    web.add("Head", *latest, setlist(old, ABC), setlist(old - timedelta(days=5), ABC))
    assert ask("Head", day=old)[0]["source"] == "played"
    assert ask("Head", day=old - timedelta(days=1))[0]["source"] == "tour"
    assert web.count("year=2024") == 1


@pytest.mark.parametrize(
    ("status", "code"), [(429, 503), (401, 503), (500, 502), (OSError(KEY), 502)]
)
def test_failures_and_outdated_cache(web, ask, status, code):
    web.add("Head", setlist(DAY, ABC))
    web.status = {"api.setlist.fm": status}
    assert ask("Head", status=code)["error"]
    web.status = {}
    assert ask("Head")[0]["source"] == "played"
    age_cache(hours=25)
    web.status = {"api.setlist.fm": status}
    asked = web.count()
    assert ask("Head")[0]["source"] == "played"
    assert web.count() > asked


def test_one_band_may_fail(web, ask):
    web.add("Head", setlist(DAY, ABC))
    broken = web.add("Main", setlist(DAY, ABC))
    web.status = {f"artist/{broken}": 500}
    assert [a["source"] for a in ask("Head", ["Main"])] == ["played", "error"]


def test_outdated_cache_is_deleted(web, ask):
    web.add("Head", setlist(DAY, ABC))
    ask("Head")
    age_cache(days=8)
    ask("Head")
    web.add("Other")
    ask("Other")
    with db.session() as s:
        assert all(
            db.utcnow() - db.as_utc(row.fetched_at) < timedelta(days=1)
            for row in s.exec(select(SetlistCache))
        )


def test_namesakes(web, ask, client):
    many = [setlist(DAY - timedelta(days=i), ABC) for i in range(30)]
    first = web.add("Twin", *many)
    second = web.add("TWIN", *many[:7])
    web.add("Twins", *many)
    [act] = ask("Twin")
    assert (act["source"], act["songs"], act["based_on"]) == ("ambiguous", [], 0)
    assert act["choices"] == [
        {"mbid": first, "name": "Twin", "disambiguation": "Band 1"},
        {"mbid": second, "name": "TWIN", "disambiguation": "Band 2"},
    ]
    assert stored_mbid("Twin") is None

    url = f"/api/artists/{act['artist_id']}/setlistfm"
    for bad in (mbid(3), "x", "{" + first + "}"):
        assert client.put(url, json={"mbid": bad}).status_code == 400
    assert client.put(url, json={}).status_code == 400
    missing = f"/api/artists/{uuid.uuid4()}/setlistfm"
    assert client.put(missing, json={"mbid": first}).status_code == 404
    assert client.put(url, json={"mbid": second}).status_code == 200
    assert stored_mbid("Twin") == second
    [act] = ask("Twin")
    assert (act["source"], len(act["choices"])) == ("played", 2)


def test_clear_winner_is_stored_and_can_be_corrected(web, ask, client):
    many = [setlist(DAY - timedelta(days=i), ABC) for i in range(20)]
    big = web.add("Twin", *many)
    small = web.add("Twin", *many[:2])
    [act] = ask("Twin")
    assert (act["source"], len(act["choices"]), stored_mbid("Twin")) == ("played", 2, big)
    client.put(f"/api/artists/{act['artist_id']}/setlistfm", json={"mbid": small})
    ask("Twin")
    assert stored_mbid("Twin") == small


def test_mbid_survives_edits_and_merges(web, ask, client):
    band = web.add("Head", setlist(DAY, ABC))
    aid = ask("Head")[0]["artist_id"]
    client.put(f"/api/artists/{aid}", json={"name": "HEAD", "eventim_name": "x"})
    assert stored_mbid("HEAD") == band
    other = client.post("/api/artists", json={"name": "The Head"}).get_json()["id"]
    merge = {"kind": "artist", "keep": other, "remove": [aid]}
    assert client.post("/api/catalogue/merge", json=merge).status_code == 200
    assert stored_mbid("The Head") == band


def test_renamed_artist_is_looked_up_again(web, ask, client):
    web.add("Hed", setlist(DAY, ABC), n=8)
    right = web.add("Head", setlist(DAY, ABC), n=9)
    aid = ask("Hed")[0]["artist_id"]
    client.put(f"/api/artists/{aid}", json={"name": "Head"})
    ask("Head")
    assert stored_mbid("Head") == right


def test_festival(web, client):
    second_day = DAY + timedelta(days=1)
    web.add("Band", setlist(second_day, ABC))
    fields = {"event_type": "festival", "name": "F", "date": DAY.isoformat()}
    fields |= {"end_date": second_day.isoformat(), "bands_to_watch": ["Band"]}
    url = f"/api/events/{client.post('/api/events', json=fields).get_json()['id']}/setlists"
    [act] = client.get(url).get_json()["acts"]
    assert (act["slot"], act["target_minutes"], act["source"]) == ("festival", 45, "played")
    assert client.get(f"{url}?minutes=90").get_json()["acts"][0]["target_minutes"] == 90
    assert client.get(f"{url}?minutes=44").status_code == 400
    assert client.get(f"{url}?concert_id=x").status_code == 404


def test_access_and_missing_key(web, accounts, monkeypatch):
    bob = accounts.join("bob")
    event = bob.post(
        "/api/events", json={"artist": "Head", "concerts": [{"date": "2026-12-07"}]}
    ).get_json()
    url = f"/api/events/{event['id']}/setlists"
    concert = f"{url}?concert_id={event['concerts'][0]['id']}"
    assert bob.get(concert).status_code == 200
    refused = accounts.admin.get(concert)
    assert (refused.status_code, refused.get_json()["error"]) == (404, "Event nicht gefunden")
    assert (bob.get(url).status_code, bob.get(f"{url}?concert_id=x").status_code) == (404, 404)
    status = "/api/auth/status"
    assert bob.get(status).get_json()["features"] == {
        "setlists": True,
        "setlist_videos": False,
        "songs": True,
        "push": True,
        "calendar": True,
    }
    monkeypatch.setenv("SETLISTFM_API_KEY", " ")
    assert bob.get(concert).status_code == 404
    assert bob.get(status).get_json()["features"] == {
        "setlists": False,
        "setlist_videos": False,
        "songs": True,
        "push": True,
        "calendar": True,
    }
    bob.post("/api/auth/logout")
    assert bob.get(status).get_json()["features"] == {}


# ── Songs heard live ──────────────────────────────────────────────────────────


def create(client, **fields):
    return client.post("/api/events", json=fields).get_json()


def heard(client, *shows, artist="Band", status=200):
    """`shows` are events (their first concert, if any)."""
    refs = [
        {"event": ev["id"], "concert": (ev.get("concerts") or [{}])[0].get("id")} for ev in shows
    ]
    response = client.post("/api/heard-songs", json={"artist": artist, "shows": refs})
    assert response.status_code == status, response.text
    assert KEY not in response.text
    return response.get_json()


def concert(client, day, artist="Band", **fields):
    return create(
        client, artist=artist, concerts=[{"date": day.isoformat(), "city": "Köln"}], **fields
    )


def festival(client, first, days, **fields):
    last = first + timedelta(days=days - 1)
    fields |= {"date": first.isoformat(), "end_date": last.isoformat(), "bands_to_watch": ["Band"]}
    return create(client, event_type="festival", name="F", **fields)


def test_heard_songs_are_counted_per_night(web, client):
    days = [DAY - timedelta(days=400 * n) for n in range(4)]
    web.add(
        "Band",
        setlist(days[0], ("New", "Hit", "Hit")),
        setlist(days[0], ("Wrong", "City", "X"), city="Bonn"),
        setlist(days[1], ("hit", "Old")),
        setlist(days[2]),  # announced, nobody filled it in
    )
    events = [concert(client, day) for day in days]
    result = heard(client, *events)
    assert (result["status"], result["error"], result["choices"]) == ("ok", "", [])
    assert [(s["name"], s["count"]) for s in result["songs"]] == [
        ("Hit", 2),
        ("New", 1),
        ("Old", 1),
    ]
    assert [s["songs"] for s in result["shows"]] == [3, 2, 0, 0]
    assert result["shows"][0]["url"].startswith("https://www.setlist.fm/")
    asked = web.count()
    assert asked == 5  # the band and one per night
    heard(client, *events)
    assert web.count() == asked


def test_heard_songs_at_a_festival(web, client):
    second = DAY + timedelta(days=1)
    web.add("Band", setlist(second, ABC))
    assert heard(client, festival(client, DAY, 3))["shows"][0]["songs"] == 3
    assert web.count("date=") == 2  # stops at the day that fits
    web.asked.clear()
    age_cache(days=2)
    act = {"id": "a", "day": second.isoformat(), "stage": "S", "band": "BAND", "start": "20:00"}
    planned = festival(client, DAY, 3, schedule=[act | {"end": ""}])
    assert heard(client, planned)["shows"][0]["songs"] == 3
    assert web.count("date=") == 1


def test_heard_songs_keep_what_was_found_before_a_failure(web, client):
    old = DAY - timedelta(days=400)
    web.add("Band", setlist(DAY, ABC), setlist(old, ABC))
    events = [concert(client, DAY), concert(client, old), concert(client, old - timedelta(days=1))]
    web.status[old.strftime("%d-%m-%Y")] = 429
    result = heard(client, *events)
    assert ([s and s["songs"] for s in result["shows"]], len(result["songs"])) == (
        [3, None, None],
        3,
    )
    assert "Anfragelimit" in result["error"]
    assert "Anfragelimit" in heard(client, *events[1:], status=503)["error"]


def test_heard_songs_limit_the_requests(web, client, monkeypatch):
    monkeypatch.setattr(setlists, "_MAX_NIGHTS", 1)
    web.add("Band", setlist(DAY, ABC))
    events = [concert(client, DAY), concert(client, DAY - timedelta(days=1))]
    result = heard(client, *events)
    assert (result["shows"][1], result["error"]) == (None, "")
    monkeypatch.setattr(setlists, "_MAX_ASKED", 1)
    heard(client, *events, status=400)
    heard(client, status=400)
    heard(client, events[0], artist=" ", status=400)


def test_heard_songs_unknown_and_ambiguous_bands(web, client):
    event = concert(client, DAY)
    assert heard(client, event)["status"] == "unknown"
    age_cache(days=8)
    web.add("Band", setlist(DAY, ABC))
    web.add("Band", setlist(DAY, ABC))
    result = heard(client, event)
    assert (result["status"], len(result["choices"]), result["songs"]) == ("ambiguous", 2, [])


def test_heard_songs_only_of_own_events(web, accounts, monkeypatch):
    bob = accounts.join("bob")
    web.add("Band", setlist(DAY, ABC))
    event = concert(bob, DAY)
    assert heard(bob, event)["shows"][0]["songs"] == 3
    assert heard(accounts.admin, event)["shows"] == [None]
    monkeypatch.setenv("SETLISTFM_API_KEY", "")
    heard(bob, event, status=404)


# ── Requests ──────────────────────────────────────────────────────────────────


def test_pace_keeps_the_distance(monkeypatch):
    now, slept = [100.0], []

    def sleep(seconds):
        slept.append(seconds)
        now[0] += seconds

    monkeypatch.setattr(services.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(services.time, "sleep", sleep)
    pace = services.Pace(0.5)
    pace.wait()
    pace.wait()
    now[0] += 0.4
    pace.wait()
    now[0] += 2
    pace.wait()
    assert slept == pytest.approx([0.5, 0.1])


def test_redirects_are_not_followed():
    handler = services.NoRedirect()
    assert handler.redirect_request(None, None, 302, "", {}, "http://localhost/") is None
