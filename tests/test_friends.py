"""Friendships: requests, the friends' feed and what it must never show."""

import io

import pytest
from sqlmodel import Session, SQLModel, create_engine, select

import main
import songs
from models import Friendship, Notification, add_missing_columns

TOUR = {
    "event_type": "tour",
    "artist": ["Band"],
    "tour_name": "T",
    "comment": "GEMEINSAM",
    "note": "GEHEIMNOTIZ",
    "concerts": [
        {"date": "2026-09-02", "city": "Berlin", "venue": "Arena", "tags": ["tickets"]},
        {"date": "2026-09-03", "city": "Hamburg", "venue": "Halle", "tags": ["watchlist"]},
    ],
}
FESTIVAL = {"event_type": "festival", "name": "Fest", "date": "2026-07-01", "tags": ["watchlist"]}


class People:
    def __init__(self, accounts):
        self.ids = accounts.ids
        self.clients = {n: accounts.join(n) for n in ("ann", "bob", "cat")}
        self.clients["admin"] = accounts.admin

    def __getitem__(self, name):
        return self.clients[name]

    def ask(self, sender, recipient):
        return self[sender].post("/api/friends/requests", json={"user_id": self.ids[recipient]})

    def befriend(self, first, second):
        assert self.ask(first, second).get_json() == {"status": "pending"}
        url = f"/api/friends/{self.ids[first]}/accept"
        assert self[second].post(url).get_json() == {"ok": True}

    def friends(self, name):
        return self[name].get("/api/friends").get_json()

    def shared(self, name):
        return self[name].get("/api/friends/shared").get_json()

    def feed(self, name):
        return self[name].get("/api/friends/feed").get_json()


@pytest.fixture
def people(accounts, monkeypatch):
    # In the last days of a month friends are also reminded to choose a song.
    monkeypatch.setattr(songs, "month_ends_soon", lambda _: False)
    return People(accounts)


def ids(persons):
    return [p["id"] for p in persons]


def inbox(client):
    return client.get("/api/notifications").get_json()


# ── Requests ──────────────────────────────────────────────────────────────────


