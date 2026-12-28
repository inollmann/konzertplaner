"""Reminders of own concerts: which ones apply, what is sent and when."""

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlmodel import select
from test_push import NIGHT, NOON, service  # noqa: F401

import db
import events
import push
import reminders
import setlists
from concert import Festival, Tour
from models import Notification
from reminders import RATE, TOMORROW
from validation import ApiError

TODAY = date(2027, 3, 12)


def iso(days, today=TODAY):
    return (today + timedelta(days=days)).isoformat()


# ── Rules ─────────────────────────────────────────────────────────────────────


def tour(*concerts, artist=("Tool",)):
    result = Tour(artist=list(artist))
    for days, tags in concerts:
        result.add_concert(iso(days), "Berlin", "Arena", tags=tags)
    return result


def kinds(ev, ratings=None):
    return sorted((r.type, r.date) for r in reminders.due(ev, ratings, TODAY))


def test_only_the_day_before_and_after_and_only_with_a_ticket():
    ticket = ["tickets"]
    assert kinds(tour(*((d, ticket) for d in range(-3, 4)))) == [
        (TOMORROW, iso(1)),
        (RATE, iso(-1)),
    ]
    assert kinds(tour((1, []), (-1, []), (1, ["watchlist"]), (-1, ["watchlist"]))) == []


def test_festivals_from_the_first_to_the_last_day():
    def festival(start, end, bands=("Tool",)):
        return Festival("Fest", date=iso(start), end_date=iso(end), bands_to_watch=list(bands),
                        tags=["tickets"])  # fmt: skip

    assert kinds(festival(1, 3)) == [(TOMORROW, iso(1))]
    assert kinds(festival(-1, 1)) == []
    assert kinds(festival(-3, -1)) == [(RATE, iso(-1))]
    assert kinds(festival(-3, -1, bands=())) == []  # nothing to rate


def test_no_question_about_what_is_rated():
    ev = tour((-1, ["tickets"]))
    assert kinds(ev, {ev.id: {"Tool": 8}}) == []
    for ratings in ({ev.id: {"Tool": None}}, {ev.id: {}}, {"other": {"Tool": 8}}, None, []):
        assert kinds(ev, ratings) == [(RATE, iso(-1))]


# ── Messages ──────────────────────────────────────────────────────────────────

BERLIN_TODAY = push._today(NOON)


@pytest.fixture
def bob(accounts, service):  # noqa: F811
    client = accounts.join("bob")
    service.subscribe(client)
    return client


def add(client, days, tags=("tickets",), **fields):
    concert = {
        "date": iso(days, BERLIN_TODAY),
        "city": "Berlin",
        "venue": "Arena",
        "time": "20:00",
        "tags": list(tags),
    }
    data = {"event_type": "tour", "artist": ["Tool"], "concerts": [concert]} | fields
    resp = client.post("/api/events", json=data)
    assert resp.status_code == 201, resp.get_json()
    return resp.get_json()


def sent(service, now=NOON):  # noqa: F811
    push.run_hourly(now)
    push.run_round(now)
    return [(m["title"], m["body"]) for _, m, _ in service.take()]


@pytest.fixture
def songs(monkeypatch):
    """Expected setlists by headliner; an exception is raised."""
    known = {}

    def event_setlists(ev, concert_id, headliners_only=False):
        assert headliners_only and any(c.id == concert_id for c in ev.concerts)
        if isinstance(known.get("error"), Exception):
            raise known["error"]
        return [{"name": a, "songs": [{"name": n} for n in known.get(a, [])]} for a in ev.artist]

    monkeypatch.setenv("SETLISTFM_API_KEY", "key")
    monkeypatch.setattr(setlists, "event_setlists", event_setlists)
    return known


def test_the_day_before(bob, service, songs):  # noqa: F811
    songs["Tool"] = ["Jambi", "Pneuma"]
    ev = add(bob, 1)
    assert sent(service, NIGHT) == []
    push.run_hourly(NOON)
    push.run_round(NOON)
    [(_, msg, headers)] = service.take()
    day = f"{BERLIN_TODAY + timedelta(days=1):%d.%m.%Y}"
    assert (msg["title"], msg["event"], msg["type"]) == ("Morgen: Tool", ev["id"], TOMORROW)
    assert msg["body"] == (
        f"{day} · 20:00 Uhr · Arena, Berlin\nErwartete Setlist (setlist.fm): Jambi, Pneuma"
    )
    assert headers["Urgency"] == "normal"
    assert sent(service) == []  # once

    [n] = bob.get("/api/notifications").get_json()
    assert (n["type"], n["event"]["venue"], n["actor"]) == (TOMORROW, "Arena", None)
    assert "Jambi" not in str(n)
    with db.session() as s:
        assert "Jambi" not in str(s.exec(select(Notification.payload)).all())


@pytest.mark.parametrize("error", [None, ApiError(502, "weg"), RuntimeError("geheim")])
def test_goes_without_a_setlist(bob, service, songs, error, caplog):  # noqa: F811
    songs["error"] = error
    add(bob, 1)
    [(title, body)] = sent(service)
    assert title == "Morgen: Tool" and body.endswith("Arena, Berlin")
    assert "geheim" not in caplog.text


