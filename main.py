import hashlib
import json
import os
import re
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

from accounts import account_bp, admin_bp, json_body
from artist_images import fetch_image, suggest_images
from auth import auth_enabled, current_user, init_auth, require_admin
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
    get_user_kv,
    list_directory,
    set_user_kv,
    storage_info,
)
from events import (
    accept_ticket_request,
    add_members,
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
)
from setlists import FESTIVAL_MINUTES, choose_band, event_setlists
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
from validation import ApiError, clean_note, clean_tags

BASE_DIR = Path(__file__).parent

ALLOWED_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}

app = Flask(
    __name__,
    static_folder=str(BASE_DIR / "static"),
    static_url_path="/static",
)

app.config["MAX_CONTENT_LENGTH"] = 32 * 1024 * 1024

init_db()
init_auth(app, os.environ.get("KP_PASSWORD"))
app.register_blueprint(account_bp)
app.register_blueprint(admin_bp)


def allowed_file(fn: str) -> bool:
    return "." in fn and fn.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS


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


@app.after_request
def set_security_headers(response: Response):
    response.headers["X-Content-Type-Options"] = "nosniff"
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
    digest = hashlib.sha256()
    for path in sorted([static / "index.html", *static.glob("*.css"), *static.glob("js/*.js")]):
        digest.update(path.name.encode() + b"\0" + path.read_bytes())
    script = (static / "service-worker.js").read_text(encoding="utf-8")
    script = script.replace("konzertplaner-dev", f"konzertplaner-{digest.hexdigest()[:16]}")
    return Response(script, mimetype="text/javascript", headers={"Cache-Control": "no-cache"})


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
    """Serve an image stored in the DB by UUID."""
    img = get_image(img_id, current_user().id)
    if not img:
        raise ApiError(404, "Bild nicht gefunden")
    return Response(img.data, mimetype=img.mime)


_IMAGE_MIME = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}


def _save_upload(field: str, kind: str):
    f = request.files.get(field)
    if not f or not f.filename:
        raise ApiError(400, "Keine Datei")
    if not allowed_file(f.filename):
        raise ApiError(400, "Dateityp nicht erlaubt")
    mime = _IMAGE_MIME[f.filename.rsplit(".", 1)[1].lower()]
    img_id = create_image(f.read(), kind, mime, f.filename, owner_id=current_user().id)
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


@app.route("/api/eventim/artist-search")
def eventim_artist_search():
    """
    Search Eventim for an artist by name — returns unique attraction names
    so the frontend can confirm which Eventim artist name matches a local artist.
    Query params: q (required), top (default 10)
    """
    q = request.args.get("q", "").strip()
    if not q:
        return jsonify({"error": "Suchbegriff fehlt"}), 400
    data, status = _eventim_get(
        "/websearch/search/api/exploration/v1/products",
        {
            "webId": "web__eventim-de",
            "language": "de",
            "page": "1",
            "top": "50",  # larger set for better name matching
            "search_term": q,
            "categories": "Konzerte",
            # NOTE: no in_stock filter — sold-out events still show artist info
        },
    )
    if "error" in data:
        return jsonify(data), status

    # Collect unique artist names from two sources:
    # 1. attractions[] field (large/verified artists)
    # 2. product name itself (small artists often appear here without attractions)
    seen: dict[str, dict] = {}
    q_lower = q.lower()

    def _add(name: str, group_id: str):
        key = name.lower()
        if not name:
            return
        if key not in seen:
            seen[key] = {"name": name, "group_id": group_id, "event_count": 0}
        seen[key]["event_count"] += 1

    for p in data.get("products", []):  # type: ignore[union-attr]
        gid = p.get("productGroupId", "")  # type: ignore[union-attr]
        atts = p.get("attractions", [])  # type: ignore[union-attr]
        if atts:
            for att in atts:
                _add(att.get("name", ""), gid)  # type: ignore[union-attr]
        else:
            # No attractions — use product name if it looks like an artist search hit
            pname = p.get("name", "")  # type: ignore[union-attr]
            if pname and q_lower in pname.lower():
                _add(pname, gid)

    # Sort: exact match first, then starts-with, then by event count
    def _rank(item):
        n = item["name"].lower()
        if n == q_lower:
            return (0, -item["event_count"])
        if n.startswith(q_lower):
            return (1, -item["event_count"])
        if q_lower in n:
            return (2, -item["event_count"])
        return (3, -item["event_count"])

    artists_list = sorted(seen.values(), key=_rank)
    return jsonify({"artists": artists_list[:15], "total": len(seen)})


