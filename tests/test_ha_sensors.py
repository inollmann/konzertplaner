"""The next concert for Home Assistant: selection, access and its end."""

from datetime import date, timedelta

import pytest

import db
import ha_sensors
import main
from concert import Festival, Tour

TODAY = date(2027, 3, 10)


def tour(*concerts, artist="Band"):
    t = Tour(artist=[artist], support=["Vorband"], tour_name="Tour 2027")
    for day, extra in concerts:
        t.add_concert(day, "Köln", "Halle", **extra)
    return t


def pick(*events, **kwargs):
    return ha_sensors.next_concert(events, TODAY, **kwargs)


def test_next_concert_with_all_fields():
    found = pick(
        tour(("2027-03-01", {}), ("2027-07-20", {}), ("2027-03-20", {"time": "20:00"})),
    )
    assert found == {
        "title": "Band",
        "days": 10,
        "date": "2027-03-20",
        "end_date": None,
        "time": "20:00",
        "start": "2027-03-20T20:00:00+01:00",
        "venue": "Halle",
        "city": "Köln",
        "tour": "Tour 2027",
        "support": ["Vorband"],
        "tickets": False,
        "festival": False,
    }


def test_start_uses_summer_time():
    assert pick(tour(("2027-07-20", {"time": "20:00"})))["start"].endswith("+02:00")


def test_today_counts_and_yesterday_does_not():
    assert pick(tour(("2027-03-09", {}), ("2027-03-10", {})))["days"] == 0


def test_running_festival_counts_until_its_last_day():
    fest = Festival("Fest", date="2027-03-08", end_date="2027-03-10")
    found = pick(fest, tour(("2027-03-11", {})))
    assert (found["title"], found["days"], found["festival"]) == ("Fest", 0, True)
    fest.end_date = "2027-03-09"
    assert pick(fest, tour(("2027-03-11", {})))["title"] == "Band"


def test_earlier_time_first_and_unknown_time_last():
    day = "2027-03-12"
    found = pick(
        tour((day, {}), artist="C"),
        tour((day, {"time": "20:00"}), artist="B"),
        tour((day, {"time": "18:00"}), artist="A"),
    )
    assert found["title"] == "A"


def test_watchlist_only_counts_with_ticket():
    watched = tour(("2027-03-11", {"tags": ["watchlist"]}), artist="Vielleicht")
    both = tour(("2027-03-12", {"tags": ["watchlist", "tickets"]}), artist="Sicher")
    assert pick(watched, both)["title"] == "Sicher"
    assert pick(watched)["title"] is None


def test_only_tickets():
    plain = tour(("2027-03-11", {}), artist="Ohne")
    bought = tour(("2027-03-12", {"tags": ["tickets"]}), artist="Mit")
    assert pick(plain, bought)["title"] == "Ohne"
    found = pick(plain, bought, only_tickets=True)
    assert (found["title"], found["tickets"]) == ("Mit", True)


def test_no_concert_keeps_the_fields():
    empty = pick(tour(("", {}), ("kaputt", {})))
    assert set(empty) == set(ha_sensors.FIELDS) == set(pick(tour(("2027-03-11", {}))))
    assert set(empty.values()) == {None}


# ── Access ────────────────────────────────────────────────────────────────────

URL, MANAGE = "/api/homeassistant", "/api/account/homeassistant"


def fetch(token, url=URL):
    headers = {"Authorization": f"Bearer {token}"}
    return main.app.test_client().get(url, headers=headers)


def add_concert(client, artist, days=5, tags=()):
    day = (ha_sensors.today() + timedelta(days=days)).isoformat()
    concert = {"date": day, "city": "Köln", "venue": "Halle", "tags": list(tags)}
    body = {
        "event_type": "tour",
        "artist": [artist],
        "support": [],
        "tour_name": "",
        "concerts": [concert],
    }
    assert client.post("/api/events", json=body).status_code in (200, 201)


def test_token_reads_only_the_own_next_concert(accounts):
    ben = accounts.join("ben")
    add_concert(accounts.admin, "Admins Band", days=1)
    add_concert(ben, "Bens Band")
    token = ben.post(MANAGE).get_json()["token"]
    resp = fetch(token)
    assert resp.headers["Cache-Control"] == "no-store"
    assert (resp.get_json()["title"], resp.get_json()["days"]) == ("Bens Band", 5)
    assert fetch(token, URL + "?tickets=1").get_json()["title"] is None
    assert fetch(token, "/api/events").status_code == 401


def test_without_valid_token(accounts):
    anonymous = main.app.test_client()
    assert anonymous.get(URL).status_code == 401
    assert fetch("falsch").status_code == 401
    # A wrong token does not fall back to the login.
    headers = {"Authorization": "Bearer falsch"}
    assert accounts.admin.get(URL, headers=headers).status_code == 401
    assert accounts.admin.get(URL).status_code == 200


def test_token_is_stored_as_hash_and_shows_its_use(accounts):
    assert accounts.admin.get(MANAGE).get_json()["active"] is False
    token = accounts.admin.post(MANAGE).get_json()["token"]
    access = ha_sensors.get_access(accounts.ids["admin"])
    assert token not in access.token_hash
    state = accounts.admin.get(MANAGE).get_json()
    assert (state["active"], state["last_used_at"]) == (True, None)
    fetch(token)
    assert accounts.admin.get(MANAGE).get_json()["last_used_at"]


@pytest.mark.parametrize("end", ["renew", "delete", "disable", "delete_user"])
def test_access_ends(accounts, end):
    ben = accounts.join("ben")
    token = ben.post(MANAGE).get_json()["token"]
    assert fetch(token).status_code == 200
    user = f"/api/users/{accounts.ids['ben']}"
    if end == "renew":
        assert fetch(ben.post(MANAGE).get_json()["token"]).status_code == 200
    elif end == "delete":
        ben.delete(MANAGE)
    elif end == "disable":
        accounts.admin.put(user, json={"disabled": True})
    else:
        accounts.admin.delete(user)
        with db.session() as s:
            assert not s.get(ha_sensors.HomeAssistantAccess, accounts.ids["ben"])
    assert fetch(token).status_code == 401


def test_managing_needs_a_login(accounts):
    assert fetch(accounts.admin.post(MANAGE).get_json()["token"], MANAGE).status_code == 401


def test_local_mode_is_open(client):
    add_concert(client, "Band")
    assert client.get(URL).get_json()["title"] == "Band"
    assert fetch("egal").status_code == 200