def test_the_day_after(bob, service):  # noqa: F811
    add(bob, -1)
    [(title, body)] = sent(service)
    assert title == "Wie war Tool?"
    assert body.endswith("· Arena, Berlin\nTippe, um zu bewerten.")
    assert sent(service) == []


def test_the_right_concert_of_a_tour(bob, service):  # noqa: F811
    place = {"city": "Köln", "tags": ["tickets"]}
    concerts = [
        {"date": iso(1, BERLIN_TODAY), "venue": "Palladium"} | place,
        {"date": iso(9, BERLIN_TODAY), "venue": "Halle"} | place,
    ]
    add(bob, 1, concerts=concerts)
    [(_, body)] = sent(service)
    assert "Palladium, Köln" in body and "Halle" not in body


def test_festival_lists_the_bands(bob, service):  # noqa: F811
    fest = {
        "event_type": "festival", "name": "Fest", "date": iso(1, BERLIN_TODAY), "city": "Kiel",
        "end_date": iso(3, BERLIN_TODAY), "bands_to_watch": ["Tool", "Korn"], "tags": ["tickets"],
    }  # fmt: skip
    assert bob.post("/api/events", json=fest).status_code == 201
    [(title, body)] = sent(service)
    assert title == "Morgen: Fest" and body.endswith("Kiel\nMit: Tool, Korn")


def test_only_for_who_has_the_ticket(accounts, bob, service):  # noqa: F811
    service.subscribe(accounts.admin, "admin")
    ev = add(accounts.admin, 1)
    accounts.admin.post(f"/api/events/{ev['id']}/members", json={"user_ids": [accounts.ids["bob"]]})
    push.run_round(NOON)
    service.take()
    push.run_hourly(NOON)
    push.run_round(NOON)
    assert [url[-5:] for url, _, _ in service.take()] == ["admin"]


@pytest.mark.parametrize(("days", "kind"), [(1, "reminders"), (-1, "ratings")])
def test_can_be_switched_off(bob, service, days, kind):  # noqa: F811
    bob.patch("/api/account/push/kinds", json={kind: False})
    add(bob, days)
    assert sent(service) == []
    assert bob.get("/api/notifications").get_json() == []


def _rate(client, ev):
    client.patch("/api/kv/ratings", json={ev["id"]: {"Tool": 9}})


def _sell(client, ev):
    data = {"concert_id": ev["concerts"][0]["id"], "tags": []}
    assert client.put(f"/api/events/{ev['id']}/tags", json=data).status_code == 200


def _delete(client, ev):
    assert client.delete(f"/api/events/{ev['id']}").status_code == 200


@pytest.mark.parametrize(
    ("days", "change"), [(-1, _rate), (1, _sell), (1, _delete)], ids=["rated", "sold", "deleted"]
)
def test_nothing_about_what_changed_before_sending(bob, service, days, change):  # noqa: F811
    ev = add(bob, days)
    push.run_hourly(NOON)
    change(bob, ev)
    push.run_round(NOON)
    assert service.take() == []


def test_not_a_day_late(bob, service):  # noqa: F811
    add(bob, 1)
    push.run_hourly(NOON)
    push.run_round(NOON + timedelta(hours=22))
    assert service.take() == []


def test_a_full_list_does_not_repeat_reminders(accounts, bob, service, monkeypatch):  # noqa: F811
    monkeypatch.setattr(events, "MAX_NOTIFICATIONS", 2)
    add(bob, 1)
    assert len(sent(service)) == 1
    bob.post("/api/notifications/read", json={"ids": None})
    with db.write_session() as s:
        for _ in range(4):
            events.create_notification(s, accounts.ids["bob"], "share")
    push.run_hourly(NOON)
    types = [n["type"] for n in bob.get("/api/notifications").get_json()]
    assert sorted(types) == [TOMORROW, "share", "share"]


# ── Text ──────────────────────────────────────────────────────────────────────


def body(**details):
    event = {"title": "Tool", "date": "2027-03-13", "end_date": None, "venue": "Arena", "city": "X"}
    n = {"type": TOMORROW, "actor": None, "request": None, "event": event, "details": details}
    return push.describe(n)[1]


def test_long_setlists_are_cut_between_songs():
    text = body(setlists=[("Tool", [f"Song Nummer {i}" for i in range(40)])])
    assert 250 < len(text) <= push.MAX_BODY
    shown = text.count("Song Nummer")
    assert text.endswith(f"Song Nummer {shown - 1} und {40 - shown} weitere")
    assert body(setlists=[("Tool", ["x" * 400])]) == "13.03.2027 · Arena, X"


def test_two_headliners_share_the_space():
    text = body(setlists=[(name, ["Lied"] * 60) for name in ("Tool", "Korn")])
    assert len(text) <= push.MAX_BODY
    assert "\nTool: Lied, " in text and "\nKorn: Lied, " in text


@pytest.mark.parametrize(
    ("now", "hours"),
    [("2027-01-10T08:00", 15), ("2027-07-10T18:30", 3.5), ("2027-03-27T12:00", 11)],
)
def test_expires_at_midnight_in_berlin(now, hours):
    now = datetime.fromisoformat(now).replace(tzinfo=UTC)
    assert push._ttl("reminders", now) == hours * 3600
