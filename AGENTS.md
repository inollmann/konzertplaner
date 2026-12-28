# AGENTS.md

Local concert/tour planning app: Flask backend + vanilla-JS single-page frontend. German UI.

## Run

```bash
uv venv --python 3.13 && uv sync   # dev setup (uv is the package manager)
uv run pre-commit install          # once after clone — activates .git/hooks/pre-commit
python main.py                     # server on http://localhost:5000, debug=True
# or: docker compose up --build    # uses requirements.txt, generated from uv.lock
```

Python **3.13** required (uses `str | None`, `dict[str, ...]`). No `.env`, no config files.
No database server required — defaults to SQLite at `data/konzertplaner.db`. Set `DATABASE_URL` (e.g. `postgresql+psycopg://kp:kp@localhost:5432/kp`) to use PostgreSQL instead. Docker Compose uses SQLite too (data persists in the mounted `./data` volume).

### Windows + WSL share one checkout (TypeScript binary gotcha)

This project is committed from **both** Windows (PowerShell) and WSL, which share one
`node_modules/`. TypeScript 7 ships its compiler as a **per-platform binary**
(`@typescript/typescript-<os>-<arch>`), and npm only installs the one matching the OS that
last ran `npm install`. The other OS then fails with
`Unable to resolve @typescript/typescript-linux-x64` (or `…-win32-x64`).

Handled by `scripts/tsc-check.mjs`: the `tsc` pre-commit hook and `npm run typecheck` call it,
and a `postinstall` hook runs it with `--ensure`. It installs the current platform's binary on
demand (`npm install --no-save --force`) without touching `package.json`. No action needed —
just be aware the binary is pruned/re-added as you switch OSes.

Windows also needs `pre-commit` on its own PATH (`uv tool install pre-commit`) because the
`uv` venv is Linux-only; the installed hook falls back to the PATH binary.

For running python test code snippets use `uv run` to access the project uv venv.
The available project skills are stored in `.agents/skills`.

## Architecture

