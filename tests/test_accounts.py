"""Accounts: management, profile, invites, sessions, per-account state, KP_PASSWORD."""

import io
import re
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import update
from sqlmodel import select

import auth
import db
import main
from models import AppSecretRow, Image, User, UserInvite, UserSession

STATUS = "/api/auth/status"
PASSWORD = "ein-gutes-passwort"  # the one used by the `accounts` fixture


def is_logged_in(client):
    return client.get(STATUS).get_json()["authenticated"]


def join_form(**overrides):
    form = {"first_name": "Bob", "last_name": "Muster"} | {
        "username": "bob",
        "password": PASSWORD,
        "password2": PASSWORD,
    }
    return form | overrides


# ── Admin routes ──────────────────────────────────────────────────────────────


def test_admin_routes_refuse_normal_accounts(accounts):
    bob = accounts.join("bob")
    checked = 0
    for rule in main.app.url_map.iter_rules():
        if not rule.rule.startswith(
            ("/api/users", "/api/invites", "/api/admin", "/api/catalogue", "/design-tool")
        ):
            continue
        for method in rule.methods - {"OPTIONS", "HEAD"}:
            url = re.sub(r"<[^>]+>", accounts.ids["admin"], rule.rule)
            resp = bob.open(url, method=method, json={"disabled": True})
            assert resp.status_code == 403, (method, url)
            assert resp.get_json()["error"]
            checked += 1
    assert checked == 11


def test_list_users(accounts):
    bob = accounts.join("bob")
    bob.post("/api/events", json={"event_type": "festival", "name": "F"})
    admin, other = accounts.admin.get("/api/users").get_json()
    assert set(other) == {
        "id",
        "username",
        "first_name",
        "last_name",
        "name",
        "avatar",
        "profile_complete",
        "is_admin",
        "disabled",
        "created_at",
        "last_seen",
        "event_count",
    }
    assert (admin["username"], admin["is_admin"], admin["event_count"]) == ("admin", True, 0)
    assert (other["username"], other["is_admin"], other["event_count"]) == ("bob", False, 1)
    assert datetime.fromisoformat(other["last_seen"]).tzinfo


def test_disabled_account_loses_access_immediately(accounts):
    bob = accounts.join("bob")
    url = f"/api/users/{accounts.ids['bob']}"
    assert accounts.admin.put(url, json={"disabled": True}).status_code == 200
    assert bob.get("/api/events").status_code == 401
    login = {"username": "bob", "password": PASSWORD}
    resp = main.app.test_client().post("/login", data=login)
    assert resp.status_code == 401
    assert "Benutzername oder Passwort falsch" in resp.text
    assert accounts.admin.post(url + "/reset").status_code == 400
    assert accounts.admin.get("/api/directory").get_json() == []

    assert accounts.admin.put(url, json={"disabled": False}).status_code == 200
    assert bob.get("/api/events").status_code == 401  # the old session stays ended
    assert main.app.test_client().post("/login", data=login).status_code == 303


def test_disabled_flag_alone_blocks_an_existing_session(accounts):
    bob = accounts.join("bob")
    with db.session() as s:
        s.execute(update(User).where(User.username == "bob").values(disabled=True))
        s.commit()
    assert bob.get("/api/events").status_code == 401


@pytest.mark.parametrize("body", [{}, {"disabled": "ja"}, {"disabled": None}, []])
def test_update_user_rejects_invalid_body(accounts, body):
    accounts.join("bob")
    resp = accounts.admin.put(f"/api/users/{accounts.ids['bob']}", json=body)
    assert resp.status_code == 400


def test_first_admin_and_own_account_are_protected(accounts):
    url = f"/api/users/{accounts.ids['admin']}"
    assert accounts.admin.put(url, json={"disabled": True}).status_code == 400
    assert accounts.admin.delete(url).status_code == 400

    second = accounts.join("second")
    with db.session() as s:
        s.execute(update(User).where(User.username == "second").values(is_admin=True))
        s.commit()
    assert second.delete(url).status_code == 400  # the first admin
    assert second.delete(f"/api/users/{accounts.ids['second']}").status_code == 400  # itself
    assert is_logged_in(accounts.admin)


