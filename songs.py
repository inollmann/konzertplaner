"""Song of the month (spec: `plans/song-des-monats.md`): one song per account and
month that only the friends see, with the matching YouTube video. It is chosen for
the next month and secret until that month begins.

The upper part is pure and holds all rules: which videos show another version or
another song, and which of the others is most likely the right one. The lower part
asks YouTube and MusicBrainz (original length) and stores the picks. Only the id
of a video is stored, never the title or channel YouTube returns.
"""

import json
import logging
import os
import re
import threading
import unicodedata
import urllib.parse
from collections import Counter
from collections.abc import Iterable
from datetime import datetime, timedelta
from http.client import HTTPException
from typing import NamedTuple
from zoneinfo import ZoneInfo

from sqlalchemy import delete
from sqlmodel import Session, select

import db
import events
import services
from models import Notification, SongHeard, SongPick
from services import dicts, text
from validation import ApiError, clean_text

# ── Titles (pure) ─────────────────────────────────────────────────────────────

# Hints at another version than the original recording, by kind.
_HINTS = {
    kind: re.compile(rf"\b(?:{words})\b")
    for kind, words in {
        "live": r"live|sessions?|one take|rehearsal",
        "cover": r"cover(?:s|ed|ing)?|tribute|parody|parodie",
        "remix": r"remix(?:ed)?|rmx|bootleg|mashup|medley|\w*mega ?mix|dj mix",
        "acoustic": r"acoustic|akusti\w+|unplugged",
        "instrumental": r"instrumentals?|karaoke|backing track|isolated",
        "demo": r"demo",
        "edit": r"edit",
        "speed": r"sped up|speed up|slowed|reverb|nightcore|8d|bass boosted",
        "version": r"\w{2,}s version|re ?recorded",
        "reaction": r"react(?:s|ing|ions?)?|review|first listen|first time hearing",
        "lesson": r"tutorial|lesson|how to play|chords|tabs?|play ?through"
        r"|(?:drum|guitar|bass|vocal) cam",
        "part": r"full album|best part|teaser|trailer|snippet|making of|behind the scenes",
    }.items()
}
_FILLER = (
    r"(?:official|offiziell\w*|original|music|musik\w*|video\w*|clip|audio|lyrics?|visuali[sz]er"
    r"|full|hd|hq|uhd|4k|remaster(?:ed)?|explicit|uncensored|album|single|version|(?:19|20)\d\d)"
)
_OFFICIAL = re.compile(r"\b(?:official|offiziell\w*)\b")
_NO_VIDEO = re.compile(r"\b(?:lyrics?|visuali[sz]er|audio)\b")
_CHANNEL = r"(?:official|the)*{}(?:official|offiziell|the|band|music|musik|channel|tv|vevo)*"
_APOSTROPHES = re.compile(r"['’‘`´ʼ]|(?<=\b\w)\.")  # also the dots of "R.E.M."
_SEPARATORS = re.compile(
    r"""[|:()\[\]{}"“”„«»「」『』【】•·,;!?]|\s[-‐-―/]+|[-‐-―/]+\s|\b(?:feat|ft|featuring)\b"""
)
_FEATURING = re.compile(
    r"\s*[(\[]\s*(?:feat|ft|featuring)\b[^)\]]*[)\]]|\s+(?:feat|ft|featuring)\b.*", re.IGNORECASE
)
_ADDITION = re.compile(r"\s*[(\[]([^()\[\]]*)[)\]]|\s+[-–—]\s+(.*)")

Words = tuple[str, ...]


def _marked(value: str) -> str:
    """The words without case, accents and "and", with " | " between the parts of
    a title: "Gore. – Wrath (Live)" → "| gore | wrath | live |"."""
    folded = unicodedata.normalize("NFKD", value.casefold())
    folded = "".join(c for c in folded if not unicodedata.combining(c))
    folded = _SEPARATORS.sub(" | ", _APOSTROPHES.sub("", folded))
    words = [w for w in re.findall(r"\w+|\|", folded) if w not in ("and", "und")]
    return re.sub(r"\|(?: \|)+", "|", f"| {' '.join(words)} |")


