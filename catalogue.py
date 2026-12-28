"""The shared artist and venue catalogue, without duplicates.

`Names` is the pure part: it decides which existing entry a typed name means.
Names are equal if they only differ in case, whitespace or Unicode form. For
venues, "Palladium Köln" also equals an existing "Palladium" in Köln (and vice
versa). Everything else stays a name of its own ("Kölnarena").
"""

import unicodedata
import uuid
from collections.abc import Callable, Iterable
from typing import NamedTuple

from sqlalchemy import delete, update
from sqlmodel import Session, select

import db
from concert import Artist, Event, Festival, Tour, Venue
from models import ArtistFollow, ArtistRow, CatalogueAlias, EventRow, TourWatch, VenueRow
from validation import ApiError, clean_image_id, clean_text

_SEPARATORS = " ,-–—/"


# ── Names (pure) ──────────────────────────────────────────────────────────────


def name_key(name: str) -> str:
    """The form in which names are compared."""
    folded = unicodedata.normalize("NFKC", unicodedata.normalize("NFKC", name).casefold())
    return " ".join(folded.split())


def without_city(name: str, city: str) -> str:
    """Remove the city from the end or beginning of a venue name, both given as
    keys. Returns "" if it is not there as a separate word."""
    if not city:
        return ""
    for word in (f"({city})", city):
        if name.endswith(word):
            rest = name[: -len(word)]
            if word != city or rest[-1:] in tuple(_SEPARATORS):
                return rest.strip(_SEPARATORS)
        if name.startswith(word):
            rest = name[len(word) :]
            if word != city or rest[:1] in tuple(_SEPARATORS):
                return rest.strip(_SEPARATORS)
    return ""


class Entry(NamedTuple):
    id: uuid.UUID
    name: str
    city: str = ""


class Names:
    """Finds the catalogue entry that a typed name stands for."""

    def __init__(self) -> None:
        self.added_artists: list[Entry] = []
        self.added_venues: list[Entry] = []
        self._artists: dict[str, Entry] = {}
        self._venues: dict[tuple[str, str], Entry] = {}
        # By name without the city, for the comparison within one city.
        self._bases: dict[tuple[str, str], Entry] = {}
        self._exact: dict[tuple[str, ...], Entry] = {}
        self._artist_ids: dict[str, Entry] = {}
        self._cities: dict[str, str] = {}

    def register_artist(self, entry: Entry) -> None:
        self._artist_ids[str(entry.id)] = entry
        self._exact.setdefault((entry.name,), entry)
        self._artists.setdefault(name_key(entry.name), entry)

    def register_venue(self, entry: Entry) -> None:
        self._exact.setdefault((entry.name, entry.city), entry)
        city = name_key(entry.city)
        if city:
            self._cities.setdefault(city, entry.city)
        self._register_venue_key(name_key(entry.name), city, entry)

    def _register_venue_key(self, name: str, city: str, entry: Entry) -> None:
        self._venues.setdefault((name, city), entry)
        if city:
            self._bases.setdefault((without_city(name, city) or name, city), entry)

    def register_alias(self, kind: str, name: str, city: str, entry: Entry) -> None:
        """Register the key of a merged entry. Call after all entries: they win."""
        if kind == "artist":
            self._artists.setdefault(name, entry)
        else:
            self._register_venue_key(name, city, entry)

    def get_artist(self, artist_id: str | None) -> Entry | None:
        return self._artist_ids.get(artist_id or "")

    def find_artist(self, name: str) -> Entry | None:
        return self._exact.get((name,)) or self._artists.get(name_key(name))

    def find_venue(self, name: str, city: str) -> Entry | None:
        exact = self._exact.get((name, city))
        if exact:
            return exact
        nk, ck = name_key(name), name_key(city)
        if not nk:
            return None
        if (nk, ck) in self._venues:
            return self._venues[nk, ck]
        if ck:
            return self._bases.get((without_city(nk, ck) or nk, ck))
        # No city given: "Palladium Köln" means the Palladium in Köln.
        hits = {
            self._bases[base, c].id: self._bases[base, c]
            for c in self._cities
            if (base := without_city(nk, c)) and (base, c) in self._bases
        }
        return next(iter(hits.values())) if len(hits) == 1 else None

    def city(self, city: str) -> str:
        return self._cities.get(name_key(city)) or " ".join(city.split())

    def artist(self, name: str) -> str:
        """The catalogue's spelling. Unknown names are added."""
        entry = self.find_artist(name)
        if not entry:
            entry = Entry(uuid.uuid4(), " ".join(name.split()))
            if not entry.name:
                return ""
            self.register_artist(entry)
            self.added_artists.append(entry)
        return entry.name

    def venue(self, name: str, city: str) -> tuple[str, str]:
        """Name and city as in the catalogue. Unknown venues are added."""
        entry = self.find_venue(name, city)
        if not entry:
            entry = Entry(uuid.uuid4(), " ".join(name.split()), self.city(city))
            if not entry.name:
                return "", entry.city
            self.register_venue(entry)
            self.added_venues.append(entry)
        return entry.name, entry.city