- `main.py` — Flask app + all routes (`/api/...` plus `/`, `/design-tool`), except auth and accounts.
- `auth.py` — login, sessions, deny-by-default access check, throttling, `/login` + `/join/<token>` (see "Auth" below).
- `accounts.py` — API for the own account (`account_bp`) and admin-only account management (`admin_bp`: `/api/users*`, `/api/invites*`).
- `validation.py` — cleaning of all client input, `event_from_payload()` (the only way client data becomes an event), `ApiError(status, german_message)`.
- `concert.py` — data models: `Event` base → `Tour` (N concerts) and `Festival` (single date/venue); `Concert`, `Artist`, `Venue` catalogue models. All have `to_dict`/`from_dict`. Used as API DTOs.
- `db.py` — Database layer: SQLModel engine (`_make_engine()` adapts to SQLite vs. server DBs; SQLite gets `check_same_thread=False` + WAL/foreign-keys pragmas), sessions, row↔domain mappers, images, kv/ratings, accounts and their display names. `write_session()` wraps every check-then-write (all of them run one after another).
- `events.py` — everything that depends on being a member of an event: CRUD, tags, notes, members, picks in a festival's schedule, ticket requests, notifications, merging duplicate events, deleting accounts.
- Festival schedule: `Festival.schedule` in `concert.py`, cleaned by `clean_schedule()` in `validation.py` (see "Festival schedule" below).
- `tickets.py` — the own ticket of a concert: status and place of the paper ticket, photos, PDF/QR code (see "Own tickets" below).
- `friends.py` — mutual friendships (request/accept/decline/remove), the friends' feed `GET /api/friends/feed`, the shows in common `GET /api/friends/shared` and the friends' shared picks at a festival (`schedule_friends()`).
- `setlists.py` — played and expected setlists from setlist.fm, song lengths from MusicBrainz (see "Setlists" below).
- `setlist_videos.py` — the YouTube videos to listen to a setlist (see "Setlists" below).
- `songs.py` — song of the month: matching the YouTube video, picks, visibility for friends (see "Song of the month" below).
- `services.py` — shared by `setlists.py` and `songs.py`: requests without redirects, pacing, short-lived cache, MusicBrainz.
- `artist_images.py` — logo/photo suggestions from TheAudioDB and Deezer; also proxies the images (allowlisted addresses only, no redirects).
- `delivery.py` — security headers (CSP), gzip and cache headers for all answers, `frontend_version()`. A new external host must be added to `CONTENT_SECURITY_POLICY`. Answers containing secrets must be `no-store` or on `account_bp`/`admin_bp`, which keeps them uncompressed (BREACH). Embedding in other pages (Home Assistant dashboards) is allowed only with an active login, never for `/join`; it relies on the `SameSite=Lax` session cookie.
- `eventim.py` — Eventim API: headers, primed shared session, parsing. Used by the `/api/eventim/*` routes, `tour_watch.py` and `concert_watch.py`.
- `tour_watch.py` — daemon thread that looks for new Eventim dates of followed artists (about every 6 h per artist) and creates `new_dates` notifications. State and claims are in table `tour_watch`; the first successful check is only a baseline. `KP_TOUR_WATCH=0` turns it off; it never starts with `KP_TESTING=1` or in the reloader's parent process. Never hold a DB session during the request.
- `concert_watch.py` — runs in the same thread and asks Eventim about all concerts in the lists that have an Eventim id (6 h, state in `eventim_watch`), creates `event_change` notifications. `concert_changes.py` compares that state with an event and holds the rules (see "Cancelled and moved concerts" below).
- `push.py` — Web Push: encryption and VAPID (only `cryptography`), subscriptions, daemon thread that sends (see "Push" below). Same start rules as `tour_watch.py`.
- `reminders.py` — reminders of own concerts the day before and after, created hourly by `push.py` (see "Push" below).
- `ha_sensors.py` — next concert for Home Assistant's RESTful integration: `GET /api/homeassistant` (public endpoint, `auth.bearer_or_current_user()`), one token per account in `ha_access` (hash only), managed under `/api/account/homeassistant`. The answer always has all `FIELDS`. The YAML is written by `sensorYaml()` in `home-assistant.js`; people paste it once, so never rename fields or `unique_id`. A top-level key like `rest konzertplaner:` does not work, only `rest:`.
- `calendar_feed.py` — calendar subscription: one secret link per account (`calendar_feeds`), public route `/calendar/<token>.ics`, iCalendar output. Read-only; times count as `Europe/Berlin`. Only what the account itself sees may go in, never notes or `comment`.
- `catalogue.py` — artists and venues without duplicates. `Names` is the pure matching part; `canonicalise()` runs on every event write.
- `geocoding.py` — coordinates of venues (`venues.lat/lon/geo_source`) and cities (`city_locations`), shared by all accounts. The only place that asks Nominatim, never the browser (1 request per 1.1 s, at most 2 waiting threads, otherwise 429). "Not found" is kept for 30 days, failures are not. `geo_source = 'removed'`: marker deleted by hand, never searched again. Merging prefers `manual`; a new name drops searched coordinates, a new city drops all.
- `upgrade.py` — `init_db()`: backup, schema and data upgrade, import of legacy JSON.
- `models.py` — SQLModel tables: `Image`, `EventRow` (polymorphic, JSONB `attrs`), `ArtistRow`, `VenueRow`, `CatalogueAlias`, `User`, `UserSession`, `PushSubscription`, `CalendarFeed`, `HomeAssistantAccess`, `UserInvite`, `EventMember`, `EventTag`, `Ticket`, `TicketFile`, `TicketRequest`, `Notification`, `ArtistFollow`, `TourWatch`, `EventimWatch`, `UserKv`, `SongPick`, `SongHeard`, `SetlistCache`, `CityLocation`, `AppSecretRow`; legacy, read only by the upgrade: `KvRow`, `EventShare`. Plus `add_missing_columns()`.
- `static/` — SPA, **no build step**: `index.html` + ES modules under `static/js/` + `style.css`. Served as-is by Flask. Leaflet and Three.js are in `static/vendor/<name>-<version>/` and are loaded on demand by `vendor.js`; the fonts are there too (see below). Entry point is `static/js/main.js` (`<script type="module">`); inline `onclick` handlers resolve via `globals.js` which assigns all module exports to `window`.

### Frontend module structure (`static/js/`)

