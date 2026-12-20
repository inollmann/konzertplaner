import base64
import json
import os
import re
from pathlib import Path

from flask import Flask, Response, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

from accounts import account_bp, admin_bp, json_body
from auth import auth_enabled, current_user, init_auth, require_admin
from concert import Artist, Event, Festival, Tour, Venue
from db import (
    create_event,
    create_image,
    delete_artist_db,
    delete_event,
    delete_venue_db,
    get_artist,
    get_event,
    get_image,
    get_kv,
    get_user_kv,
    get_venue,
    init_db,
    leave_event,
    list_artists,
    list_directory,
    list_events,
    list_venues,
    set_event_shares,
    set_event_tags,
    set_kv,
    set_user_kv,
    update_event,
    upsert_artist,
    upsert_venue,
)
from validation import ApiError, clean_image_id, clean_tags, clean_text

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


def _event_json(ev: Event) -> dict:
    return {**ev.to_dict(), **ev.meta}


def all_known_bands(user_id: str) -> list[str]:
    """Artist/band names from catalogue + visible events, deduplicated & sorted."""
    names: set[str] = {a.name for a in list_artists(user_id)}
    for ev in list_events(user_id):
        if isinstance(ev, Tour):
            if isinstance(ev.artist, list):
                names.update(ev.artist)
            else:
                names.add(ev.artist)
            names.update(ev.support)
        elif isinstance(ev, Festival):
            names.update(ev.bands_to_watch)
    return sorted(names, key=str.casefold)


def all_known_venues(user_id: str) -> list[dict]:
    """All venues from catalogue + visible events, deduplicated."""
    seen: dict[str, dict] = {}
    for v in list_venues():
        key = f"{v.name.lower()}|{v.city.lower()}"
        seen[key] = {"id": v.id, "name": v.name, "city": v.city}
    for ev in list_events(user_id):
        if isinstance(ev, Tour):
            for c in ev.concerts:
                key = f"{c.venue.lower()}|{c.city.lower()}"
                if key not in seen:
                    seen[key] = {"id": None, "name": c.venue, "city": c.city}
        elif isinstance(ev, Festival):
            key = f"{ev.venue.lower()}|{ev.city.lower()}"
            if key not in seen:
                seen[key] = {"id": None, "name": ev.venue, "city": ev.city}
    return sorted(seen.values(), key=lambda x: x["name"].casefold())


# ── SPA ───────────────────────────────────────────────────────────────────────


def _import_invite(code: str) -> Event:
    """Decode an event invite link and save it as an event of the own account."""
    try:
        invite = json.loads(base64.urlsafe_b64decode(code.encode("utf-8")).decode("utf-8"))
        if not isinstance(invite, dict):
            raise ValueError
    except ValueError as e:
        raise ApiError(400, "Import fehlgeschlagen: ungültiger Einladungscode") from e
    if invite.get("v") != 2:
        raise ApiError(400, "Unbekannte Einladungsversion")

    entries = invite.get("c")
    entries = [c for c in entries if isinstance(c, dict)] if isinstance(entries, list) else []
    if invite.get("t", "tour") == "tour":
        payload = {
            "event_type": "tour",
            "artist": invite.get("a") or [],
            "tour_name": invite.get("n", "Tour"),
            "support": invite.get("s"),
            "concerts": [
                {
                    "date": c.get("d"),
                    "city": c.get("y"),
                    "venue": c.get("v"),
                    "price": c.get("p"),
                    "end_date": c.get("e"),
                }
                for c in entries
            ],
        }
    else:
        first = entries[0] if entries else {}
        payload = {
            "event_type": "festival",
            "name": invite.get("n"),
            "city": first.get("y"),
            "venue": first.get("v"),
            "date": first.get("d"),
            "end_date": entries[-1].get("d") if len(entries) > 1 else first.get("e"),
            "time": invite.get("tm"),
            "ticket_link": invite.get("tk"),
            "bands_to_watch": invite.get("bw"),
            "tags": invite.get("tg"),
            "comment": invite.get("cm"),
        }
    return create_event(payload, current_user().id)


@app.route("/invite/<eid>/<code>")
def handle_invite(eid, code):
    """Handle invite URL - import and redirect to events."""
    try:
        _import_invite(code)
    except ApiError as e:
        return e.message, e.status
    return """
        <!DOCTYPE html>
        <html>
        <head>
            <meta http-equiv="refresh" content="0;url=/">
            <script>localStorage.setItem('invite_success', 'Event wurde importiert!');</script>
        </head>
        <body>
            <p>Event wird importiert... <a href="/">Weiter</a></p>
        </body>
        </html>
    """


