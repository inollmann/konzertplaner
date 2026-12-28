"""API for the own account and, for admins, for managing accounts."""

import secrets
from datetime import datetime

from flask import Blueprint, current_app, g, jsonify, request
from werkzeug.security import generate_password_hash

import calendar_feed
import db
import events
import ha_sensors
import push
from auth import (
    auth_enabled,
    check_credentials,
    current_user,
    hash_token,
    require_admin,
    throttle_message,
    user_json,
)
from validation import (
    ApiError,
    check_new_password,
    check_person_name,
    check_username,
    image_mime,
)

MAX_AVATAR = 2 * 1024 * 1024

account_bp = Blueprint("account", __name__)
admin_bp = Blueprint("admin", __name__)


def _require_accounts() -> None:
    """Accounts cannot be managed in local mode: nobody has proven who they are,
    and setting a password there would lock the operator out."""
    if not auth_enabled(current_app):
        raise ApiError(400, "Nur mit aktivierter Anmeldung verfügbar")


account_bp.before_request(_require_accounts)


@admin_bp.before_request
def _admins_only() -> None:
    # On the blueprint, so that no admin route can miss the check.
    require_admin()
    _require_accounts()


def json_body() -> dict:
    data = request.get_json()
    if not isinstance(data, dict):
        raise ApiError(400, "JSON-Objekt erwartet")
    return data


def _iso(value: datetime | None) -> str | None:
    return db.as_utc(value).isoformat(timespec="seconds") if value else None


# ── Own account ───────────────────────────────────────────────────────────────


@account_bp.route("/api/account", methods=["PUT"])
def update_account():
    data = json_body()
    fields = {
        key: check_person_name(data[key], label)
        for key, label in (("first_name", "Vorname"), ("last_name", "Nachname"))
        if key in data
    }
    if "username" in data:
        fields["username"] = check_username(data["username"])
    return jsonify(user_json(db.update_account(current_user().id, **fields)))


@account_bp.route("/api/account/avatar", methods=["POST"])
def upload_avatar():
    request.max_content_length = MAX_AVATAR + 64 * 1024  # plus the multipart overhead
    file = request.files.get("avatar")
    data = file.read() if file else b""
    if not data:
        raise ApiError(400, "Keine Datei")
    if len(data) > MAX_AVATAR:
        raise ApiError(413, "Das Bild ist zu groß (höchstens 2 MB).")
    mime = image_mime(data)
    if not mime:
        raise ApiError(400, "Bitte ein Bild im Format PNG, JPEG oder WebP wählen.")
    return jsonify(user_json(db.set_avatar(current_user().id, data, mime)))


@account_bp.route("/api/account/avatar", methods=["DELETE"])
def delete_avatar():
    return jsonify(user_json(db.set_avatar(current_user().id)))


@account_bp.route("/api/account/password", methods=["PUT"])
def change_password():
    data = json_body()
    new = check_new_password(data.get("new"))
    current = data.get("current")
    account = current_user()
    user, wait = check_credentials(account.username, current if isinstance(current, str) else "")
    if wait:
        response = jsonify({"error": throttle_message(wait)})
        response.headers["Retry-After"] = str(wait)
        return response, 429
    if not user:
        raise ApiError(400, "Das aktuelle Passwort ist falsch.")
    db.set_password(account.id, generate_password_hash(new), keep_session=g.session_id)
    return jsonify({"ok": True})


@account_bp.route("/api/account/sessions", methods=["GET"])
def list_sessions():
    return jsonify(
        [
            {
                "id": s.id,
                "user_agent": s.user_agent,
                "created_at": _iso(s.created_at),
                "last_seen": _iso(s.last_seen),
                "current": s.id == g.session_id,
            }
            for s in db.list_user_sessions(current_user().id)
        ]
    )


@account_bp.route("/api/account/sessions/<session_id>", methods=["DELETE"])
def delete_session(session_id):
    if not db.delete_user_session(current_user().id, session_id):
        raise ApiError(404, "Sitzung nicht gefunden")
    return jsonify({"ok": True})


# ── Push messages on this device ──────────────────────────────────────────────


@account_bp.route("/api/account/push", methods=["GET"])
def get_push():
    return jsonify(push.device_state(current_user().id, g.session_id))


@account_bp.route("/api/account/push", methods=["PUT"])
def subscribe_push():
    push.subscribe(current_user().id, g.session_id, json_body())
    return jsonify({"ok": True})