@app.route("/api/eventim/artist-events")
def eventim_artist_events():
    """
    Fetch upcoming concerts for a specific Eventim artist name.
    Query params: name (required), page (default 1)
    """
    name = request.args.get("name", "").strip()
    page = request.args.get("page", "1")
    if not name:
        return jsonify({"error": "Name fehlt"}), 400
    today = __import__("datetime").date.today().isoformat()
    name_lower = name.casefold()
    try:
        start_page = int(page)
    except ValueError:
        start_page = 1
    exact: list[dict] = []
    partial: list[dict] = []
    data: dict | list = {}
    for pg in range(start_page, start_page + 3):
        data, status = _eventim_get(
            "/websearch/search/api/exploration/v1/products",
            {
                "webId": "web__eventim-de",
                "language": "de",
                "page": str(pg),
                "top": "50",
                "search_term": name,
                "categories": "Konzerte",
                # no in_stock filter — artist may have future sold-out events
                # KEIN date_from: der Parameter schaltet die Relevanz-Sortierung ab,
                # echte Treffer rutschen dann von Seite 1 → Filter unten in Python.
            },
        )
        if "error" in data:
            return jsonify(data), status

        # Relevanz-Sortierung: echte Treffer stehen vorne → Abbruch bei erster Seite ohne Treffer
        found = False
        for p in data.get("products", []):  # type: ignore[union-attr]
            atts = [a["name"] for a in p.get("attractions", [])]  # type: ignore[union-attr]
            is_exact = any(a.casefold() == name_lower for a in atts)
            if not is_exact and not any(name_lower in a.casefold() for a in atts):
                continue
            found = True
            live = p.get("typeAttributes", {}).get("liveEntertainment", {})
            loc = live.get("location", {})
            start = live.get("startDate", "")
            if start[:10] < today:
                continue
            (exact if is_exact else partial).append(
                {
                    "productId": p.get("productId"),  # type: ignore[union-attr]
                    "name": p.get("name", ""),  # type: ignore[union-attr]
                    "date": start[:10] if start else "",
                    "time": start[11:16] if len(start) > 10 else "",
                    "city": loc.get("city", ""),
                    "venue": loc.get("name", ""),
                    "link": p.get("link", ""),  # type: ignore[union-attr]
                    "inStock": p.get("inStock", False),  # type: ignore[union-attr]
                    "attractions": atts,
                }
            )
        total_pages = data.get("totalPages", 1)  # type: ignore[union-attr]
        if not found or pg >= total_pages:
            break
    # Exakter Treffer verdrängt Teilstring-Treffer; Teilstring nur als Fallback
    concerts = exact or partial
    concerts.sort(key=lambda c: (c["date"], c["time"]))
    return jsonify(
        {
            "artist": name,
            "concerts": concerts,
            "total": len(concerts),
            "page": data.get("page", 1),  # type: ignore[union-attr]
            "totalPages": data.get("totalPages", 1),  # type: ignore[union-attr]
        }
    )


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


@app.route("/api/events/<eid>/note", methods=["PUT"])
def set_note_route(eid):
    note = json_body().get("note")
    if not isinstance(note, str):
        raise ApiError(400, "Ungültige Notiz")
    return jsonify(event_json(set_event_note(eid, current_user().id, clean_note(note))))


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