| Module | Responsibility |
|---|---|
| `main.js` | Boot, initial fetch, cross-module re-render event orchestration (events: see "Cross-module communication" below) |
| `globals.js` | Window shim — imports all module exports and assigns them to `window` for inline `onclick` handlers |
| `update.js` | Classic script in `<head>`, no imports: registers the service worker and reloads the page once a new version took over (only while idle) |
| `auth.js` | Must be imported first: wraps `window.fetch` (401 + `X-KP-Auth` → `/login`) |
| `session.js` | Account switch: clears personal `localStorage`/state before `syncKv` can upload it to another account |
| `access.js` | Display-only helpers for the own account and the members of an event; the server enforces the rights |
| `accounts.js` | "Mein Konto" and "Benutzer" (admin) modals, logout |
| `sharing.js` | Sharing events, ticket requests, merging duplicates, removing from the own list, personal note |
| `tickets.js` | Own ticket: line in the detail panel, editor, „Meine Tickets“ with the collection |
| `ticket-crop.js` | Window to cut a ticket out of its photo: shows the proposed outline and the result, corners can be dragged |
| `ticket-detect.js` | Pure: finds the ticket in a small copy of the photo (colour of the border, Hough lines, traced edges); no model |
| `ticket-warp.js` | Pure: straightens perspective, folds and bends |
| `ticket-scan-worker.js` | Runs both in a worker that lives as long as the window |
| `ticket-stack.js` | The collection as a pile to leaf through, full-screen `<dialog>`; the pose of each ticket follows from the scroll position |
| `schedule.js` | Festival schedule: block in the detail panel, window with the days and stages, own picks (queued, one request at a time), sharing them and comparing them with those of friends |
| `schedule-editor.js` | Enter the schedule by hand or import it from a picture; a draft that is only saved with „Speichern“. Recognition makes silent mistakes, so never save its result unseen |
| `schedule-data.js` | Pure rules: before 08:00 belongs to the evening before, overlaps, colour of a stage (over all days, so it stays the same), keeping act ids on a new import (the picks refer to them) |
| `event-change.js` | What Eventim says differently about a concert: marker in the list, notice in the detail panel, „Übernehmen“ |
| `ticket-offline.js` | Upcoming tickets in the browser cache for the entrance without a network; emptied by `session.js` and `login.js` |
| `avatar.js` | The only place that renders people: round avatars, single or stacked per concert |
| `avatar-editor.js` | Choose, crop and upload the profile picture |
| `notif-sync.js` | Polls `/api/notifications` (60 s, visible tab only), reloads events on news; without a login it only fetches new dates |
| `push.js` | Push on this device: settings in "Mein Konto", keeps browser and server in step (`syncPush`), click target from the URL |
| `home-assistant.js` | Access for the Home Assistant sensors in "Mein Konto", shows the YAML once |
| `admin.js` | "Datenbank" modal: sizes, merging duplicate catalogue entries |
| `state.js` | Central mutable `state` object (avoids ES module read-only binding limitation) + `getEvent(id)` + `today` |
| `utils.js` | Pure helpers: `esc`, `localIso`, `parseDate`, `fmtDate*`, `fmtPrice`, `dlBlob`, `eventLatestDate`, `eventEarliestDate`, `pipColor`, `venueMapHtml` |
| `icons.js` | Lucide icon sprite and `icon(name)`; use it instead of emoji or unicode glyphs |
| `nav.js` | Floating navigation (`plans/navigation.md`): moves menu and bell between header and rail, hides the phone bar behind the on-screen keyboard |
| `motion.js` | Building blocks for transitions (`glide`, `flip`, `expand`, `resize`, `slideIn`, `play`, `pop`; spec: `plans/animationen.md`). Knows nothing about the app; without `Element.animate` or with reduced motion only the end state applies |
| `theme.js` | Runtime theming, color presets, design panel |
| `ui.js` | Generic DOM: modals, drawer, `switchTab`, lightbox, poster, popover |
| `api.js` | Data fetch/persist: `fetchAll`, `deleteEvent`, `patchEvent`, `reloadCatalogue`, tags, follow |
| `filters.js` | Filter state + chip toggling, dispatches `filterchange`/`showsfilterchange` events |
| `list.js` | Event list rendering, tour/festival cards, detail panel |
| `ratings.js` | Rating storage, rating bars, artist rating summaries |
| `calendar-feed.js` | "Kalender-Abo" in "Mein Konto": create, copy, renew and remove the link, choose the dates |
| `calendar.js` | Month-grid calendar view |
| `road.js` | Timeline as a 3D road (Three.js) in the calendar tab: depth is time, one scroll step is about one day |
| `friends.js` | "Freunde" tab: people and requests, merged feed of the friends' events, shows in common per friend, read-only event view |
| `shared-shows.js` | Pure rules for the shows in common: been there together (friend had a ticket, own ticket or rating), both have tickets, maybe |
| `setlists.js` | Setlists per concert in the detail panel; keeps its state across re-renders |
| `setlist-player.js` | Window to listen to a setlist as a YouTube playlist; separate from the detail panel, whose redrawing would reload the video |
| `songs.js` | Song of the month in the "Freunde" tab: cards, click-to-load player (redrawing never touches a playing video), picker |
| `news.js` | One-time popup per account for new core features: append an entry to `NEWS` with an `impact` (3 = big, sorts first), never change an `id` |
| `year-strip.js` | Year timeline below calendar and road, drawn by `renderCalendar()` |
| `map.js` | Leaflet map: draws known positions, then asks the server for missing ones one by one (`mapRun` stops outdated runs); `knownCities()` / `geocodeCity()` for the favourites |
| `shows.js` | Shows tab: one row per rated act or one card per show, histograms (spec: `plans/shows.md`) |
| `recap.js` | Year in review: full-screen `<dialog>` with cards to swipe (scroll snap), entry in the Shows tab and the menu |
| `recap-data.js` | Pure numbers for it: a show counts when it is past and has an own ticket or a rating; spending counts only with a ticket |
| `recap-image.js` | Draws the picture to share (canvas, 1080×1920); spending appears only when switched on |
| `event-editor.js` | Create/edit tour/festival modal, pill tags, concert blocks |
| `catalogues.js` | Artist/venue catalogues, image upload |
| `image-resize.js` | Shrinks images before the upload (`shrinkImage`); upload only through `uploadImage()` / `uploadArtistImg()` in `api.js` |
| `artist-images.js` | Image suggestions in the artist card, reading an image from the clipboard |
| `logo-editor.js` | Canvas editor for the monochrome artist logo (`logo_mono`): background removal, crop; never overwrites the original |
| `favourites.js` | Favourite artists tab, Eventim artist lookup |
| `notifications.js` | Notification badge/panel; `state.notifications` only holds old dates found by the browser, no new ones are added |
| `eventim.js` | Eventim tour search, concert selection, import |
| `event-convert.js` | Pure helpers: Eventim products to tour/festival payloads, conversion between tour and festival |
| `tools.js` | Location settings, backup/restore, statistics, export (CSV/iCal/HTML) |
| `band-card.js` | Band card: own shows with a band and the songs heard live (`POST /api/heard-songs`, only while the card is opened). Opened from band names in the detail panel, the artist list and the favourites; the pencil leads to the artist editor |
| `band-data.js` | Pure: the attended shows (`attendedShows()` in `recap-data.js`) at which a band played |
| `backup.js` | Pure rules for backup/restore: file format (version 4, images embedded), recognising existing events, mapping ratings to new ids; the flow is in `tools.js` |
| `venue-map.js` | Google map of a venue in the event details; contacts Google only after a click on „Karte anzeigen“ |
| `vendor.js` | Loads Leaflet (map) and Three.js (road) when their tab is first opened, retries after a failure; `showNotice()` for the message in the affected area |
| `schedule-ocr.js` | `readScheduleImage()`: text lines with position from a picture. Starts and ends the worker, German error messages |
| `schedule-ocr-worker.js` | Text recognition on the device (PaddleOCR models in onnxruntime-web, `static/vendor/ocr-<version>/`). A worker of its own because WebAssembly never gives memory back: ending it does. Digits are read twice with different margins, disagreement lowers `conf` |
| `schedule-parse.js` | Pure: text lines to acts with day, stage, band and times; doubts end up in `warn` |
| `types.d.ts` | Ambient type overrides (`getElementById` → `any`, `L` global for Leaflet) |
| `tsconfig.json` | `checkJs: true` type checking config (at repo root) |

