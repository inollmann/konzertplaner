"""Played and expected setlists from setlist.fm (spec: `plans/setlists.md`).

The upper part is pure and holds all rules: which slot a band has, which former
shows count as reference and which songs follow from them. The lower part talks
to setlist.fm (shows) and MusicBrainz (song lengths). Answers are only cached
for a short time, as the terms of setlist.fm require.
"""

import json
import os
import re
import statistics
import urllib.parse
from collections import Counter
from collections.abc import Callable, Iterable
from datetime import date, datetime, timedelta
from functools import lru_cache
from http.client import HTTPException
from typing import Any, NamedTuple

from sqlalchemy import update

import catalogue
import db
import services
from concert import Concert, Event, Festival, Tour
from models import ArtistRow
from services import dicts, text
from validation import ApiError, clean_text

SLOT_MINUTES = {"headliner": None, "main_support": 45, "opener": 30, "festival": 45}
FESTIVAL_MINUTES = (30, 45, 60, 90)

_PAUSE = 0.5  # minutes between two songs
_DEFAULT_SONG = 240  # seconds, if no length of the band is known
_MIN_SONGS = 3
_MIN_SHOWS = 3
_MAX_SHOWS = 20
_TOLERANCE = 0.25
_HEADLINE_MINUTES = 50  # shorter shows are most likely support or festival slots
_HALF_LIFE = 182  # days
_TOUR_SPAN = timedelta(days=183)
_TOUR_GAP = timedelta(days=10)
_RECENT = timedelta(days=730)


# ── Shows and names (pure) ────────────────────────────────────────────────────


_PUNCTUATION = str.maketrans(dict.fromkeys("’‘`´ʼ", "'") | dict.fromkeys("‐‑–—", "-"))


@lru_cache(4096)
def text_key(text: str) -> str:
    """Like `name_key()`, also ignoring the kind of apostrophes and dashes."""
    return catalogue.name_key(text).translate(_PUNCTUATION)


class Song(NamedTuple):
    name: str
    cover: str | None = None  # original artist
    encore: bool = False

    @property
    def key(self) -> str:
        return text_key(self.name)


class Show(NamedTuple):
    """One setlist. Announced shows and those nobody filled in have no songs."""

    day: date
    tour: str = ""
    venue: str = ""  # setlist.fm id
    city: str = ""
    url: str = ""
    songs: tuple[Song, ...] = ()


class Slot(NamedTuple):
    name: str
    slot: str
    minutes: int | None


def slots(ev: Event, concert: Concert | None = None, minutes: int | None = None) -> list[Slot]:
    """The bands in running order with their assumed playing time."""
    if isinstance(ev, Festival):
        minutes = minutes or SLOT_MINUTES["festival"]
        return [Slot(name, "festival", minutes) for name in ev.bands_to_watch]
    if not isinstance(ev, Tour) or not concert:
        return []
    present = {text_key(name): name for name in concert.support_present}
    order = [text_key(name) for name in ev.support]
    support = [present[key] for key in order if key in present]
    support += [name for key, name in present.items() if key not in order]
    result = [Slot(name, "headliner", None) for name in ev.artist]
    for i, name in enumerate(support):
        slot = "opener" if i else "main_support"
        result.append(Slot(name, slot, SLOT_MINUTES[slot]))
    return result


def estimate_minutes(songs: Iterable[Song], lengths: dict[str, float]) -> float:
    """`lengths` are the known song lengths of the band in seconds by song key."""
    default = statistics.median(lengths.values()) if lengths else _DEFAULT_SONG
    return sum(lengths.get(song.key, default) / 60 + _PAUSE for song in songs)


# ── Which shows count (pure) ──────────────────────────────────────────────────


def played_show(shows: list[Show], first: date, last: date, city: str) -> Show | None:
    """The setlist of the event itself. The city decides between several."""
    played = [s for s in shows if s.songs and first <= s.day <= last]
    same_city = [s for s in played if text_key(s.city) == text_key(city)]
    return max(same_city or played, key=lambda s: len(s.songs), default=None)


