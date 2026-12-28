import json
import os
import re
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

import calendar_feed
import eventim
import geocoding
import ha_sensors
import push
import tickets
import tour_watch
from accounts import account_bp, admin_bp, json_body
from artist_images import fetch_image, suggest_images
from auth import auth_enabled, bearer_or_current_user, current_user, init_auth, require_admin
from catalogue import (
    create_artist,
    create_venue,
    delete_artist,
    delete_venue,
    known_names,
    list_artists,
    list_duplicates,
    list_venues,
    merge_entries,
    name_key,
    update_artist,
    update_venue,
)
from db import (
    create_image,
    get_image,
    get_image_info,
    get_user_kv,
    list_directory,
    set_user_kv,
    storage_info,
    tidy_images,
)
from delivery import frontend_version, init_delivery
from events import (
    accept_ticket_request,
    add_members,
    add_ticket_file,
    apply_change,
    clean_message,
    create_event,
    create_ticket_request,
    decline_ticket_request,
    event_json,
    get_event,
    leave_event,
    list_events,
    list_notifications,
    mark_notifications_read,
    merge_event,
    set_event_note,
    set_event_tags,
    set_ratings,
    set_schedule_picks,
    set_schedule_shared,
    set_ticket,
    update_event,
    withdraw_ticket_request,
)
from friends import (
    accept_friend,
    decline_friend,
    friend_feed,
    list_friends,
    remove_friend,
    request_friend,
    schedule_friends,
    shared_shows,
)
from setlist_videos import find_setlist_videos
from setlists import FESTIVAL_MINUTES, choose_band, event_setlists, heard_songs
from songs import (
    delete_song,
    list_songs,
    mark_heard,
    save_song,
    search_song,
    song_news,
    song_thumb,
)
from upgrade import init_db
from validation import ApiError, clean_note, clean_picks, clean_tags, upload_mime

BASE_DIR = Path(__file__).parent

MAX_IMAGE = 20 * 1024 * 1024

app = Flask(
    __name__,
    static_folder=str(BASE_DIR / "static"),
    static_url_path="/static",
)

app.config["MAX_CONTENT_LENGTH"] = 32 * 1024 * 1024

init_db()
tidy_images()  # only after the upgrade, which may still add references
init_auth(app, os.environ.get("KP_PASSWORD"))
app.register_blueprint(account_bp)
app.register_blueprint(admin_bp)
app.add_url_rule("/calendar/<token>.ics", "calendar_feed", calendar_feed.calendar_feed)
init_delivery(app)


# ── Errors & headers ──────────────────────────────────────────────────────────

_ERROR_TEXTS = {
    400: "Ungültige Anfrage",
    404: "Nicht gefunden",
    405: "Methode nicht erlaubt",
    413: "Die Datei ist zu groß",
    415: "JSON erwartet",
}


@app.errorhandler(ApiError)
def handle_api_error(e: ApiError):
    return jsonify({"error": e.message}), e.status


@app.errorhandler(HTTPException)
def handle_http_error(e: HTTPException):
    """Turn framework errors into JSON for API routes."""
    if e.code is None or e.code < 400 or not request.path.startswith("/api/"):
        return e
    response = e.get_response()
    response.data = json.dumps({"error": _ERROR_TEXTS.get(e.code, "Serverfehler")})
    response.content_type = "application/json"
    return response


# ── Helpers ───────────────────────────────────────────────────────────────────


def all_known_bands(user_id: str) -> list[str]:
    """Artist/band names from catalogue + own events, deduplicated & sorted."""
    names = {name_key(a.name): a.name for a in list_artists(user_id)}
    for name in sorted(known_names(list_events(user_id))[0]):
        names.setdefault(name_key(name), name)
    return sorted(names.values(), key=str.casefold)


def all_known_venues(user_id: str) -> list[dict]:
    """All venues from catalogue + own events, deduplicated."""
    seen = {(name_key(v.name), name_key(v.city)): v.to_dict() for v in list_venues()}
    for name, city in sorted(known_names(list_events(user_id))[1]):
        seen.setdefault((name_key(name), name_key(city)), {"id": None, "name": name, "city": city})
    return sorted(seen.values(), key=lambda v: (v["name"].casefold(), v["city"].casefold()))


def _text_field(data: dict, key: str) -> str:
    """A required string in a request body, e.g. an id."""
    value = data.get(key)
    if not isinstance(value, str) or not value:
        raise ApiError(400, "Ungültige Anfrage")
    return value


