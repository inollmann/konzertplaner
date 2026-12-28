"""The schedule of a festival (shared) and the own picks in it (personal)."""

import pytest
from sqlalchemy import inspect
from sqlmodel import select

import db
from models import ArtistRow, EventRow, add_missing_columns


def act(band, start="20:00", end="21:00", day="2026-06-05", stage="Utopia", **more):
    return {"day": day, "stage": stage, "band": band, "start": start, "end": end, **more}


FESTIVAL = {"event_type": "festival", "name": "Fest", "date": "2026-06-05", "city": "Köln"}


def create(client, *acts, **more):
    r = client.post("/api/events", json={**FESTIVAL, "schedule": list(acts), **more})
    assert r.status_code == 201, r.get_json()
    return r.get_json()


def pick(client, ev, *ids):
    return client.put(f"/api/events/{ev['id']}/schedule-picks", json={"picks": list(ids)})


def bands(ev):
    return [a["band"] for a in ev["schedule"]]


# ── Schedule ──────────────────────────────────────────────────────────────────


def test_schedule_is_cleaned_and_sorted_by_day_only(client):
    ev = create(
        client,
        act("Drei", day="2026-06-06"),
        act("Eins", "00:45", "2:00", stage="Zelt", id="a1", extra="weg"),
        act("Zwei", "9:30", None, stage="Arena", id="a1"),
    )
    assert bands(ev) == ["Eins", "Zwei", "Drei"]
    first, second, _ = ev["schedule"]
    assert first == {**act("Eins", "00:45", "02:00", stage="Zelt"), "id": "a1"}
    assert (second["start"], second["end"]) == ("09:30", "")
    assert len({a["id"] for a in ev["schedule"]}) == 3


@pytest.mark.parametrize(
    ("schedule", "message"),
    [
        ("x", "Ungültiger Spielplan"),
        (["x"], "Ungültiger Spielplan"),
        ([act(" ")], "fehlt die Band"),
        ([act("A", day="")], "fehlt der Tag"),
        ([act("A", day="2026-02-30")], "Ungültiger Tag bei „A“"),
        ([act("A", start="")], "fehlt der Beginn"),
        ([act("A", end="24:10")], "Ungültige Uhrzeit bei „A“"),
        ([act("A")] * 501, "höchstens 500"),
    ],
)
def test_invalid_schedule(client, schedule, message):
    r = client.post("/api/events", json={**FESTIVAL, "schedule": schedule})
    assert r.status_code == 400
    assert message in r.get_json()["error"]


def test_other_edits_keep_the_schedule(client):
    ev = create(client, act("Eins"))
    url = f"/api/events/{ev['id']}"
    assert client.put(url, json={"city": "Bonn"}).get_json()["schedule"] == ev["schedule"]
    assert client.put(url, json={"schedule": []}).get_json()["schedule"] == []
    with db.session() as s:
        assert "schedule" not in s.get_one(EventRow, ev["id"]).attrs


def test_bands_follow_the_catalogue_but_are_not_added(client):
    artist = client.post("/api/artists", json={"name": "Linkin Park"}).get_json()
    ev = create(client, act("LINKIN PARK"), act("Bush"))
    assert bands(ev) == ["Linkin Park", "Bush"]
    assert "Bush" not in client.get("/api/bands").get_json()
    client.put(f"/api/artists/{artist['id']}", json={"name": "LP"})
    assert bands(client.get("/api/events").get_json()[0]) == ["LP", "Bush"]
    with db.session() as s:
        assert s.exec(select(ArtistRow.name)).all() == ["LP"]


# ── Picks ─────────────────────────────────────────────────────────────────────