@app.route("/api/events/<eid>/members", methods=["POST"])
def add_members_route(eid):
    user_ids = _id_list(json_body().get("user_ids"))
    return jsonify(event_json(add_members(eid, current_user().id, user_ids)))


@app.route("/api/events/<eid>/merge", methods=["POST"])
def merge_event_route(eid):
    source = _text_field(json_body(), "from")
    return jsonify(event_json(merge_event(eid, source, current_user().id)))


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
# "ratings", "notifications", "location", "venueCache"; the server only
# looks into "ratings", to keep up with renamed artists.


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
# Uses requests library for proper session handling, cookie support,
# and automatic decompression which urllib lacks.

try:
    import requests as _requests  # type: ignore[import]

    _REQUESTS_AVAILABLE = True
except ImportError:
    _REQUESTS_AVAILABLE = False

EVENTIM_BASE = "https://public-api.eventim.com"

# Full browser-like headers — Eventim checks Sec-Fetch-* and sec-ch-ua
EVENTIM_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "de-DE,de;q=0.9,en;q=0.8",
    # Accept-Encoding intentionally omitted — requests handles gzip/br automatically
    "Referer": "https://www.eventim.de/",
    "Origin": "https://www.eventim.de",
    "Connection": "keep-alive",
    # Sec-Fetch headers that Chrome sends automatically
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
    # Client hints
    "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
}

# Persistent session so cookies (e. g. consent) are preserved across requests
_session: "_requests.Session | None" = None  # type: ignore[valid-type]


def _get_session() -> "_requests.Session | None":  # type: ignore[valid-
    global _session
    if _REQUESTS_AVAILABLE and _session is None:
        _session = _requests.Session()  # type: ignore[union-attr]
        _session.headers.update(EVENTIM_HEADERS)
        # Prime the session: visit the main page once to pick up any cookies
        try:
            _session.get("https://www.eventim.de/", timeout=8)  # type: ignore[union-attr]
        except Exception:
            pass
    return _session


def _eventim_get(path: str, params: dict) -> tuple[dict | list, int]:
    """Fetch from Eventim public API, return (data, status_code)."""
    url = f"{EVENTIM_BASE}{path}"
    if _REQUESTS_AVAILABLE:
        sess = _get_session()
        try:
            r = sess.get(url, params=params, timeout=12)  # type: ignore[union-attr]
            # r.json() uses requests' built-in decompression — never touch raw bytes
            if r.status_code != 200:
                try:
                    body = r.json()
                except Exception:
                    body = {"error": f"HTTP {r.status_code}", "detail": r.text[:300]}
                return body, r.status_code
            return r.json(), 200
        except Exception as e:
            return {"error": str(e)}, 502
    else:
        # Fallback: urllib
        import urllib.parse
        import urllib.request

        qs = urllib.parse.urlencode(params, doseq=True)
        req = urllib.request.Request(f"{url}?{qs}", headers=EVENTIM_HEADERS)
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                return json.loads(r.read()), r.status
        except Exception as e:
            return {"error": str(e)}, 502