def test_unknown_user_is_404(accounts):
    assert accounts.admin.delete("/api/users/x").status_code == 404
    assert accounts.admin.put("/api/users/x", json={"disabled": True}).status_code == 404
    assert accounts.admin.post("/api/users/x/reset").status_code == 404
    assert accounts.admin.delete("/api/invites/x").status_code == 404


# ── Invites & password reset ──────────────────────────────────────────────────


def test_invite_is_single_use(accounts):
    resp = accounts.admin.post("/api/invites")
    assert resp.status_code == 201
    invite = resp.get_json()
    assert set(invite) == {"id", "url", "expires_at"}
    (listed,) = accounts.admin.get("/api/invites").get_json()
    assert set(listed) == {"id", "created_at", "expires_at"}

    bob = main.app.test_client()
    page = bob.get(invite["url"])
    assert page.status_code == 200
    assert page.headers["Cache-Control"] == "no-store"
    assert page.headers["Referrer-Policy"] == "no-referrer"
    assert bob.post(invite["url"], data=join_form()).status_code == 303
    user = bob.get(STATUS).get_json()["user"]
    assert (user["username"], user["name"], user["is_admin"]) == ("bob", "Bob", False)

    assert accounts.admin.get("/api/invites").get_json() == []
    again = main.app.test_client()
    assert again.get(invite["url"]).status_code == 404
    assert again.post(invite["url"], data=join_form(username="eve")).status_code == 404
    assert db.find_user("eve") is None


def test_invite_expires_and_can_be_revoked(accounts):
    url = accounts.admin.post("/api/invites").get_json()["url"]
    with db.session() as s:
        s.execute(update(UserInvite).values(expires_at=datetime.now(UTC) - timedelta(seconds=1)))
        s.commit()
    assert main.app.test_client().post(url, data=join_form()).status_code == 404
    assert accounts.admin.get("/api/invites").get_json() == []

    invite = accounts.admin.post("/api/invites").get_json()
    assert accounts.admin.delete(f"/api/invites/{invite['id']}").status_code == 200
    assert main.app.test_client().post(invite["url"], data=join_form()).status_code == 404
    assert main.app.test_client().get("/join/unsinn").status_code == 404


@pytest.mark.parametrize(
    "overrides",
    [
        {"username": "admin"},
        {"username": "ADMIN"},
        {"username": "x"},
        {"username": "b ob"},
        {"username": "bäb"},
        {"first_name": ""},
        {"last_name": " "},
        {"first_name": "x" * 41},
        {"password": "kurz", "password2": "kurz"},
        {"password": "x" * 201, "password2": "x" * 201},
        {"password2": "etwas-anderes"},
    ],
)
def test_invalid_join_keeps_the_invite(accounts, overrides):
    url = accounts.admin.post("/api/invites").get_json()["url"]
    client = main.app.test_client()
    resp = client.post(url, data=join_form(**overrides))
    assert resp.status_code == 400
    assert not is_logged_in(client)
    assert client.post(url, data=join_form()).status_code == 303


def test_join_switches_the_logged_in_account(accounts):
    bob = accounts.join("bob")
    old = bob.get_cookie("kp_session").value
    url = accounts.admin.post("/api/invites").get_json()["url"]
    assert bob.post(url, data=join_form(username="eve")).status_code == 303
    assert bob.get(STATUS).get_json()["user"]["username"] == "eve"
    stale = main.app.test_client()
    stale.set_cookie("kp_session", old)
    assert not is_logged_in(stale)


def test_password_reset(accounts):
    bob = accounts.join("bob")
    reset = f"/api/users/{accounts.ids['bob']}/reset"
    first = accounts.admin.post(reset).get_json()["url"]
    link = accounts.admin.post(reset).get_json()
    assert set(link) == {"url", "expires_at"}
    assert main.app.test_client().get(first).status_code == 404  # replaced
    assert accounts.admin.get("/api/invites").get_json() == []

    client = main.app.test_client()
    new = {"password": "neues-passwort", "password2": "neues-passwort", "username": "eve"}
    assert client.post(link["url"], data=new).status_code == 303
    assert client.get(STATUS).get_json()["user"]["username"] == "bob"
    assert not is_logged_in(bob)
    assert accounts.login("bob", "neues-passwort")
    assert client.post(link["url"], data=new).status_code == 404


