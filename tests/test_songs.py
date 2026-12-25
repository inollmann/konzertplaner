"""Song of the month: finding the right video, and who sees which pick."""

import json
from contextlib import contextmanager
from datetime import UTC, datetime
from io import BytesIO
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlmodel import select
from test_friends import People, inbox

import db
import events
import services
import songs
from models import Notification, SetlistCache, SongHeard, SongPick

KEY = "geheimer-schluessel"
NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)
MONTH = "2026-12"
NEXT = "2027-01"
JANUARY = datetime(2026, 12, 31, 23, tzinfo=UTC)  # midnight in Berlin
VIDEO = "abcdefghijk"


def video(title, channel="Fan", length=200, views=0, n=None, **details):
    """A video as `videos.list` returns it. " - Topic" channels get their text."""
    topic = channel.endswith(" - Topic")
    status = {"embeddable": True, "privacyStatus": "public"} | details.pop("status", {})
    return {
        "id": n or VIDEO,
        "snippet": {
            "title": title,
            "channelTitle": channel,
            "description": "Provided to YouTube by Label" if topic else "",
        },
        "contentDetails": {"duration": f"PT{length // 60}M{length % 60}S", **details},
        "status": status,
        "statistics": {"viewCount": str(views)},
    }


def recording(title, length, artist="Band", disambiguation=""):
    return {
        "title": title,
        "length": length * 1000,
        "disambiguation": disambiguation,
        "artist-credit": [{"name": artist}],
    }


def rank(artist, title, *videos, recordings=()):
    return songs.rank_videos(songs.parse_song(artist, title), list(videos), recordings)


def titles(artist, title, *names, channel="Fan"):
    """Which of these video titles are kept."""
    kept = {c.title for c in rank(artist, title, *(video(name, channel) for name in names))}
    return [name for name in names if name in kept]


# ── Other versions ────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "addition",
    [
        "(Live at Wembley 2000)",
        "[LIVE DRUM CAM]",
        "one take",
        "| Guitar Cover",
        "(XY Remix)",
        "(Acoustic)",
        "(Akustik)",
        "- Unplugged",
        "(Instrumental)",
        "[Karaoke]",
        "(Demo)",
        "(sped up)",
        "(Sped-Up)",
        "slowed + reverb",
        "[Nightcore]",
        "8D",
        "Reaction / First Listen",
        "- Tutorial",
        "(Radio Edit)",
        "Drum Playthrough",
        "(Best part)",
        "(Taylor’s Version)",
        "(Taylor's Version)",
    ],
)
def test_other_versions_are_dropped(addition):
    assert titles("Band", "Song", f"Band - Song {addition}", "Band - Song") == ["Band - Song"]


def test_harmless_additions_are_kept():
    names = ["Song (Lyrics)", "SONG [HD]", "Song (US Version)", "Song – Remastered 2009"]
    names = [f"Bänd - {name}" for name in names]
    assert titles("Band", "Song", *names) == names


def test_hints_inside_the_title_or_artist_do_not_count():
    names = ["Oasis - Live Forever (Official Video)", "Oasis - Live Forever (Live)"]
    assert titles("Oasis", "Live Forever", *names) == names[:1]
    names = ["Live - Lightning Crashes", "Live - Lightning Crashes (Live)"]
    assert titles("Live", "Lightning Crashes", *names, channel="LiveVEVO") == names[:1]
    names = ["Live - Live Forever", "Live - Live Forever live"]
    assert titles("Live", "Live Forever", *names) == names[:1]


@pytest.mark.parametrize("title", ["Song (live)", "Song - Live", "Song [Live at Wembley]"])
def test_a_live_version_can_be_asked_for(title):
    names = [
        "Band - Song (Live in Dublin)",
        "Band - Song (Official Video)",
        "Band - Song live cover",
    ]
    assert titles("Band", title, *names) == names[:1]
    # Shows differ in length, so the length says nothing.
    [best] = rank("Band", title, video(names[0], "Band", 900), recordings=[recording("Song", 200)])
    assert best.score == 50


def test_unplugged_may_be_live():
    names = ["Band - Song (MTV Unplugged, live)", "Band - Song (live)", "Band - Song"]
    assert titles("Band", "Song (Unplugged)", *names) == names[:1]


def test_input_with_other_additions():
    assert titles("Band feat. X", "Song (feat. Y) [Remastered 2009]", "Band - Song") == [
        "Band - Song"
    ]
    names = ["Band - Satisfaction", "Band - (I Can’t Get No) Satisfaction"]
    assert titles("Band", "(I Can't Get No) Satisfaction", *names) == names[1:]
    assert titles("Band", "(Live)", "Band - Live") == ["Band - Live"]