**Updating a library in `static/vendor/`**: new folder with the new version (the service worker caches it forever), change the path in `vendor.js`, raise `VENDOR_CACHE` in `service-worker.js`, keep the licence. `leaflet.css` must stay before `style.css`. The text recognition (`ocr-<version>/`) is built by `scripts/build_ocr_model.py`, its path is in `schedule-ocr-worker.js`; Flask sends its `.gz` files with `Content-Encoding: gzip`.

**Fonts**: Bebas Neue and DM Sans (variable, 300–600, no italic; latin and latin-ext) from `@fontsource` in `static/vendor/fonts-<version>/`. Never load them from Google, the CSP forbids it. The login pages need them, so every file is listed in `PUBLIC_STATIC_FILES`; a new version also changes the links in `index.html`, `login.html`, `join.html` and `design_tool.html`. `site/fonts/` holds separate copies for the project page.

**Cross-module communication**: Feature modules dispatch `window` custom events (`datachange` after any change to events or catalogue, `ratingchange`, `filterchange`, `listviewchange`, `showsfilterchange`, `tabchange`, `notifchange`, `profilechange`) instead of importing each other's render functions — this avoids circular imports. `main.js` listens and orchestrates re-renders; a few modules also listen themselves (`accounts.js`: `profilechange`, `catalogues.js`: `datachange`, `songs.js`: `tabchange`).

### Database (SQLite by default, PostgreSQL optional, via SQLModel)
All data lives in one database — events, artists, venues, and images (BLOB/BYTEA). The app is **multi-worker safe** (no in-memory state; every request reads/writes the DB). `db.py` creates the engine at import; `init_db()` in `upgrade.py` creates missing tables and columns, and imports legacy JSON files on first boot if the DB is empty.
- `DATABASE_URL` defaults to `sqlite:///<repo>/data/konzertplaner.db` (absolute path via `BASE_DIR`); set it to `postgresql+psycopg://...` to use PostgreSQL.
- SQLite engines use `connect_args={"check_same_thread": False}` and set `PRAGMA journal_mode=WAL` + `PRAGMA foreign_keys=ON` on connect. Run a **single process** with SQLite (one writer); the Flask dev server is threaded, which is fine.
- Concerts stay nested as JSON in `events.attrs` (app filters client-side; scalability win is multi-worker safety, not SQL queries).
- Images served via `/api/img/<uuid>` route from the `images` table (BLOB/BYTEA). No on-disk image storage.
- Migrating PostgreSQL → SQLite: `uv run python scripts/migrate_pg_to_sqlite.py --source <pg-url> --target data/konzertplaner.db` (idempotent; `--force` to overwrite a non-empty target).