def test_picks_do_not_change_the_revision(client):
    ev = create(client, act("Eins", id="a"), act("Zwei", id="b"), schedule_picks=["b"])
    assert ev["schedule_picks"] == ["b"]
    saved = pick(client, ev, "b", "a", "a", "gibt-es-nicht").get_json()
    assert (saved["schedule_picks"], saved["rev"]) == (["a", "b"], ev["rev"])
    # A removed act disappears from the picks, the others stay.
    saved = client.put(
        f"/api/events/{ev['id']}", json={"schedule": [act("Eins", "22:00", "", id="a")]}
    ).get_json()
    assert saved["schedule_picks"] == ["a"]
    assert client.put(f"/api/events/{ev['id']}/schedule-picks", json={}).status_code == 400
    assert pick(client, ev, 1).status_code == 400
    assert pick(client, {"id": "fremd"}).status_code == 404


def test_picks_are_personal(accounts):
    anna, ben, cara = (accounts.join(n) for n in ("anna", "ben", "cara"))
    ids = {n: accounts.ids[n] for n in ("anna", "ben", "cara")}
    ev = create(anna, act("Eins", id="a"))
    anna.post(f"/api/events/{ev['id']}/members", json={"user_ids": [ids["ben"]]})
    pick(anna, ev, "a")
    (shared,) = ben.get("/api/events").get_json()
    assert (bands(shared), shared["schedule_picks"]) == (["Eins"], [])
    # A friend's feed has neither.
    cara.post("/api/friends/requests", json={"user_id": ids["anna"]})
    anna.post(f"/api/friends/{ids['cara']}/accept")
    (seen,) = cara.get("/api/friends/feed").get_json()
    assert not {"schedule", "schedule_picks"} & seen.keys()


@pytest.fixture
def trio(accounts):
    """anna is friends with ben and cara, who do not know each other."""
    people = {n: accounts.join(n) for n in ("anna", "ben", "cara")}
    for other in ("ben", "cara"):
        people["anna"].post("/api/friends/requests", json={"user_id": accounts.ids[other]})
        people[other].post(f"/api/friends/{accounts.ids['anna']}/accept")
    return people


def share(client, ev, shared=True):
    r = client.put(f"/api/events/{ev['id']}/schedule-shared", json={"shared": shared})
    assert (r.status_code, r.get_json()["schedule_shared"]) == (200, shared)
    assert r.get_json()["rev"] == ev["rev"]


def friends(client, ev):
    seen = client.get(f"/api/events/{ev['id']}/schedule-friends").get_json()
    return {p["name"].split()[0]: (p["picks"], [a["band"] for a in p["missing"]]) for p in seen}


def test_picks_are_shown_to_friends_only_when_shared(trio, accounts):
    anna, ben, cara = trio.values()
    ev = create(anna, act("Eins", id="a"), act("Zwei", id="b"))
    ids = [accounts.ids["ben"], accounts.ids["cara"]]
    anna.post(f"/api/events/{ev['id']}/members", json={"user_ids": ids})
    pick(ben, ev, "b", "a")
    assert ev["schedule_shared"] is False
    assert friends(anna, ev) == {}
    share(ben, ev)
    assert friends(anna, ev) == {"Ben": (["a", "b"], [])}
    assert friends(cara, ev) == {}  # a member, but not a friend of ben
    # Hidden from the feed: anna is a member too and knows about it anyway.
    ben.put(f"/api/events/{ev['id']}", json={"friends_hidden": True})
    assert "Ben" in friends(anna, ev)
    share(ben, ev, False)
    assert friends(anna, ev) == {}
    share(ben, ev)
    anna.delete(f"/api/friends/{accounts.ids['ben']}")
    assert friends(anna, ev) == {}


def test_friends_with_an_event_of_their_own(trio):
    anna, ben, cara = trio.values()
    mine = create(
        anna, act("Motörhead!", id="a"), act("Zwei", id="b"), act("Zwei", "23:00", id="c")
    )
    theirs = create(
        ben, act("MOTORHEAD", "20:15", id="x"), act("Zwei", "23:00", id="y"), act("Neu", id="z")
    )
    pick(ben, theirs, "x", "y", "z")
    assert friends(anna, mine) == {}
    share(ben, theirs)
    assert friends(anna, mine) == {"Ben": (["a", "c"], ["Neu"])}
    ben.put(f"/api/events/{theirs['id']}", json={"friends_hidden": True})
    assert friends(anna, mine) == {}
    # Another festival, even with a band in common, is none of anna's business.
    other = create(cara, act("Zwei", id="q"), name="Anderes")
    pick(cara, other, "q")
    share(cara, other)
    assert friends(anna, mine) == {}
    assert ben.get(f"/api/events/{mine['id']}/schedule-friends").status_code == 404