def test_song_and_artist_must_fit():
    names = ["Band - Other", "Someone - Song", "Bandits - Song", "Song by Band", "Band Song"]
    assert titles("Band", "Song", *names) == names[3:]
    assert titles("Band", "Song", "Song", channel="The Band Archive") == ["Song"]
    assert titles("Band", "???", "Band - ???", "Band - Song") == []
    assert titles("R.E.M. & X", "Don't", "REM and X: Dont") == ["REM and X: Dont"]


def test_a_longer_title_is_another_song():
    whole, part = video("Band - Love", "Band"), video("Band - Love Story (Official Video)", "Band")
    assert [c.score for c in rank("Band", "Love", part, whole)] == [50, 20]


# ── Playable ──────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("details", "ok"),
    [
        ({}, True),
        ({"regionRestriction": {"blocked": ["DE"]}}, False),
        ({"regionRestriction": {"blocked": ["US"]}}, True),
        ({"regionRestriction": {"blocked": []}}, True),
        ({"regionRestriction": {"allowed": ["US"]}}, False),
        ({"regionRestriction": {"allowed": ["DE", "US"]}}, True),
        ({"status": {"embeddable": False}}, False),
        ({"status": {"privacyStatus": "private"}}, False),
        ({"contentRating": {"ytRating": "ytAgeRestricted"}}, False),
    ],
)
def test_playable(details, ok):
    assert bool(rank("Band", "Song", video("Band - Song", **details))) is ok


# ── Score ─────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("channel", "own"),
    [
        ("Band", True),
        ("BandVEVO", True),
        ("Band Official", True),
        ("BandOfficialMusic", True),
        ("BandTheBandVEVO", True),
        ("The Band", True),
        ("bänd.", True),
        ("Band Fanclub", False),
        ("Bandits", False),
        ("Marcel", False),
    ],
)
def test_channels_of_the_artist(channel, own):
    [candidate] = rank("The Band", "Song", video("Band - Song", channel))
    assert (candidate.official, candidate.score) == (own, 50 if own else 0)


def test_the_channel_counts_more_than_the_title():
    found = rank(
        "Rammstein",
        "Sonne",
        video("Rammstein - Sonne (Official Video)", "Marcel", 229, 900),
        video("Rammstein - Live in Mexico City - Sonne (Official Video)", "Rammstein Official"),
        video("Sonne", "Rammstein - Topic", 246, 500),
        video("Rammstein - Sonne (Official Video)", "Rammstein Official", 253, 1000),
    )
    assert [(c.channel, c.score, c.official) for c in found] == [
        ("Rammstein Official", 70, True),  # more views than the topic
        ("Rammstein - Topic", 70, True),
        ("Marcel", 0, False),
    ]


def test_label_channel_only_with_the_most_views():
    label = video("THROWN - guilt (OFFICIAL VIDEO)", "Arising Empire", 158, 100)
    other = video("THROWN - guilt (Lyric Video)", "Fan", 157, 5)
    more_viewed = video("Thrown - Critic", "Arising Empire", 100, 999)  # another song
    recordings = [recording("guilt", 156, "thrown")]
    found = rank("thrown", "guilt", other, more_viewed, label, recordings=recordings)
    assert [(c.channel, c.score) for c in found] == [("Arising Empire", 60), ("Fan", 20)]
    other["statistics"]["viewCount"] = "101"
    assert rank("thrown", "guilt", other, label)[0].score == 0


def test_original_video_before_the_lyric_video():
    found = rank(
        "Johnny Cash",
        "Hurt",
        video("Johnny Cash - Hurt (Official Lyric Video)", "Johnny Cash", 229, 1),
        video("Johnny Cash - Hurt", "JohnnyCashVEVO", 229, 300),
    )
    assert [c.channel for c in found] == ["JohnnyCashVEVO", "Johnny Cash"]


@pytest.mark.parametrize(
    ("length", "points"), [(203, 20), (215, 10), (216, 0), (250, 0), (251, -30), (28, -30)]
)
def test_length(length, points):
    recordings = [recording("Song", 200)]
    [found] = rank("Band", "Song", video("Band - Song", length=length), recordings=recordings)
    assert found.score == points


