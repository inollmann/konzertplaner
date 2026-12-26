"""New dates of followed artists: baseline, notifications, claims and state."""

import sqlite3
import subprocess
import sys
import threading
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path

import pytest
from sqlalchemy import inspect
from sqlmodel import select

import catalogue
import db
import eventim
import events
import main
import tour_watch
import upgrade
from models import ArtistFollow, ArtistRow, Notification, TourWatch
from services import Pace


def in_days(days):
    return (date.today() + timedelta(days=days)).isoformat()


def product(pid, days=30, artist="Tool", venue="Arena", city="Berlin", **extra):
    return {
        "productId": pid,
        "name": f"{artist} live",
        "attractions": [{"name": artist}],
        "typeAttributes": {
            "liveEntertainment": {
                "location": {"city": city, "name": venue},
                "startDate": f"{in_days(days)}T20:00:00+01:00",
            }
        },
        "link": f"https://www.eventim.de/event/tool-{pid}/",
        "inStock": True,
        **extra,
    }


class Service:
    """Stands in for Eventim: `products` by search term."""

    def __init__(self):
        self.products = {}
        self.answer = None  # instead of the products
        self.asked = []
        self.during = None  # called during the request

    def get(self, path, params):
        self.asked.append(params["search_term"])
        if self.during:
            self.during()
        if self.answer is not None:
            return self.answer
        return {"products": self.products.get(params["search_term"], [])}, 200


@pytest.fixture
def service(monkeypatch, test_engine):
    fake = Service()
    monkeypatch.setattr(eventim, "_eventim_get", fake.get)
    monkeypatch.setattr(tour_watch, "_pace", Pace(0))
    return fake


def follow(client, name, **extra):
    body = {"name": name, "followed": True, **extra}
    return client.post("/api/artists", json=body).get_json()["id"]


def due():
    """Let the time until the next check pass."""
    with db.write_session() as s:
        for state in s.exec(select(TourWatch)):
            state.next_check_at = db.utcnow() - timedelta(seconds=1)


def next_round():
    due()
    return tour_watch.run_round()


def states():
    with db.session() as s:
        return {str(w.artist_id): w for w in s.exec(select(TourWatch))}


def inbox(client):
    return [n for n in client.get("/api/notifications").get_json() if n["type"] == "new_dates"]


def found_ids(note):
    return [d["productId"] for d in note["dates"]]


# ── Checks ────────────────────────────────────────────────────────────────────


def test_baseline_then_only_new_dates(client, service):
    aid = follow(client, "Tool")
    service.products["Tool"] = [product("1001", 10), product("1002", 20)]
    assert tour_watch.run_round()
    assert inbox(client) == []

    assert tour_watch.run_round()  # nothing is due yet
    assert service.asked == ["Tool"]

    service.products["Tool"] += [product("1004", 40), product("1003", 30)]
    next_round()
    (note,) = inbox(client)
    assert (note["artist"], note["total"], note["read"]) == ({"id": aid, "name": "Tool"}, 2, False)
    assert (note["actor"], note["event"], note["request"]) == (None, None, None)
    assert found_ids(note) == ["1003", "1004"]
    assert note["dates"][0] == {
        "productId": "1003",
        "name": "Tool live",
        "date": in_days(30),
        "time": "20:00",
        "city": "Berlin",
        "venue": "Arena",
        "link": "https://www.eventim.de/event/tool-1003/",
    }
    next_round()
    assert len(inbox(client)) == 1
    client.post("/api/notifications/read", json={"ids": [note["id"]]})
    assert inbox(client)[0]["read"] is True


def test_first_dates_of_an_artist_without_any(client, service):
    follow(client, "Tool")
    tour_watch.run_round()
    service.products["Tool"] = [product("1001")]
    next_round()
    assert [found_ids(n) for n in inbox(client)] == [["1001"]]