ArtistFn = Callable[[str], str]
VenueFn = Callable[[str, str], tuple[str, str]]


def map_event_names(
    ev: Event, artist: ArtistFn, venue: VenueFn, scheduled: ArtistFn | None = None
) -> None:
    """Replace all artist and venue names of an event, dropping duplicates that
    this creates within a list. `scheduled` is for the bands in a festival's
    schedule, `artist` by default."""

    def names(old: list[str]) -> list[str]:
        unique = {name_key(new): new for new in reversed([artist(n) for n in old]) if new}
        return list(reversed(unique.values()))

    if isinstance(ev, Tour):
        ev.artist, ev.support = names(ev.artist), names(ev.support)
        ev.name = ev.artist[0] if ev.artist else ""
        for c in ev.concerts:
            c.artist = artist(c.artist) if c.artist else c.artist
            c.support_present = names(c.support_present)
            c.venue, c.city = venue(c.venue, c.city)
    elif isinstance(ev, Festival):
        ev.bands_to_watch = names(ev.bands_to_watch)
        spelling = scheduled or artist
        ev.schedule = [{**act, "band": spelling(act["band"])} for act in ev.schedule]
        ev.venue, ev.city = venue(ev.venue, ev.city)


def act_names(ev: Event) -> set[str]:
    """Everybody who can be rated at an event."""
    if isinstance(ev, Tour):
        present = {name for c in ev.concerts for name in c.support_present}
        return {*ev.artist, *ev.support, *present}
    return set(ev.bands_to_watch) if isinstance(ev, Festival) else set()


# ── Loading & saving ──────────────────────────────────────────────────────────


def load_names(s: Session, without: uuid.UUID | None = None) -> Names:
    """The current catalogue, optionally as if one entry did not exist."""
    names = Names()
    entries = {}
    for row in s.exec(
        select(ArtistRow.id, ArtistRow.name).order_by(ArtistRow.created_at, ArtistRow.id)
    ):
        entries[row[0]] = Entry(*row)
        if row[0] != without:
            names.register_artist(entries[row[0]])
    for row in s.exec(
        select(VenueRow.id, VenueRow.name, VenueRow.city).order_by(VenueRow.created_at, VenueRow.id)
    ):
        entries[row[0]] = Entry(*row)
        if row[0] != without:
            names.register_venue(entries[row[0]])
    for alias in s.exec(select(CatalogueAlias)):
        if alias.target_id in entries and alias.target_id != without:
            names.register_alias(
                alias.kind, alias.name_key, alias.city_key, entries[alias.target_id]
            )
    return names


def save_added(s: Session, names: Names) -> None:
    s.add_all(ArtistRow(id=e.id, name=e.name) for e in names.added_artists)
    s.add_all(VenueRow(id=e.id, name=e.name, city=e.city) for e in names.added_venues)
    names.added_artists, names.added_venues = [], []


def canonicalise(s: Session, ev: Event) -> Names:
    """Use the catalogue's spelling in an event and add its new names. The bands of
    a schedule are not added: a festival has dozens nobody here cares about."""
    names = load_names(s)

    def scheduled(band: str) -> str:
        entry = names.find_artist(band)
        return entry.name if entry else band

    map_event_names(ev, names.artist, names.venue, scheduled)
    save_added(s, names)
    return names


def _rewrite_events(s: Session, artist: ArtistFn, venue: VenueFn) -> None:
    for row in s.exec(select(EventRow)).all():
        ev = db.row_to_event(row)
        before = ev.to_dict()
        map_event_names(ev, artist, venue)
        if ev.to_dict() != before:
            db.store_event(row, ev)


def _rename_rated_acts(s: Session, artist: ArtistFn) -> None:
    db.edit_ratings(s, lambda ratings: db.rename_acts(ratings, lambda _eid, act: artist(act)))


def _same_artist(act: str) -> str:
    return act


def _same_venue(name: str, city: str) -> tuple[str, str]:
    return name, city


# ── Artists ───────────────────────────────────────────────────────────────────