def test_reference_length():
    song = songs.parse_song("Band", "Song")
    recordings = [
        recording("Song", 300, disambiguation="live, 1995-01-06: New York"),
        recording("Song", 301, disambiguation="live"),
        recording("Song (instrumental)", 300),
        recording("Song Two", 300),
        recording("Song", 300, "Other"),
        recording("Song", 250),
        recording("Song", 201),
        recording("song", 199),
        {"title": "Song", "length": None},
    ]
    assert songs._recorded_length(song, recordings) in (199, 201)
    assert songs._recorded_length(song, []) is None
    topic = [
        video("Song", "Band - Topic", 290, 5),
        video("Song (Live)", "Band - Topic", 400, 99),
        video("Song", "Other - Topic", 100, 99),
    ]
    assert songs._topic_length(song, topic) == 290


def test_several_artists():
    clip = video("Queen & David Bowie - Song (Official Video)", "Queen Official")
    credit = {
        "title": "Song",
        "length": 200_000,
        "artist-credit": [{"name": "Queen", "joinphrase": " & "}, {"name": "David Bowie"}],
    }
    assert rank("Queen & David Bowie", "Song", clip)[0].score == 0
    assert rank("Queen & David Bowie", "Song", clip, recordings=[credit])[0].score == 80


# ── Links and months ──────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "link",
    [
        "https://www.youtube.com/watch?v={}",
        "https://www.youtube.com/watch?list=x&v={}&t=3s",
        "http://m.youtube.com/watch?v={}",
        "https://music.youtube.com/watch?v={}",
        "https://youtu.be/{}?si=abc",
        "youtu.be/{}",
        " youtube.com/shorts/{} ",
        "https://youtube.com/embed/{}",
        "https://www.youtube.com/live/{}?feature=share",
    ],
)
def test_links(link):
    assert songs.video_id_from_link(link.format("a-_defghijk")) == "a-_defghijk"


@pytest.mark.parametrize(
    "link",
    [
        "",
        "abcdefghijk",
        "https://evil.example/watch?v=abcdefghijk",
        "https://youtube.com.evil.example/watch?v=abcdefghijk",
        "https://youtube.com@evil.example/watch?v=abcdefghijk",
        "javascript://youtube.com/watch?v=abcdefghijk",
        "https://www.youtube.com/watch?v=abcdefghij",
        "https://www.youtube.com/watch?v=abcdefghijk%22",
        "https://www.youtube.com/@abcdefghijk",
        "https://www.youtube.com/watch",
        "https://[youtu.be/abcdefghijk",
    ],
)
def test_foreign_links(link):
    assert songs.video_id_from_link(link) is None


@pytest.mark.parametrize(
    ("time", "month"),
    [
        ((2026, 12, 31, 22, 59), "2026-12"),
        ((2026, 12, 31, 23), "2027-01"),
        ((2026, 6, 30, 21, 59), "2026-06"),  # summer time
        ((2026, 6, 30, 22), "2026-07"),
    ],
)
def test_the_month_changes_in_berlin(time, month):
    assert songs.month_of(datetime(*time, tzinfo=UTC)) == month


def test_next_month():
    assert songs.next_month("2026-12") == "2027-01"
    assert [songs.next_month(m) for m in ("2026-01", "2026-09")] == ["2026-02", "2026-10"]


def test_the_last_five_days():
    def soon(*time):
        return songs.month_ends_soon(datetime(*time, tzinfo=UTC))

    assert not soon(2026, 12, 26, 22, 59) and soon(2026, 12, 26, 23) and soon(2026, 12, 31, 22)
    assert not soon(2026, 12, 31, 23)
    assert not soon(2026, 2, 23, 12) and soon(2026, 2, 24, 12)


# ── API ───────────────────────────────────────────────────────────────────────


class Web:
    """Answers like YouTube and MusicBrainz."""

    def __init__(self):
        self.videos = []
        self.recordings = []
        self.error = None  # (status, reason) of YouTube
        self.asked = []

    def fetch(self, url, headers):
        parts = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        assert KEY not in url
        if parts.hostname == "musicbrainz.org":
            self.asked.append("musicbrainz")
            assert KEY not in headers.values()
            return json.dumps({"recordings": self.recordings}).encode()
        assert (parts.hostname, headers["X-goog-api-key"]) == ("www.googleapis.com", KEY)
        path = parts.path.rsplit("/", 1)[1]
        self.asked.append(path)
        if self.error:
            status, reason = self.error
            body = json.dumps({"error": {"errors": [{"reason": reason}]}}).encode()
            raise HTTPError(url, status, KEY, {}, BytesIO(body))
        if path == "search":
            assert (query["regionCode"], query["videoEmbeddable"]) == ("DE", "true")
            return json.dumps(
                {"items": [{"id": {"videoId": v["id"]}} for v in self.videos]}
            ).encode()
        ids = query["id"].split(",")
        return json.dumps({"items": [v for v in self.videos if v["id"] in ids]}).encode()