@pytest.mark.parametrize(
    "answer",
    [
        ({"products": []}, 200),
        ({"error": "HTTP 403"}, 403),
        ({"message": "blocked"}, 429),
        ({}, 200),
        ([], 200),
        ({"products": [{"attractions": [{}]}]}, 200),
    ],
)
def test_empty_or_failed_answers_forget_nothing(client, service, answer):
    follow(client, "Tool")
    service.products["Tool"] = [product("1001")]
    tour_watch.run_round()
    service.answer = answer
    next_round()
    ((_, state),) = states().items()
    assert list(state.known) == ["1001"]
    assert state.failures == (0 if answer == ({"products": []}, 200) else 1)
    service.answer = None
    next_round()
    assert inbox(client) == []
    assert next(iter(states().values())).failures == 0


def test_failed_first_check_is_no_baseline(client, service):
    follow(client, "Tool")
    service.answer = ({"error": "x"}, 502)
    tour_watch.run_round()
    service.answer = None
    service.products["Tool"] = [product("1001")]
    next_round()
    assert inbox(client) == []


def test_backs_off_after_errors(client, service):
    for name in ("A", "B", "C", "D"):
        follow(client, name)
    service.answer = ({"error": "x"}, 502)
    assert tour_watch.run_round() is False
    assert len(service.asked) == 3  # Eventim is down: the others are not even tried

    now = db.utcnow()
    claim = tour_watch.claim_next(now)
    delays = []
    for _ in range(12):
        tour_watch.save_failure(claim, now)
        delays.append(db.as_utc(states()[str(claim.artist_id)].next_check_at) - now)
        with db.write_session() as s:
            s.get(TourWatch, claim.artist_id).claim = claim.token
    assert delays[:3] == [timedelta(minutes=m) for m in (30, 60, 120)]
    assert delays[-1] == timedelta(hours=24)


def test_similar_names_and_double_products(client, service):
    follow(client, "Tool")
    service.products["Tool"] = [product("1001")]
    tour_watch.run_round()
    # Without own dates Eventim answers with cover bands.
    service.products["Tool"] = [product("2001", artist="Tool Tribute")]
    next_round()
    assert inbox(client) == []
    # A VIP package for a known date, a new date with one, and unusable products.
    service.products["Tool"] = [
        product("1005"),
        product("1006", 50),
        product("1007", 50),
        product("abc", 60),
        product(None, 61),
        product("1008", 70, link="javascript:alert(1)", name="x" * 5000),
    ]
    next_round()
    (note,) = inbox(client)
    assert found_ids(note) == ["1006", "1008"]
    assert note["dates"][1]["link"] is None
    assert len(note["dates"][1]["name"]) == 200


def test_long_lists_are_cut(client, service):
    follow(client, "Tool")
    tour_watch.run_round()
    service.products["Tool"] = [product(str(5000 + i), i + 1) for i in range(40)]
    next_round()
    (note,) = inbox(client)
    assert (len(note["dates"]), note["total"]) == (tour_watch.MAX_DATES, 40)


def test_old_dates_are_forgotten():
    known = {"1": {"date": "2025-01-01", "place": ""}, "2": {"date": "2026-01-01", "place": ""}}
    assert list(tour_watch.add_known(known, [], date(2026, 6, 1))) == ["2"]


# ── Followers ─────────────────────────────────────────────────────────────────


def test_every_follower_once_per_artist(accounts, service):
    ann, bob, eve = (accounts.join(n) for n in ("ann", "bob", "eve"))
    follow(ann, "Tool")
    follow(eve, "Tool")
    service.products["Tool"] = [product("1001")]
    tour_watch.run_round()
    follow(bob, "Tool")  # later than the others: no flood
    next_round()
    assert inbox(bob) == []
    accounts.admin.put(f"/api/users/{accounts.ids['eve']}", json={"disabled": True})
    assert db.get_user(accounts.ids["eve"]).disabled

    service.asked.clear()
    service.products["Tool"].append(product("1002", 40))
    next_round()
    assert service.asked == ["Tool"]  # one request for everybody
    assert [found_ids(n) for n in inbox(ann)] == [["1002"]] == [found_ids(n) for n in inbox(bob)]
    assert inbox(accounts.admin) == []
    with db.session() as s:
        assert len(s.exec(select(Notification).where(Notification.type == "new_dates")).all()) == 2

    accounts.admin.delete(f"/api/users/{accounts.ids['ann']}")
    with db.session() as s:
        assert {n.user_id for n in s.exec(select(Notification))} == {accounts.ids["bob"]}