def _tour_key(name: str) -> str:
    """The distinctive words of a tour name, "" if there are none."""
    words = re.sub(r"\b(?:(?:19|20)\d\d|tour|live)\b|[\W_]+", " ", text_key(name)).split()
    return f" {' '.join(words)} " if words else ""


def _same_tour(a: str, b: str) -> bool:
    a, b = _tour_key(a), _tour_key(b)
    return bool(a and b) and (a in b or b in a)


def headliner_tour(shows: list[Show], day: date, tour_name: str) -> list[Show]:
    """The headliner's shows on the tour that plays on `day`, also those without
    songs: by tour name, else the block of shows around that day."""
    named = [s for s in shows if _same_tour(s.tour, tour_name) and abs(s.day - day) <= _TOUR_SPAN]
    if named or not shows:
        return named
    nearest = min(shows, key=lambda s: abs(s.day - day))
    before = sorted((s for s in shows if s.day <= day), key=lambda s: s.day, reverse=True)
    after = sorted((s for s in shows if s.day > day), key=lambda s: s.day)
    block = []
    for side in (before, after):
        previous = day
        for show in side:
            same = text_key(show.tour) == text_key(nearest.tour)
            if not same or abs(show.day - previous) > _TOUR_GAP:
                break
            block.append(show)
            previous = show.day
    return block


def support_tour(shows: list[Show], headliners: Iterable[Show]) -> list[Show]:
    """The shows of a support act on the same night as one of the headliners."""
    nights = {(s.day, s.venue) for s in headliners if s.venue}
    return [s for s in shows if (s.day, s.venue) in nights]


def complete_shows(shows: Iterable[Show]) -> list[Show]:
    """Without setlists that somebody only started to fill in."""
    shows = [s for s in shows if len(s.songs) >= _MIN_SONGS]
    half = statistics.median(len(s.songs) for s in shows) / 2 if shows else 0
    return [s for s in shows if len(s.songs) >= half]


def pick_reference(
    shows: list[Show], day: date, minutes: int | None, lengths: dict[str, float]
) -> tuple[list[Show], bool]:
    """Former shows that resemble the slot. The second value tells whether they
    have about the right length."""
    known = [s for s in shows if len(s.songs) >= _MIN_SONGS]
    pool = [s for s in known if day - _RECENT <= s.day < day]
    if len(pool) < _MIN_SHOWS:
        pool = known
    pool = sorted(pool, key=lambda s: abs(s.day - day))
    if minutes:
        # Checked before the completeness: next to its own long shows, the short
        # sets of a band would look incomplete.
        fitting = [
            s
            for s in pool
            if abs(estimate_minutes(s.songs, lengths) - minutes) <= minutes * _TOLERANCE
        ]
        if len(fitting) >= _MIN_SHOWS:
            return fitting[:_MAX_SHOWS], True
    else:
        # A band may have played mostly support slots and festivals lately.
        long = [s for s in pool if estimate_minutes(s.songs, lengths) >= _HEADLINE_MINUTES]
        if len(long) >= _MIN_SHOWS:
            pool = long
    pool = complete_shows(pool)
    if not minutes and len(pool) > 1:
        # Leave out festivals and support slots.
        counts = [len(s.songs) for s in pool]
        full = statistics.quantiles(counts, method="inclusive")[2]
        pool = [s for s in pool if len(s.songs) >= full * 0.6]
    return pool[:_MAX_SHOWS], False


# ── Prediction (pure) ─────────────────────────────────────────────────────────


class _Stats:
    """How often and where a song was played in the reference shows."""

    def __init__(self, song: Song) -> None:
        self.song = song
        self.count = 0
        self.weight = self.encore = self.position = 0.0