def _id_list(value) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise ApiError(400, "Ungültige Anfrage")
    return value


def _concert_id(data: dict) -> str | None:
    """The concert meant by a request; None or "" for a festival itself."""
    value = data.get("concert_id")
    if not (value is None or isinstance(value, str)):
        raise ApiError(400, "Ungültige Anfrage")
    return value or None


# ── SPA ───────────────────────────────────────────────────────────────────────


@app.route("/")
def index():
    return send_from_directory(str(BASE_DIR / "static"), "index.html")


@app.route("/service-worker.js")
def service_worker():
    """Serve the service worker with a version that changes with any frontend file."""
    static = BASE_DIR / "static"
    script = (static / "service-worker.js").read_text(encoding="utf-8")
    script = script.replace("konzertplaner-dev", f"konzertplaner-{frontend_version(static)}")
    response = Response(script, mimetype="text/javascript", headers={"Cache-Control": "no-cache"})
    response.add_etag()
    return response.make_conditional(request)


@app.route("/design-tool")
def design_tool():
    require_admin()
    return send_from_directory(str(BASE_DIR / "static"), "design_tool.html")


@app.route("/api/design/export-css", methods=["GET"])
def export_css():
    """Export current CSS variable overrides as a downloadable .css snippet."""
    vars_param = request.args.get("vars", "")
    if not vars_param:
        return jsonify({"error": "Keine Variablen angegeben"}), 400
    lines = [":root {"]
    for pair in vars_param.split(";"):
        if ":" in pair:
            k, v = pair.split(":", 1)
            lines.append(f"  {k.strip()}: {v.strip()};")
    lines.append("}")
    css = "\n".join(lines)
    from flask import Response

    return Response(
        css,
        mimetype="text/css",
        headers={"Content-Disposition": "attachment; filename=konzertplaner-theme.css"},
    )


# ── Image serving & upload ────────────────────────────────────────────────────


@app.route("/api/img/<img_id>")
def serve_image(img_id):
    """Serve an image stored in the DB by UUID.

    The content behind an id never changes, but who may see it does. Browsers
    therefore keep images, but ask every time (`no-cache`), so that neither the
    next account on a shared browser nor a former member still sees them. The
    answer to that is a 304, without reading the image from the database.
    """
    info = get_image_info(img_id, current_user().id)
    if not info:
        raise ApiError(404, "Bild nicht gefunden")
    response = Response(mimetype=info.mime, headers={"Cache-Control": "private, no-cache"})
    response.set_etag(str(info.id))
    if request.if_none_match.contains_weak(str(info.id)):
        response.status_code = 304
    elif request.method == "HEAD":
        response.content_length = info.size
    else:
        response.set_data(get_image(img_id) or b"")
    return response


def _save_upload(field: str, kind: str):
    f = request.files.get(field)
    data = f.read(MAX_IMAGE + 1) if f else b""
    if not data:
        raise ApiError(400, "Keine Datei")
    if len(data) > MAX_IMAGE:
        raise ApiError(413, "Das Bild ist zu groß (höchstens 20 MB).")
    mime = upload_mime(data)
    if not mime:
        raise ApiError(400, "Bitte ein Bild im Format PNG, JPEG, WebP oder GIF wählen.")
    img_id = create_image(data, kind, mime, f.filename, owner_id=current_user().id)
    tidy_images()
    return jsonify({"id": img_id})


@app.route("/api/upload-poster", methods=["POST"])
def upload_poster():
    return _save_upload("poster", "poster")


@app.route("/api/upload-logo", methods=["POST"])
def upload_logo():
    return _save_upload("logo", "photo" if request.form.get("type") == "photo" else "logo")


@app.route("/api/upload-festival-logo", methods=["POST"])
def upload_festival_logo():
    """Upload a festival logo (image)."""
    return _save_upload("logo", "festival-logo")


# ── Autocomplete ──────────────────────────────────────────────────────────────


@app.route("/api/bands")
def get_bands():
    q = request.args.get("q", "").strip().lower()
    bands = all_known_bands(current_user().id)
    if q:
        starts = [b for b in bands if b.lower().startswith(q)]
        contains = [b for b in bands if q in b.lower() and not b.lower().startswith(q)]
        bands = starts + contains
    return jsonify(bands)