def test_following_again_starts_over(client, service):
    aid = follow(client, "Tool")
    service.products["Tool"] = [product("1001")]
    tour_watch.run_round()
    client.put(f"/api/artists/{aid}", json={"followed": False})
    tour_watch.run_round()
    assert states() == {}
    service.products["Tool"].append(product("1002", 40))
    client.put(f"/api/artists/{aid}", json={"followed": True})
    tour_watch.run_round()
    assert inbox(client) == []


def test_own_events_are_not_news(accounts, service):
    ann, bob = accounts.join("ann"), accounts.join("bob")
    for person in (ann, bob):
        follow(person, "Tool")
    tour_watch.run_round()
    concerts = [
        # By Eventim id, by the id in the link of an older event, by date and venue.
        {"date": in_days(99), "city": "Köln", "venue": "Anders", "eventim_id": "1000001"},
        {"date": "", "city": "", "venue": "", "ticket_link": product("1000002")["link"]},
        {"date": in_days(30), "city": "Berlin", "venue": "arena"},
    ]
    tour = {"event_type": "tour", "artist": ["Tool"], "tour_name": "T", "concerts": concerts}
    assert ann.post("/api/events", json=tour).status_code == 201
    service.products["Tool"] = [
        product("1000001", 10),
        product("1000002", 20),
        product("1000003", 30),
        product("1000004", 40),
    ]
    next_round()
    assert [found_ids(n) for n in inbox(ann)] == [["1000004"]]
    assert [found_ids(n) for n in inbox(bob)] == [["1000001", "1000002", "1000003", "1000004"]]

    service.products["Tool"].append(product("1000005", 99, city="Köln", venue="Anders"))
    next_round()
    assert (len(inbox(ann)), len(inbox(bob))) == (1, 2)


# ── Claims ────────────────────────────────────────────────────────────────────


def test_an_artist_is_claimed_once(client, service):
    follow(client, "Tool")
    now = db.utcnow()
    first = tour_watch.claim_next(now)
    assert first and tour_watch.claim_next(now) is None
    # The process died: somebody else takes over, a late answer does not count.
    second = tour_watch.claim_next(now + tour_watch.CLAIM)
    assert second.artist_id == first.artist_id and second.token != first.token
    late = eventim.ArtistConcerts([], True, True, 1, 1)
    tour_watch.save_result(first, late, now)
    tour_watch.save_failure(first, now)
    (state,) = states().values()
    assert (state.claim, state.checked_at, state.failures) == (second.token, None, 0)


def test_no_session_is_open_during_the_request(client, service, monkeypatch):
    follow(client, "Tool")
    opened = []
    real = db.session

    def counted():
        s = real()
        opened.append(s)
        return s

    monkeypatch.setattr(db, "session", counted)
    service.during = lambda: opened.append(any(s.in_transaction() for s in opened))
    tour_watch.run_round()
    assert False in opened and True not in opened


# ── Changes to the catalogue ──────────────────────────────────────────────────


def test_another_eventim_name_starts_over(client, service):
    aid = follow(client, "Tool")
    service.products = {"Tool": [product("1001")], "TOOL (US)": [product("2001", 50, "TOOL (US)")]}
    tour_watch.run_round()
    client.put(f"/api/artists/{aid}", json={"eventim_name": "tool"})  # the same
    tour_watch.run_round()
    assert len(service.asked) == 1

    client.put(f"/api/artists/{aid}", json={"eventim_name": "TOOL (US)"})
    tour_watch.run_round()  # at once, not only after six hours
    assert service.asked == ["Tool", "TOOL (US)"]
    assert list(states()[aid].known) == ["2001"]
    assert inbox(client) == []