def predict(
    shows: list[Show],
    day: date,
    minutes: int | None,
    lengths: dict[str, float],
    history: Iterable[Show] = (),
) -> list[dict]:
    """The expected songs in playing order. They fill `minutes`, or without a
    target the usual number of songs. If songs are equally frequent, those win
    that the band plays more often in `history`, then the later ones: a short set
    drops the album tracks, not the closing hits."""
    stats: dict[str, _Stats] = {}
    total = 0.0
    sizes = []
    for show in sorted(shows, key=lambda s: abs(s.day - day)):
        weight = 0.5 ** (abs((show.day - day).days) / _HALF_LIFE)
        total += weight
        songs: dict[str, Song] = {}
        for song in show.songs:
            songs.setdefault(song.key, song)
        sizes.append(len(songs))
        for i, (key, song) in enumerate(songs.items()):
            entry = stats.setdefault(key, _Stats(song))
            entry.count += 1
            entry.weight += weight
            entry.encore += weight * song.encore
            entry.position += weight * i / max(len(songs) - 1, 1)
    popularity = Counter(key for show in history for key in {song.key for song in show.songs})

    def rank(entry: _Stats) -> tuple:
        share = round(entry.weight / total, 2)
        return -share, -popularity[entry.song.key], -entry.position / entry.weight

    chosen: list[_Stats] = []
    filled = 0.0
    for entry in sorted(stats.values(), key=rank):
        if minutes:
            longer = filled + estimate_minutes([entry.song], lengths)
            if longer - minutes >= minutes - filled:  # closer to the target without it
                break
            filled = longer
        elif len(chosen) >= round(statistics.median(sizes)):
            break
        chosen.append(entry)

    def is_encore(entry: _Stats) -> bool:
        return entry.encore * 2 >= entry.weight

    chosen.sort(key=lambda e: (is_encore(e), e.position / e.weight))
    return [_song_json(e.song, is_encore(e), round(e.weight / total, 2), e.count) for e in chosen]


def _song_json(song: Song, encore: bool, share: float | None = None, count=None) -> dict:
    return {
        "name": song.name,
        "share": share,
        "count": count,
        "encore": encore,
        "cover": song.cover,
    }


def find_setlist(
    slot: Slot,
    shows: list[Show],
    tour: list[Show],
    first: date,
    last: date,
    city: str,
    lengths: dict[str, float],
) -> dict:
    """The setlist of one band: played, else from `tour`, else from former shows."""
    played = played_show(shows, first, last, city)
    if played:
        songs = [_song_json(song, song.encore) for song in played.songs]
        minutes = estimate_minutes(played.songs, lengths)
        return _result("played", [played], songs, minutes)
    source, fits, target = "tour", True, None
    reference = complete_shows(tour)
    if not reference:
        source, target = "recent", slot.minutes
        reference, fits = pick_reference(shows, first, target, lengths)
    if not reference:
        return _result("none")
    songs = predict(reference, first, target, lengths, complete_shows(shows))
    if slot.minutes:  # support acts play no encore
        songs = [song | {"encore": False} for song in songs]
    usual = statistics.median(estimate_minutes(s.songs, lengths) for s in reference)
    minutes = estimate_minutes([Song(song["name"]) for song in songs], lengths)
    shortened = target is not None and not fits and usual > target
    return _result(source, reference, songs, minutes, shortened)


def _result(
    source: str,
    reference: list[Show] | None = None,
    songs: list[dict] | None = None,
    minutes: float | None = None,
    shortened: bool = False,
) -> dict:
    return {
        "source": source,
        "based_on": len(reference or []),
        "shortened": shortened,
        "estimated_minutes": None if minutes is None else round(minutes),
        "songs": songs or [],
        "url": max(reference, key=lambda s: s.day).url if reference else "",
    }


# ── Services ──────────────────────────────────────────────────────────────────