def _words(value: str) -> Words:
    return tuple(w for w in _marked(value).split() if w != "|")


def _name(artist: str) -> Words:
    words = _words(artist)
    return words[1:] if words[:1] == ("the",) and len(words) > 1 else words


def _replace(words: Words, new: str, marked: str) -> tuple[str, bool]:
    """Replace the first occurrence of `words`; the second value tells if there is one."""
    if not words:
        return marked, False
    pattern = r"(?<= )" + r" (?:\| )?".join(map(re.escape, words)) + r"(?= )"
    result, count = re.subn(pattern, new, marked, count=1)
    return result, bool(count)


def _hints(marked: str) -> set[str]:
    return {kind for kind, pattern in _HINTS.items() if pattern.search(marked)}


class Song(NamedTuple):
    names: frozenset[Words]  # of the artist; several for "A & B"
    title: Words
    wanted: frozenset[str]  # versions asked for, as in "Title (live)"


def parse_song(artist: str, title: str) -> Song:
    """Versions count only in brackets or after a dash: "Live Forever" is a title."""
    wanted: set[str] = set()

    def addition(match: re.Match) -> str:
        part = _marked(match[1] if match[1] is not None else match[2])
        wanted.update(_hints(part))
        return "" if _hints(part) or re.fullmatch(rf"(?:\| |{_FILLER} )*\|", part) else match[0]

    words = _words(_ADDITION.sub(addition, _FEATURING.sub("", title)))
    if not words:
        words, wanted = _words(title), set()
    return Song(frozenset({_name(_FEATURING.sub("", artist))}), words, frozenset(wanted))


class _Match(NamedTuple):
    title: bool
    artist: bool
    exact: bool  # the title is not just a part of another one ("Love", "Love Story")
    rest: str  # without artist and title


def _match(song: Song, value: str, artist_expected: bool = True) -> _Match:
    marked, has_title, has_artist = _marked(value), False, False
    # The longer one first: the band "Live" is no part of "Live Forever".
    names = [(name, "|") for name in song.names] if artist_expected else []
    for words, new in sorted([(song.title, "TITLE"), *names], key=lambda w: -len(" ".join(w[0]))):
        marked, found = _replace(words, new, marked)
        if new == "TITLE":
            has_title = found
        else:
            has_artist |= found
    exact = re.search(rf"\| (?:{_FILLER} )*TITLE (?:{_FILLER} )*\|", marked)
    return _Match(has_title, has_artist, bool(exact), marked.replace("TITLE", "|"))


def _right_version(song: Song, marked: str) -> bool:
    hints = _hints(marked)
    allowed = song.wanted | {"live"} if song.wanted else set()  # unplugged is live as well
    return song.wanted <= hints <= allowed


# ── Videos (pure) ─────────────────────────────────────────────────────────────


class Candidate(NamedTuple):
    video_id: str
    title: str
    channel: str
    duration: int  # seconds
    official: bool
    score: int
    views: int

    def to_dict(self) -> dict:
        data = self._asdict()
        del data["score"], data["views"]
        return data


def _seconds(duration: str) -> int:
    match = re.fullmatch(r"P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", duration)
    days, hours, minutes, seconds = (int(n or 0) for n in match.groups()) if match else (0,) * 4
    return ((days * 24 + hours) * 60 + minutes) * 60 + seconds


def _views(video: dict) -> int:
    count = text(video, "statistics", "viewCount")
    return int(count) if count.isdecimal() else 0


def playable(video: dict) -> bool:
    """Whether friends in Germany can watch the video inside the app."""
    status, details = video.get("status") or {}, video.get("contentDetails") or {}
    region = details.get("regionRestriction") or {}
    return (
        bool(status.get("embeddable"))
        and status.get("privacyStatus") in ("public", "unlisted")
        and text(details, "contentRating", "ytRating") != "ytAgeRestricted"  # never embedded
        and "DE" not in region.get("blocked", [])
        and "DE" in region.get("allowed", ["DE"])
    )