## Auth & accounts

Specs: `plans/benutzerkonten.md`, overridden in part by `plans/multi-user-0.5.md`. Login is active when `KP_PASSWORD` is set or any account has a password. Otherwise the app runs in open **local mode** (dev default): every request acts as the first admin, account management is off. The HA add-on requires a password.
- **Deny by default**: a `before_request` hook protects every endpoint, so new routes need nothing. Anything that must work before login has to be added to `PUBLIC_ENDPOINTS` / `PUBLIC_STATIC_FILES`. Routes on `admin_bp` are admin-only automatically.
- Unauthenticated `/api/*` and `/static/*` get 401 JSON with `X-KP-Auth: required`; pages redirect to `/login?next=…`.
- The signed `kp_session` cookie only holds a random token; its hash is in `user_sessions` (valid 365 days since `last_seen`). Never expose `app_secrets`.
- `KP_PASSWORD` sets the password of the first admin (`admin`). A fingerprint is stored, so only a *changed* value overwrites the password again (way back in).
- Failed logins are throttled in memory (5 per IP, 100 overall, per 15 min), which assumes a single process. A success clears only attempts for the same username.
- The Werkzeug debugger must stay off when the login is active: it bypasses `before_request`.

**Access to events**: all members (`event_members`) have equal rights, there is no owner. `_load_events()` in `events.py` is the only query that reads events for an account; go through it (`list_events`, `get_event`, `_require_event`). Not a member = 404, also for admins. The only exception is `list_notifications()`, which shows a few fields to people who were asked about a ticket.
- `DELETE /api/events/<id>` only ends the own membership; the last member deletes the event.
- Duplicates: `_signatures()` in `events.py` (tour artist + date + venue, festival name + start date, and the Eventim productId: `Concert.eventim_id` / `Festival.eventim_ids`, for older events derived from the Eventim ticket link). Own event JSON carries `duplicates: [{id, title}]`; merging is always explicit (`POST /api/events/<target>/merge`). Edits without the id fields keep the stored ids.
- Personal: tags (`event_tags`), `note` and `schedule_picks` (`event_members`), ratings and other kv values, `followed`. `comment` is shared.
- Others see a person only as `{id, name, avatar}`. `name` is computed by `db.display_names()`; usernames are for admins only. Messages of ticket requests go only to sender and recipient.
- **Friends** (`plans/freunde.md`): friends see each other's events in the feed, except those a member hid with the personal `event_members.friends_hidden`. Of a shared event a friend only sees the friends among its members, never notes, `comment`, other members, requests or tags of non-friends. `shared_shows()` follows the same rule, even where both are members of the hidden event. `_readable_image` also allows posters/logos of such visible events.
- Notifications are created only through `events.create_notification()`. The column `payload` holds the cleaned data of `new_dates`.
- Single ratings are saved with `PATCH /api/kv/ratings` (changes only); a `PUT` replaces everything (backup restore).
- Ratings are keyed by act name, so renames and merges must go through `db.edit_ratings()`.
- Images are readable only if uploaded by the account, used in the artist catalogue or in an own event, or a profile picture. New image references are checked the same way.
- Content from other accounts is untrusted: validate in `validation.py`, escape in the frontend.
- `rev` in event JSON is `updated_at`; a `PUT` with an outdated `rev` gets 409.
- `/design-tool` and `static/design_tool.html` are admin-only (`ADMIN_STATIC_FILES`).
- Upgrade from < 0.5.0: `init_db()` copies the SQLite file to `<name>-vor-0.5.0.db`, then converts everything in one transaction. An old schema is recognised by the missing `event_members` table.
- Tests: local mode by default; use the `accounts` fixture for logged-in clients, or `configure_auth(main.app, password)`.

## Data & uploads (all in the database)

- **Database**: SQLite at `data/konzertplaner.db` by default (PostgreSQL via `DATABASE_URL`). `data/*` is gitignored, so a fresh checkout starts with an empty DB.

- **Legacy migration source** (read-only): `data/events.json` and `data/catalogue.json` are read once on first boot if the DB is empty, then images from `static/posters/`, `static/logos/`, `static/festival-logos/` are loaded into the `images` table. After migration, the JSON files are no longer read.
- `data/events.json` was the former events store; `load_events()` no longer exists — use `list_events()` from `events.py`.
- Image uploads (`/api/upload-poster`, `/api/upload-logo`, `/api/upload-festival-logo`) now store bytes in the `images` table and return `{"id": "<uuid>"}`. The frontend uses the UUID as the `poster`/`logo`/`photo` field value, and constructs URLs as `/api/img/<uuid>`.