_SETLISTFM = "https://api.setlist.fm/rest/1.0/"
_WEBSITE = "https://www.setlist.fm/"
_MBID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.ASCII)
_PAGE_SIZE = 20
_MAX_PAGES = 3
_MAX_HEADLINER_PAGES = 5  # own long shows may be further back
_MAX_NAMESAKES = 4  # compared by their number of setlists
_MAX_CHOICES = 8
_MAX_TITLES = 60
_MAX_ASKED = 500  # shows in one request for the songs heard live
_MAX_NIGHTS = 40  # of them looked up, the daily limit is shared by all accounts
_MAX_DAYS = 5  # of a festival without a schedule
_LENGTH_RETRY = timedelta(minutes=10)
_DAY = timedelta(days=1)


def enabled() -> bool:
    return bool(_api_key())


def _api_key() -> str:
    return os.environ.get("SETLISTFM_API_KEY", "").strip()


_setlistfm_pace = services.Pace(0.5)


def _ask_setlistfm(path: str, **params) -> dict:
    """The answer of setlist.fm, {} if there are no results."""
    url = f"{_SETLISTFM}{path}?{urllib.parse.urlencode(params)}"
    _setlistfm_pace.wait()
    try:
        data = json.loads(services.fetch(url, {"x-api-key": _api_key()}))
    except (OSError, ValueError, HTTPException) as e:
        # `from None`: the message of an exception may contain the key.
        code = getattr(e, "code", None)
        if code == 404:
            return {}
        if code == 429:
            raise ApiError(
                503, "Das Anfragelimit von setlist.fm ist erreicht. Bitte später erneut versuchen."
            ) from None
        if code in (401, 403):
            raise ApiError(503, "setlist.fm lehnt den API-Key ab.") from None
        raise ApiError(502, "setlist.fm ist gerade nicht erreichbar.") from None
    return data if isinstance(data, dict) else {}


def _cached(key: str, load: Callable[[], Any]) -> Any:
    """The cached or newly loaded value. An empty one (unknown band) stays valid
    for longer. If loading fails, an outdated value is better than none."""
    value, age = services.read_cache(key)
    if value is not None and age < (_DAY if value else services.KEEP):
        return value
    try:
        new = load()
    except ApiError:
        if value is None:
            raise
        return value
    services.write_cache(key, new)
    return new


# ── Shows of a band ───────────────────────────────────────────────────────────


def _compact(setlist: dict) -> dict | None:
    """The parts of a setlist that are needed, in the form they are cached."""
    try:
        day = datetime.strptime(text(setlist, "eventDate"), "%d-%m-%Y").date()
    except ValueError:
        return None
    url = text(setlist, "url")
    sets = setlist.get("sets")
    return {
        "day": day.isoformat(),
        "tour": text(setlist, "tour", "name"),
        "venue": text(setlist, "venue", "id"),
        "city": text(setlist, "venue", "city", "name"),
        "url": url if url.startswith(_WEBSITE) else _WEBSITE,
        "songs": [
            [text(song, "name"), text(song, "cover", "name") or None, bool(part.get("encore"))]
            for part in dicts(sets.get("set") if isinstance(sets, dict) else None)
            for song in dicts(part.get("song"))
            if text(song, "name") and not song.get("tape")
        ],
    }


def _page(path: str, **params) -> tuple[int, list[Show]]:
    """One page of setlists and how many there are on all pages."""

    def load() -> dict:
        data = _ask_setlistfm(path, **params)
        shows = [show for s in dicts(data.get("setlist")) if (show := _compact(s))]
        return {"total": int(data.get("total") or 0), "shows": shows}

    value = _cached(f"{path}?{urllib.parse.urlencode(params)}", load)
    shows = [
        Show(
            **show
            | {
                "day": date.fromisoformat(show["day"]),
                "songs": tuple(Song(*song) for song in show["songs"]),
            }
        )
        for show in value["shows"]
    ]
    return value["total"], shows