_IMAGE_FIELDS = ("logo", "photo", "logo_mono")
_EVENTIM_FIELDS = ("eventim_name", "eventim_id")
_MERGED_COLUMNS = ("logo_id", "photo_id", "logo_mono_id", "setlistfm_mbid")


def _artist_query(user_id: str):
    return select(ArtistRow, ArtistFollow.user_id).outerjoin(
        ArtistFollow, (ArtistFollow.artist_id == ArtistRow.id) & (ArtistFollow.user_id == user_id)
    )


def list_artists(user_id: str) -> list[Artist]:
    """The shared catalogue; `followed` is that of `user_id`."""
    with db.session() as s:
        rows = s.exec(_artist_query(user_id)).all()
        return [db.row_to_artist(row, follower is not None) for row, follower in rows]


def _artist_fields(data: dict) -> dict:
    """The valid fields contained in a request body."""
    fields: dict = {key: clean_image_id(data[key]) for key in _IMAGE_FIELDS if key in data}
    for key in _EVENTIM_FIELDS:
        if key in data:
            value = data[key]
            fields[key] = clean_text(str(value) if isinstance(value, int) else value) or None
    return fields


def _clean_name(value) -> str:
    name = " ".join(clean_text(value).split())
    if not name:
        raise ApiError(400, "Der Name fehlt")
    return name


def _save_artist(
    s: Session, user_id: str, artist: Artist, fields: dict, followed: bool | None
) -> Artist:
    old = {getattr(artist, key) for key in _IMAGE_FIELDS}
    new = {fields[key] for key in _IMAGE_FIELDS if fields.get(key)}
    db.require_images(s, user_id, new - old)
    for key, value in fields.items():
        setattr(artist, key, value)
    row = db.artist_to_row(artist)
    existing = s.get(ArtistRow, row.id)
    if existing:
        for col in ("name", "logo_id", "photo_id", "logo_mono_id", *_EVENTIM_FIELDS):
            setattr(existing, col, getattr(row, col))
    else:
        s.add(row)
    if followed is not None and followed != artist.followed:
        artist.followed = followed
        if followed:
            s.add(ArtistFollow(artist_id=row.id, user_id=user_id))
        else:
            s.execute(
                delete(ArtistFollow).where(
                    ArtistFollow.artist_id == row.id, ArtistFollow.user_id == user_id
                )
            )
    return artist


def create_artist(data: dict, user_id: str) -> tuple[Artist, bool]:
    """Create an artist. If it already exists, its empty fields are filled in and
    the existing entry is returned. The second value tells whether it is new."""
    name, fields = _clean_name(data.get("name")), _artist_fields(data)
    followed = True if data.get("followed") else None
    with db.write_session() as s:
        entry = load_names(s).find_artist(name)
        if not entry:
            return _save_artist(s, user_id, Artist(name=name), fields, followed), True
        row, follower = s.exec(_artist_query(user_id).where(ArtistRow.id == entry.id)).one()
        artist = db.row_to_artist(row, follower is not None)
        missing = {k: v for k, v in fields.items() if v and not getattr(artist, k)}
        return _save_artist(s, user_id, artist, missing, followed), False


def update_artist(aid: str, data: dict, user_id: str) -> Artist:
    """Apply a (partial) update. A new name is used in all events and ratings."""
    fields = _artist_fields(data)
    followed = bool(data["followed"]) if "followed" in data else None
    with db.write_session() as s:
        uid = db.str_to_uuid(aid)
        found = s.exec(_artist_query(user_id).where(ArtistRow.id == uid)).first() if uid else None
        if not found:
            raise ApiError(404, "Künstler nicht gefunden")
        artist = db.row_to_artist(found[0], found[1] is not None)
        if "name" in data:
            name = _clean_name(data["name"])
            if name_key(name) != name_key(artist.name) and load_names(s, uid).find_artist(name):
                raise ApiError(409, "Diesen Künstler gibt es schon.")
            if name != artist.name:
                names = load_names(s)

                def rename(act: str) -> str:
                    entry = names.find_artist(act)
                    return name if entry and entry.id == uid else act

                _rewrite_events(s, rename, _same_venue)
                _rename_rated_acts(s, rename)
            artist.name = name
        return _save_artist(s, user_id, artist, fields, followed)


def delete_artist(aid: str) -> None:
    _delete_entry(ArtistRow, aid, "Künstler nicht gefunden")


def _delete_entry(model, entry_id: str, not_found: str) -> None:
    uid = db.str_to_uuid(entry_id)
    with db.write_session() as s:
        if not uid or not s.execute(delete(model).where(model.id == uid)).rowcount:
            raise ApiError(404, not_found)
        s.execute(delete(ArtistFollow).where(ArtistFollow.artist_id == uid))
        s.execute(delete(TourWatch).where(TourWatch.artist_id == uid))
        s.execute(delete(CatalogueAlias).where(CatalogueAlias.target_id == uid))