def test_name_changed_during_the_request(client, service):
    aid = follow(client, "Tool")
    service.products["Tool"] = [product("1001")]

    def rename():
        service.during = None
        client.put(f"/api/artists/{aid}", json={"eventim_name": "Tool US"})

    service.during = rename
    tour_watch.run_round()
    assert service.asked == ["Tool", "Tool US"]
    assert (states()[aid].search_name, states()[aid].known) == ("Tool US", {})


def test_renamed_artist(client, service):
    aid = follow(client, "Tool", eventim_name="Tool")
    tour_watch.run_round()
    service.products["Tool"] = [product("1001")]
    next_round()
    client.put(f"/api/artists/{aid}", json={"name": "Tool (US)"})
    next_round()
    (note,) = inbox(client)  # no new baseline, and nothing twice
    assert note["artist"] == {"id": aid, "name": "Tool (US)"}


def test_merged_artists_keep_what_is_known(client, service):
    keep, gone = follow(client, "Tool"), follow(client, "Tool Band", eventim_name="TOOL")
    service.products = {"Tool": [product("1001")], "TOOL": [product("1001"), product("1002", 40)]}
    tour_watch.run_round()
    service.products["TOOL"].append(product("1003", 50))
    next_round()
    assert len(inbox(client)) == 1
    catalogue.merge_entries("artist", keep, [gone])
    (note,) = inbox(client)
    assert note["artist"] == {"id": keep, "name": "Tool"}
    assert {k: sorted(v.known) for k, v in states().items()} == {keep: ["1001", "1002", "1003"]}
    next_round()
    assert len(inbox(client)) == 1


def test_merging_different_eventim_names_starts_over(client, service):
    keep, gone = follow(client, "Tool"), follow(client, "Tool Band", eventim_name="Other")
    service.products = {"Tool": [product("1001")], "Other": [product("2001", 50, "Other")]}
    tour_watch.run_round()
    catalogue.merge_entries("artist", keep, [gone])  # now searched as "Other"
    assert list(states()[keep].known) == ["2001"]

    third = follow(client, "Third")  # not checked yet, so there is nothing to keep
    with db.write_session() as s:
        s.get(ArtistRow, db.str_to_uuid(keep)).eventim_name = None
        s.get(ArtistRow, db.str_to_uuid(third)).eventim_name = "Third"
    catalogue.merge_entries("artist", keep, [third])
    assert states() == {}
    tour_watch.run_round()
    assert inbox(client) == []


def test_deleted_artist(client, service):
    aid = follow(client, "Tool")
    tour_watch.run_round()
    service.products["Tool"] = [product("1001")]
    next_round()
    due()
    service.during = lambda: client.delete(f"/api/artists/{aid}")
    assert tour_watch.run_round()  # deleted while Eventim is asked
    assert states() == {}
    with db.session() as s:
        assert s.exec(select(ArtistFollow)).all() == []
    (note,) = inbox(client)
    assert note["artist"] == {"id": None, "name": "Tool"}


# ── Thread ────────────────────────────────────────────────────────────────────


@pytest.fixture
def thread(monkeypatch):
    """`start` with a thread that ends at once; returns how often it ran."""
    runs = []
    monkeypatch.setattr(tour_watch, "_run", lambda: runs.append(1))
    monkeypatch.setattr(tour_watch, "_thread", None)
    monkeypatch.delenv("KP_TESTING", raising=False)
    for name in ("KP_TOUR_WATCH", "KP_DEBUG", "WERKZEUG_RUN_MAIN"):
        monkeypatch.delenv(name, raising=False)
    return runs


def test_does_not_start_in_tests():
    assert tour_watch._thread is None
    assert tour_watch.start(main.app) is False


def test_starts_once(thread):
    assert tour_watch.start(main.app) is True
    assert tour_watch.start(main.app) is False
    tour_watch._thread.join()
    assert thread == [1]