def _load_shows(mbid: str, day: date, pages: int = _MAX_PAGES) -> list[Show]:
    """The latest shows of a band and those around `day`, as far as needed."""
    shows: list[Show] = []
    for page in range(1, pages + 1):
        total, found = _page(f"artist/{mbid}/setlists", p=page)
        shows += found
        if page * _PAGE_SIZE >= total:
            return shows
        old_enough = shows and shows[-1].day < day - _RECENT
        if old_enough and sum(len(s.songs) >= _MIN_SONGS for s in shows) >= _MIN_SHOWS:
            return shows
    if shows and day < min(s.day for s in shows):
        search = {"artistMbid": mbid}
        shows += _page("search/setlists", **search, date=day.strftime("%d-%m-%Y"))[1]
        for page in range(1, _MAX_PAGES + 1):
            total, found = _page("search/setlists", **search, year=day.year, p=page)
            shows += found
            if page * _PAGE_SIZE >= total:
                break
    return list(dict.fromkeys(shows))


def _song_lengths(mbid: str, shows: list[Show]) -> dict[str, float]:
    """Lengths in seconds of the most played songs, as far as known. Only songs
    not asked for before are requested; None marks those MusicBrainz lacks."""
    counts = Counter(song.key for show in shows for song in show.songs)
    titles = {song.key: song.name for show in shows for song in show.songs}
    wanted = sorted(counts, key=lambda key: (-counts[key], key))[:_MAX_TITLES]
    cache_key = f"lengths/{mbid}"
    value, age = services.read_cache(cache_key)
    known = value["seconds"] if value else {}
    missing = [key for key in wanted if key not in known]
    if missing and not (value and value["failed"] and age < _LENGTH_RETRY):
        found = _ask_lengths(mbid, [titles[key] for key in missing])
        if found is not None:
            known = known | {key: found.get(key) for key in missing}
        services.write_cache(cache_key, {"seconds": known, "failed": found is None})
    return {key: seconds for key, seconds in known.items() if seconds}


def _ask_lengths(mbid: str, titles: list[str]) -> dict[str, float] | None:
    """The median length of all recordings per title, None if there is no answer."""
    names = " OR ".join(map(services.quoted, titles))
    recordings = services.ask_musicbrainz(f"arid:{mbid} AND recording:({names})")
    if recordings is None:
        return None
    lengths: dict[str, list[float]] = {}
    for recording in recordings:
        length = recording.get("length")
        if isinstance(length, int) and length > 0:
            lengths.setdefault(text_key(text(recording, "title")), []).append(length / 1000)
    return {key: statistics.median(values) for key, values in lengths.items()}


# ── Bands ─────────────────────────────────────────────────────────────────────


class _Band(NamedTuple):
    artist_id: str | None  # catalogue entry
    mbid: str | None


def _catalogue_bands(names: Iterable[str]) -> dict[str, _Band]:
    with db.session() as s:
        known = catalogue.load_names(s)
        bands = {}
        for name in names:
            entry = known.find_artist(name)
            row = s.get(ArtistRow, entry.id) if entry else None
            bands[name] = _Band(str(row.id), row.setlistfm_mbid) if row else _Band(None, None)
        return bands


def _candidates(name: str) -> list[dict]:
    """All bands on setlist.fm with exactly this name."""

    def load() -> list[dict]:
        data = _ask_setlistfm("search/artists", artistName=name, sort="relevance", p=1)
        bands = [
            {key: text(artist, key) for key in ("mbid", "name", "disambiguation")}
            for artist in dicts(data.get("artist"))
            if text_key(text(artist, "name")) == text_key(name)
            and _MBID.fullmatch(text(artist, "mbid"))
        ]
        return bands[:_MAX_CHOICES]

    return _cached(f"artists/{text_key(name)}", load)


def _clear_winner(candidates: list[dict]) -> str | None:
    """The only band, or the one that plays far more often than its namesakes."""
    if len(candidates) < 2:
        return candidates[0]["mbid"] if candidates else None
    ranking = sorted(
        (
            (_page(f"artist/{c['mbid']}/setlists", p=1)[0], c["mbid"])
            for c in candidates[:_MAX_NAMESAKES]
        ),
        reverse=True,
    )
    (most, mbid), (second, _) = ranking[:2]
    return mbid if most >= 20 and most >= 5 * second else None