@app.route("/api/venues")
def get_venues():
    city = request.args.get("city", "").strip().lower()
    venues = all_known_venues(current_user().id)
    if city:
        venues = [v for v in venues if v["city"].lower() == city]
    return jsonify(venues)


# ── AI extraction stub ────────────────────────────────────────────────────────


@app.route("/api/extract-poster", methods=["POST"])
def extract_poster():
    """
    Stub – not yet implemented.
    POST { filename, event_type } → 501
    Implementation: read image → AI vision → from_poster_data() → return dict
    """
    return jsonify({"status": "not_implemented"}), 501


# ── Events CRUD ───────────────────────────────────────────────────────────────


@app.route("/api/events", methods=["GET"])
def get_events():
    return jsonify([event_json(e) for e in list_events(current_user().id)])


@app.route("/api/events", methods=["POST"])
def create_event_route():
    return jsonify(event_json(create_event(json_body(), current_user().id))), 201


@app.route("/api/events/<eid>", methods=["PUT"])
def update_event_route(eid):
    return jsonify(event_json(update_event(eid, current_user().id, json_body())))


@app.route("/api/events/<eid>", methods=["DELETE"])
def delete_event_route(eid):
    """Removes the event from the own list only; the last member deletes it."""
    leave_event(eid, current_user().id)
    return jsonify({"ok": True})


@app.route("/api/events/<eid>/tags", methods=["PUT"])
def set_tags_route(eid):
    data = json_body()
    concert_id, tags = _concert_id(data), data.get("tags")
    if not isinstance(tags, list):
        raise ApiError(400, "Ungültige Tags")
    return jsonify(event_json(set_event_tags(eid, current_user().id, concert_id, clean_tags(tags))))


@app.route("/api/events/<eid>/change", methods=["POST"])
def apply_change_route(eid):
    """Take over the date or place that Eventim names now."""
    return jsonify(event_json(apply_change(eid, current_user().id, _concert_id(json_body()))))


@app.route("/api/events/<eid>/note", methods=["PUT"])
def set_note_route(eid):
    note = json_body().get("note")
    if not isinstance(note, str):
        raise ApiError(400, "Ungültige Notiz")
    return jsonify(event_json(set_event_note(eid, current_user().id, clean_note(note))))


@app.route("/api/events/<eid>/schedule-picks", methods=["PUT"])
def set_schedule_picks_route(eid):
    """The acts of a festival's schedule that the account wants to see."""
    picks = clean_picks(json_body().get("picks"))
    return jsonify(event_json(set_schedule_picks(eid, current_user().id, picks)))


@app.route("/api/events/<eid>/schedule-shared", methods=["PUT"])
def set_schedule_shared_route(eid):
    """Whether the own friends may see these picks."""
    shared = json_body().get("shared")
    if not isinstance(shared, bool):
        raise ApiError(400, "Ungültige Anfrage")
    return jsonify(event_json(set_schedule_shared(eid, current_user().id, shared)))


@app.route("/api/events/<eid>/schedule-friends", methods=["GET"])
def get_schedule_friends_route(eid):
    """What the friends who allow it want to see at this festival."""
    return jsonify(schedule_friends(eid, current_user().id))


@app.route("/api/events/<eid>/setlists", methods=["GET"])
def get_setlists_route(eid):
    """Played or expected setlists. Query params: concert_id (tours only) and
    minutes, the assumed playing time at a festival."""
    minutes = request.args.get("minutes")
    if minutes is not None and minutes not in map(str, FESTIVAL_MINUTES):
        raise ApiError(400, "Ungültige Anfrage")
    ev = get_event(eid, current_user().id)
    acts = event_setlists(ev, request.args.get("concert_id"), int(minutes) if minutes else None)
    return jsonify({"acts": acts})


@app.route("/api/heard-songs", methods=["POST"])
def heard_songs_route():
    """The songs of a band heard live: {artist, shows: [{event, concert}]}."""
    return jsonify(heard_songs(list_events(current_user().id), json_body()))


@app.route("/api/setlist-videos", methods=["POST"])
def setlist_videos_route():
    """The YouTube videos of the songs of one band: {artist, songs: [{name, cover}]}."""
    return jsonify(find_setlist_videos(current_user().id, json_body()))


@app.route("/api/events/<eid>/members", methods=["POST"])
def add_members_route(eid):
    user_ids = _id_list(json_body().get("user_ids"))
    return jsonify(event_json(add_members(eid, current_user().id, user_ids)))