def test_tokens_are_stored_hashed(accounts):
    token = accounts.admin.post("/api/invites").get_json()["url"].split("/")[-1]
    with accounts.admin.session_transaction() as sess:
        session_token = sess["token"]
    with db.session() as s:
        assert s.exec(select(UserInvite.token_hash)).one() == auth.hash_token(token)
        assert s.exec(select(UserSession.token_hash)).one() == auth.hash_token(session_token)


# ── Own account ───────────────────────────────────────────────────────────────


def test_update_own_account(accounts):
    bob = accounts.join("bob")
    resp = bob.put("/api/account", json={"first_name": " Robert ", "username": "Robert"})
    assert resp.status_code == 200
    assert (resp.get_json()["name"], resp.get_json()["username"]) == ("Robert", "robert")
    assert resp.get_json()["last_name"] == "Muster"
    assert bob.put("/api/account", json={"username": "admin"}).status_code == 400
    assert bob.put("/api/account", json={"first_name": ""}).status_code == 400
    assert bob.put("/api/account", json={"is_admin": True}).get_json()["is_admin"] is False
    assert is_logged_in(accounts.login("robert"))


def test_change_password_ends_other_sessions(accounts):
    bob = accounts.join("bob")
    other = accounts.login("bob")
    new = "ganz-neues-passwort"
    url = "/api/account/password"
    assert bob.put(url, json={"current": "falsch", "new": new}).status_code == 400
    assert bob.put(url, json={"current": PASSWORD, "new": "kurz"}).status_code == 400
    assert is_logged_in(other)
    assert bob.put(url, json={"current": PASSWORD, "new": new}).status_code == 200
    assert is_logged_in(bob)
    assert not is_logged_in(other)
    assert accounts.login("bob", new)


def test_change_password_is_throttled(accounts):
    bob = accounts.join("bob")
    body = {"current": "falsch", "new": "ganz-neues-passwort"}
    for _ in range(auth.MAX_FAILURES_PER_IP):
        assert bob.put("/api/account/password", json=body).status_code == 400
    resp = bob.put("/api/account/password", json=body | {"current": PASSWORD})
    assert resp.status_code == 429
    assert int(resp.headers["Retry-After"]) > 0


def test_sessions(accounts):
    bob = accounts.join("bob")
    other = accounts.login("bob")
    sessions = bob.get("/api/account/sessions").get_json()
    assert set(sessions[0]) == {"id", "user_agent", "created_at", "last_seen", "current"}
    assert sorted(s["current"] for s in sessions) == [False, True]
    foreign = next(s["id"] for s in sessions if not s["current"])

    assert accounts.admin.delete(f"/api/account/sessions/{foreign}").status_code == 404
    assert is_logged_in(other)
    assert bob.delete(f"/api/account/sessions/{foreign}").status_code == 200
    assert not is_logged_in(other)
    assert is_logged_in(bob)


def test_session_expires_after_a_year_without_use(accounts):
    def set_last_seen(age):
        with db.session() as s:
            s.execute(update(UserSession).values(last_seen=datetime.now(UTC) - age))
            s.commit()

    set_last_seen(timedelta(days=364))
    assert is_logged_in(accounts.admin)  # and this visit renews it
    with db.session() as s:
        last_seen = s.exec(select(UserSession.last_seen)).one().replace(tzinfo=UTC)
        assert datetime.now(UTC) - last_seen < timedelta(minutes=1)
    set_last_seen(timedelta(days=366))
    assert not is_logged_in(accounts.admin)


def test_last_seen_is_written_at_most_hourly(accounts):
    before = datetime.now(UTC) - timedelta(minutes=50)
    with db.session() as s:
        s.execute(update(UserSession).values(last_seen=before))
        s.commit()
    assert is_logged_in(accounts.admin)
    with db.session() as s:
        assert s.exec(select(UserSession.last_seen)).one().replace(tzinfo=UTC) == before


# ── Profile ───────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("people", "expected"),
    [
        (["Tim Cook", "Anna Alt"], ["Tim", "Anna"]),
        (["Tim Cook", "tim Lang"], ["Tim C.", "tim L."]),
        (["Tim Carl", "Tim cook", "Tim Lang"], ["Tim Ca.", "Tim co.", "Tim L."]),
        (["Tim Cook", "Tim Cook"], ["Tim Cook", "Tim Cook"]),
        (["Tim Cook", "Tim Cooker"], ["Tim Cook", "Tim Cooke."]),
        (["Tim Cook", "Tim"], ["Tim C.", "Tim"]),
        (["", "Tim Cook"], ["Unbekannt", "Tim"]),
        (["Tim van Bo", "Tim van Co"], ["Tim van B.", "Tim van C."]),
    ],
)
def test_display_names(people, expected):
    users = []
    for person in people:
        first, _, last = person.partition(" ")
        users.append(User(username="x", first_name=first, last_name=last))
    names = db.display_names(users)
    assert [names[u.id] for u in users] == expected