def _identify(name: str, band: _Band) -> tuple[str | None, list[dict]]:
    """The MBID of a band, if it is clear, and all bands of that name. A stored
    MBID that does not belong to the name (renamed entry) is determined again."""
    try:
        candidates = _candidates(name)
    except ApiError:
        if band.mbid:
            return band.mbid, []
        raise
    if band.mbid and (not candidates or band.mbid in {c["mbid"] for c in candidates}):
        return band.mbid, candidates
    mbid = _clear_winner(candidates)
    if mbid and band.artist_id:
        with db.write_session() as s:
            # Only if nobody chose a band in the meantime.
            s.execute(
                update(ArtistRow)
                .where(
                    ArtistRow.id == db.str_to_uuid(band.artist_id),
                    ArtistRow.setlistfm_mbid.is_not_distinct_from(band.mbid),
                )
                .values(setlistfm_mbid=mbid)
            )
    return mbid, candidates


def _require_key() -> None:
    if not enabled():
        raise ApiError(404, "Setlists sind nicht eingerichtet.")


def choose_band(aid: str, mbid: str) -> None:
    """Store which of several bands of the same name an artist is."""
    _require_key()
    if not _MBID.fullmatch(mbid):
        raise ApiError(400, "Ungültige Anfrage")
    uid = db.str_to_uuid(aid)
    with db.session() as s:
        row = s.get(ArtistRow, uid) if uid else None
    if not row:
        raise ApiError(404, "Künstler nicht gefunden")
    if mbid not in {c["mbid"] for c in _candidates(row.name)}:
        raise ApiError(400, "Diese Band passt nicht zum Künstler.")
    with db.write_session() as s:
        s.execute(update(ArtistRow).where(ArtistRow.id == uid).values(setlistfm_mbid=mbid))


# ── Setlists of an event ──────────────────────────────────────────────────────


def event_setlists(
    ev: Event,
    concert_id: str | None,
    minutes: int | None = None,
    *,
    headliners_only: bool = False,
) -> list[dict]:
    """The setlists of all bands at a festival or one of a tour's concerts."""
    _require_key()
    concert = None
    if isinstance(ev, Tour):
        concert = next((c for c in ev.concerts if c.id == concert_id), None)
    place = concert or ev
    if not isinstance(place, Concert | Festival) or (concert_id and not concert):
        raise ApiError(404, "Konzert nicht gefunden")
    first = date.fromisoformat(place.date) if place.date else db.utcnow().date()
    last = date.fromisoformat(place.end_date) if place.end_date else first

    running_order = slots(ev, concert, minutes)
    if headliners_only:
        running_order = [slot for slot in running_order if slot.slot == "headliner"]
    bands = _catalogue_bands(slot.name for slot in running_order)
    acts = []
    nights: list[Show] = []  # the headliners' shows on this tour
    error = None
    for slot in running_order:
        band, candidates = bands[slot.name], []
        try:
            mbid, candidates = _identify(slot.name, band)
            pages = _MAX_HEADLINER_PAGES if slot.slot == "headliner" else _MAX_PAGES
            shows = _load_shows(mbid, first, pages) if mbid else []
            if slot.slot == "headliner" and isinstance(ev, Tour):
                tour = headliner_tour(shows, first, ev.tour_name)
                nights += tour
            else:
                tour = support_tour(shows, nights)
            lengths = _song_lengths(mbid, shows) if mbid else {}
            result = find_setlist(slot, shows, tour, first, last, place.city, lengths)
            if candidates and not mbid:
                result["source"] = "ambiguous"
        except ApiError as e:
            error, result = e, _result("error")
        acts.append(
            {
                "name": slot.name,
                "artist_id": band.artist_id,
                "slot": slot.slot,
                "target_minutes": slot.minutes,
                **result,
                "url": result["url"] or _search_url(slot.name),
                "choices": candidates if len(candidates) > 1 else [],
            }
        )
    if error and all(act["source"] == "error" for act in acts):
        raise error
    return acts