@app.route("/api/events/<eid>/merge", methods=["POST"])
def merge_event_route(eid):
    source = _text_field(json_body(), "from")
    return jsonify(event_json(merge_event(eid, source, current_user().id)))


# ── Own ticket ────────────────────────────────────────────────────────────────


@app.route("/api/events/<eid>/ticket", methods=["PUT"])
def set_ticket_route(eid):
    data = json_body()
    status, place = tickets.clean_ticket(data)
    ev = set_ticket(eid, current_user().id, _concert_id(data), status, place)
    return jsonify(event_json(ev))


@app.route("/api/events/<eid>/ticket-files", methods=["POST"])
def add_ticket_file_route(eid):
    f = request.files.get("file")
    file = tickets.new_file(
        f.read(tickets.MAX_BYTES + 1) if f else b"", request.form.get("kind"), f and f.filename
    )
    ev = add_ticket_file(
        eid, current_user().id, _concert_id(request.form), file, request.form.get("replaces")
    )
    return jsonify(event_json(ev)), 201


@app.route("/api/ticket-files/<fid>", methods=["GET"])
def get_ticket_file_route(fid):
    """Only for the account that uploaded it, and never kept by the browser itself:
    whoever has the code can use the ticket."""
    data, mime = tickets.read_file(fid, current_user().id)
    headers = {
        "Cache-Control": "no-store",
        "Content-Disposition": "inline",
        # The general policy forbids plugins, which some browsers use to show a PDF.
        "Content-Security-Policy": "frame-ancestors 'self'",
    }
    return Response(data, mimetype=mime, headers=headers)


@app.route("/api/ticket-files/<fid>", methods=["DELETE"])
def delete_ticket_file_route(fid):
    tickets.delete_file(fid, current_user().id)
    return jsonify({"ok": True})


# ── Home Assistant ────────────────────────────────────────────────────────────


@app.route("/api/homeassistant")
def homeassistant():
    """The next concert, for sensors. `?tickets=1` counts only shows with a ticket."""
    user = bearer_or_current_user(ha_sensors.resolve_access)
    response = jsonify(
        ha_sensors.next_concert(
            list_events(user.id), ha_sensors.today(), request.args.get("tickets") == "1"
        )
    )
    response.headers["Cache-Control"] = "no-store"
    return response


# ── Ticket requests & notifications ───────────────────────────────────────────


@app.route("/api/events/<eid>/ticket-requests", methods=["POST"])
def create_ticket_request_route(eid):
    data = json_body()
    ev = create_ticket_request(
        eid,
        current_user().id,
        _text_field(data, "user_id"),
        _concert_id(data),
        clean_message(data.get("message")),
    )
    return jsonify(event_json(ev)), 201


@app.route("/api/ticket-requests/<rid>/accept", methods=["POST"])
def accept_ticket_request_route(rid):
    data = json_body() if request.content_length else {}
    merge_from = None if data.get("merge_from") is None else _text_field(data, "merge_from")
    return jsonify(event_json(accept_ticket_request(rid, current_user().id, merge_from)))


@app.route("/api/ticket-requests/<rid>/decline", methods=["POST"])
def decline_ticket_request_route(rid):
    decline_ticket_request(rid, current_user().id)
    return jsonify({"ok": True})


@app.route("/api/ticket-requests/<rid>", methods=["DELETE"])
def withdraw_ticket_request_route(rid):
    withdraw_ticket_request(rid, current_user().id)
    return jsonify({"ok": True})


@app.route("/api/notifications", methods=["GET"])
def get_notifications():
    user_id = current_user().id
    news = song_news(user_id) if auth_enabled(app) else set()
    return jsonify(
        [
            n
            for n in list_notifications(user_id)
            if "month" not in n or (n["type"], n["month"]) in news
        ]
    )


@app.route("/api/notifications/read", methods=["POST"])
def read_notifications():
    data = json_body()
    if "ids" not in data:
        raise ApiError(400, "Ungültige Anfrage")
    ids = None if data["ids"] is None else _id_list(data["ids"])
    mark_notifications_read(current_user().id, ids)
    return jsonify({"ok": True})


@app.route("/api/directory", methods=["GET"])
def get_directory():
    """Other active accounts, as targets for sharing."""
    if not auth_enabled(app):
        return jsonify([])
    return jsonify(list_directory(current_user().id))


# ── Friends ───────────────────────────────────────────────────────────────────