@pytest.mark.parametrize(
    ("env", "script", "expected"),
    [
        ({"KP_TOUR_WATCH": "0"}, False, False),
        ({}, True, False),  # parent of the reloader
        ({"WERKZEUG_RUN_MAIN": "true"}, True, True),
        ({"KP_DEBUG": "0"}, True, True),
    ],
)
def test_where_it_starts(thread, monkeypatch, env, script, expected):
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert tour_watch.start(main.app, script=script) is expected


def test_survives_errors_and_logs_no_content(monkeypatch, caplog):
    stop = threading.Event()
    delays = []

    class Stop:
        def wait(self, delay):
            delays.append(delay)
            return stop.is_set()

    def fail():
        if len(delays) == 3:
            stop.set()
        raise RuntimeError("geheim")

    monkeypatch.setattr(tour_watch, "_stop", Stop())
    monkeypatch.setattr(tour_watch, "run_round", fail)
    tour_watch._run()
    assert delays == [60, 600, 1200, 2400]
    assert "RuntimeError (test_tour_watch.py:" in caplog.text and "geheim" not in caplog.text


def test_error_while_saving_affects_only_that_artist(client, service, monkeypatch):
    aid = follow(client, "Tool")
    other = follow(client, "Other")
    real = tour_watch.save_result

    def fail(claim, *args):
        if claim.search_name == "Tool":
            raise RuntimeError
        real(claim, *args)

    monkeypatch.setattr(tour_watch, "save_result", fail)
    assert tour_watch.run_round()
    assert (states()[aid].failures, states()[aid].checked_at) == (1, None)
    assert states()[other].checked_at


def test_session_is_created_once(monkeypatch):
    created = []

    class Session:
        def __init__(self):
            created.append(self)
            self.headers = {}

        def get(self, *args, **kwargs):
            threading.Event().wait(0.05)
            raise OSError

    monkeypatch.setattr(eventim, "_session", None)
    monkeypatch.setattr(eventim, "_REQUESTS_AVAILABLE", True)
    monkeypatch.setattr(eventim, "_requests", type("R", (), {"Session": Session}), raising=False)
    threads = [threading.Thread(target=eventim._get_session) for _ in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(created) == 1
    assert created[0].headers == eventim.EVENTIM_HEADERS


# ── Upgrade ───────────────────────────────────────────────────────────────────


def test_upgrade_adds_table_and_column(tmp_path, monkeypatch):
    path = tmp_path / "alt.db"
    engine = db._make_engine(f"sqlite:///{path}")
    monkeypatch.setattr(db, "engine", engine)
    upgrade.init_db()
    admin = db.find_user("admin").id
    with db.write_session() as s:
        events.create_notification(s, admin, "share")
    engine.dispose()
    with closing(sqlite3.connect(path)) as c, c:
        c.execute("DROP TABLE tour_watch")
        c.execute("ALTER TABLE notifications DROP COLUMN payload")
    upgrade.init_db()
    assert inspect(engine).has_table("tour_watch")
    with db.write_session() as s:
        payload = {"artist": "Tool", "dates": [], "total": 0}
        events.create_notification(s, admin, "new_dates", payload=payload)
    assert {n["type"] for n in events.list_notifications(admin)} == {"share", "new_dates"}
    with closing(sqlite3.connect(path)) as c:
        query = "SELECT count(*) FROM notifications WHERE payload IS NULL"
        assert c.execute(query).fetchone() == (1,)
    engine.dispose()


def test_import_by_a_wsgi_server_starts_the_thread(tmp_path):
    code = "import main, tour_watch; print(tour_watch._thread.is_alive())"
    env = {"DATABASE_URL": f"sqlite:///{tmp_path / 't.db'}", "PATH": "", "PYTHONUTF8": "1"}
    result = subprocess.run(
        [sys.executable, "-c", code],
        cwd=Path(main.__file__).parent,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.stdout.splitlines()[-1:] == ["True"], result.stderr