def _is_topic(song: Song, video: dict) -> bool:
    """The recording as the label delivered it to YouTube."""
    channel = text(video, "snippet", "channelTitle")
    return (
        channel.endswith(" - Topic")
        and _name(channel.removesuffix(" - Topic")) in song.names
        and "Provided to YouTube by" in text(video, "snippet", "description")
    )


def _is_own_channel(song: Song, channel: str) -> bool:
    compact = "".join(_words(channel))
    return any(re.fullmatch(_CHANNEL.format(re.escape("".join(n))), compact) for n in song.names)


def _topic_length(song: Song, videos: Iterable[dict]) -> int | None:
    fitting = []
    for video in videos:
        match = _match(song, text(video, "snippet", "title"), artist_expected=False)
        if _is_topic(song, video) and match.exact and _right_version(song, match.rest):
            fitting.append(video)
    best = max(fitting, key=_views, default=None)
    return _seconds(text(best, "contentDetails", "duration")) if best else None


def _credit(recording: dict) -> tuple[Words, set[Words]]:
    """The artists of a recording: as one name and each of them."""
    artists = dicts(recording.get("artist-credit"))
    joined = "".join(text(a, "name") + str(a.get("joinphrase") or "") for a in artists)
    return _name(joined), {_name(text(a, "name")) for a in artists}


def _recorded_length(song: Song, recordings: Iterable[dict]) -> float | None:
    """The most frequent length (±3 s) of the recordings of this version."""
    lengths = []
    for recording in recordings:
        joined, single = _credit(recording)
        match = _match(song, text(recording, "title"), artist_expected=False)
        version = f"{match.rest} {_marked(text(recording, 'disambiguation'))}"
        length = recording.get("length")
        if (
            isinstance(length, int)
            and song.names & {joined, *single}
            and match.exact
            and _right_version(song, version)
        ):
            lengths.append(length / 1000)
    near = Counter({a: sum(abs(a - b) <= 3 for b in lengths) for a in lengths})
    return near.most_common(1)[0][0] if near else None


def _length_points(duration: int, reference: float | None) -> int:
    if not reference:
        return 0
    difference = abs(duration - reference)
    if difference <= 3:
        return 20
    if difference <= 15:
        return 10
    return -30 if difference > reference * 0.25 else 0


def rank_videos(song: Song, videos: list[dict], recordings: Iterable[dict] = ()) -> list[Candidate]:
    """The videos that may show the song, best first. `recordings` come from
    MusicBrainz."""
    recordings = list(recordings)
    for joined, single in map(_credit, recordings):
        if joined in song.names:  # "Queen & David Bowie": the channel is one of them
            song = song._replace(names=song.names | single)
    reference = None
    if "live" not in song.wanted:  # every show has another length
        reference = _topic_length(song, videos)
    if not reference and not song.wanted:  # MusicBrainz rarely tells versions apart
        reference = _recorded_length(song, recordings)

    fitting = []
    for video in videos:
        title, channel = text(video, "snippet", "title"), text(video, "snippet", "channelTitle")
        topic, own = _is_topic(song, video), _is_own_channel(song, channel)
        match = _match(song, title, artist_expected=not topic)
        named = topic or own or match.artist or _match(song, channel).artist
        if playable(video) and match.title and named and _right_version(song, match.rest):
            fitting.append((video, title, channel, topic, own, match))
    most_views = max((_views(video) for video, *_ in fitting), default=0)

    result = []
    for video, title, channel, topic, own, match in fitting:
        official = bool(_OFFICIAL.search(match.rest))
        score = 0
        if topic or own:
            score = 50 + 10 * (own and official and not _NO_VIDEO.search(match.rest))
        elif official and _views(video) == most_views > 0:  # most likely the label
            score = 40
        duration = _seconds(text(video, "contentDetails", "duration"))
        result.append(
            Candidate(
                video_id=text(video, "id"),
                title=title,
                channel=channel,
                duration=duration,
                official=score > 0,
                score=score + _length_points(duration, reference) - 40 * (not match.exact),
                views=_views(video),
            )
        )
    return sorted(result, key=lambda c: (-c.score, -c.views))


def spoken(value: str) -> str:
    """The words of a title, to look for `spoken(title)` in many of them quickly."""
    return f" {' '.join(_words(value))} "