@app.route("/api/friends", methods=["GET"])
def get_friends():
    return jsonify(list_friends(current_user().id))


@app.route("/api/friends/requests", methods=["POST"])
def request_friend_route():
    status = request_friend(current_user().id, _text_field(json_body(), "user_id"))
    return jsonify({"status": status})


@app.route("/api/friends/<uid>/accept", methods=["POST"])
def accept_friend_route(uid):
    accept_friend(current_user().id, uid)
    return jsonify({"ok": True})


@app.route("/api/friends/<uid>/decline", methods=["POST"])
def decline_friend_route(uid):
    decline_friend(current_user().id, uid)
    return jsonify({"ok": True})


@app.route("/api/friends/<uid>", methods=["DELETE"])
def remove_friend_route(uid):
    remove_friend(current_user().id, uid)
    return jsonify({"ok": True})


@app.route("/api/friends/feed", methods=["GET"])
def get_friend_feed():
    return jsonify(friend_feed(current_user().id))


@app.route("/api/friends/shared", methods=["GET"])
def get_shared_shows():
    return jsonify(shared_shows(current_user().id))


# ── Song of the month ─────────────────────────────────────────────────────────


def _song_user() -> str:
    """The own account. Without a login there are no friends to share a song with."""
    if not auth_enabled(app):
        raise ApiError(404, "Den Song des Monats gibt es nur mit Anmeldung.")
    return current_user().id


@app.route("/api/songs", methods=["GET"])
def get_songs_route():
    """Query param: month (YYYY-MM), by default the current one."""
    return jsonify(list_songs(_song_user(), request.args.get("month")))


@app.route("/api/songs/search", methods=["POST"])
def search_song_route():
    return jsonify(search_song(_song_user(), json_body()))


@app.route("/api/songs/<month>", methods=["PUT"])
def save_song_route(month):
    return jsonify(save_song(_song_user(), month, json_body()))


@app.route("/api/songs/<month>", methods=["DELETE"])
def delete_song_route(month):
    delete_song(_song_user(), month)
    return jsonify({"ok": True})


@app.route("/api/songs/<month>/heard", methods=["PUT"])
def mark_heard_route(month):
    mark_heard(_song_user(), _text_field(json_body(), "user_id"), month)
    return jsonify({"ok": True})


@app.route("/api/song-thumb/<video_id>")
def get_song_thumb_route(video_id):
    _song_user()
    data = song_thumb(video_id)
    if not data:
        response = jsonify({"error": "Kein Vorschaubild"})
        response.headers["Cache-Control"] = "no-store"
        return response, 404
    headers = {"Cache-Control": "private, max-age=86400"}
    return Response(data, mimetype="image/jpeg", headers=headers)


# ── Catalogue: Artists ────────────────────────────────────────────────────────


@app.route("/api/artists", methods=["GET"])
def get_artists():
    """
    Returns catalogue artists merged with band names derived from events.
    Event-derived names not yet in the catalogue are returned as stub entries
    (id=None, logo=None, derived=True) so the frontend can display them and
    optionally save them as real catalogue entries.
    """
    user_id = current_user().id
    artists = list_artists(user_id)
    cat_names = {name_key(a.name) for a in artists}
    result = [a.to_dict() for a in artists]
    for name in all_known_bands(user_id):
        if name_key(name) not in cat_names:
            result.append(
                {
                    "id": None,
                    "name": name,
                    "logo": None,
                    "followed": False,
                    "derived": True,
                }
            )
    result.sort(key=lambda x: x["name"].casefold())
    return jsonify(result)


@app.route("/api/artists", methods=["POST"])
def create_artist_route():
    """Returns the existing entry if the artist is already in the catalogue."""
    artist, created = create_artist(json_body(), current_user().id)
    return jsonify(artist.to_dict()), 201 if created else 200


@app.route("/api/artists/<aid>", methods=["PUT"])
def update_artist_route(aid):
    return jsonify(update_artist(aid, json_body(), current_user().id).to_dict())


@app.route("/api/artists/<aid>", methods=["DELETE"])
def delete_artist_route(aid):
    require_admin()
    delete_artist(aid)
    return jsonify({"ok": True})


@app.route("/api/artists/<aid>/setlistfm", methods=["PUT"])
def choose_band_route(aid):
    """Which band on setlist.fm is meant, if several have the same name."""
    choose_band(aid, _text_field(json_body(), "mbid"))
    return jsonify({"ok": True})


