"""Concerts in the lists that Eventim cancelled or moved."""

from datetime import date, timedelta

import pytest
from sqlmodel import select
from test_tour_watch import Service, in_days, product

import concert_watch
import db
import eventim
import events
import push
import reminders
from models import EventimWatch


@pytest.fixture
def service(monkeypatch, test_engine):
    fake = Service()
    monkeypatch.setattr(eventim, "_eventim_get", fake.get)
    return fake


def concert(pid="1", days=30, venue="Arena", city="Berlin", **extra):
    return {"date": in_days(days), "venue": venue, "city": city, "time": "20:00",
            "eventim_id": pid, "tags": ["tickets"], **extra}  # fmt: skip


def add(client, *concerts, artist="Tool"):
    body = {"event_type": "tour", "artist": artist, "concerts": list(concerts)}
    return client.post("/api/events", json=body).get_json()


def check(service, *products, term="Tool", answered=True):
    """One round in which every date is due."""
    service.products[term] = list(products)
    with db.session() as s:
        for state in s.exec(select(EventimWatch)):
            state.next_check_at = db.utcnow() - timedelta(minutes=1)
        s.commit()
    assert concert_watch.run_round(lambda: None) is answered


def shown(client, eid, i=0):
    ev = next(e for e in client.get("/api/events").get_json() if e["id"] == eid)
    return (ev["concerts"][i] if "concerts" in ev else ev)["change"]


def news(client):
    return [n for n in client.get("/api/notifications").get_json() if n["type"] == "event_change"]


def test_nothing_to_tell_without_a_difference(client, service):
    ev = add(client, concert())
    assert ev["concerts"][0]["change"] is None
    check(service, product("1"))
    check(service, product("1", status="SoldOut", inStock=False))
    assert shown(client, ev["id"]) is None and news(client) == []


def test_cancelled_is_told_once(client, service):
    ev = add(client, concert())
    check(service, product("1"))
    for _ in range(2):
        check(service, product("1", status="Cancelled"))
    change = shown(client, ev["id"])
    assert change["cancelled"] and change["date"] is None and change["link"]
    [note] = news(client)
    assert note["change"]["cancelled"] and note["event"]["id"] == ev["id"]
    assert push.describe(note)[0] == "Laut Eventim abgesagt: Tool"
    # Nothing to take over, and Eventim may correct itself.
    assert client.post(f"/api/events/{ev['id']}/change",
                       json={"concert_id": ev["concerts"][0]["id"]}).status_code == 409  # fmt: skip
    check(service, product("1"))
    assert shown(client, ev["id"]) is None


def test_missing_or_failing_is_not_cancelled(client, service):
    ev = add(client, concert())
    check(service, product("1"))
    check(service)
    check(service, product("2"))
    service.answer = ({"error": "HTTP 403"}, 403)
    check(service)
    service.answer = ({"products": None}, 200)
    check(service)
    assert shown(client, ev["id"]) is None and news(client) == []


def test_eventim_down_ends_the_round(client, service):
    for artist in ("Tool", "Opeth", "Mono", "Isis"):
        add(client, concert(str(len(artist)) + str(ord(artist[0]))), artist=artist)
    service.answer = ({"error": "HTTP 403"}, 403)
    assert concert_watch.run_round(lambda: None) is False
    assert len(service.asked) == 3


def test_moved_can_be_taken_over(client, service):
    ev = add(client, concert(end_date=in_days(31)))
    cid = ev["concerts"][0]["id"]
    check(service, product("1"))
    check(service, product("1", days=200))
    change = shown(client, ev["id"])
    assert (change["date"], change["end_date"]) == (in_days(200), in_days(201))
    assert (change["venue"], change["cancelled"]) == (None, False)
    [note] = news(client)
    assert (note["change"]["old_date"], note["change"]["date"]) == (in_days(30), in_days(200))
    title, body = push.describe(note)
    assert title == "Laut Eventim verlegt: Tool" and "20:00 Uhr (bisher " in body

    taken = client.post(f"/api/events/{ev['id']}/change", json={"concert_id": cid}).get_json()
    [c] = taken["concerts"]
    assert (c["id"], c["date"], c["end_date"]) == (cid, in_days(200), in_days(201))
    assert c["change"] is None and c["tags"] == ["tickets"]
    check(service, product("1", days=200))
    assert len(news(client)) == 1


def test_moved_before_the_first_check(client, service):
    ev = add(client, concert(days=5))
    check(service, product("1", days=200))
    assert shown(client, ev["id"])["date"] == in_days(200) and len(news(client)) == 1


def test_moved_twice_without_taking_over(client, service):
    ev = add(client, concert())
    for days in (30, 100, 200):
        check(service, product("1", days=days))
    assert shown(client, ev["id"])["date"] == in_days(200) and len(news(client)) == 2
    check(service, product("1", days=30))  # and back again
    assert shown(client, ev["id"]) is None


def test_entered_by_hand_before_eventim_knows(client, service):
    """Neither the old date nor its cancellation concerns the new one."""
    ev = add(client, concert())
    check(service, product("1"))
    ev["concerts"][0]["date"] = in_days(200)
    client.put(f"/api/events/{ev['id']}", json={"concerts": ev["concerts"]})
    check(service, product("1"))
    check(service, product("1", status="Cancelled"))
    assert shown(client, ev["id"]) is None and news(client) == []