@pytest.fixture
def web(monkeypatch):
    fake = Web()
    monkeypatch.setenv("YOUTUBE_API_KEY", KEY)
    monkeypatch.setattr(services, "fetch", fake.fetch)
    monkeypatch.setattr(services.Pace, "wait", lambda self: None)
    return fake


@pytest.fixture
def clock(monkeypatch):
    now = [NOW]
    monkeypatch.setattr(songs.db, "utcnow", lambda: now[0])
    return now


@pytest.fixture
def people(accounts, clock, monkeypatch):
    songs._searches.clear()
    group = People(accounts)
    group.befriend("ann", "bob")
    return group


def search(client, artist="Band", title="Song", status=200):
    response = client.post("/api/songs/search", json={"artist": artist, "title": title})
    assert response.status_code == status and KEY not in response.text
    return response.get_json()


def pick(client, month=NEXT, status=200, **fields):
    body = {"artist": "Band", "title": "Song"} | fields
    response = client.put(f"/api/songs/{month}", json=body)
    assert response.status_code == status, response.text
    return response.get_json()


def listed(client, month=None):
    return client.get("/api/songs", query_string={"month": month} if month else {}).get_json()


def news(client):
    return [(n["type"], n["month"]) for n in inbox(client) if "month" in n]


READY = ("songs_ready", MONTH)
REMINDER = ("song_reminder", NEXT)


def test_search(web, people):
    ids = [f"video-{i:05}" for i in range(6)]
    web.videos = [video("Band - Song", n=n, views=i) for i, n in enumerate(ids[:5])]
    web.videos.append(video("Band - Song (Official Video)", "Band", 200, n=ids[5]))
    web.recordings = [recording("Song", 200)]
    found = search(people["ann"])
    assert (found["status"], found["confident"], len(found["candidates"])) == ("ok", True, 4)
    assert found["candidates"][0] == {
        "video_id": ids[5],
        "title": "Band - Song (Official Video)",
        "channel": "Band",
        "duration": 200,
        "official": True,
    }
    assert found["search_url"] == "https://www.youtube.com/results?search_query=Band+Song"
    assert web.asked == ["search", "videos", "musicbrainz"]
    assert search(people["bob"], "BAND", " song ")["candidates"] == found["candidates"]
    assert len(web.asked) == 3  # cached for everybody

    web.videos.pop()
    unsure = search(people["ann"], title="Song!")
    assert (unsure["status"], unsure["confident"], len(unsure["candidates"])) == ("ok", False, 5)


def test_topic_needs_no_musicbrainz(web, people):
    web.videos = [video("Song", "Band - Topic")]
    assert search(people["ann"])["confident"] is True
    assert "musicbrainz" not in web.asked


def test_search_cache_expires(web, people, clock):
    assert search(people["ann"])["status"] == "none"
    assert search(people["ann"])["status"] == "none"
    assert web.asked == ["search"]
    with db.write_session() as s:
        for row in s.exec(select(SetlistCache)):
            row.fetched_at = clock[0].replace(day=14, hour=11)
    search(people["ann"])
    assert web.asked == ["search", "search"]


@pytest.mark.parametrize(
    ("error", "status"),
    [
        ((403, "quotaExceeded"), "quota"),
        ((429, "rateLimitExceeded"), "quota"),
        ((403, "accessNotConfigured"), "error"),
        ((400, "badRequest"), "error"),
    ],
)
def test_search_failures_are_not_cached(web, people, caplog, error, status):
    web.error = error
    found = search(people["ann"])
    assert (found["status"], found["candidates"], found["confident"]) == (status, [], False)
    assert found["search_url"]
    assert error[1] in caplog.text and KEY not in caplog.text
    web.error, web.videos = None, [video("Band - Song")]
    assert search(people["ann"])["status"] == "ok"


def test_search_without_key_or_input(web, people, monkeypatch):
    search(people["ann"], title=" ", status=400)
    monkeypatch.setenv("YOUTUBE_API_KEY", " ")
    assert search(people["ann"])["status"] == "no_key"
    assert web.asked == []


def test_searches_per_day(web, people, clock):
    for i in range(20):
        assert search(people["ann"], title=f"Song {i}")["status"] == "none"
    assert search(people["ann"])["status"] == "quota"
    assert search(people["ann"], title="Song 3")["status"] == "none"  # cached
    assert web.asked.count("search") == 20
    assert search(people["bob"])["status"] == "none"
    clock[0] = NOW.replace(day=16)
    assert search(people["ann"], title="New")["status"] == "none"