@account_bp.route("/api/account/push", methods=["DELETE"])
def unsubscribe_push():
    push.unsubscribe(g.session_id)
    return jsonify({"ok": True})


@account_bp.route("/api/account/push/kinds", methods=["PATCH"])
def set_push_kinds():
    """Which news the account wants on its devices; only the changed ones."""
    return jsonify(push.set_kinds(current_user().id, json_body()))


@account_bp.route("/api/account/push/test", methods=["POST"])
def test_push():
    push.send_test(current_user().id, g.session_id)
    return jsonify({"ok": True})


# ── Access for Home Assistant ─────────────────────────────────────────────────


@account_bp.route("/api/account/homeassistant", methods=["GET"])
def get_ha_access():
    access = ha_sensors.get_access(current_user().id)
    return jsonify(
        {
            "active": access is not None,
            "created_at": _iso(access.created_at) if access else None,
            "last_used_at": _iso(access.last_used_at) if access else None,
        }
    )


@account_bp.route("/api/account/homeassistant", methods=["POST"])
def create_ha_access():
    """Only the hash is stored, so the token can be shown just this once."""
    token = secrets.token_urlsafe(32)
    ha_sensors.set_access(current_user().id, hash_token(token))
    return jsonify({"token": token}), 201


@account_bp.route("/api/account/homeassistant", methods=["DELETE"])
def delete_ha_access():
    ha_sensors.delete_access(current_user().id)
    return jsonify({"ok": True})


# ── Calendar subscription ─────────────────────────────────────────────────────


@account_bp.route("/api/account/calendar", methods=["GET"])
def get_calendar():
    return jsonify(calendar_feed.get_feed(current_user().id))


@account_bp.route("/api/account/calendar", methods=["POST"])
def renew_calendar():
    """Create the link or replace it by a new one."""
    return jsonify(calendar_feed.renew_feed(current_user().id))


@account_bp.route("/api/account/calendar", methods=["PATCH"])
def set_calendar_kinds():
    return jsonify(calendar_feed.set_kinds(current_user().id, json_body()))


@account_bp.route("/api/account/calendar", methods=["DELETE"])
def remove_calendar():
    calendar_feed.remove_feed(current_user().id)
    return jsonify({"ok": True})


# ── Account management (admins) ───────────────────────────────────────────────


@admin_bp.route("/api/users", methods=["GET"])
def list_users():
    return jsonify(
        [
            {
                **user_json(user, person),
                "disabled": user.disabled,
                "created_at": _iso(user.created_at),
                "last_seen": _iso(last_seen),
                "event_count": event_count,
            }
            for user, person, last_seen, event_count in db.list_users()
        ]
    )


@admin_bp.route("/api/users/<user_id>", methods=["PUT"])
def update_user(user_id):
    disabled = json_body().get("disabled")
    if not isinstance(disabled, bool):
        raise ApiError(400, "Ungültige Angabe")
    user = db.set_user_disabled(user_id, disabled, acting_id=current_user().id)
    return jsonify({**user_json(user), "disabled": user.disabled})


@admin_bp.route("/api/users/<user_id>", methods=["DELETE"])
def delete_user(user_id):
    events.delete_user(user_id, acting_id=current_user().id)
    return jsonify({"ok": True})


def _create_link(user_id: str | None = None) -> dict:
    """Only the hash is stored, so the link can be shown just this once."""
    token = secrets.token_urlsafe(32)
    invite = db.create_user_invite(hash_token(token), user_id, created_by=current_user().id)
    return {"id": invite.id, "url": f"/join/{token}", "expires_at": _iso(invite.expires_at)}


@admin_bp.route("/api/users/<user_id>/reset", methods=["POST"])
def reset_user(user_id):
    link = _create_link(user_id)
    return jsonify({"url": link["url"], "expires_at": link["expires_at"]})


@admin_bp.route("/api/invites", methods=["GET"])
def list_invites():
    return jsonify(
        [
            {"id": i.id, "created_at": _iso(i.created_at), "expires_at": _iso(i.expires_at)}
            for i in db.list_user_invites()
        ]
    )


@admin_bp.route("/api/invites", methods=["POST"])
def create_invite():
    return jsonify(_create_link()), 201


@admin_bp.route("/api/invites/<invite_id>", methods=["DELETE"])
def delete_invite(invite_id):
    if not db.delete_user_invite(invite_id):
        raise ApiError(404, "Einladung nicht gefunden")
    return jsonify({"ok": True})
