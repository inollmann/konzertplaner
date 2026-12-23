"""Song of the month: finding the right video, and who sees which pick."""

import json
from datetime import UTC, datetime
from io import BytesIO
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest
from sqlmodel import select
from test_friends import People, inbox

import db
import services
import songs
from models import Notification, SetlistCache, SongPick

KEY = "geheimer-schluessel"
NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)
MONTH = "2026-12"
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


def test_month_boundaries():
    def is_open(month, *time):
        return songs.month_is_open(month, datetime(*time, tzinfo=UTC))

    assert is_open("2027-01", 2026, 12, 31, 10) and is_open("2026-12", 2026, 12, 31, 10)
    assert not is_open("2027-01", 2026, 12, 31, 9, 59)
    assert is_open("2026-12", 2027, 1, 1, 11, 59)
    assert not is_open("2026-12", 2027, 1, 1, 12)
    assert not is_open("2026-11", 2026, 12, 15)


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


def pick(client, month=MONTH, status=200, **fields):
    body = {"artist": "Band", "title": "Song"} | fields
    response = client.put(f"/api/songs/{month}", json=body)
    assert response.status_code == status, response.text
    return response.get_json()


def listed(client, month=None):
    return client.get("/api/songs", query_string={"month": month} if month else {}).get_json()


def picks_in_inbox(client):
    return [n for n in inbox(client) if n["type"] == "song_pick"]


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


def test_pick_is_visible_for_friends_only(web, people):
    web.videos = [video("Band - Song")]
    mine = pick(people["ann"], comment=" Hör rein! ", video_id=VIDEO)
    assert mine == {
        "person": {"id": people.ids["ann"], "name": "Ann", "avatar": None},
        "artist": "Band",
        "title": "Song",
        "comment": "Hör rein!",
        "video_id": VIDEO,
        "search_url": "https://www.youtube.com/results?search_query=Band+Song",
        "editable": True,
    }
    theirs = {k: v for k, v in mine.items() if k != "editable"}
    assert listed(people["ann"]) == {
        "month": MONTH,
        "mine": mine,
        "friends": [],
        "months": [MONTH],
    }
    assert listed(people["bob"], MONTH)["friends"] == [theirs]
    people.ask("ann", "cat")  # not accepted yet
    for stranger in ("cat", "admin"):
        assert listed(people[stranger], MONTH)["friends"] == []
        assert picks_in_inbox(people[stranger]) == []
        assert people[stranger].delete(f"/api/songs/{MONTH}").status_code == 404


def test_archive(people, clock):
    pick(people["bob"])
    clock[0] = datetime(2027, 1, 20, tzinfo=UTC)
    pick(people["cat"], "2027-01")
    assert listed(people["ann"])["months"] == ["2027-01", MONTH]
    assert listed(people["ann"])["friends"] == []
    assert len(listed(people["ann"], MONTH)["friends"]) == 1
    assert listed(people["bob"], MONTH)["mine"]["editable"] is False
    assert "laufenden" in pick(people["bob"], status=400)["error"]
    pick(people["bob"], "2027-02", status=400)
    assert people["bob"].delete(f"/api/songs/{MONTH}").get_json() == {"ok": True}
    assert people["bob"].delete(f"/api/songs/{MONTH}").status_code == 404
    assert listed(people["ann"])["months"] == ["2027-01"]


def test_end_of_the_friendship(people):
    pick(people["ann"])
    pick(people["bob"])
    assert len(picks_in_inbox(people["ann"])) == len(picks_in_inbox(people["bob"])) == 1
    people["bob"].delete(f"/api/friends/{people.ids['ann']}")
    for name in ("ann", "bob"):
        assert listed(people[name], MONTH)["friends"] == []
        assert picks_in_inbox(people[name]) == []
        assert listed(people[name])["mine"]


def test_disabled_friend(people):
    pick(people["ann"])
    people["admin"].put(f"/api/users/{people.ids['ann']}", json={"disabled": True})
    assert listed(people["bob"], MONTH)["friends"] == []


def test_friends_are_notified_once_per_month(people, clock):
    pick(people["ann"])
    pick(people["ann"], title="Other")
    people["ann"].delete(f"/api/songs/{MONTH}")
    pick(people["ann"])
    [note] = picks_in_inbox(people["bob"])
    assert (note["actor"]["id"], note["month"], note["event"], note["read"]) == (
        people.ids["ann"],
        MONTH,
        None,
        False,
    )
    assert picks_in_inbox(people["ann"]) == []
    clock[0] = datetime(2027, 1, 1, tzinfo=UTC)  # both months are current somewhere
    pick(people["ann"], "2027-01")
    assert len(picks_in_inbox(people["bob"])) == 2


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
    assert listed(people["ann"])["mine"] is None


def test_texts_are_cleaned_and_months_checked(people):
    mine = pick(people["ann"], artist=" A\x00\n B ", comment="x" * 400)
    assert (mine["artist"], len(mine["comment"])) == ("A B", 300)
    for month in ("2026-13", "2026-1", "x", "２０２６-12"):
        assert people["ann"].get("/api/songs", query_string={"month": month}).status_code == 400
        assert people["ann"].delete(f"/api/songs/{month}").status_code == 400
        pick(people["ann"], month, status=400)


def test_deleted_account(people):
    pick(people["ann"])
    pick(people["bob"])
    ann = people.ids["ann"]
    assert people["admin"].delete(f"/api/users/{ann}").status_code == 200
    assert listed(people["bob"], MONTH)["friends"] == [] and picks_in_inbox(people["bob"]) == []
    with db.session() as s:
        assert [p.user_id for p in s.exec(select(SongPick))] == [people.ids["bob"]]
        assert not s.exec(select(Notification).where(Notification.type == "song_pick")).all()


def test_local_mode(client):
    status = client.get("/api/auth/status").get_json()
    assert status["features"]["songs"] is False
    for method, url in (
        ("GET", "/api/songs"),
        ("POST", "/api/songs/search"),
        ("PUT", f"/api/songs/{MONTH}"),
        ("DELETE", f"/api/songs/{MONTH}"),
    ):
        response = client.open(url, method=method, json={})
        assert response.status_code == 404 and "Anmeldung" in response.get_json()["error"]


def test_feature_flag(accounts):
    assert accounts.admin.get("/api/auth/status").get_json()["features"]["songs"] is True
