"""Listening to a setlist: few searches, the right videos, what is remembered."""

import json
from datetime import UTC, datetime, timedelta
from io import BytesIO
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlmodel import select
from test_songs import video

import db
import services
import setlist_videos
import songs
from models import SetlistCache

NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)
CHANNEL = "UCband"


def own(title, n, **details):
    """An upload of the band's own channel."""
    result = video(title, "Band", n=n.ljust(11, "0"), **details)
    result["snippet"]["channelId"] = CHANNEL
    return result


class YouTube:
    """`found` maps words of the query to the videos of a search."""

    def __init__(self):
        self.found = {}
        self.uploads = []
        self.asked = []
        self.errors = {}  # path → (status, reason)

    def fetch(self, url, headers):
        parts = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        path = parts.path.rsplit("/", 1)[1]
        assert parts.hostname == "www.googleapis.com" and headers["X-goog-api-key"] == "key"
        self.asked.append(path)
        if path in self.errors:
            status, reason = self.errors[path]
            body = json.dumps({"error": {"errors": [{"reason": reason}]}}).encode()
            raise HTTPError(url, status, "", {}, BytesIO(body))
        return json.dumps(getattr(self, path)(query)).encode()

    def search(self, query):
        found = [v for words, videos in self.found.items() if words in query["q"] for v in videos]
        return {"items": [{"id": {"videoId": v["id"]}} for v in found]}

    def videos(self, query):
        ids = query["id"].split(",")
        assert len(ids) <= 50
        known = {v["id"]: v for v in [*self.uploads, *sum(self.found.values(), [])]}
        return {"items": [known[i] for i in ids]}

    def channels(self, query):
        assert query["id"] == CHANNEL
        return {"items": [{"contentDetails": {"relatedPlaylists": {"uploads": "UUband"}}}]}

    def playlistItems(self, query):  # noqa: N802
        assert query["playlistId"] == "UUband"
        start = int(query.get("pageToken", 0))
        items = [
            {"snippet": {"title": v["snippet"]["title"], "resourceId": {"videoId": v["id"]}}}
            for v in self.uploads[start : start + 50]
        ]
        more = {"nextPageToken": str(start + 50)} if len(self.uploads) > start + 50 else {}
        return {"items": items} | more

    def count(self, path):
        return self.asked.count(path)


@pytest.fixture
def web(monkeypatch):
    fake = YouTube()
    monkeypatch.setenv("SETLISTFM_API_KEY", "key")
    monkeypatch.setenv("YOUTUBE_API_KEY", "key")
    monkeypatch.setattr(services, "fetch", fake.fetch)
    setlist_videos._searches.clear()
    return fake


@pytest.fixture
def clock(monkeypatch):
    now = [NOW]
    monkeypatch.setattr(db, "utcnow", lambda: now[0])
    return now


def ask(client, *names, artist="Band", status=200):
    wanted = [name if isinstance(name, dict) else {"name": name} for name in names]
    response = client.post("/api/setlist-videos", json={"artist": artist, "songs": wanted})
    assert response.status_code == status, response.text
    return response.get_json()


def ids(*names):
    return [name and name.ljust(11, "0") for name in names]


# ── Choice of the video ───────────────────────────────────────────────────────


def test_only_safe_videos_are_picked():
    def pick(*videos, title="Song", cover=False):
        return songs.pick_video("Band", title, videos, cover)

    assert pick(video("Band - Song", n="fan")) == "fan"
    assert pick(video("Band - Song (Live)", n="fan")) is None
    assert pick(video("Someone - Song", n="fan")) is None
    # Own channel, but another song that only contains the title.
    assert pick(video("Song For You", "Band", n="own")) is None
    label = video("Song", "Band - Topic", 200, n="topic")
    assert pick(label) == "topic"
    assert pick(video("Band - Song", n="fan", length=400), label) == "topic"
    called = video("Band - Song (Tool Cover)", "Band", n="cover")
    assert pick(called) is None
    assert pick(called, cover=True) == "cover"
    assert pick(video("???", n="x"), title="???") is None


# ── Few searches ──────────────────────────────────────────────────────────────