# ── Venues ────────────────────────────────────────────────────────────────────


def list_venues() -> list[Venue]:
    with db.session() as s:
        return [db.row_to_venue(row) for row in s.exec(select(VenueRow)).all()]


def create_venue(data: dict) -> tuple[Venue, bool]:
    """Create a venue, or return the existing one. The second value tells
    whether it is new."""
    name, city = _clean_name(data.get("name")), clean_text(data.get("city"))
    with db.write_session() as s:
        names = load_names(s)
        existing = names.find_venue(name, city)
        if not existing:
            names.venue(name, city)
            save_added(s, names)
            s.flush()
        entry = existing or names.find_venue(name, city)
        return db.row_to_venue(s.get_one(VenueRow, entry.id)), existing is None


def update_venue(vid: str, data: dict) -> Venue:
    """Rename a venue and/or change its city, also in all events."""
    with db.write_session() as s:
        uid = db.str_to_uuid(vid)
        row = s.get(VenueRow, uid) if uid else None
        if not row:
            raise ApiError(404, "Venue nicht gefunden")
        others = load_names(s, uid)
        name = _clean_name(data["name"]) if "name" in data else row.name
        city = others.city(clean_text(data["city"])) if "city" in data else row.city
        key = (name_key(name), name_key(city))
        if key != (name_key(row.name), name_key(row.city)) and others.find_venue(name, city):
            raise ApiError(409, "Dieses Venue gibt es schon.")
        if (name, city) != (row.name, row.city):
            names = load_names(s)

            def rename(old_name: str, old_city: str) -> tuple[str, str]:
                entry = names.find_venue(old_name, old_city)
                return (name, city) if entry and entry.id == uid else (old_name, old_city)

            _rewrite_events(s, _same_artist, rename)
            same_city = name_key(city) == name_key(row.city)
            if name_key(name) != name_key(row.name) or not same_city:
                # What was found for the old name may be wrong now.
                if row.geo_source != "manual" or not same_city:
                    _copy_location(VenueRow(), row)
            row.name, row.city = name, city
        return db.row_to_venue(row)


def _copy_location(source: VenueRow, target: VenueRow) -> None:
    for col in ("lat", "lon", "geo_source", "geo_searched_at"):
        setattr(target, col, getattr(source, col))


def _merge_locations(kept: VenueRow, removed: list[VenueRow]) -> None:
    """Coordinates set by hand win over searched ones, then those of `kept`."""
    rows = [kept, *sorted(removed, key=lambda row: (row.created_at, row.id))]
    best = max(rows, key=lambda row: {"manual": 2, "search": 1}.get(row.geo_source or "", 0))
    if best is not kept:
        _copy_location(best, kept)


def delete_venue(vid: str) -> None:
    _delete_entry(VenueRow, vid, "Venue nicht gefunden")


# ── Merging duplicates (admins) ───────────────────────────────────────────────


def _event_counts(s: Session, names: Names) -> dict[uuid.UUID, int]:
    """In how many events each entry is used."""
    counts: dict[uuid.UUID, int] = {}
    for row in s.exec(select(EventRow)):
        ev = db.row_to_event(row)
        used = {names.find_artist(act) for act in act_names(ev)}
        places: list = ev.concerts if isinstance(ev, Tour) else [ev]
        used |= {names.find_venue(p.venue, p.city) for p in places}
        for entry in used - {None}:
            counts[entry.id] = counts.get(entry.id, 0) + 1
    return counts


def list_duplicates() -> list[dict]:
    """Groups of catalogue entries that mean the same, most used one first."""
    with db.session() as s:
        names = load_names(s)
        counts = _event_counts(s, names)
        groups: dict[tuple, list[dict]] = {}
        for artist in s.exec(select(ArtistRow).order_by(ArtistRow.created_at, ArtistRow.id)):
            logo = artist.logo_id or artist.photo_id
            item = {"logo": str(logo) if logo else None}
            groups.setdefault(("artist", name_key(artist.name)), []).append(_item(artist, item))
        for venue in s.exec(select(VenueRow).order_by(VenueRow.created_at, VenueRow.id)):
            groups.setdefault(("venue", *_venue_group(names, venue)), []).append(
                _item(venue, {"city": venue.city})
            )
        result = []
        for (kind, *_), items in groups.items():
            if len(items) > 1:
                for item in items:
                    item["event_count"] = counts.get(uuid.UUID(item["id"]), 0)
                items.sort(key=lambda i: (-i["event_count"], not i.get("logo"), len(i["name"])))
                result.append({"kind": kind, "keep": items[0]["id"], "items": items})
        return result