def test_pick_becomes_visible_with_the_month(web, people, clock):
    web.videos = [video("Band - Song")]
    ann, bob = people["ann"], people["bob"]
    mine = pick(ann, comment=" Hör rein! ", video_id=VIDEO)
    assert mine == {
        "person": {"id": people.ids["ann"], "name": "Ann", "avatar": None},
        "artist": "Band",
        "title": "Song",
        "comment": "Hör rein!",
        "video_id": VIDEO,
        "search_url": "https://www.youtube.com/results?search_query=Band+Song",
    }
    before = {
        "month": MONTH,
        "current": MONTH,
        "next": {"month": NEXT, "song": mine},
        "can_start": True,
        "mine": None,
        "friends": [],
        "stories": [],
        "months": [MONTH],
    }
    assert listed(ann) == before
    # Nothing tells Bob that there is a song.
    assert listed(bob) == before | {"next": {"month": NEXT, "song": None}}
    for client in (ann, bob):
        assert client.get(f"/api/songs?month={NEXT}").status_code == 400
    assert news(bob) == []

    clock[0] = JANUARY
    after = {"month": NEXT, "current": NEXT, "next": {"month": "2027-02", "song": None}}
    after |= {"months": [NEXT]}
    assert listed(ann) == after | {"can_start": False, "mine": mine, "friends": [], "stories": []}
    theirs = [mine | {"heard": False}]
    after |= {"can_start": True, "mine": None}
    assert listed(bob) == after | {"friends": theirs, "stories": theirs}
    people.ask("ann", "cat")  # not accepted yet
    for stranger in ("cat", "admin"):
        assert listed(people[stranger])["friends"] == [] and news(people[stranger]) == []
        assert people[stranger].delete(f"/api/songs/{NEXT}").status_code == 404


def test_replace_and_delete_until_the_deadline(people, clock):
    ann = people["ann"]
    pick(ann)
    pick(ann, title="Other")
    assert listed(ann)["next"]["song"]["title"] == "Other"
    assert ann.delete(f"/api/songs/{NEXT}").get_json() == {"ok": True}
    assert ann.delete(f"/api/songs/{NEXT}").status_code == 404
    assert (listed(ann)["next"]["song"], listed(ann)["can_start"]) == (None, True)
    pick(ann)
    clock[0] = JANUARY
    assert "nächsten Monat" in pick(ann, NEXT, status=400)["error"]
    for month in (MONTH, "2027-03"):
        pick(ann, month, status=400)
    pick(ann, "2027-02", title="February")
    assert listed(ann)["mine"]["title"] == "Song"


def test_start_in_the_current_month_only_once(people):
    ann, bob = people["ann"], people["bob"]
    pick(ann)  # the next month does not count
    pick(ann, MONTH)
    assert (listed(ann)["can_start"], listed(ann)["mine"]["title"]) == (False, "Song")
    assert len(listed(bob)["friends"]) == 1
    pick(ann, MONTH, status=400, title="Other")
    # Deleting does not open the start again, and leaves nothing to see.
    assert ann.delete(f"/api/songs/{MONTH}").get_json() == {"ok": True}
    assert ann.delete(f"/api/songs/{MONTH}").status_code == 404
    assert (listed(ann)["can_start"], listed(ann)["mine"]) == (False, None)
    assert listed(bob)["friends"] == []
    pick(ann, MONTH, status=400)
    with db.session() as s:
        row = s.get(SongPick, (people.ids["ann"], MONTH))
        assert (row.artist, row.title, row.comment, row.video_id) == ("", "", "", None)


def test_archive(people, clock):
    pick(people["bob"], MONTH)
    clock[0] = datetime(2027, 2, 20, tzinfo=UTC)
    assert listed(people["ann"])["months"] == ["2027-02", MONTH]
    old = listed(people["ann"], MONTH)
    assert (old["month"], old["current"], len(old["friends"])) == (MONTH, "2027-02", 1)
    assert (old["next"]["month"], old["can_start"]) == ("2027-03", True)
    assert listed(people["bob"])["can_start"] is False
    assert people["bob"].delete(f"/api/songs/{MONTH}").get_json() == {"ok": True}
    assert listed(people["ann"])["months"] == listed(people["bob"])["months"] == ["2027-02"]
    assert listed(people["ann"], MONTH)["friends"] == []


@pytest.mark.parametrize("month", [NEXT, MONTH])
def test_the_month_changes_during_the_video_check(web, people, clock, monkeypatch, month):
    monkeypatch.setattr(songs, "_require_playable", lambda _: clock.__setitem__(0, JANUARY))
    pick(people["ann"], month, status=400 if month == MONTH else 200, video_id=VIDEO)