def spoken_title(title: str) -> str:
    """Like `spoken()`, without additions such as "(live)"."""
    return f" {' '.join(parse_song('', title).title)} "


def pick_video(artist: str, title: str, videos: Iterable[dict], cover: bool = False) -> str | None:
    """The id of the video to play without asking anybody, None if none is safe
    enough. A `cover` by the artist may also be called one."""
    song = parse_song(artist, title)
    if not song.title:
        return None
    for variant in [song, song._replace(wanted=frozenset({"cover"}))][: 1 + cover]:
        exact = [
            video
            for video in videos
            if _match(
                variant,
                text(video, "snippet", "title"),
                artist_expected=not _is_topic(variant, video),
            ).exact
        ]
        ranking = rank_videos(variant, exact)
        if ranking and ranking[0].score >= 0:  # less: the length does not fit
            return ranking[0].video_id
    return None


def artist_channels(artist: str, videos: Iterable[dict]) -> list[str]:
    """The ids of the artist's own channels among those of the videos."""
    song = parse_song(artist, "")
    if not any(song.names):  # a name like "!!!" fits every channel
        return []
    return list(
        dict.fromkeys(
            channel
            for video in videos
            if (channel := text(video, "snippet", "channelId"))
            and (
                _is_topic(song, video)
                or _is_own_channel(song, text(video, "snippet", "channelTitle"))
            )
        )
    )


def has_topic(song: Song, videos: Iterable[dict]) -> bool:
    return _topic_length(song, videos) is not None


# ── Links and months (pure) ───────────────────────────────────────────────────

_VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_VIDEO_PATH = re.compile(r"/(?:shorts|embed|live)/([^/]+)/?")
_YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}
_MONTH = re.compile(r"20[0-9]{2}-(?:0[1-9]|1[0-2])")
_BERLIN = ZoneInfo("Europe/Berlin")
_REMINDER = timedelta(days=5)  # before the end of the month


def video_id_from_link(link: str) -> str | None:
    """The id in a link to a YouTube video, None for any other link."""
    link = link.strip()
    try:
        parts = urllib.parse.urlsplit(link if "://" in link else f"https://{link}")
        host = parts.hostname
    except ValueError:
        return None
    found = None
    if parts.scheme not in ("http", "https"):
        return None
    if host == "youtu.be":
        found = parts.path.strip("/")
    elif host in _YOUTUBE_HOSTS:
        if parts.path.rstrip("/") == "/watch":
            found = urllib.parse.parse_qs(parts.query).get("v", [""])[0]
        elif match := _VIDEO_PATH.fullmatch(parts.path):
            found = match[1]
    return found if found and _VIDEO_ID.fullmatch(found) else None


def month_of(now: datetime) -> str:
    """The month changes for everybody at the same time."""
    return f"{now.astimezone(_BERLIN):%Y-%m}"


def next_month(month: str) -> str:
    year, number = map(int, month.split("-"))
    return f"{year + number // 12}-{number % 12 + 1:02}"


def month_ends_soon(now: datetime) -> bool:
    return month_of(now + _REMINDER) != month_of(now)


# ── YouTube ───────────────────────────────────────────────────────────────────

_YOUTUBE = "https://www.googleapis.com/youtube/v3/"
_SEARCHES_PER_DAY = 20  # per account; YouTube allows 100 for the whole installation
_CACHED = timedelta(days=1)

_log = logging.getLogger(__name__)
_searches: Counter = Counter()  # (day, account) → searches; a single process is assumed
_searches_lock = threading.Lock()


class YouTubeError(Exception):
    """No answer. `status` is "quota" or "error"."""

    def __init__(self, status: str) -> None:
        super().__init__(status)
        self.status = status


def search_enabled() -> bool:
    return bool(_api_key())


def _api_key() -> str:
    return os.environ.get("YOUTUBE_API_KEY", "").strip()


def _error_reason(e: Exception) -> str:
    try:
        error = json.loads(e.read(100_000))["error"]  # type: ignore[attr-defined]
        return text(dicts(error.get("errors"))[0], "reason")
    except (AttributeError, LookupError, TypeError, OSError, ValueError, HTTPException):
        return ""