def _item(row: ArtistRow | VenueRow, extra: dict) -> dict:
    return {"id": str(row.id), "name": row.name, **extra}


def _venue_group(names: Names, venue: VenueRow) -> tuple[str, str]:
    name, city = name_key(venue.name), name_key(venue.city)
    if not city:
        # Compare "Palladium Köln" without a city with the Palladium in Köln.
        hits = [
            (base, c)
            for c in names._cities
            if (base := without_city(name, c)) and (base, c) in names._bases
        ]
        return hits[0] if len(hits) == 1 else (name, "")
    return without_city(name, city) or name, city


def merge_entries(kind: str, keep: str, remove: list[str]) -> None:
    """Merge catalogue entries into `keep`: in events, follows and ratings of all
    accounts. The removed names are replaced from now on."""
    model = {"artist": ArtistRow, "venue": VenueRow}[kind]
    with db.write_session() as s:
        keep_id, remove_ids = db.str_to_uuid(keep), {db.str_to_uuid(i) for i in remove}
        if keep_id in remove_ids:
            raise ApiError(400, "Ein Eintrag kann nicht mit sich selbst zusammengeführt werden.")
        kept = s.get(model, keep_id) if keep_id else None
        removed = [s.get(model, i) if i else None for i in remove_ids]
        if not kept or None in removed:
            raise ApiError(404, "Eintrag nicht gefunden")
        names, group = load_names(s), {keep_id, *remove_ids}

        if kind == "artist":

            def artist(act: str) -> str:
                entry = names.find_artist(act)
                return kept.name if entry and entry.id in group else act

            _rewrite_events(s, artist, _same_venue)
            _rename_rated_acts(s, artist)
            followers = set(
                s.exec(select(ArtistFollow.user_id).where(ArtistFollow.artist_id.in_(group)))
            )
            s.execute(delete(ArtistFollow).where(ArtistFollow.artist_id.in_(group)))
            s.add_all(ArtistFollow(artist_id=keep_id, user_id=uid) for uid in followers)
            for row in removed:
                for col in (*_MERGED_COLUMNS, *_EVENTIM_FIELDS):
                    if not getattr(kept, col):
                        setattr(kept, col, getattr(row, col))
            _merge_tour_watch(s, kept, group)
        else:

            def venue(name: str, city: str) -> tuple[str, str]:
                entry = names.find_venue(name, city)
                return (kept.name, kept.city) if entry and entry.id in group else (name, city)

            _rewrite_events(s, _same_artist, venue)
            _merge_locations(kept, removed)

        s.execute(
            update(CatalogueAlias)
            .where(CatalogueAlias.target_id.in_(remove_ids))
            .values(target_id=keep_id)
        )
        for row in removed:
            s.merge(
                CatalogueAlias(
                    kind=kind,
                    name_key=name_key(row.name),
                    city_key=name_key(getattr(row, "city", "")),
                    target_id=keep_id,
                )
            )
            s.delete(row)


def eventim_search_name(artist: ArtistRow) -> str:
    """What to search for on Eventim; the favourites tab uses the same."""
    return artist.eventim_name or artist.name


def _merge_tour_watch(s: Session, kept: ArtistRow, group: set) -> None:
    """Keep the known dates of all entries that were searched under the name now
    used. Without any, `tour_watch.py` starts over."""
    rows = s.exec(select(TourWatch).where(TourWatch.artist_id.in_(group))).all()
    name = eventim_search_name(kept)
    same = [r for r in rows if r.checked_at and name_key(r.search_name) == name_key(name)]
    if same:
        known: dict = {}
        for row in same:
            known |= row.known
        merged = TourWatch(
            artist_id=kept.id,
            search_name=name,
            known=known,
            exact=any(r.exact for r in same),
            checked_at=max(r.checked_at for r in same),
        )
    s.execute(delete(TourWatch).where(TourWatch.artist_id.in_(group)))
    if same:
        s.add(merged)


def known_names(events: Iterable[Event]) -> tuple[set[str], set[tuple[str, str]]]:
    """Artists and (venue, city) pairs used in events."""
    artists: set[str] = set()
    venues: set[tuple[str, str]] = set()
    for ev in events:
        artists |= act_names(ev)
        places: list = ev.concerts if isinstance(ev, Tour) else [ev]
        venues |= {(p.venue, p.city) for p in places if p.venue}
    return artists, venues