def test_nameless_admin(accounts):
    user = accounts.admin.get(STATUS).get_json()["user"]
    assert (user["name"], user["profile_complete"]) == ("Admin", False)
    body = {"first_name": "Bob", "last_name": "Alt"}
    user = accounts.admin.put("/api/account", json=body).get_json()
    assert (user["name"], user["profile_complete"]) == ("Bob", True)
    bob = accounts.join("bob")  # the second Bob makes both names longer
    assert [p["name"] for p in bob.get("/api/directory").get_json()] == ["Bob A."]
    assert bob.get(STATUS).get_json()["user"]["name"] == "Bob M."


def test_usernames_are_only_shown_to_admins(accounts):
    bob = accounts.join("bob")
    (admin,) = bob.get("/api/directory").get_json()
    assert set(admin) == {"id", "name", "avatar", "friend"}


IMAGES = {
    "image/png": b"\x89PNG\r\n\x1a\nxx",
    "image/jpeg": b"\xff\xd8\xff\xe0xx",
    "image/webp": b"RIFF\x00\x00\x00\x00WEBPVP8 ",
}


def send_avatar(client, content, filename="x.txt"):
    return client.post("/api/account/avatar", data={"avatar": (io.BytesIO(content), filename)})


def test_avatar(accounts):
    bob, eve = accounts.join("bob"), accounts.join("eve")
    old = None
    for mime, content in IMAGES.items():  # the file name does not matter
        resp = send_avatar(bob, content)
        assert resp.status_code == 200
        avatar = resp.get_json()["avatar"]
        image = eve.get(f"/api/img/{avatar}")
        assert (image.status_code, image.mimetype, image.data) == (200, mime, content)
        if old:
            assert bob.get(f"/api/img/{old}").status_code == 404
        old = avatar
    assert avatar in [p["avatar"] for p in eve.get("/api/directory").get_json()]
    assert main.app.test_client().get(f"/api/img/{avatar}").status_code == 401
    # It would vanish from there with the next change.
    for client in (bob, eve):
        assert client.post("/api/artists", json={"name": "X", "logo": avatar}).status_code == 400

    assert bob.delete("/api/account/avatar").get_json()["avatar"] is None
    with db.session() as s:
        assert s.exec(select(Image)).all() == []


def test_invalid_avatars(accounts):
    png = IMAGES["image/png"]
    for content in (b"", b"GIF89a", b"<svg onload=alert(1)>", b"RIFFxxxxWAVE"):
        assert send_avatar(accounts.admin, content, "a.png").status_code == 400, content
    limit = 2 * 1024 * 1024
    assert send_avatar(accounts.admin, png.ljust(limit, b"x")).status_code == 200
    assert send_avatar(accounts.admin, png.ljust(limit + 1, b"x")).status_code == 413
    assert send_avatar(accounts.admin, png.ljust(2 * limit, b"x")).status_code == 413
    assert accounts.admin.post("/api/account/avatar", json={}).status_code == 400


def test_design_tool_is_only_for_admins(accounts):
    bob = accounts.join("bob")
    for url in (
        "/design-tool",
        "/static/design_tool.html",
        "/static/js/../design_tool.html",
        "/static/./design_tool.html",
        "/static/Design_Tool.html",
    ):
        assert bob.get(url).status_code == 403, url
        assert main.app.test_client().get(url).status_code in (302, 401), url
    assert accounts.admin.get("/design-tool").status_code == 200
    assert accounts.admin.get("/static/design_tool.html").status_code == 200