def test_late_pick_is_refused_inside_the_write_session(web, people, clock, monkeypatch):
    pick(people["ann"], MONTH)
    monkeypatch.setattr(songs, "_require_playable", lambda _: clock.__setitem__(0, JANUARY))
    pick(people["ann"], NEXT, status=400, video_id=VIDEO)
    assert listed(people["ann"])["mine"] is None


def test_end_of_the_friendship(people):
    for name in ("ann", "bob"):
        pick(people[name], MONTH)
    assert news(people["ann"]) == news(people["bob"]) == [READY]
    people["bob"].delete(f"/api/friends/{people.ids['ann']}")
    for name in ("ann", "bob"):
        assert listed(people[name])["friends"] == [] and news(people[name]) == []
        assert listed(people[name])["mine"]


def test_disabled_friend(people):
    pick(people["ann"], MONTH)
    assert news(people["bob"]) == [READY]
    people["admin"].put(f"/api/users/{people.ids['ann']}", json={"disabled": True})
    assert listed(people["bob"])["friends"] == [] and news(people["bob"]) == []


# ── Heard ─────────────────────────────────────────────────────────────────────


def hear(people, name, owner, month=MONTH, status=200):
    url = f"/api/songs/{month}/heard"
    response = people[name].put(url, json={"user_id": people.ids[owner]})
    assert response.status_code == status, response.text
    return response.get_json()


def heard_rows():
    with db.session() as s:
        return [(h.user_id, h.owner_id, h.month) for h in s.exec(select(SongHeard))]


def test_heard_is_private(people):
    people.befriend("cat", "ann")
    people.befriend("cat", "bob")
    pick(people["ann"], MONTH)
    pick(people["bob"], MONTH)
    before = {name: people[name].get("/api/songs").text for name in ("ann", "cat")}
    for _ in range(2):  # as often as you like
        assert hear(people, "bob", "ann") == {"ok": True}
    assert heard_rows() == [(people.ids["bob"], people.ids["ann"], MONTH)]
    [song] = listed(people["bob"])["friends"]
    assert song["heard"] is True and listed(people["bob"])["stories"] == [song]
    assert "heard" not in listed(people["bob"])["mine"]
    assert {name: people[name].get("/api/songs").text for name in before} == before
    assert people["ann"].get("/api/notifications").text.count("heard") == 0


def test_heard_only_for_visible_songs_of_friends(people, clock):
    pick(people["ann"], MONTH)
    pick(people["ann"])
    missing = hear(people, "bob", "cat", status=404)
    assert hear(people, "bob", "ann", NEXT, status=404) == missing  # still secret
    hear(people, "ann", "ann", status=404)
    hear(people, "cat", "ann", status=404)
    hear(people, "admin", "ann", status=404)
    hear(people, "bob", "ann", "2026-13", status=400)
    for body in ({}, {"user_id": 5}):
        assert people["bob"].put(f"/api/songs/{MONTH}/heard", json=body).status_code == 400
    assert heard_rows() == []
    clock[0] = JANUARY
    hear(people, "bob", "ann", NEXT)
    hear(people, "bob", "ann", MONTH)


def test_heard_after_the_song_or_the_friendship_is_gone(people):
    pick(people["ann"], MONTH)
    hear(people, "bob", "ann")
    people["bob"].delete(f"/api/friends/{people.ids['ann']}")
    hear(people, "bob", "ann", status=404)
    assert listed(people["bob"])["stories"] == []
    people.befriend("ann", "bob")
    assert listed(people["bob"])["stories"][0]["heard"] is True
    people["ann"].delete(f"/api/songs/{MONTH}")
    assert listed(people["bob"])["stories"] == []
    hear(people, "bob", "ann", status=404)


@pytest.mark.parametrize("deleted", ["ann", "bob"])
def test_heard_of_a_deleted_account(people, deleted):
    pick(people["ann"], MONTH)
    hear(people, "bob", "ann")
    people["admin"].delete(f"/api/users/{people.ids[deleted]}")
    assert heard_rows() == []


def test_stories_while_browsing_an_old_month(people, clock):
    people.befriend("cat", "bob")
    pick(people["ann"], MONTH, title="Old")
    pick(people["cat"], title="C")
    pick(people["ann"], title="A")
    pick(people["bob"])
    clock[0] = JANUARY
    hear(people, "bob", "ann", MONTH)
    now, old = listed(people["bob"]), listed(people["bob"], MONTH)
    assert [(s["title"], s["heard"]) for s in now["stories"]] == [("A", False), ("C", False)]
    assert now["friends"] == now["stories"] == old["stories"]
    assert [(s["title"], s["heard"]) for s in old["friends"]] == [("Old", True)]
    assert (old["mine"], now["mine"]["title"]) == (None, "Song")