def ask_youtube_page(path: str, **params) -> tuple[list[dict], str]:
    """The items of one page and the token of the next one, "" at the end."""
    url = f"{_YOUTUBE}{path}?{urllib.parse.urlencode(params)}"
    try:
        data = json.loads(services.fetch(url, {"X-goog-api-key": _api_key()}))
    except (OSError, ValueError, HTTPException) as e:
        # Only code and reason are logged, and `from None`: an exception may
        # contain the key.
        code, reason = getattr(e, "code", None), _error_reason(e)
        _log.warning("YouTube %s failed: HTTP %s %s", path, code, reason)
        quota = code == 429 or (code == 403 and reason in ("quotaExceeded", "dailyLimitExceeded"))
        raise YouTubeError("quota" if quota else "error") from None
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise YouTubeError("error")
    return dicts(data["items"]), text(data, "nextPageToken")


def _ask_youtube(path: str, **params) -> list[dict]:
    return ask_youtube_page(path, **params)[0]


def find_videos(artist: str, title: str, limit: int = 15) -> list[dict]:
    """Costs one of the 100 searches per day, however many videos (up to 50) are
    asked for."""
    found = _ask_youtube(
        "search",
        part="id",
        q=f"{artist} {title}",
        type="video",
        videoEmbeddable="true",
        regionCode="DE",
        maxResults=limit,
    )
    ids = [video_id for item in found if (video_id := text(item, "id", "videoId"))]
    return video_details(ids)


def video_details(ids: list[str]) -> list[dict]:
    """At most 50 at a time, as YouTube allows."""
    if not ids:
        return []
    return _ask_youtube("videos", part="snippet,contentDetails,status,statistics", id=",".join(ids))


def _reserve_search(user_id: str) -> bool:
    today = db.utcnow().date()
    with _searches_lock:
        for key in [key for key in _searches if key[0] != today]:
            del _searches[key]
        if _searches[today, user_id] >= _SEARCHES_PER_DAY:
            return False
        _searches[today, user_id] += 1
        return True


def _best_videos(artist: str, title: str) -> dict:
    song = parse_song(artist, title)
    videos = find_videos(artist, title)
    recordings = None
    if videos and song.title and not has_topic(song, videos):
        name = _FEATURING.sub("", artist)
        recordings = services.ask_musicbrainz(
            f"recording:{services.quoted(' '.join(song.title))} AND artist:{services.quoted(name)}"
        )
    ranking = rank_videos(song, videos, recordings or ())
    confident = bool(ranking) and ranking[0].score >= 50
    return {
        "confident": confident,
        "candidates": [c.to_dict() for c in ranking[: 4 if confident else 5]],
    }


def _artist_and_title(data: dict) -> tuple[str, str]:
    artist, title = (" ".join(clean_text(data.get(k), 200).split()) for k in ("artist", "title"))
    if not artist or not title:
        raise ApiError(400, "Bitte Interpret und Titel angeben.")
    return artist, title


def search_song(user_id: str, data: dict) -> dict:
    """Suggest videos. Without a key or quota there is still the link to YouTube."""
    artist, title = _artist_and_title(data)
    result = {"confident": False, "candidates": [], "search_url": _search_url(artist, title)}
    if not _api_key():
        return result | {"status": "no_key"}
    cache_key = f"song/{artist.casefold()}/{title.casefold()}"
    found, age = services.read_cache(cache_key)
    if found is None or age >= _CACHED:
        if not _reserve_search(user_id):
            return result | {"status": "quota"}
        try:
            found = _best_videos(artist, title)
        except YouTubeError as e:
            return result | {"status": e.status}
        services.write_cache(cache_key, found)
    return result | found | {"status": "ok" if found["candidates"] else "none"}


_THUMB = "https://i.ytimg.com/vi/{}/hqdefault.jpg"
_MAX_THUMB = 1024 * 1024
_THUMB_TIMEOUT = 5


