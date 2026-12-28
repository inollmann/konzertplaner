"""Listening to a setlist: the YouTube video of each song (spec: `plans/setlists.md`).

YouTube allows only 100 searches per day for the whole installation, but 10,000
cheap requests. So a search is only the last resort: the first one reveals the
channels of the band, whose uploads usually hold most of the other songs. Every
answer is compared with all songs that are still missing, and the ids found are
kept for 30 days for all accounts.
"""

import threading
from collections import Counter
from datetime import date, timedelta
from typing import NamedTuple

import db
import services
import setlists
import songs
from services import dicts, text
from validation import ApiError, clean_text

_MAX_SONGS = 100
# The rest of the 100 searches is left to the song of the month.
_SEARCHES_PER_DAY = 60
_SEARCHES_PER_ACCOUNT = 30
_MAX_FRUITLESS = 5  # searches in a row, then YouTube hardly has the rest
_MAX_CHANNELS = 3
_MAX_PAGES = 6  # of 50 uploads per channel
_MAX_UPLOADS = 200  # with a fitting title, whose details are requested
_PAGE_SIZE = 50
_RETRY = timedelta(days=7)  # for songs without a video

_searches: Counter = Counter()  # (day, account) → searches; a single process is assumed
_searches_lock = threading.Lock()


class _Wanted(NamedTuple):
    name: str
    cover: bool


def enabled() -> bool:
    return setlists.enabled() and songs.search_enabled()


def _reserve_search(user_id: str) -> bool:
    today = db.utcnow().date()
    with _searches_lock:
        for key in [key for key in _searches if key[0] != today]:
            del _searches[key]
        if (
            _searches[today, user_id] >= _SEARCHES_PER_ACCOUNT
            or _searches.total() >= _SEARCHES_PER_DAY
        ):
            return False
        _searches[today, user_id] += 1
        return True


def _uploads(playlists: list[str], wanted: list[_Wanted]) -> list[dict]:
    """The uploads of the band that may be one of the songs, with details."""
    titles = [songs.spoken_title(song.name) for song in wanted]
    ids: list[str] = []
    for playlist in playlists:
        token = ""
        for _ in range(_MAX_PAGES):
            page = {"pageToken": token} if token else {}
            try:
                items, token = songs.ask_youtube_page(
                    "playlistItems",
                    part="snippet",
                    playlistId=playlist,
                    maxResults=_PAGE_SIZE,
                    **page,
                )
            except songs.YouTubeError as e:
                if e.status == "quota":
                    raise
                break  # some channels do not show their uploads
            for item in items:
                title = songs.spoken(text(item, "snippet", "title"))
                video_id = text(item, "snippet", "resourceId", "videoId")
                if video_id and any(wanted_title in title for wanted_title in titles):
                    ids.append(video_id)
            if not token:
                break
    ids = list(dict.fromkeys(ids))[:_MAX_UPLOADS]
    videos = []
    for start in range(0, len(ids), _PAGE_SIZE):
        videos += songs.video_details(ids[start : start + _PAGE_SIZE])
    return videos


def _upload_playlists(channels: list[str]) -> list[str]:
    if not channels:
        return []
    found, _ = songs.ask_youtube_page("channels", part="contentDetails", id=",".join(channels))
    playlists = [text(c, "contentDetails", "relatedPlaylists", "uploads") for c in found]
    return [playlist for playlist in playlists if playlist]


class _Band:
    """What is known about the videos of a band, as it is cached."""

    def __init__(self, artist: str) -> None:
        self.artist = artist
        self._key = services.VIDEOS + setlists.text_key(artist)
        self._today = db.utcnow().date()
        value = services.read_cache(self._key)[0] or {}
        self.playlists: list[str] = value.get("playlists", [])
        self._songs: dict[str, list] = {
            key: [video_id, day]
            for key, (video_id, day) in value.get("songs", {}).items()
            if self._today - date.fromisoformat(day)
            < (services.KEEP_VIDEOS if video_id else _RETRY)
        }

    def __contains__(self, key: str) -> bool:
        return key in self._songs

    def video(self, key: str) -> str | None:
        return self._songs.get(key, [None])[0]

    def note(self, key: str, video_id: str | None) -> None:
        self._songs[key] = [video_id, self._today.isoformat()]

    def save(self) -> None:
        services.write_cache(self._key, {"playlists": self.playlists, "songs": self._songs})

    def match(self, wanted: dict[str, _Wanted], videos: list[dict]) -> None:
        """Note the best of `videos` for every song that has none yet."""
        spoken = [(songs.spoken(text(video, "snippet", "title")), video) for video in videos]
        for key, song in wanted.items():
            if self.video(key):
                continue
            title = songs.spoken_title(song.name)
            fitting = [video for words, video in spoken if title in words]
            if video_id := songs.pick_video(self.artist, song.name, fitting, song.cover):
                self.note(key, video_id)


def _search(band: _Band, wanted: dict[str, _Wanted], user_id: str) -> str:
    """Look for all `wanted` songs. Returns "ok", or why some were left out."""
    if band.playlists:
        band.match(wanted, _uploads(band.playlists, list(wanted.values())))
    fruitless = 0
    for key, song in wanted.items():
        if key in band:
            continue
        if fruitless >= _MAX_FRUITLESS:
            band.note(key, None)
            continue
        if not _reserve_search(user_id):
            return "quota"
        videos = songs.find_videos(band.artist, song.name, _PAGE_SIZE)
        band.match(wanted, videos)
        if not band.playlists:
            channels = songs.artist_channels(band.artist, videos)[:_MAX_CHANNELS]
            band.playlists = _upload_playlists(channels)
            band.match(wanted, _uploads(band.playlists, list(wanted.values())))
        if key in band:
            fruitless = 0
        else:
            band.note(key, None)
            fruitless += 1
    return "ok"


def find_setlist_videos(user_id: str, data: dict) -> dict:
    """The video ids in the order of the songs, None for those without a video.
    `status` other than "ok" ("quota", "error"): some songs were not looked for."""
    if not enabled():
        raise ApiError(404, "Die Videosuche ist nicht eingerichtet.")
    artist = " ".join(clean_text(data.get("artist"), 200).split())
    asked = [
        _Wanted(name, bool(song.get("cover")))
        for song in dicts(data.get("songs"))[:_MAX_SONGS]
        if (name := " ".join(clean_text(song.get("name"), 200).split()))
    ]
    if not artist or not asked or len(asked) != len(data["songs"]):
        raise ApiError(400, "Ungültige Anfrage")
    band = _Band(artist)
    keys = [setlists.text_key(song.name) for song in asked]
    wanted = {key: song for key, song in zip(keys, asked, strict=True) if key not in band}
    status = "ok"
    if wanted:
        try:
            status = _search(band, wanted, user_id)
        except songs.YouTubeError as e:
            status = e.status
        band.save()
    return {"status": status, "videos": [band.video(key) for key in keys]}