def test_new_place(client, service):
    ev = add(client, concert(), concert("2", venue="Mein Name für die Halle", days=31))
    check(service, product("1"), product("2", days=31))
    check(service, product("1", venue="Stadion", city="Potsdam"), product("2", 31, venue="Zelt"))
    change = shown(client, ev["id"])
    assert (change["venue"], change["city"], change["date"]) == ("Stadion", "Potsdam", None)
    assert shown(client, ev["id"], 1) is None  # unknown whether it is the same place
    [note] = news(client)
    assert push.describe(note) == (
        "Neuer Ort laut Eventim: Tool",
        "Tool\nNeuer Ort: Stadion, Potsdam",
    )
    url, body = f"/api/events/{ev['id']}/change", {"concert_id": ev["concerts"][0]["id"]}
    c = client.post(url, json=body).get_json()["concerts"][0]
    assert (c["venue"], c["city"], c["change"]) == ("Stadion", "Potsdam", None)


def test_longer_name_of_the_city_is_no_new_place(client, service):
    ev = add(client, concert(venue="Festhalle", city="Frankfurt"))
    check(service, product("1", venue="Festhalle", city="Frankfurt"))
    check(service, product("1", venue="Festhalle", city="Frankfurt am Main"))
    assert shown(client, ev["id"]) is None


def test_only_the_vip_package_is_cancelled(client, service):
    ev = add(client, concert())
    vip = product("1", status="Cancelled", productGroupId="9")
    check(service, vip, product("2", productGroupId="9"))
    assert shown(client, ev["id"]) is None
    check(service, vip, product("2", productGroupId="9", status="Cancelled"))
    assert shown(client, ev["id"])["cancelled"]


def test_festival_with_several_products(client, service):
    body = {"event_type": "festival", "name": "Fest", "date": in_days(30), "venue": "Feld",
            "end_date": in_days(32), "city": "Ulm", "eventim_ids": ["1", "2"]}  # fmt: skip
    ev = client.post("/api/events", json=body).get_json()

    def fest(first, second, **extra):
        place = {"venue": "Feld", "city": "Ulm"}
        check(service, product("1", first, **place, **extra), product("2", second, **place),
              term="Fest")  # fmt: skip

    fest(29, 31)  # from the day the camping opens
    fest(29, 31, status="Cancelled")  # only one of them
    assert shown(client, ev["id"]) is None
    fest(36, 38)
    change = shown(client, ev["id"])
    assert (change["date"], change["end_date"], change["time"]) == (in_days(37), in_days(39), None)
    taken = client.post(f"/api/events/{ev['id']}/change", json={}).get_json()
    assert (taken["date"], taken["change"]) == (in_days(37), None)


def test_members_are_told_and_strangers_are_not(accounts, service):
    bob, eve = accounts.join("bob"), accounts.join("eve")
    ev = add(accounts.admin, concert())
    url = f"/api/events/{ev['id']}/members"
    accounts.admin.post(url, json={"user_ids": [accounts.ids["bob"]]})
    check(service, product("1", status="Cancelled"))
    assert [len(news(c)) for c in (accounts.admin, bob, eve)] == [1, 1, 0]
    url = f"/api/events/{ev['id']}/change"
    assert eve.post(url, json={"concert_id": ev["concerts"][0]["id"]}).status_code == 404


def test_one_request_per_artist_and_only_current_dates(client, service):
    add(client, concert("1"), concert("2", days=40), concert("3", days=-60), concert(None))
    add(client, concert("4", days=50))
    check(service)
    assert service.asked == ["Tool"]
    with db.session() as s:
        assert {w.product_id for w in s.exec(select(EventimWatch))} == {"1", "2", "4"}
    assert concert_watch.run_round(lambda: None) and len(service.asked) == 1  # nothing is due


def test_an_outdated_answer_does_not_count(client, service):
    ev = add(client, concert())
    now = db.utcnow()
    first = concert_watch.claim_next(now)
    assert first and concert_watch.claim_next(now) is None
    assert concert_watch.claim_next(now + concert_watch.CLAIM)
    late = {"productId": "1", "date": in_days(9), "time": "", "venue": "", "city": "",
            "link": "", "cancelled": True}  # fmt: skip
    concert_watch.save_result(first, [late], now)
    assert shown(client, ev["id"]) is None


def test_event_deleted_during_the_request(client, service):
    ev = add(client, concert())
    service.during = lambda: client.delete(f"/api/events/{ev['id']}")
    check(service, product("1", status="Cancelled"))
    assert news(client) == []


@pytest.mark.parametrize("extra", [{"status": "Cancelled"}, {"days": 200}])
def test_no_reminder_of_a_day_without_concert(client, service, extra):
    add(client, concert(days=1))
    user = db.list_users()[0][0].id
    check(service, product("1", days=1))
    [ev] = events.list_events(user)
    assert reminders.due(ev, {}, date.today())
    check(service, product("1", **{"days": 1, **extra}))
    [ev] = events.list_events(user)
    assert not reminders.due(ev, {}, date.today())
