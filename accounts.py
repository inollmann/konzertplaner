"""API for the own account and, for admins, for managing accounts."""

import secrets
from datetime import UTC, datetime

from flask import Blueprint, current_app, g, jsonify, request
from werkzeug.security import generate_password_hash

import db
from auth import (
    auth_enabled,
    check_credentials,
    current_user,
    hash_token,
    require_admin,
    throttle_message,
    user_json,
)
from validation import ApiError, check_name, check_new_password, check_username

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
    if value is None:
        return None
    if value.tzinfo is None:  # SQLite returns naive UTC values
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat(timespec="seconds")


# ── Own account ───────────────────────────────────────────────────────────────


@account_bp.route("/api/account", methods=["PUT"])
def update_account():
    data = json_body()
    name = check_name(data["name"]) if "name" in data else None
    username = check_username(data["username"]) if "username" in data else None
    return jsonify(user_json(db.update_account(current_user().id, name, username)))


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


# ── Account management (admins) ───────────────────────────────────────────────


@admin_bp.route("/api/users", methods=["GET"])
def list_users():
    return jsonify(
        [
            {
                **user_json(user),
                "disabled": user.disabled,
                "created_at": _iso(user.created_at),
                "last_seen": _iso(last_seen),
                "event_count": event_count,
            }
            for user, last_seen, event_count in db.list_users()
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
    db.delete_user(user_id, acting_id=current_user().id)
    return jsonify({"ok": True})


def _create_link(user_id: str | None = None) -> dict:
    """Only the hash is stored, so the link can be shown just this once."""
    token = secrets.token_urlsafe(32)
    invite = db.create_user_invite(hash_token(token), user_id)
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