def test_invite_names_the_inviter(accounts, monkeypatch):
    seen = []
    monkeypatch.setattr(
        auth, "render_template", lambda _page, **context: seen.append(context) or ""
    )
    accounts.admin.put("/api/account", json={"first_name": "Ada", "last_name": "L"})
    bob = accounts.join("bob")
    url = accounts.admin.post("/api/invites").get_json()["url"]
    client = main.app.test_client()
    client.get(url)
    client.post(url, data=join_form(first_name=""))
    assert [c["inviter"] for c in seen[-2:]] == ["Ada", "Ada"]
    assert (seen[-1]["last_name"], seen[-1]["username"]) == ("Muster", "bob")
    reset = accounts.admin.post(f"/api/users/{accounts.ids['bob']}/reset").get_json()["url"]
    client.get(reset)
    assert (seen[-1]["mode"], seen[-1]["inviter"]) == ("reset", "")
    assert bob


# ── Per-account state ─────────────────────────────────────────────────────────


def test_kv_is_isolated(accounts):
    bob = accounts.join("bob")
    assert accounts.admin.put("/api/kv/ratings", json={"a": {"x": 1}}).status_code == 200
    assert bob.get("/api/kv/ratings").status_code == 404
    bob.put("/api/kv/ratings", json={"b": {"x": 2}})
    assert accounts.admin.get("/api/kv/ratings").get_json() == {"a": {"x": 1}}
    assert bob.get("/api/kv/ratings").get_json() == {"b": {"x": 2}}


def test_invalid_kv_key(accounts):
    assert accounts.admin.put("/api/kv/" + "x" * 65, json={}).status_code == 404


def test_follow_is_per_account_and_only_admins_delete(accounts):
    bob = accounts.join("bob")
    aid = bob.post("/api/artists", json={"name": "Band", "followed": True}).get_json()["id"]
    vid = bob.post("/api/venues-catalogue", json={"name": "Arena"}).get_json()["id"]

    def followed(client):
        return client.get("/api/artists").get_json()[0]["followed"]

    assert (followed(bob), followed(accounts.admin)) == (True, False)
    renamed = accounts.admin.put(f"/api/artists/{aid}", json={"name": "Band 2"}).get_json()
    assert (renamed["name"], renamed["followed"]) == ("Band 2", False)
    assert followed(bob)
    accounts.admin.put(f"/api/artists/{aid}", json={"followed": True})
    bob.put(f"/api/artists/{aid}", json={"followed": False})
    assert (followed(bob), followed(accounts.admin)) == (False, True)

    for url in (f"/api/artists/{aid}", f"/api/venues-catalogue/{vid}"):
        assert bob.delete(url).status_code == 403
        assert accounts.admin.delete(url).status_code == 200


# ── Local mode & KP_PASSWORD ──────────────────────────────────────────────────


def test_local_mode_hides_account_management(client):
    admin_id = client.get(STATUS).get_json()["user"]["id"]
    for method, url in (
        ("PUT", "/api/account"),
        ("PUT", "/api/account/password"),
        ("POST", "/api/account/avatar"),
        ("GET", "/api/account/sessions"),
        ("GET", "/api/users"),
        ("POST", f"/api/users/{admin_id}/reset"),
        ("POST", "/api/invites"),
    ):
        assert client.open(url, method=method, json={}).status_code == 400, url
    assert client.get("/api/directory").get_json() == []
    assert client.get("/join/x").status_code == 404


def test_removing_kp_password_never_opens_the_app(accounts):
    auth.configure_auth(main.app, None)
    assert auth.auth_enabled(main.app)
    assert main.app.test_client().get("/api/events").status_code == 401
    assert is_logged_in(accounts.admin)


def test_unchanged_kp_password_keeps_password_set_in_app(accounts):
    new = "in-der-app-gesetzt"
    body = {"current": PASSWORD, "new": new}
    assert accounts.admin.put("/api/account/password", json=body).status_code == 200
    auth.configure_auth(main.app, PASSWORD)
    assert is_logged_in(accounts.admin)
    assert accounts.login("admin", new)

    # A different value is the way back in, also after a rename.
    accounts.admin.put("/api/account", json={"username": "chef"})
    bob = accounts.join("bob")
    auth.configure_auth(main.app, "rettungs-passwort")
    assert not is_logged_in(accounts.admin)
    assert is_logged_in(bob)
    assert accounts.login("chef", "rettungs-passwort")
    assert len(db.list_users()) == 2


@pytest.mark.real_hash
def test_kp_password_is_not_recoverable_by_a_fast_hash(accounts):
    with db.session() as s:
        stored = s.get(AppSecretRow, "kp_password_fingerprint").value
    assert stored.startswith("scrypt:")
    assert PASSWORD not in stored