def test_request_and_accept(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    assert people.ask("ann", "bob").get_json() == {"status": "pending"}
    mine, theirs = people.friends("ann"), people.friends("bob")
    assert (ids(mine["outgoing"]), mine["incoming"], mine["friends"]) == ([bob], [], [])
    assert (ids(theirs["incoming"]), theirs["outgoing"]) == ([ann], [])
    assert set(theirs["incoming"][0]) == {"id", "name", "avatar", "requested_at"}
    assert bob not in ids(mine["others"]) and ann not in ids(theirs["others"])
    assert sorted(ids(mine["others"])) == sorted([people.ids["cat"], people.ids["admin"]])

    (note,) = inbox(people["bob"])
    assert (note["type"], note["actor"]["id"], note["friend_status"]) == (
        "friend_request",
        ann,
        "pending",
    )
    assert (note["event"], note["request"]) == (None, None)

    assert people["bob"].post(f"/api/friends/{ann}/accept").get_json() == {"ok": True}
    (friend,) = people.friends("ann")["friends"]
    assert (friend["id"], set(friend)) == (bob, {"id", "name", "avatar", "since"})
    assert ids(people.friends("bob")["friends"]) == [ann]
    (note,) = inbox(people["bob"])
    assert (note["friend_status"], note["read"]) == ("accepted", True)
    (note,) = inbox(people["ann"])
    assert (note["type"], note["actor"]["id"], note["event"]) == ("friend_accepted", bob, None)
    assert "friend_status" not in note


def test_errors(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    assert people.ask("ann", "ann").status_code == 400
    resp = people["ann"].post("/api/friends/requests", json={"user_id": "unbekannt"})
    assert resp.status_code == 404
    assert people["ann"].post("/api/friends/requests", json={}).status_code == 400
    people["admin"].put(f"/api/users/{people.ids['cat']}", json={"disabled": True})
    assert people.ask("ann", "cat").status_code == 404

    assert people.ask("ann", "bob").status_code == 200
    assert people.ask("ann", "bob").status_code == 400  # already asked
    assert people["ann"].post(f"/api/friends/{bob}/accept").status_code == 404  # own request
    assert people["ann"].post(f"/api/friends/{bob}/decline").status_code == 404
    assert people["bob"].delete(f"/api/friends/{ann}").status_code == 404  # not their own
    assert people["bob"].post(f"/api/friends/{ann}/accept").status_code == 200
    assert people.ask("ann", "bob").status_code == 400  # already friends
    assert people.ask("bob", "ann").status_code == 400
    assert people["bob"].post(f"/api/friends/{ann}/accept").status_code == 404
    assert people["ann"].delete("/api/friends/unbekannt").status_code == 404


def test_asking_back_accepts(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    people.ask("ann", "bob")
    assert people.ask("bob", "ann").get_json() == {"status": "accepted"}
    assert ids(people.friends("ann")["friends"]) == [bob]
    assert ids(people.friends("bob")["friends"]) == [ann]
    (note,) = inbox(people["ann"])
    assert (note["type"], note["actor"]["id"]) == ("friend_accepted", bob)
    (note,) = inbox(people["bob"])
    assert (note["type"], note["friend_status"], note["read"]) == (
        "friend_request",
        "accepted",
        True,
    )


def test_decline_and_withdraw(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    people.ask("ann", "bob")
    assert people["bob"].post(f"/api/friends/{ann}/decline").get_json() == {"ok": True}
    assert inbox(people["bob"]) == [] and inbox(people["ann"]) == []
    assert ann in ids(people.friends("bob")["others"])

    people.ask("ann", "bob")  # may ask again
    assert people["ann"].delete(f"/api/friends/{bob}").get_json() == {"ok": True}
    assert inbox(people["bob"]) == []
    assert people.friends("ann")["outgoing"] == []
    assert people.ask("ann", "bob").get_json() == {"status": "pending"}


def test_unfriend(people):
    ann, bob = people.ids["ann"], people.ids["bob"]
    people.befriend("ann", "bob")
    assert people["bob"].delete(f"/api/friends/{ann}").get_json() == {"ok": True}
    assert people.friends("ann")["friends"] == [] and people.friends("bob")["friends"] == []
    (note,) = [n for n in inbox(people["bob"]) if n["type"] == "friend_request"]
    assert note["friend_status"] is None
    # Asked again by Bob: the old request of Ann offers nothing to accept.
    people.ask("bob", "ann")
    (note,) = [n for n in inbox(people["bob"]) if n["type"] == "friend_request"]
    assert note["friend_status"] is None
    (note,) = [n for n in inbox(people["ann"]) if n["type"] == "friend_request"]
    assert (note["actor"]["id"], note["friend_status"]) == (bob, "pending")


def test_directory_marks_friends(people):
    people.befriend("ann", "bob")
    flags = {p["id"]: p["friend"] for p in people["ann"].get("/api/directory").get_json()}
    assert flags == {people.ids["bob"]: True, people.ids["cat"]: False, people.ids["admin"]: False}


def test_local_mode(client):
    assert client.get("/api/friends").get_json() == {
        "friends": [],
        "incoming": [],
        "outgoing": [],
        "others": [],
    }
    assert client.get("/api/friends/feed").get_json() == []
    assert client.get("/api/friends/shared").get_json() == []
    assert client.post("/api/friends/requests", json={"user_id": "x"}).status_code == 404
    assert client.get("/api/notifications").status_code == 200


def test_delete_user_removes_friendships(people, test_engine):
    ann, bob, cat = people.ids["ann"], people.ids["bob"], people.ids["cat"]
    people.befriend("ann", "bob")
    people.ask("bob", "cat")
    assert people["admin"].delete(f"/api/users/{bob}").status_code == 200
    with Session(test_engine) as s:
        assert s.exec(select(Friendship)).all() == []
        assert s.exec(select(Notification).where(Notification.actor_id == bob)).all() == []
    assert people.friends("ann")["friends"] == [] and inbox(people["cat"]) == []
    assert inbox(people["ann"]) == []  # also the news from Bob are gone
    assert cat in ids(people.friends("ann")["others"]) and ann in ids(
        people.friends("cat")["others"]
    )


# ── Feed ──────────────────────────────────────────────────────────────────────


def upload(client):
    resp = client.post(
        "/api/upload-poster",
        data={"poster": (io.BytesIO(b"GIF89a"), "p.png")},
        content_type="multipart/form-data",
    )
    return resp.get_json()["id"]


def create(client, body):
    resp = client.post("/api/events", json=body)
    assert resp.status_code == 201
    return resp.get_json()


def share(people, ev, owner, *names):
    url = f"/api/events/{ev['id']}/members"
    resp = people[owner].post(url, json={"user_ids": [people.ids[n] for n in names]})
    assert resp.status_code == 200


def test_feed_shows_friends_events(people):
    people.befriend("ann", "bob")
    tour = create(people["bob"], {**TOUR, "poster": upload(people["bob"])})
    fest = create(people["bob"], FESTIVAL)
    create(people["cat"], {**FESTIVAL, "name": "Fremd"})  # not a friend

    feed = people.feed("ann")
    assert [e["id"] for e in feed] == [fest["id"], tour["id"]]  # by earliest date
    f, t = feed
    bob = {"id": people.ids["bob"], "name": "Bob", "avatar": None}
    assert (t["friends"], t["in_my_list"]) == ([bob], False)
    for key in ("comment", "note", "members", "requests", "rev", "friends_hidden"):
        assert key not in t and key not in f
    assert [c["tags"] for c in t["concerts"]] == [[], []]
    assert [c["attendees"] for c in t["concerts"]] == [
        [{**bob, "status": "tickets"}],
        [{**bob, "status": "watchlist"}],
    ]
    assert (f["tags"], f["attendees"]) == ([], [{**bob, "status": "watchlist"}])
    assert (t["poster"], t["artist"], t["tour_name"]) == (tour["poster"], ["Band"], "T")
    assert people.feed("bob") == []  # Ann has no events
    assert people.feed("cat") == []


def test_feed_is_mutual_and_ends_with_friendship(people):
    people.befriend("ann", "bob")
    create(people["ann"], FESTIVAL)
    assert len(people.feed("bob")) == 1
    people["ann"].delete(f"/api/friends/{people.ids['bob']}")
    assert people.feed("bob") == []


def test_pending_request_shows_nothing(people):
    people.ask("ann", "bob")
    create(people["bob"], FESTIVAL)
    assert people.feed("ann") == []


def test_feed_of_shared_events(people):
    """Ann is friends with Bob and Cat. Only Bob is a friend of the admin."""
    people.befriend("ann", "bob")
    people.befriend("ann", "cat")
    people.befriend("bob", "admin")
    ev = create(people["admin"], {**TOUR, "comment": "GEMEINSAM"})
    share(people, ev, "admin", "bob", "cat")
    people["admin"].put(f"/api/events/{ev['id']}/note", json={"note": "GEHEIMNOTIZ"})
    url = f"/api/events/{ev['id']}"
    concert = ev["concerts"][0]["id"]
    people["cat"].put(url + "/tags", json={"concert_id": concert, "tags": ["tickets"]})
    resp = people["cat"].put(url, json={"friends_hidden": True})
    assert resp.status_code == 200

    (item,) = people.feed("ann")
    assert ids(item["friends"]) == [people.ids["bob"]]  # Cat hid it, the admin is no friend
    assert item["concerts"][0]["attendees"] == []  # neither the admin's nor Cat's tickets
    text = str(item)
    for secret in ("GEMEINSAM", "GEHEIMNOTIZ", people.ids["admin"], people.ids["cat"]):
        assert secret not in text

    people["bob"].put(url, json={"friends_hidden": True})
    assert people.feed("ann") == []
    people["cat"].put(url, json={"friends_hidden": False})
    (item,) = people.feed("ann")
    assert ids(item["friends"]) == [people.ids["cat"]]
    assert ids(item["concerts"][0]["attendees"]) == [people.ids["cat"]]

    # The admin sees it through Bob only while Bob shows it.
    assert people.feed("admin") == []


def test_event_only_shared_with_non_friends(people):
    people.befriend("ann", "bob")
    ev = create(people["cat"], FESTIVAL)
    share(people, ev, "cat", "admin")
    assert people.feed("ann") == []


def test_in_my_list(people):
    people.befriend("ann", "bob")
    ev = create(people["bob"], FESTIVAL)
    share(people, ev, "bob", "ann")
    (item,) = people.feed("ann")
    assert item["in_my_list"] is True
    assert item["tags"] == []  # not even the own tags


# ── Shows in common ───────────────────────────────────────────────────────────


def tag(client, ev, index, tags):
    concert = ev["concerts"][index]["id"]
    body = {"concert_id": concert, "tags": tags}
    assert client.put(f"/api/events/{ev['id']}/tags", json=body).status_code == 200


def test_shared_shows_of_the_same_event(people):
    people.befriend("ann", "bob")
    ev = create(people["ann"], TOUR)
    share(people, ev, "ann", "bob")
    assert people.shared("ann") == []  # Bob marked nothing yet
    tag(people["bob"], ev, 1, ["tickets"])
    second = ev["concerts"][1]["id"]
    assert people.shared("ann") == [
        {
            "event_id": ev["id"],
            "concert_id": second,
            "friends": [{"id": people.ids["bob"], "status": "tickets"}],
        }
    ]
    (theirs,) = [s for s in people.shared("bob") if s["concert_id"] == second]
    assert theirs["friends"] == [{"id": people.ids["ann"], "status": "watchlist"}]


def test_shared_shows_of_separate_events(people):
    """Everybody entered the concert on their own; only the own ids are returned."""
    people.befriend("ann", "bob")
    mine = create(people["ann"], TOUR)
    concert = {"date": "2026-09-02", "city": "Berlin", "venue": "arena", "tags": ["watchlist"]}
    theirs = create(people["bob"], {**TOUR, "artist": "BAND", "concerts": [concert]})
    fest = create(people["ann"], FESTIVAL)
    create(people["bob"], {**FESTIVAL, "tags": ["tickets"]})
    create(people["bob"], {**FESTIVAL, "name": "Anderes"})
    create(people["bob"], {**FESTIVAL, "date": "2025-07-01"})

    shared = {(s["event_id"], s["concert_id"]): s["friends"] for s in people.shared("ann")}
    bob = people.ids["bob"]
    assert shared == {
        (mine["id"], mine["concerts"][0]["id"]): [{"id": bob, "status": "watchlist"}],
        (fest["id"], ""): [{"id": bob, "status": "tickets"}],
    }
    assert theirs["id"] not in str(people.shared("ann"))


def test_shared_shows_count_once(people):
    people.befriend("ann", "bob")
    create(people["ann"], FESTIVAL)
    ticket = create(people["ann"], {**FESTIVAL, "tags": ["tickets"]})
    create(people["bob"], FESTIVAL)
    create(people["bob"], {**FESTIVAL, "tags": ["tickets"]})
    (show,) = people.shared("ann")
    assert show["event_id"] == ticket["id"]
    assert show["friends"] == [{"id": people.ids["bob"], "status": "tickets"}]


def test_shared_shows_never_reveal_hidden_events(people):
    people.befriend("ann", "bob")
    # An event of his own that matches one of hers.
    create(people["ann"], FESTIVAL)
    own = create(people["bob"], {**FESTIVAL, "friends_hidden": True})
    # One event with both as members.
    ev = create(people["ann"], TOUR)
    share(people, ev, "ann", "bob")
    tag(people["bob"], ev, 0, ["tickets"])
    people["bob"].put(f"/api/events/{ev['id']}", json={"friends_hidden": True})
    assert people.shared("ann") == []
    # Bob hides it from others, he himself still sees where Ann is going.
    assert {s["event_id"] for s in people.shared("bob")} == {ev["id"], own["id"]}

    people["bob"].put(f"/api/events/{own['id']}", json={"friends_hidden": False})
    assert len(people.shared("ann")) == 1


def test_shared_shows_only_with_friends(people):
    people.befriend("bob", "cat")
    people.ask("ann", "bob")  # still open
    ev = create(people["ann"], {**FESTIVAL, "tags": ["tickets"]})
    share(people, ev, "ann", "bob", "cat")
    for name in ("bob", "cat"):
        body = {"concert_id": "", "tags": ["tickets"]}
        people[name].put(f"/api/events/{ev['id']}/tags", json=body)
    assert people.shared("ann") == []
    (show,) = people.shared("bob")
    assert ids(show["friends"]) == [people.ids["cat"]]
    people["cat"].delete(f"/api/friends/{people.ids['bob']}")
    assert people.shared("bob") == []


# ── friends_hidden ────────────────────────────────────────────────────────────


def test_friends_hidden_round_trip(people):
    ev = create(people["ann"], {**FESTIVAL, "friends_hidden": True})
    assert ev["friends_hidden"] is True
    url = f"/api/events/{ev['id']}"
    rev = ev["rev"]
    ev = people["ann"].put(url, json={"friends_hidden": False, "rev": rev}).get_json()
    assert (ev["friends_hidden"], ev["rev"]) == (False, rev)
    ev = people["ann"].put(url, json={"name": "Neu", "rev": rev}).get_json()
    assert ev["friends_hidden"] is False and ev["rev"] != rev  # absent: unchanged
    for bad in ("ja", 1, None, []):
        assert people["ann"].put(url, json={"friends_hidden": bad}).status_code == 400
        resp = people["ann"].post("/api/events", json={**FESTIVAL, "friends_hidden": bad})
        assert resp.status_code == 400
    assert len(people["ann"].get("/api/events").get_json()) == 1
    assert create(people["ann"], FESTIVAL)["friends_hidden"] is False


def test_friends_hidden_is_personal(people):
    ev = create(people["ann"], {**FESTIVAL, "friends_hidden": True})
    share(people, ev, "ann", "bob")
    (theirs,) = people["bob"].get("/api/events").get_json()
    assert theirs["friends_hidden"] is False


# ── Images ────────────────────────────────────────────────────────────────────


def test_images_of_friends_events(people):
    people.befriend("ann", "bob")
    visible = create(people["bob"], {**TOUR, "poster": upload(people["bob"])})
    logo = upload(people["bob"])
    create(people["bob"], {**FESTIVAL, "logo": logo})
    hidden = create(
        people["bob"], {**TOUR, "poster": upload(people["bob"]), "friends_hidden": True}
    )
    stranger = create(people["cat"], {**TOUR, "poster": upload(people["cat"])})

    assert people["ann"].get(f"/api/img/{visible['poster']}").status_code == 200
    assert people["ann"].get(f"/api/img/{logo}").status_code == 200
    assert people["ann"].get(f"/api/img/{hidden['poster']}").status_code == 404
    assert people["ann"].get(f"/api/img/{stranger['poster']}").status_code == 404
    assert people["admin"].get(f"/api/img/{visible['poster']}").status_code == 404

    people["ann"].delete(f"/api/friends/{people.ids['bob']}")
    assert people["ann"].get(f"/api/img/{visible['poster']}").status_code == 404


def test_friend_routes_need_login(people):
    anonymous = main.app.test_client()
    assert anonymous.get("/api/friends").status_code == 401
    assert anonymous.get("/api/friends/feed").status_code == 401
    assert anonymous.get("/api/friends/shared").status_code == 401


def test_column_added_to_existing_database(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'alt.db'}")
    SQLModel.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql("ALTER TABLE event_members DROP COLUMN friends_hidden")
        connection.exec_driver_sql("ALTER TABLE event_members DROP COLUMN schedule_shared")
        connection.exec_driver_sql(
            "INSERT INTO event_members (event_id, user_id, note, created_at)"
            " VALUES ('e', 'u', '', '2026-01-01')"
        )
        add_missing_columns(connection)
        rows = connection.exec_driver_sql("SELECT friends_hidden FROM event_members").all()
    assert [tuple(r) for r in rows] == [(0,)]