@app.route("/")
def index():
    return send_from_directory(str(BASE_DIR / "static"), "index.html")


@app.route("/service-worker.js")
def service_worker():
    return send_from_directory(str(BASE_DIR / "static"), "service-worker.js")


@app.route("/design-tool")
def design_tool():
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
    return jsonify([_event_json(e) for e in list_events(current_user().id)])


@app.route("/api/events", methods=["POST"])
def create_event_route():
    return jsonify(_event_json(create_event(json_body(), current_user().id))), 201


@app.route("/api/events/<eid>", methods=["PUT"])
def update_event_route(eid):
    return jsonify(_event_json(update_event(eid, current_user().id, json_body())))


@app.route("/api/events/<eid>", methods=["DELETE"])
def delete_event_route(eid):
    delete_event(eid, current_user().id)
    return jsonify({"ok": True})


@app.route("/api/events/<eid>/tags", methods=["PUT"])
def set_tags_route(eid):
    data = json_body()
    concert_id, tags = data.get("concert_id"), data.get("tags")
    if not isinstance(tags, list) or not (concert_id is None or isinstance(concert_id, str)):
        raise ApiError(400, "Ungültige Tags")
    return jsonify(
        _event_json(set_event_tags(eid, current_user().id, concert_id, clean_tags(tags)))
    )


@app.route("/api/events/<eid>/shares", methods=["PUT"])
def set_shares_route(eid):
    entries = json_body().get("shares")
    if not isinstance(entries, list):
        raise ApiError(400, "Ungültige Freigaben")
    shares: dict[str, bool] = {}
    for entry in entries:
        if not (
            isinstance(entry, dict)
            and isinstance(entry.get("user_id"), str)
            and isinstance(entry.get("can_edit", False), bool)
        ):
            raise ApiError(400, "Ungültige Freigaben")
        shares[entry["user_id"]] = entry.get("can_edit", False)
    return jsonify(_event_json(set_event_shares(eid, current_user().id, shares)))


@app.route("/api/events/<eid>/share", methods=["DELETE"])
def leave_event_route(eid):
    leave_event(eid, current_user().id)
    return jsonify({"ok": True})


@app.route("/api/directory", methods=["GET"])
def get_directory():
    """Other active accounts, as targets for sharing."""
    if not auth_enabled(app):
        return jsonify([])
    return jsonify([{"id": u.id, "name": u.name} for u in list_directory(current_user().id)])


@app.route("/api/events/<eid>/invite", methods=["GET"])
def get_event_invite(eid):
    """Generate an invitation link for an event."""
    ev = get_event(eid, current_user().id)
    if not ev:
        return jsonify({"error": "Event nicht gefunden"}), 404

    # Handle artist as list (for co-headlining) or string (backward compatibility)
    artist_for_invite = ev.artist if ev.event_type == "tour" else ""  # type: ignore[attr-defined]
    if isinstance(artist_for_invite, list):
        artist_for_invite = artist_for_invite[0] if artist_for_invite else ""

    # Build concerts list based on event type
    if ev.event_type == "tour":
        concerts_list = [
            {
                "d": c.date,
                "y": c.city,
                "v": c.venue,
                "p": c.price,
                "e": c.end_date,
                "tm": c.time,
                "tg": c.tags,
                "tk": c.ticket_link,
            }
            for c in ev.concerts  # type: ignore[attr-defined]
        ]
        invite_data = {
            "v": 2,
            "t": ev.event_type,
            "n": "",
            "a": artist_for_invite,
            "s": ev.support,  # type: ignore[attr-defined]
            "c": concerts_list,
            "cm": ev.comment,
        }
    else:  # festival
        concerts_list = [
            {
                "d": ev.date,  # type: ignore[attr-defined]
                "y": ev.city,  # type: ignore[attr-defined]
                "v": ev.venue,  # type: ignore[attr-defined]
                "p": ev.price,  # type: ignore[attr-defined]
                "e": ev.end_date,  # type: ignore[attr-defined]
            }
        ]
        invite_data = {
            "v": 2,
            "t": ev.event_type,
            "n": ev.name,
            "a": "",
            "s": [],
            "c": concerts_list,
            "tm": ev.time,  # type: ignore[attr-defined]
            "tk": ev.ticket_link,  # type: ignore[attr-defined]
            "bw": ev.bands_to_watch,  # type: ignore[attr-defined]
            "tg": ev.tags,  # type: ignore[attr-defined]
            "cm": ev.comment,
        }

    # Encode as base64 URL- safe string
    json_str = json.dumps(invite_data, separators=(",", ":"))
    encoded = base64.urlsafe_b64encode(json_str.encode("utf-8")).decode("utf-8")

    # Generate the invite URL
    invite_url = f"/invite/{eid}/{encoded}"

    return jsonify(
        {
            "invite_url": invite_url,
            "event_name": ev.name if ev.event_type == "festival" else artist_for_invite,
        }
    )