# ── Preview images ────────────────────────────────────────────────────────────

JPEG = b"\xff\xd8\xff\xe0picture"
THUMB = f"/api/song-thumb/{VIDEO}"


@pytest.fixture
def image_server(monkeypatch):
    """Answers instead of i.ytimg.com below `services.fetch`."""
    server = {"body": JPEG, "error": None, "asked": []}

    class Opener:
        def open(self, request, timeout):
            assert timeout <= 5
            server["asked"].append((request.full_url, dict(request.header_items())))
            if server["error"]:
                raise server["error"]
            return BytesIO(server["body"])

    monkeypatch.setenv("YOUTUBE_API_KEY", KEY)
    monkeypatch.setattr(services, "_opener", Opener())
    return server


def test_thumbnail(accounts, image_server):
    response = accounts.admin.get(THUMB)
    assert (response.status_code, response.data, response.mimetype) == (200, JPEG, "image/jpeg")
    assert response.headers["Cache-Control"] == "private, max-age=86400"
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    [(url, headers)] = image_server["asked"]
    assert url == f"https://i.ytimg.com/vi/{VIDEO}/hqdefault.jpg"
    assert headers["Accept"] == "image/jpeg" and KEY not in str(headers)


@pytest.mark.parametrize(
    "answer",
    [
        {"error": HTTPError("", 302, "", {}, None)},  # what a refused redirect becomes
        {"error": HTTPError("", 404, "", {}, BytesIO(JPEG))},
        {"error": TimeoutError()},
        {"body": b"<html><script>"},
        {"body": b""},
        {"body": JPEG + b"x" * 1024 * 1024},
    ],
)
def test_thumbnail_failures(accounts, image_server, answer):
    image_server.update(answer)
    response = accounts.admin.get(THUMB)
    assert (response.status_code, response.mimetype) == (404, "application/json")
    assert response.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize(
    "bad", ["kurz", "abcdefghijkl", "abcdefghij.", "abcdefghij%0A", "..%2Fabcdefgh"]
)
def test_thumbnail_needs_a_valid_id(accounts, image_server, bad):
    assert accounts.admin.get(f"/api/song-thumb/{bad}").status_code == 404
    assert image_server["asked"] == []


def test_thumbnail_needs_a_login(accounts, app, image_server):
    assert app.test_client().get(THUMB).status_code == 401
    assert image_server["asked"] == []


# ── Notifications ─────────────────────────────────────────────────────────────


def rows(user_id):
    with db.session() as s:
        query = select(Notification).where(
            Notification.user_id == user_id, Notification.month.is_not(None)
        )
        return s.exec(query).all()


def test_songs_are_ready(people, clock):
    ann, bob = people["ann"], people["bob"]
    people.befriend("cat", "bob")
    pick(ann)
    pick(people["cat"])
    assert news(bob) == []
    clock[0] = JANUARY
    ready = ("songs_ready", NEXT)
    assert news(bob) == news(bob) == [ready]
    [note] = [n for n in inbox(bob) if "month" in n]
    assert (note["actor"], note["event"], note["request"], note["read"]) == (None,) * 3 + (False,)
    assert news(ann) == []  # Bob has no song

    bob.post("/api/notifications/read", json={"ids": None})
    assert [n["read"] for n in inbox(bob) if "month" in n] == [True]
    ann.delete(f"/api/songs/{NEXT}")
    assert news(bob) == [ready]
    people["cat"].delete(f"/api/songs/{NEXT}")
    assert news(bob) == []
    assert len(rows(people.ids["bob"])) == 1  # only hidden


def test_newer_songs_replace_the_older_news(people, clock):
    pick(people["ann"], MONTH)
    pick(people["ann"])
    assert news(people["bob"]) == [READY]
    clock[0] = JANUARY
    assert news(people["bob"]) == [("songs_ready", NEXT)]
    assert len(rows(people.ids["bob"])) == 1
    clock[0] = datetime(2027, 2, 2, tzinfo=UTC)  # no songs in February
    assert news(people["bob"]) == [("songs_ready", NEXT)]


def test_reminder(people, clock):
    ann, bob = people["ann"], people["bob"]
    clock[0] = datetime(2026, 12, 26, 12, tzinfo=UTC)
    assert news(ann) == []
    clock[0] = datetime(2026, 12, 27, 12, tzinfo=UTC)
    assert news(ann) == news(ann) == [REMINDER]
    assert news(people["cat"]) == []  # no friends
    pick(ann)
    assert news(ann) == []
    ann.delete(f"/api/songs/{NEXT}")
    assert news(ann) == [REMINDER]
    pick(bob)
    assert news(bob) == []
    clock[0] = JANUARY
    assert news(ann) == [("songs_ready", NEXT)] and news(bob) == []