def test_same_festival_by_its_schedule(trio):
    anna, ben, _ = trio.values()
    line_up = [act(b) for b in ("Eins", "Zwei", "Drei", "Vier")]
    mine = create(anna, *line_up)
    more = {"name": "Fest 2026", "date": "2026-06-04"}
    theirs = create(ben, act("Eins", id="x"), *line_up[1:3], act("Fünf"), **more)
    pick(ben, theirs, "x")
    share(ben, theirs)
    assert friends(anna, mine) == {"Ben": ([mine["schedule"][0]["id"]], [])}
    # Two acts in common can be a coincidence.
    acts = [theirs["schedule"][0], theirs["schedule"][1], act("Sechs"), act("Sieben")]
    ben.put(f"/api/events/{theirs['id']}", json={"schedule": acts})
    assert friends(anna, mine) == {}


def test_sharing_is_never_turned_on_by_other_means(client):
    ev = create(client, act("Eins", id="a"), schedule_shared=True)
    assert ev["schedule_shared"] is False
    url = f"/api/events/{ev['id']}"
    assert client.put(url, json={"schedule_shared": True}).get_json()["schedule_shared"] is False
    assert client.put(f"{url}/schedule-shared", json={"shared": 1}).status_code == 400
    tour = client.post("/api/events", json={"event_type": "tour", "artist": ["A"]}).get_json()
    assert friends(client, tour) == {}


@pytest.mark.parametrize(
    ("target_picks", "target_shared", "source_shared", "expected"),
    [([], False, True, True), (["a"], True, False, False), (["a"], True, True, True)],
)
def test_merging_does_not_reveal_picks(
    client, target_picks, target_shared, source_shared, expected
):
    target = create(client, act("Eins", id="a"), act("Zwei", id="b"), schedule_picks=target_picks)
    source = create(client, act("Zwei", id="x"), schedule_picks=["x"])
    share(client, target, target_shared)
    share(client, source, source_shared)
    url = f"/api/events/{target['id']}/merge"
    merged = client.post(url, json={"from": source["id"]}).get_json()
    assert merged["schedule_picks"] == [*target_picks, "b"]
    assert merged["schedule_shared"] is expected


def test_merge(client):
    target = create(client)
    source = create(client, act("Eins", id="a"), act("Zwei", id="b"), schedule_picks=["b"])
    url = f"/api/events/{target['id']}/merge"
    merged = client.post(url, json={"from": source["id"]}).get_json()
    assert (bands(merged), merged["schedule_picks"]) == (["Eins", "Zwei"], ["b"])
    # Both have one: the target's stays, picks move to the same band and day.
    source = create(
        client,
        act("EINS", "19:00", id="x"),
        act("Zwei", day="2026-06-06", id="y"),
        schedule_picks=["x", "y"],
    )
    merged = client.post(url, json={"from": source["id"]}).get_json()
    assert (bands(merged), merged["schedule_picks"]) == (["Eins", "Zwei"], ["a", "b"])


def test_column_is_added_to_old_databases(client, test_engine):
    ev = create(client, act("Eins", id="a"))
    with test_engine.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE event_members DROP COLUMN schedule_picks")
        connection.exec_driver_sql("ALTER TABLE event_members DROP COLUMN schedule_shared")
        add_missing_columns(connection)
        columns = {c["name"] for c in inspect(connection).get_columns("event_members")}
    assert {"schedule_picks", "schedule_shared"} <= columns
    (loaded,) = client.get("/api/events").get_json()
    assert (loaded["schedule_picks"], loaded["schedule_shared"]) == ([], False)
    assert pick(client, ev, "a").get_json()["schedule_picks"] == ["a"]