@app.route("/api/artist-images")
def get_artist_images():
    """Logo and photo suggestions from public music databases."""
    name = request.args.get("q", "").strip()[:200]
    if not name:
        raise ApiError(400, "Der Name fehlt")
    return jsonify(suggest_images(name))


@app.route("/api/artist-images/file")
def get_artist_image_file():
    data, mime = fetch_image(request.args.get("url", ""))
    return Response(data, mimetype=mime, headers={"Cache-Control": "private, max-age=86400"})


# ── Catalogue: Venues ─────────────────────────────────────────────────────────


@app.route("/api/venues-catalogue", methods=["GET"])
def get_venues_catalogue():
    """
    Returns catalogue venues merged with venue/city pairs derived from events.
    Event-derived entries without a catalogue record are returned as stubs
    (id=None, derived=True) so the frontend can display and optionally save them.
    """
    result = [v if v["id"] else {**v, "derived": True} for v in all_known_venues(current_user().id)]
    return jsonify(result)


@app.route("/api/venues-catalogue", methods=["POST"])
def create_venue_route():
    """Returns the existing entry if the venue is already in the catalogue."""
    venue, created = create_venue(json_body())
    return jsonify(venue.to_dict()), 201 if created else 200


@app.route("/api/venues-catalogue/<vid>", methods=["PUT"])
def update_venue_route(vid):
    return jsonify(update_venue(vid, json_body()).to_dict())


@app.route("/api/venues-catalogue/<vid>", methods=["DELETE"])
def delete_venue_route(vid):
    require_admin()
    delete_venue(vid)
    return jsonify({"ok": True})


# ── Coordinates ───────────────────────────────────────────────────────────────
# Shared like the rest of the catalogue, see `geocoding.py`.


@app.route("/api/venue-locations", methods=["GET"])
def get_venue_locations():
    """Coordinates of all venues in the own events."""
    venues = known_names(list_events(current_user().id))[1]
    return jsonify(geocoding.venue_locations((name, city) for name, city in venues if city))


@app.route("/api/venues-catalogue/<vid>/locate", methods=["POST"])
def locate_venue_route(vid):
    return jsonify(geocoding.locate_venue(vid))


@app.route("/api/venues-catalogue/<vid>/location", methods=["PUT"])
def place_venue_route(vid):
    return jsonify(geocoding.place_venue(vid, json_body()))


@app.route("/api/venues-catalogue/<vid>/location", methods=["DELETE"])
def remove_location_route(vid):
    return jsonify(geocoding.remove_location(vid))


@app.route("/api/city-locations", methods=["POST"])
def get_city_locations():
    """Only what is known already; a POST because of the long list."""
    return jsonify(geocoding.known_cities(json_body().get("cities")))


@app.route("/api/city-locations/locate", methods=["POST"])
def locate_city_route():
    return jsonify(geocoding.locate_city(json_body().get("city")))


# ── Database (admins) ─────────────────────────────────────────────────────────


@app.route("/api/catalogue/duplicates", methods=["GET"])
def get_duplicates():
    require_admin()
    return jsonify(list_duplicates())


@app.route("/api/catalogue/merge", methods=["POST"])
def merge_catalogue():
    require_admin()
    data = json_body()
    kind, remove = data.get("kind"), _id_list(data.get("remove"))
    if kind not in ("artist", "venue") or not remove:
        raise ApiError(400, "Ungültige Anfrage")
    merge_entries(kind, _text_field(data, "keep"), remove)
    return jsonify({"ok": True})


@app.route("/api/admin/storage", methods=["GET"])
def get_storage():
    require_admin()
    return jsonify(storage_info())


# ── Key-Value sync store ──────────────────────────────────────────────────────
# Per-account key-value store for client state that should sync across devices:
# ratings, notifications, location settings. The frontend uses the keys
# "ratings", "notifications" and "location"; the server only looks into
# "ratings", to keep up with renamed artists. Older clients still write
# "venueCache", which the next start moves to the venues.