def test_one_search_finds_the_uploads_of_the_band(web, client):
    names = [f"Track{i:02}" for i in range(20)]
    web.uploads = [own("Tour Diary", f"d{i}") for i in range(60)]
    web.uploads += [own(f"Band - {name} (Official Video)", name) for name in names]
    web.found["Track00"] = [web.uploads[60]]
    assert ask(client, *names) == {"status": "ok", "videos": ids(*names)}
    # Two pages of uploads; details only for those with a fitting title.
    assert web.asked == ["search", "videos", "channels", *["playlistItems"] * 2, "videos"]

    web.asked.clear()
    assert ask(client, *reversed(names))["videos"] == ids(*reversed(names))
    assert web.asked == []

    # A new song of a known band needs no search either.
    web.uploads.append(own("New", "New"))
    assert ask(client, "New", "Track01")["videos"] == ids("New", "Track01")
    assert web.count("search") == 0


def test_a_search_may_find_other_songs_too(web, client):
    web.found["One"] = [video("Band - One", n="one"), video("Band - Two", n="two")]
    found = ask(client, "One", "Two", "One")
    assert found["videos"] == ["one", "two", "one"]
    assert web.asked == ["search", "videos"]


def test_gives_up_after_fruitless_searches(web, client):
    found = ask(client, *(f"Track{i}" for i in range(20)))
    assert found == {"status": "ok", "videos": [None] * 20}
    assert web.count("search") == 5
    ask(client, *(f"Track{i}" for i in range(20)))
    assert web.count("search") == 5


def test_hidden_uploads_do_not_matter(web, client):
    web.found["One"] = [own("One", "one")]
    web.errors["playlistItems"] = (404, "playlistNotFound")
    assert ask(client, "One", "Two") == {"status": "ok", "videos": [*ids("one"), None]}


# ── Limits and cache ──────────────────────────────────────────────────────────


def test_limits_per_account_and_installation(web, accounts, clock, monkeypatch):
    monkeypatch.setattr(setlist_videos, "_SEARCHES_PER_ACCOUNT", 2)
    monkeypatch.setattr(setlist_videos, "_SEARCHES_PER_DAY", 3)
    bob = accounts.join("bob")
    assert ask(accounts.admin, "A", "B", "C")["status"] == "quota"
    assert ask(bob, "C", "D")["status"] == "quota"
    assert web.count("search") == 3
    clock[0] += timedelta(days=1)
    assert ask(bob, "C", "D")["status"] == "ok"  # C is known to have none
    assert web.count("search") == 4


@pytest.mark.parametrize(
    ("error", "status"), [((403, "quotaExceeded"), "quota"), ((500, "backendError"), "error")]
)
def test_failures_keep_what_was_found(web, client, error, status):
    web.found["One"] = [own("One", "one")]
    web.errors["channels"] = error
    assert ask(client, "One", "Two") == {"status": status, "videos": [*ids("one"), None]}
    web.errors.clear()
    web.found["Two"] = [own("Two", "two")]
    assert ask(client, "One", "Two") == {"status": "ok", "videos": ids("one", "two")}


def test_videos_are_kept_for_30_days(web, client, clock):
    web.found["One"] = [video("Band - One", n="one")]
    ask(client, "One", "Two")
    services.write_cache("other", {})
    clock[0] += timedelta(days=8)
    services.write_cache("new", {})
    with db.session() as s:
        assert set(s.exec(select(SetlistCache.key))) == {"videos/band", "new"}
    ask(client, "One", "Two")  # only "Two" is looked for again
    assert web.count("search") == 3
    clock[0] += timedelta(days=22)
    ask(client, "One")
    assert web.count("search") == 4


# ── Access ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"artist": "Band", "songs": []},
        {"artist": "Band", "songs": "One"},
        {"artist": "Band", "songs": [{"name": "One"}, "Two"]},
        {"artist": "Band", "songs": [{"name": "One"}, {"name": 5}]},
        {"artist": " ", "songs": [{"name": "One"}]},
        {"artist": "Band", "songs": [{"name": "One"}] * 101},
    ],
)
def test_invalid_input(web, client, body):
    assert client.post("/api/setlist-videos", json=body).status_code == 400
    assert web.asked == []


@pytest.mark.parametrize("missing", ["SETLISTFM_API_KEY", "YOUTUBE_API_KEY"])
def test_needs_both_keys(web, client, monkeypatch, missing):
    def feature():
        return client.get("/api/auth/status").get_json()["features"]["setlist_videos"]

    assert feature() is True
    monkeypatch.setenv(missing, " ")
    assert feature() is False
    ask(client, "One", status=404)
