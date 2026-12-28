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
        add_missing_columns(connection)
        columns = {c["name"] for c in inspect(connection).get_columns("event_members")}
    assert "schedule_picks" in columns
    assert client.get("/api/events").get_json()[0]["schedule_picks"] == []
    assert pick(client, ev, "a").get_json()["schedule_picks"] == ["a"]