@app.route("/api/eventim/search")
def eventim_search():
    """
    Proxy: search Eventim for concerts by artist name.
    Query params:
      q       – search term (required)
      page    – page number (default 1)
    Returns filtered product list with relevant fields.
    """
    q = request.args.get("q", "").strip()
    page = request.args.get("page", "1")
    if not q:
        return jsonify({"error": "Suchbegriff fehlt"}), 400

    data, status = _eventim_get(
        "/websearch/search/api/exploration/v1/products",
        {
            "webId": "web__eventim-de",
            "language": "de",
            "page": page,
            "top": "50",
            "search_term": q,
            "categories": "Konzerte",
            "in_stock": "true",
        },
    )
    if "error" in data:
        return jsonify(data), status

    # Group products by attraction (artist) → tour- like structure
    # Each unique attraction+productGroupId combination = one "tour entry"
    tours: dict[str, dict] = {}
    for p in data.get("products", []):  # type: ignore[union-attr]
        attractions = p.get("attractions", [])  # type: ignore[union-attr]
        artist_name = attractions[0]["name"] if attractions else p.get("name", "")  # type: ignore[union-attr]
        group_id = p.get("productGroupId") or p.get("productId", "")  # type: ignore[union-attr]
        key = f"{artist_name}|{group_id}"

        live = p.get("typeAttributes", {}).get("liveEntertainment", {})
        location = live.get("location", {})
        start_raw = live.get("startDate", "")
        end_raw = live.get("endDate", "") or ""
        end_date = end_raw[:10] if end_raw[:10] != start_raw[:10] else ""
        cats = p.get("categories", []) or []  # type: ignore[union-attr]
        is_fest = any((c or {}).get("name") == "Festivals" for c in cats)

        concert_entry = {
            "productId": p.get("productId"),  # type: ignore[union-attr]
            "name": p.get("name", ""),  # type: ignore[union-attr]
            "date": start_raw[:10] if start_raw else "",
            "time": start_raw[11:16] if len(start_raw) > 10 else "",
            "city": location.get("city", ""),
            "venue": location.get("name", ""),
            "end_date": end_date,
            "attractions": [a.get("name", "") for a in attractions if a.get("name")],
            "link": p.get("link", ""),  # type: ignore[union-attr]
            "inStock": p.get("inStock", False),  # type: ignore[union-attr]
            "status": p.get("status", ""),  # type: ignore[union-attr]
        }

        if key not in tours:
            tours[key] = {
                "artist": artist_name,
                "tour_name": p.get("name", ""),  # type: ignore[union-attr]
                "group_id": group_id,
                "is_festival": False,
                "concerts": [],
            }
        if is_fest:
            tours[key]["is_festival"] = True
        tours[key]["concerts"].append(concert_entry)
        # Use shortest product name as tour name (usually the tour title)
        if len(p.get("name", "")) < len(tours[key]["tour_name"]):  # type: ignore[union-attr]
            tours[key]["tour_name"] = p.get("name", "")  # type: ignore[union-attr]

    tour_list = list(tours.values())
    for t in tour_list:
        t["concerts"].sort(key=lambda c: (c["date"], c["time"]))
    tour_list.sort(key=lambda t: (t["concerts"][0]["date"], t["concerts"][0]["time"]))
    result = {
        "tours": tour_list,
        "totalResults": data.get("totalResults", 0),  # type: ignore[union-attr]
        "page": data.get("page", 1),  # type: ignore[union-attr]
        "totalPages": data.get("totalPages", 1),  # type: ignore[union-attr]
    }
    return jsonify(result)


@app.route("/api/eventim/prices")
def eventim_prices():
    """
    Proxy: get min ticket price for a product.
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

    data, status = _eventim_get(
        "/travel/flexhub/prod/api/v2/min-prices/",
        {
            "city": city,
            "firstEventDate": date,
            "lastEventDate": date,
            "language": "de",
            "ids": product_id,
        },
    )
    return jsonify(data), status


if __name__ == "__main__":
    # Debug defaults to on for local development (auto-reload + verbose errors).
    # In containers set KP_DEBUG=0; the Werkzeug reloader is disabled when
    # debug is off so the process runs as a plain single-process server.
    debug = os.environ.get("KP_DEBUG", "1") not in ("0", "false", "False")
    port = int(os.environ.get("PORT", "5000"))
    # The Werkzeug debugger answers its requests before Flask's before_request
    # hooks run, i.e. it bypasses the login and would offer a remote Python
    # console. Never enable it when a password is set.
    app.run(
        host="0.0.0.0",
        port=port,
        debug=debug,
        use_reloader=debug,
        use_debugger=debug and not auth_enabled(app),
    )