def song_thumb(video_id: str) -> bytes | None:
    """The preview image of a video as JPEG, None if there is none. It is fetched
    here so that the browser tells Google nothing before a video is played."""
    if not _VIDEO_ID.fullmatch(video_id):
        return None
    try:
        data = services.fetch(
            _THUMB.format(video_id),
            {"Accept": "image/jpeg"},
            limit=_MAX_THUMB,
            timeout=_THUMB_TIMEOUT,
        )
    except (OSError, ValueError, HTTPException):
        return None
    return data if data.startswith(b"\xff\xd8\xff") else None


def _search_url(artist: str, title: str) -> str:
    query = urllib.parse.urlencode({"search_query": f"{artist} {title}"})
    return f"https://www.youtube.com/results?{query}"


def _require_playable(video_id: str) -> None:
    """If YouTube does not answer, the video is accepted: the person has seen it."""
    if not _api_key():
        return
    try:
        videos = _ask_youtube("videos", part="contentDetails,status", id=video_id)
    except YouTubeError:
        return
    if not any(map(playable, videos)):
        raise ApiError(400, "Dieses Video gibt es nicht oder es lässt sich hier nicht abspielen.")


# ── Picks ─────────────────────────────────────────────────────────────────────


def _require_month(month: str) -> None:
    if not _MONTH.fullmatch(month):
        raise ApiError(400, "Ungültiger Monat")


def _pick_json(pick: SongPick, people: dict[str, dict]) -> dict:
    return {
        "person": people[pick.user_id],
        "artist": pick.artist,
        "title": pick.title,
        "comment": pick.comment,
        "video_id": pick.video_id,
        "search_url": _search_url(pick.artist, pick.title),
    }


def _shown(user_ids: Iterable[str], current: str) -> tuple:
    """Conditions for the picks that are not secret anymore and not deleted."""
    return SongPick.user_id.in_(user_ids), SongPick.month <= current, SongPick.artist != ""


def _can_start(s: Session, user_id: str, current: str) -> bool:
    """Whoever never had a song may once choose one for the current month too."""
    query = select(SongPick.month).where(SongPick.user_id == user_id, SongPick.month <= current)
    return s.exec(query.limit(1)).first() is None


def list_songs(user_id: str, month: str | None) -> dict:
    """The own pick and those of the friends in one month, by default the current
    one, and the own pick for the next month, which nobody else may know of.
    `stories` are always the friends' picks of the current month."""
    current = month_of(db.utcnow())
    month = month or current
    _require_month(month)
    if month > current:
        raise ApiError(400, "Die Songs dieses Monats sind noch geheim.")
    upcoming = next_month(current)
    with db.session() as s:
        visible = _shown({user_id, *s.exec(db.friends_of(user_id))}, current)
        months = {current, *s.exec(select(SongPick.month).where(*visible))}
        people = db.load_people(s)
        heard = set(
            s.exec(
                select(SongHeard.owner_id, SongHeard.month).where(
                    SongHeard.user_id == user_id, SongHeard.month.in_({month, current})
                )
            )
        )
        mine, friends = None, {month: [], current: []}
        for pick in s.exec(select(SongPick).where(*visible, SongPick.month.in_(friends))):
            song = _pick_json(pick, people)
            if pick.user_id != user_id:
                song["heard"] = (pick.user_id, pick.month) in heard
                friends[pick.month].append(song)
            elif pick.month == month:
                mine = song
        for picks in friends.values():
            picks.sort(key=lambda p: (p["person"]["name"].casefold(), p["person"]["id"]))
        planned = s.get(SongPick, (user_id, upcoming))
        return {
            "month": month,
            "current": current,
            "next": {"month": upcoming, "song": _pick_json(planned, people) if planned else None},
            "can_start": _can_start(s, user_id, current),
            "mine": mine,
            "friends": friends[month],
            "stories": friends[current],
            "months": sorted(months, reverse=True),
        }


def _chosen_video(data: dict) -> str | None:
    video_id, link = data.get("video_id"), clean_text(data.get("link"), 2000)
    if video_id is None and link:
        video_id = video_id_from_link(link)
        if not video_id:
            raise ApiError(400, "Das ist kein Link zu einem YouTube-Video.")
    if video_id is not None and not (isinstance(video_id, str) and _VIDEO_ID.fullmatch(video_id)):
        raise ApiError(400, "Ungültiges Video")
    return video_id