@app.route("/api/invite/import", methods=["POST"])
def import_event_invite():
    """Import an event from an invitation code or a full invite URL."""
    code = json_body().get("code")
    code = code.strip() if isinstance(code, str) else ""
    if not code:
        raise ApiError(400, "Kein Einladungscode angegeben")
    ev = _import_invite(code.split("/")[-1])
    return jsonify({"ok": True, "event_id": ev.id, "event": _event_json(ev)})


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
    cat_names = {a.name.casefold() for a in artists}
    result = [a.to_dict() for a in artists]
    for name in all_known_bands(user_id):
        if name.casefold() not in cat_names:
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


def _apply_artist(a: Artist, data: dict) -> Artist:
    if "name" in data or not a.name:
        a.name = clean_text(data.get("name"))
        if not a.name:
            raise ApiError(400, "Der Name fehlt")
    for key in ("logo", "logo_mono", "photo"):
        if key in data:
            setattr(a, key, clean_image_id(data[key]))
    for key in ("eventim_name", "eventim_id"):
        if key in data:
            value = data[key]
            setattr(a, key, clean_text(str(value) if isinstance(value, int) else value) or None)
    if "followed" in data:
        a.followed = bool(data["followed"])
    return a


@app.route("/api/artists", methods=["POST"])
def create_artist():
    a = upsert_artist(_apply_artist(Artist(name=""), json_body()), current_user().id)
    return jsonify(a.to_dict()), 201


@app.route("/api/artists/<aid>", methods=["PUT"])
def update_artist(aid):
    user_id = current_user().id
    a = get_artist(aid, user_id)
    if not a:
        raise ApiError(404, "Künstler nicht gefunden")
    return jsonify(upsert_artist(_apply_artist(a, json_body()), user_id).to_dict())


@app.route("/api/artists/<aid>", methods=["DELETE"])
def delete_artist(aid):
    require_admin()
    if not delete_artist_db(aid):
        raise ApiError(404, "Künstler nicht gefunden")
    return jsonify({"ok": True})


# ── Catalogue: Venues ─────────────────────────────────────────────────────────


@app.route("/api/venues-catalogue", methods=["GET"])
def get_venues_catalogue():
    """
    Returns catalogue venues merged with venue/city pairs derived from events.
    Event-derived entries without a catalogue record are returned as stubs
    (id=None, derived=True) so the frontend can display and optionally save them.
    """
    venues = list_venues()
    cat_keys = {f"{v.name.casefold()}|{v.city.casefold()}" for v in venues}
    result = [v.to_dict() for v in venues]
    for ev in list_events(current_user().id):
        pairs = []
        if isinstance(ev, Tour):
            pairs = [(c.venue, c.city) for c in ev.concerts if c.venue]
        elif isinstance(ev, Festival):
            if ev.venue:
                pairs = [(ev.venue, ev.city)]
        for name, city in pairs:
            key = f"{name.casefold()}|{city.casefold()}"
            if key not in cat_keys:
                cat_keys.add(key)
                result.append({"id": None, "name": name, "city": city, "derived": True})
    result.sort(key=lambda x: (x["name"].casefold(), x["city"].casefold()))
    return jsonify(result)


def _apply_venue(v: Venue, data: dict) -> Venue:
    if "name" in data or not v.name:
        v.name = clean_text(data.get("name"))
        if not v.name:
            raise ApiError(400, "Der Name fehlt")
    if "city" in data:
        v.city = clean_text(data["city"])
    return v


@app.route("/api/venues-catalogue", methods=["POST"])
def create_venue():
    return jsonify(upsert_venue(_apply_venue(Venue(name=""), json_body())).to_dict()), 201


@app.route("/api/venues-catalogue/<vid>", methods=["PUT"])
def update_venue(vid):
    v = get_venue(vid)
    if not v:
        raise ApiError(404, "Venue nicht gefunden")
    return jsonify(upsert_venue(_apply_venue(v, json_body())).to_dict())


@app.route("/api/venues-catalogue/<vid>", methods=["DELETE"])
def delete_venue(vid):
    require_admin()
    if not delete_venue_db(vid):
        raise ApiError(404, "Venue nicht gefunden")
    return jsonify({"ok": True})


# ── Key-Value sync store ──────────────────────────────────────────────────────
# Per-account key-value store for client state that should sync across devices:
# ratings, notifications, location settings. The frontend uses the keys
# "ratings", "notifications", "location", "venueCache"; the server is
# intentionally agnostic about the value shape.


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
    if not isinstance(data, dict):
        raise ApiError(400, "JSON-Objekt erwartet")
    set_user_kv(current_user().id, _kv_key(key), data)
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