def test_the_limit_does_not_recreate_news(people, monkeypatch):
    pick(people["ann"], MONTH)
    bob = people.ids["bob"]
    assert news(people["bob"]) == [READY]
    people["bob"].post("/api/notifications/read", json={"ids": None})
    [before] = rows(bob)
    monkeypatch.setattr(events, "MAX_NOTIFICATIONS", 2)
    with db.write_session() as s:
        for _ in range(4):
            events._notify(s, bob, "friend_accepted", people.ids["ann"], None)
    assert news(people["bob"]) == [READY] and len(inbox(people["bob"])) == 3
    assert [n.id for n in rows(bob)] == [before.id]


def test_parallel_requests_and_no_needless_writes(people, monkeypatch):
    pick(people["ann"], MONTH)
    bob, real, writes = people.ids["bob"], db.write_session, []

    @contextmanager
    def second_request_first():
        writes.append(1)
        if len(writes) == 1:
            songs.song_news(bob)
        with real() as s:
            yield s

    monkeypatch.setattr(db, "write_session", second_request_first)
    assert songs.song_news(bob) == {READY}
    assert (len(writes), len(rows(bob))) == (2, 1)
    songs.song_news(bob)
    assert len(writes) == 2


# ── Input, accounts ───────────────────────────────────────────────────────────


def test_video_is_checked(web, people):
    ann = people["ann"]
    assert "Video" in pick(ann, video_id=VIDEO, status=400)["error"]
    web.videos = [video("x", status={"embeddable": False})]
    pick(ann, video_id=VIDEO, status=400)
    web.videos = [video("x", status={"privacyStatus": "unlisted"})]
    assert pick(ann, link=f"https://youtu.be/{VIDEO}")["video_id"] == VIDEO
    # An unchanged video is not checked again, the comment stays editable.
    web.videos = []
    assert pick(ann, video_id=VIDEO, comment="neu")["comment"] == "neu"
    web.error = (403, "quotaExceeded")
    assert pick(ann, video_id="kjihgfedcba")["video_id"] == "kjihgfedcba"
    assert pick(ann)["video_id"] is None


@pytest.mark.parametrize(
    "fields",
    [
        {"artist": ""},
        {"title": None},
        {"title": ["x"]},
        {"video_id": "kurz"},
        {"video_id": 5},
        {"video_id": '"><script>'},
        {"link": "https://evil.example/watch?v=abcdefghijk"},
    ],
)
def test_invalid_picks(people, fields):
    pick(people["ann"], status=400, **fields)
    assert listed(people["ann"])["next"]["song"] is None


def test_texts_are_cleaned_and_months_checked(people):
    mine = pick(people["ann"], artist=" A\x00\n B ", comment="x" * 400)
    assert (mine["artist"], len(mine["comment"])) == ("A B", 300)
    for month in ("2026-13", "2026-1", "x", "２０２６-12"):
        assert people["ann"].get("/api/songs", query_string={"month": month}).status_code == 400
        assert people["ann"].delete(f"/api/songs/{month}").status_code == 400
        pick(people["ann"], month, status=400)


def test_deleted_account(people):
    pick(people["ann"], MONTH)
    pick(people["bob"], MONTH)
    ann = people.ids["ann"]
    assert news(people["ann"]) == news(people["bob"]) == [READY]
    assert people["admin"].delete(f"/api/users/{ann}").status_code == 200
    assert listed(people["bob"])["friends"] == [] and news(people["bob"]) == []
    with db.session() as s:
        assert [p.user_id for p in s.exec(select(SongPick))] == [people.ids["bob"]]
    assert rows(ann) == []


def test_local_mode(client):
    status = client.get("/api/auth/status").get_json()
    assert status["features"]["songs"] is False
    for method, url in (
        ("GET", "/api/songs"),
        ("POST", "/api/songs/search"),
        ("PUT", f"/api/songs/{MONTH}"),
        ("DELETE", f"/api/songs/{MONTH}"),
        ("PUT", f"/api/songs/{MONTH}/heard"),
        ("GET", f"/api/song-thumb/{VIDEO}"),
    ):
        response = client.open(url, method=method, json={})
        assert response.status_code == 404 and "Anmeldung" in response.get_json()["error"]


def test_feature_flag(accounts):
    assert accounts.admin.get("/api/auth/status").get_json()["features"]["songs"] is True