# ── Songs heard live ──────────────────────────────────────────────────────────


def count_songs(shows: Iterable[Show]) -> list[dict]:
    """At how many of the shows each song was played, the most frequent first,
    then in the order of `shows`. Playing it twice in one night counts once."""
    counts = Counter(key for show in shows for key in {song.key for song in show.songs})
    songs: dict[str, Song] = {}
    for show in shows:
        for song in show.songs:
            songs.setdefault(song.key, song)
    ranking = sorted(songs, key=lambda key: -counts[key])
    return [
        {"name": songs[key].name, "cover": songs[key].cover, "count": counts[key]}
        for key in ranking
    ]


def _nights(ev: Event | None, concert_id: str, band: str) -> tuple[list[date], str]:
    """The days on which the band may have played at an own event, and the city.
    At a festival its schedule knows the day."""
    if isinstance(ev, Tour):
        place = next((c for c in ev.concerts if c.id == concert_id), None)
    else:
        place = ev if isinstance(ev, Festival) else None
    if not place or not place.date:
        return [], ""
    if isinstance(place, Festival):
        scheduled = {a["day"] for a in place.schedule if text_key(a["band"]) == text_key(band)}
        if scheduled:
            return [date.fromisoformat(day) for day in sorted(scheduled)], place.city
    first = date.fromisoformat(place.date)
    last = date.fromisoformat(place.end_date) if place.end_date else first
    count = min((last - first).days + 1, _MAX_DAYS)
    return [first + n * _DAY for n in range(count)], place.city


def _show_on(mbid: str, days: list[date], city: str) -> Show | None:
    """What the band played on one of the days; one request per day."""
    for day in days:
        shows = _page("search/setlists", artistMbid=mbid, date=day.strftime("%d-%m-%Y"))[1]
        if show := played_show(shows, day, day, city):
            return show
    return None


def heard_songs(own_events: Iterable[Event], data: dict) -> dict:
    """Which songs of a band were played at the given own shows, and how often.

    `data` is {artist, shows: [{event, concert}]}, the most important first. The
    client decides which shows were attended, others than `own_events` are ignored.
    `shows` in the answer has the same order: None was not looked up (`error`
    tells why, or there were more than `_MAX_NIGHTS`)."""
    _require_key()
    name = " ".join(clean_text(data.get("artist"), 200).split())
    asked = services.dicts(data.get("shows"))
    if not name or not asked or len(asked) > _MAX_ASKED:
        raise ApiError(400, "Ungültige Anfrage")
    events = {ev.id: ev for ev in own_events}
    band = _catalogue_bands([name])[name]
    mbid, candidates = _identify(name, band)
    found: list[Show] = []
    nights: list[dict | None] = [None] * len(asked)
    error = ""
    for i, show in enumerate(asked[:_MAX_NIGHTS] if mbid else []):
        days, city = _nights(events.get(text(show, "event")), text(show, "concert"), name)
        if not days:
            continue
        try:
            played = _show_on(mbid, days, city)
        except ApiError as e:
            if not any(nights):
                raise
            error = e.message
            break  # setlist.fm is down or its limit is reached
        nights[i] = {"songs": len(played.songs), "url": played.url} if played else {"songs": 0}
        if played:
            found.append(played)
    return {
        "status": "ok" if mbid else "ambiguous" if candidates else "unknown",
        "shows": nights,
        "songs": count_songs(found),
        "error": error,
        "artist_id": band.artist_id,
        "choices": candidates if len(candidates) > 1 else [],
        "url": _search_url(name),
    }


def _search_url(name: str) -> str:
    return f"{_WEBSITE}search?{urllib.parse.urlencode({'query': name})}"