- Uploads: the type is decided by content (`upload_mime`), max. 20 MB per image. Images are sent as `private, no-cache` + ETag: access is checked every time, a 304 does not read the BLOB.
- Images without a reference are deleted after 7 days (`db.tidy_images()`, at the start and at most daily with uploads; since when they are unused is in the `app_secrets` row `unused_images`). **Every new column that refers to an image must be added to `db.IMAGE_COLUMNS`**, otherwise its images are deleted. Never store image ids in JSON.
- `scripts/migrate_pg_to_sqlite.py` copies all tables except `SKIPPED_MODELS`.

## Home Assistant add-on (`homeassistant/`)

Packages the app as a HAOS add-on while keeping standalone hosting intact. Access is **port-based** (`webui` link on host port **8069** → container 5000); ingress is intentionally not used yet (it would break the frontend's absolute `/static/...` paths + Service Worker).
- `repository.yaml` (repo root) makes the GitHub repo an add-on repository.
- `homeassistant/config.yaml` — add-on metadata: `ports: {5000/tcp: 8069}`, `webui`, options `password` (required, password of the `admin` account, min. 10 characters, enforced in `run.sh`), `log_level` + optional `database_url`, `setlistfm_api_key` and `youtube_api_key`, `environment` (`KP_DEBUG=0`, `PORT=5000`). `version` must be kept in sync with `pyproject.toml`.
- `homeassistant/Dockerfile` — the build context is only this folder, so the source is cloned from the tag `v<version>` (`BUILD_VERSION`; `KP_REF` overrides). It retries for about 3 minutes and never falls back to main.
- Release: same version in `pyproject.toml` and `homeassistant/config.yaml`, `uv lock`, changelog, push to main; `release-tag.yml` creates the tag. Tags are never moved, so every fix for add-on users needs a new version.
- `homeassistant/run.sh` — reads `/data/options.json` via `jq`; defaults `DATABASE_URL=sqlite:////data/konzertplaner.db` (the add-on's persistent volume, included in HA backups) and starts `python3 /app/main.py`.
- Icons: all PNG/ICO files (`static/`, `homeassistant/icon.png`, `logo.png`) are rendered from `scripts/icons/*.svg` by `uv run python scripts/generate_icons.py` (`KP_CHROMIUM=<path>` for an existing Chromium); never edit them by hand. After changing the drawing, raise `?v=` in `static/manifest.json`, otherwise installed apps may keep the old icon.

## Project page (`site/`)

Static page at https://inollmann.github.io/konzertplaner/, deployed by `pages.yml` without `site/tools`. No build step, no external requests, relative URLs, no part of the app or its Docker image.
- Pictures: `uv run python site/tools/screenshots.py [--only NAME]` starts the app with invented data in a throwaway DB. Never use real artists or people.
- When features, installation steps or contacted services change, update `site/index.html` too, especially the tables under "Deine Daten".
- `site/sitemap.xml` lists the pages for search engines; add every new page. A `robots.txt` in `site/` would do nothing: crawlers only read it at the root of the host, which belongs to a repository `inollmann.github.io`.

## Dependencies

`pyproject.toml` + `uv.lock` are the only source. `requirements.txt` (Docker, add-on) is a generated export with hashes, never edit it: `uv export --frozen --no-dev --no-emit-project --quiet -o requirements.txt` (pre-commit hook; CI fails if it is outdated).
- Runtime: flask, werkzeug, sqlmodel, requests (Eventim cookies/session; the code still falls back to `urllib`), waitress (server when `KP_DEBUG=0`), tzdata, cryptography (push), psycopg (only for PostgreSQL). Dev only: pillow (`scripts/generate_icons.py`).
- Dependabot leaves `requirements.txt` alone: on its Python PRs run the export command on the PR branch. It mostly updates direct dependencies, so run `uv lock --upgrade` now and then.
- jsdom stays on 29: 30 and 31 break two focus tests in `songs.test.js`.
- `KP_DEBUG=0` serves with waitress (one process, 8 threads), otherwise Flask's development server. `clear_untrusted_proxy_headers=False` must stay: `auth.py` evaluates `X-Forwarded-For`/`-Proto` itself.

## Setlists (`setlists.py`)

Spec: `plans/setlists.md`. Needs `SETLISTFM_API_KEY`; without it the feature is hidden (`features.setlists` in `/api/auth/status`).
- The upper part of the module is pure and holds all rules. The slot follows from the order of `Tour.artist` and `Tour.support` (main support 45 min, others 30 min).
- setlist.fm has no playing times or slots, and support acts rarely have a tour name there: their tour is found through the headliner's date + venue.
- Terms of setlist.fm: only short-term caching (`setlist_cache`), a visible link to the source. Limits: 2 requests/s, 1,440/day per key.
- Never hold a DB session during the requests. Never log the key.
- Songs heard live (`heard_songs()`): one request per show and day (at most 40 shows, 5 days of a festival without a schedule), cached for 24 h like the rest, the counts are never stored. The client sends the attended shows, events of others are ignored. Stops at the first failure and returns what it has.
- Listening (`setlist_videos.py`, needs `YOUTUBE_API_KEY` too, `features.setlist_videos`): a search is the last resort, first come the uploads of the band's channels (1 of 10,000 units per 50). At most 60 searches per day in total and 30 per account, the rest of the 100 is for the song of the month. Ids are cached for 30 days (keys `videos/…` in `setlist_cache`), songs without a video for 7. `songs.pick_video()` decides without asking anybody, so it only takes exact titles.

## Song of the month (`songs.py`)

Spec: `plans/song-des-monats.md`. Only with an active login (`features.songs`, else 404). `YOUTUBE_API_KEY` is optional: without it there is only the link to the YouTube search and the field for an own link.
- The upper part is pure: `rank_videos()` drops other versions (`_HINTS`, only outside of artist and title) and scores the rest. After changing it, compare the results for well-known songs.
- Visible only to the account and `db.friends_of()`. An empty `artist` marks a deleted pick, which must appear nowhere.
- You choose for the next month (`Europe/Berlin`, server time). Until then no answer to others may reveal the pick, not even that it exists. Only somebody without any row up to the current month may once choose for the current one (`can_start`), which is why deleting leaves an empty row.
- `song_news()` creates `songs_ready` and `song_reminder` when `/api/notifications` is fetched (one per account, type and month) and tells which stored ones still apply. The limit in `_notify()` never deletes them.
- `song_heard` is private: only the account itself learns what it has heard.
- `/api/song-thumb/<id>` passes on the preview image, so the browser contacts Google only when a video is played. Nothing is stored on the server; YouTube allows at most 30 days.
- YouTube allows 100 searches per day for the whole key: 24 h cache, 20 per account and day. Store only the video id. The key goes into the header `X-goog-api-key`, never into a URL or log.

## Own tickets (`tickets.py`)

- Personal and more private than tags: no other member, friend or admin may learn anything about status, place or files. Never add them to the feed, `attendees`, notifications or exports. Only the own event JSON has `ticket` (per concert or festival) and `lost_tickets` (files of concerts somebody removed; only their owner deletes them).
- Files are in `ticket_files`, not in `images`, because `_readable()` opens those to members and friends. `/api/ticket-files/<id>` checks the account and is `no-store`.
- Photos of the collection are cut out on the device; only the result is uploaded, the original is not kept. Detection fails on some photos (white on white, a finger over an edge, a table with strong lines), so never save its result unseen. `replaces` in the upload puts a new cut in the place of an old photo.
- Test changes to the detection with photos of real tickets, but never commit photos of others.
- Offline: `ticket-offline.js` fills the cache `konzertplaner-tickets` (index and `entry` files of upcoming concerts, no photos), the service worker answers from it first. The name is also in `service-worker.js` and `login.js`. If the start fails, `main.js` shows what is stored.

## Festival schedule

- `Festival.schedule`: list of `{id, day, stage, band, start, end}` in `events.attrs`, shared by all members and saved with the event (`PUT`, `rev`). A `PUT` without the field keeps it. `end` may be empty.
- `day` is the day of the festival, not of the calendar: an act that starts before 08:00 belongs to the evening before. The server stores what it gets; only the frontend evaluates this boundary.
- The server sorts by day only. Within a day the order is the client's and decides the order of the stages.
- Picks (`event_members.schedule_picks`, ids of acts, `PUT /api/events/<id>/schedule-picks`) are personal and do not change `rev`. Nobody else learns about them unless the account shares them. Ids of removed acts stay stored and are left out of the answer, so editing should keep the id of an act.
- Sharing (`event_members.schedule_shared`, off by default) is per festival and for friends only, not for other members. Only `PUT …/schedule-shared` turns it on, never a payload or a restored backup, and merging events must not reveal picks that were private. `GET …/schedule-friends` is the only way to see picks of others; keep them out of the event JSON, the feed and exports.
- Friends often have the festival as an event of their own: `same_festival()` recognises it like a duplicate or by its schedule (3 acts and half of the smaller plan), `match_acts()` translates their picks into ids of the own schedule. What it lacks is listed as `missing`. An event with `friends_hidden` counts only for friends who are members of the same event.
- Bands in a schedule take the catalogue's spelling and follow renames, but are never added to it and do not count as acts to rate; that is only `bands_to_watch`. The friends' feed has no schedule.
- The import reads the picture in the browser only (`schedule-ocr.js`), it is never uploaded.

## Push (`push.py`)

- Only with an active login. A subscription belongs to a row in `user_sessions`; `_active()` is the only query for devices to send to.
- `notifications.push_pending` is the queue: set in the caller's transaction, the commit only wakes the thread. Dates, changes by Eventim, songs and reminders are sent 9–21 h (`Europe/Berlin`), news from people at once.
- A new notification type needs an entry in `push.KINDS` and `push.describe()` (worded like `notifTitle()` in `notifications.js`).
- Reminders (`reminders.py`): only concerts tagged `tickets`, only for accounts with a device. `due()` holds the rules and is checked again right before sending. Their notifications do not count for the limit in `create_notification()`. The songs are looked up while sending and never stored (terms of setlist.fm).
- Endpoints come from clients: only hosts allowed by `is_push_service()`, no redirects. Never hold a DB session during a request, never log endpoints or keys.
- `kp-push` in `localStorage` marks that the account wants push here. It is a personal key, so an account switch ends the old subscription.
- Never change the secret `push_vapid`: all subscriptions would become useless.

## Eventim proxy (`/api/eventim/*`)

Proxies `https://public-api.eventim.com` to dodge browser CORS. `_eventim_get()` in `eventim.py` uses a **persistent `requests.Session` primed by first hitting `https://www.eventim.de/`** to collect cookies, and sends full Chrome-like headers (incl. `Sec-Fetch-*`, `sec-ch-ua`) — Eventim checks these. If you change headers or the session priming, expect 403s.

## Cancelled and moved concerts (`concert_watch.py`, `concert_changes.py`)

- Cancelled is only what Eventim marks with `status: "Cancelled"`. A missing date never is: the search is sorted by relevance, its pages overlap, and replaced products disappear. Among 1,235 products (December 2026) there were only `Available`, `SoldOut` and `Cancelled`; how other values look is unknown, so they are ignored.
- Postponed dates usually keep their productId and get a new `startDate` or place. If a new product replaces the old one, nothing can be reported.
- A change only counts if the event still has what Eventim said before (`EventimWatch.former`). On the first check only the date of a concert is compared directly; names of venues and festival dates differ too often.
- VIP packages are products of their own: a date counts as cancelled only if no other product of the same show is on.
- The own event JSON has `change` per concert or festival. Nothing is changed by itself: `POST /api/events/<id>/change` takes over date and place, for all members. Always word it as Eventim's statement.

## Backward-compat conventions

- `Tour.artist` is a **list** (co-headlining); `from_dict` accepts a legacy single string. When serializing, keep handling both shapes.
- `Event.from_dict` dispatches on `event_type` (`"tour"` default, `"festival"` otherwise) — new event types must be registered there.
- `Tour`/`Festival` have `from_poster_data()` stubs (documented, unused) reserved for a future vision-model poster extractor.

## Verification

CI (`.github/workflows/ci.yml`) runs on every push to `main` and on PRs across seven jobs:
- **Lockfile, requirements.txt, versions**: `scripts/check_versions.py`, `uv lock --check`, export up to date
- **Lint (ruff)**: `uv run ruff check` + `uv run ruff format --check`
- **Tests (pytest)**: `uv run pytest --cov --cov-report=xml` — 1164 tests; 15 e2e tests deselected by default via `-m "not e2e"`
- **Typecheck (tsc)**: `npx tsc --noEmit` (uses `tsconfig.json`, `checkJs: true`)
- **Tests (vitest)**: `npm test` — 668 tests across `static/js/*.test.js`
- **E2E (Playwright)**: `uv run pytest -m e2e` (chromium)
- **Docker build**: builds and starts the image, checks health, `/login`, `/api/auth/status` and a clean stop

Separate workflows: `release-tag.yml` (push to main), `pages.yml` (project page, push to main touching `site/**`), `audit.yml` (weekly pip-audit + npm audit). Dependabot: weekly, grouped.

Local pre-commit hooks (`.pre-commit-config.yaml`, run via `uv run pre-commit run --all-files`):
- `ruff check --fix` + `ruff format` on staged Python files
- `tsc --noEmit` when `static/js/**` is touched

Run checks manually:
- **Lint**: `uv run ruff check && uv run ruff format --check`
- **Type check**: `npx tsc --noEmit`
- **Python tests**: `uv run pytest` (add `-m e2e` for Playwright)
- **JS tests**: `npm test`
- **All pre-commit hooks**: `uv run pre-commit run --all-files`
- **Runtime**: run `python main.py` and exercise the affected feature at http://localhost:5000.

`import concert; ...` smoke-checks are also fine for quick model edits.

## Working notes

- `plans/` holds long-form implementation specs (e.g. `timeline-reimplementation.md`) with `file:line` references — treat as living design docs, not current state.
- `.claude/` and `opencode.json` are gitignored (agent config, not app code). `.agents/skills/` + `skills-lock.json` track installed opencode skills.
- Comments and UI strings are **German**; match the language when touching user-facing text.
- Keep your answerd short and concise. Only present relevant information to the user.
- When writing code, delegate sub-tasks to sub-agents. Use the main agent only to delegate the tasks and to ensure correct implementation.
