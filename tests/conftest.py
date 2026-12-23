"""Shared pytest fixtures for the Konzertplaner test suite.

Test strategy
-------------
The production DB layer (`db.py`) creates its SQLAlchemy engine at import
time from `DATABASE_URL`, and `main.py` calls `init_db()` (which
creates the tables and upgrades older data) at import time.

To run tests without a PostgreSQL server we:

1. Set `DATABASE_URL=sqlite:///:memory:` **before** importing `db`/`main`.
2. Set `KP_TESTING=1` so the import-time `init_db()` never reads the gitignored
   `data/*.json` seed files (which don't exist in CI and would pollute the test
   DB locally).
3. Replace `db.engine` with a session-scoped in-memory sqlite engine that
   uses `StaticPool` (so every session shares one connection and thus one
   schema — plain `:memory:` gives a fresh DB per connection, which would
   lose the tables created by `create_all`).
   `db.session()` reads `engine` from its module globals at call time, so
   rebinding `db.engine` is enough — the CRUD functions pick it up.
4. After every test, delete all rows from every table for isolation.
"""

import os

# Must be set before `db` is first imported (which happens transitively when
# importing `main`).
os.environ["DATABASE_URL"] = "sqlite:///:memory:"
os.environ["KP_TESTING"] = "1"
# Tests run without a login unless they enable it via `configure_auth`.
os.environ.pop("KP_PASSWORD", None)
os.environ.pop("SETLISTFM_API_KEY", None)
os.environ.pop("YOUTUBE_API_KEY", None)

import pytest  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402
from sqlmodel import Session, SQLModel, create_engine  # noqa: E402
from werkzeug.security import generate_password_hash  # noqa: E402

import accounts as accounts_module  # noqa: E402
import auth  # noqa: E402
import db  # noqa: E402
import main  # noqa: E402


@pytest.fixture(scope="session")
def test_engine():
    """Session-scoped in-memory sqlite engine shared by all tests."""
    eng = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    SQLModel.metadata.create_all(eng)
    # Rebind the production DB layer to the test engine. `db.session()` looks
    # up `engine` from module globals at call time, so this single assignment
    # redirects all CRUD calls.
    original_engine = db.engine
    db.engine = eng
    yield eng
    eng.dispose()
    original_engine.dispose()


@pytest.fixture(autouse=True)
def _cheap_hashes(request, monkeypatch):
    """The real password hash is slow on purpose. Tests marked `real_hash` use it."""
    if not request.node.get_closest_marker("real_hash"):
        for module in (auth, accounts_module):
            monkeypatch.setattr(
                module,
                "generate_password_hash",
                lambda p: generate_password_hash(p, "pbkdf2:sha256:1"),
            )
        auth._dummy_hash.cache_clear()


@pytest.fixture(autouse=True)
def _clean_db(test_engine, _cheap_hashes):
    """Delete all rows after every test for full isolation. Each test starts in
    open local mode, with a fresh admin account."""
    auth.configure_auth(main.app, None)
    yield
    with Session(test_engine) as s:
        for table in reversed(SQLModel.metadata.sorted_tables):
            s.execute(table.delete())
        s.commit()


@pytest.fixture
def client(test_engine):
    """Flask test client backed by the in-memory sqlite DB."""
    return main.app.test_client()


@pytest.fixture
def app():
    """The Flask app instance (for direct app-level assertions)."""
    return main.app


# ── Accounts ──────────────────────────────────────────────────────────────────

PASSWORD = "ein-gutes-passwort"


class Accounts:
    """Logged-in test clients for the admin and further accounts."""

    def __init__(self):
        auth.configure_auth(main.app, PASSWORD)
        self.ids = {}
        self.admin = self.login("admin")

    def login(self, username, password=PASSWORD):
        client = main.app.test_client()
        resp = client.post("/login", data={"username": username, "password": password})
        assert resp.status_code == 303, resp.status_code
        self.ids[username] = client.get("/api/auth/status").get_json()["user"]["id"]
        return client

    def join(self, username, last_name="Muster"):
        """Create an account through an invite link; returns its client."""
        client = main.app.test_client()
        resp = client.post(
            self.admin.post("/api/invites").get_json()["url"],
            data={
                "first_name": username.title(),
                "last_name": last_name,
                "username": username,
                "password": PASSWORD,
                "password2": PASSWORD,
            },
        )
        assert (resp.status_code, resp.location) == (303, "/")
        self.ids[username] = client.get("/api/auth/status").get_json()["user"]["id"]
        return client


@pytest.fixture
def accounts(test_engine):
    return Accounts()