def _kv_key(key: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", key):
        raise ApiError(404, "Nicht gefunden")
    return key


@app.route("/api/kv/<key>", methods=["GET"])
def get_kv_route(key):
    val = get_user_kv(current_user().id, _kv_key(key))
    if val is None:
        return jsonify(None), 404
    return jsonify(val)


@app.route("/api/kv/<key>", methods=["PUT"])
def set_kv_route(key):
    data = request.get_json(silent=True)
    # "notifications" is a list, everything else an object.
    if not isinstance(data, list if key == "notifications" else dict):
        raise ApiError(400, "Ungültige Daten")
    if key == "ratings":
        set_ratings(current_user().id, data)
    else:
        set_user_kv(current_user().id, _kv_key(key), data)
    return jsonify({"ok": True})


@app.route("/api/kv/ratings", methods=["PATCH"])
def patch_ratings_route():
    """Only the changed ratings, so a device with outdated data overwrites nothing."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict) or not all(isinstance(v, dict) for v in data.values()):
        raise ApiError(400, "JSON-Objekt erwartet")
    set_ratings(current_user().id, data, partial=True)
    return jsonify({"ok": True})


# ── Eventim API Proxy ────────────────────────────────────────────────────────
# Routes as proxy to avoid CORS issues in the browser.


@app.route("/api/eventim/artist-search")
def eventim_artist_search():
    """
    Search Eventim for an artist by name — returns unique attraction names
    so the frontend can confirm which Eventim artist name matches a local artist.
    Query params: q (required)
    """
    q = request.args.get("q", "").strip()
    if not q:
        return jsonify({"error": "Suchbegriff fehlt"}), 400
    data, status = eventim.search_artists(q)
    return jsonify(data), status


@app.route("/api/eventim/artist-events")
def eventim_artist_events():
    """
    Fetch upcoming concerts for a specific Eventim artist name.
    Query params: name (required), page (default 1)
    """
    name = request.args.get("name", "").strip()
    if not name:
        return jsonify({"error": "Name fehlt"}), 400
    data, status = eventim.artist_events(name, request.args.get("page", "1"))
    return jsonify(data), status


@app.route("/api/eventim/search")
def eventim_search():
    """
    Search Eventim for concerts by artist name.
    Query params: q (required), page (default 1)
    """
    q = request.args.get("q", "").strip()
    if not q:
        return jsonify({"error": "Suchbegriff fehlt"}), 400
    data, status = eventim.search_tours(q, request.args.get("page", "1"))
    return jsonify(data), status


@app.route("/api/eventim/prices")
def eventim_prices():
    """
    Get min ticket price for a product.
    Query params:
      product_id – Eventim productId
      city       – city name (uppercase)
      date       – YYYY-MM-DD
    """
    product_id = request.args.get("product_id", "")
    city = request.args.get("city", "BERLIN").upper()
    date = request.args.get("date", "")
    if not product_id or not date:
        return jsonify({"error": "Parameter fehlen"}), 400
    data, status = eventim.min_prices(product_id, city, date)
    return jsonify(data), status


# ── Background jobs ────────────────────────────────────────────────────────────
# Here and not below, so that it also runs under a WSGI server.

tour_watch.start(app, script=__name__ == "__main__")
push.start(app, script=__name__ == "__main__")


if __name__ == "__main__":
    # Debug defaults to on for local development (auto-reload + verbose errors).
    # In containers set KP_DEBUG=0: waitress then serves the app from a single
    # process (SQLite has one writer, the login throttle lives in memory).
    debug = os.environ.get("KP_DEBUG", "1") not in ("0", "false", "False")
    port = int(os.environ.get("PORT", "5000"))
    if debug:
        # The Werkzeug debugger answers its requests before Flask's before_request
        # hooks run, i.e. it bypasses the login and would offer a remote Python
        # console. Never enable it when a password is set.
        app.run(
            host="0.0.0.0",
            port=port,
            debug=True,
            use_reloader=True,
            use_debugger=not auth_enabled(app),
        )
    else:
        import logging
        import signal
        import sys

        from waitress import serve

        # INFO shows "Serving on ..."; waitress does not log single requests.
        logging.getLogger("waitress").setLevel(logging.INFO)
        # As PID 1 in a container Python would ignore SIGTERM. waitress catches
        # SystemExit and gives running requests up to 5 seconds to finish.
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        serve(
            app,
            host="0.0.0.0",
            port=port,
            threads=8,
            # auth.py reads X-Forwarded-For/-Proto and decides itself whom to trust;
            # waitress would remove both by default.
            clear_untrusted_proxy_headers=False,
            # Twice Flask's own limit, so that slightly too large uploads still get
            # the German error message; anything above is refused early.
            max_request_body_size=2 * app.config["MAX_CONTENT_LENGTH"],
        )