# ── GitHub repo-update check ────────────────────────────────────────────
# Returns the latest commit on the repo's main branch and whether the
# running app is behind. The upstream result is cached in the KV store
# for 10 minutes so we stay well within GitHub's unauthenticated rate
# limit (60 req/h per IP). The running commit is read from the local
# .git dir — available in dev and via the read-only .git bind-mount in
# Docker (no `git` binary required).

_GITHUB_API = "https://api.github.com"
_REPO_OWNER = "inollmann"
_REPO_NAME = "konzertplaner"
_REPO_BRANCH = "main"
_GITHUB_HEADERS = {
    "User-Agent": "konzertplaner",
    "Accept": "application/vnd.github+json",
}


def _read_git_sha() -> str | None:
    """Return the HEAD commit SHA of the local checkout, or None if it
    cannot be determined. Tries `git rev-parse` first (dev), then falls
    back to parsing .git directly (Docker, no git binary)."""
    import subprocess

    try:
        r = subprocess.run(
            ["git", "-C", str(BASE_DIR), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=3,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    except Exception:
        pass
    # Fallback: parse .git directly (works without the git binary, e.g.
    # inside the Docker image where .git is bind-mounted read-only).
    git_dir = BASE_DIR / ".git"
    if not git_dir.exists():
        return None
    try:
        head_file = git_dir / "HEAD"
        ref = head_file.read_text().strip()
        if ref.startswith("ref:"):
            ref_path = ref.split(" ", 1)[1]
            loose = git_dir / ref_path
            if loose.exists():
                return loose.read_text().strip()
            packed = git_dir / "packed-refs"
            if packed.exists():
                for line in packed.read_text().splitlines():
                    if line.endswith(" " + ref_path):
                        return line.split()[0]
        else:
            return ref
    except Exception:
        return None
    return None


CURRENT_SHA: str | None = _read_git_sha()


def _github_get(path: str) -> tuple[dict | list, int]:
    """Fetch from the GitHub REST API, return (data, status_code). Uses
    `requests` when available (dev), `urllib` otherwise (Docker)."""
    url = f"{_GITHUB_API}{path}"
    if _REQUESTS_AVAILABLE:
        try:
            r = _requests.get(url, headers=_GITHUB_HEADERS, timeout=12)  # type: ignore[union-attr]
            if r.status_code != 200:
                try:
                    body = r.json()
                except Exception:
                    body = {"error": f"HTTP {r.status_code}", "detail": r.text[:300]}
                return body, r.status_code
            return r.json(), 200
        except Exception as e:
            return {"error": str(e)}, 502
    import urllib.request

    req = urllib.request.Request(url, headers=_GITHUB_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            return json.loads(r.read()), r.status
    except Exception as e:
        return {"error": str(e)}, 502


@app.route("/api/repo-update")
def repo_update():
    """Return the latest commit on the repo's main branch and whether the
    running app is behind it. The upstream result is cached in the KV
    store for 10 minutes to respect GitHub's rate limit."""
    from datetime import UTC, datetime

    cache = get_kv("repo-update") or {}
    now = datetime.now(UTC)
    fresh = False
    if cache.get("checked_at"):
        try:
            age = now - datetime.fromisoformat(cache["checked_at"])
            fresh = age.total_seconds() < 600
        except Exception:
            fresh = False
    if not fresh:
        data, status = _github_get(f"/repos/{_REPO_OWNER}/{_REPO_NAME}/commits/{_REPO_BRANCH}")
        if status != 200:
            return jsonify(data), status
        commit = data
        latest = {
            "sha": commit["sha"],
            "short_sha": commit["sha"][:7],
            "message": (commit["commit"]["message"] or "").splitlines()[0][:200],
            "author": commit["commit"]["author"]["name"],
            "date": commit["commit"]["author"]["date"],
            "url": f"https://github.com/{_REPO_OWNER}/{_REPO_NAME}/commit/{commit['sha']}",
        }
        cache = {
            "latest": latest,
            "repo_url": f"https://github.com/{_REPO_OWNER}/{_REPO_NAME}",
            "commits_url": f"https://github.com/{_REPO_OWNER}/{_REPO_NAME}/commits/{_REPO_BRANCH}",
            "checked_at": now.isoformat(),
        }
        set_kv("repo-update", cache)
    payload = dict(cache)
    payload["current_sha"] = CURRENT_SHA
    payload["behind"] = bool(CURRENT_SHA) and CURRENT_SHA != cache["latest"]["sha"]
    return jsonify(payload)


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