def _require_choosable(s: Session, user_id: str, month: str) -> None:
    current = month_of(db.utcnow())
    if month != next_month(current) and not (month == current and _can_start(s, user_id, current)):
        raise ApiError(400, "Du kannst nur den Song für den nächsten Monat wählen.")


def save_song(user_id: str, month: str, data: dict) -> dict:
    """Choose or replace the own song for the next month, or the first one of all
    for the current month."""
    _require_month(month)
    artist, title = _artist_and_title(data)
    comment = clean_text(data.get("comment"), 300)
    video_id = _chosen_video(data)
    with db.session() as s:
        _require_choosable(s, user_id, month)
        stored = s.get(SongPick, (user_id, month))
    if video_id and not (stored and stored.video_id == video_id):
        _require_playable(video_id)

    with db.write_session() as s:
        _require_choosable(s, user_id, month)  # the month may have changed meanwhile
        pick = s.get(SongPick, (user_id, month)) or SongPick(user_id=user_id, month=month)
        pick.artist, pick.title, pick.comment, pick.video_id = artist, title, comment, video_id
        pick.updated_at = db.utcnow()
        s.add(pick)
        return _pick_json(pick, db.load_people(s))


def delete_song(user_id: str, month: str) -> None:
    """Once its month has begun, an empty row stays, so that `_can_start` stays false."""
    _require_month(month)
    with db.write_session() as s:
        pick = s.get(SongPick, (user_id, month))
        if not pick or not pick.artist:
            raise ApiError(404, "Für diesen Monat hast du keinen Song gewählt.")
        if month > month_of(db.utcnow()):
            s.delete(pick)
        else:
            pick.artist = pick.title = pick.comment = ""
            pick.video_id = None
            pick.updated_at = db.utcnow()


def mark_heard(user_id: str, owner_id: str, month: str) -> None:
    """Remember that the account listened to the song of a friend."""
    _require_month(month)
    with db.write_session() as s:
        shown = _shown(db.friends_of(user_id), month_of(db.utcnow()))
        pick = select(SongPick).where(*shown, SongPick.user_id == owner_id, SongPick.month == month)
        if not s.exec(pick).first():
            raise ApiError(404, "Song nicht gefunden")
        if not s.get(SongHeard, (user_id, owner_id, month)):
            s.add(SongHeard(user_id=user_id, owner_id=owner_id, month=month))


# ── Notifications ─────────────────────────────────────────────────────────────


def song_news(user_id: str) -> set[tuple[str, str]]:
    """Type and month of the news about songs that apply now. Missing ones are
    created here: whenever the app asks for its notifications, and once an hour for
    accounts with push messages (`push.py`). Stored ones that no longer apply
    are only hidden: deleting them would create them again."""
    now = db.utcnow()
    current = month_of(now)
    upcoming = next_month(current)
    with db.session() as s:
        friends = s.exec(db.friends_of(user_id)).all()
        if not friends:
            return set()
        shown = select(SongPick.month).where(*_shown(friends, current))
        news = {("songs_ready", month) for month in s.exec(shown)}
        if month_ends_soon(now) and not s.get(SongPick, (user_id, upcoming)):
            news.add(("song_reminder", upcoming))
        due = {(kind, month) for kind, month in news if month >= current}
        due -= _stored_news(s, user_id)
    if due:
        with db.write_session() as s:
            for kind, month in due - _stored_news(s, user_id):
                s.execute(
                    delete(Notification).where(
                        Notification.user_id == user_id,
                        Notification.type == kind,
                        Notification.month < month,
                    )
                )
                events._notify(s, user_id, kind, None, None, month=month)
    return news


def _stored_news(s: Session, user_id: str) -> set[tuple[str, str]]:
    query = select(Notification.type, Notification.month).where(
        Notification.user_id == user_id, Notification.month.is_not(None)
    )
    return {(kind, month) for kind, month in s.exec(query)}
