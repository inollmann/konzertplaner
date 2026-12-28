# Konzertplaner

Lokales Planungstool für Konzerte und Touren — Flask-Backend + Vanilla-JS-Single-Page-Frontend. Daten in SQLite (via SQLModel, PostgreSQL optional). Deutschsprachige UI.

**[Projektseite mit Bildern](https://inollmann.github.io/konzertplaner/)**: was die App kann und wie du sie installierst.

## Projektstruktur

```
konzertplaner/
├── main.py            Flask-Server & API (~30 Routes)
├── auth.py            Anmeldung, Sitzungen, Zugriffsprüfung (KP_PASSWORD)
├── accounts.py        API für Konten und Einladungen
├── tickets.py         Eigenes Ticket: Papier, Fotos, PDF/QR-Code
├── events.py          Events, Beteiligte, Ticket-Anfragen, Benachrichtigungen
├── catalogue.py       Künstler- und Venue-Katalog ohne Duplikate
├── setlists.py        Setlists von setlist.fm (Regeln und Abruf)
├── setlist_videos.py  YouTube-Videos zu den Songs einer Setlist
├── songs.py           Song des Monats und Suche nach dem YouTube-Video
├── push.py            Push-Benachrichtigungen (Web Push): Verschlüsselung, Abos, Versand
├── concert_watch.py   Abgleich der eigenen Konzerte mit Eventim (abgesagt, verlegt)
├── concert_changes.py Regeln dafür
├── reminders.py       Erinnerung am Tag vor und nach einem Konzert
├── ha_sensors.py      Nächstes Konzert als Sensoren für Home Assistant
├── services.py        Abrufe und Zwischenspeicher für externe Dienste
├── validation.py      Prüfung aller Eingaben
├── concert.py         Datenmodelle (Tour/Festival/Concert/Artist/Venue)
├── db.py              DB-Layer (SQLModel-Engine, Bilder, Konten)
├── upgrade.py         Upgrade älterer Datenbanken, Sicherung, JSON-Migration
├── models.py          SQLModel-Tabellen
├── static/            SPA ohne Build-Step (index.html, js/, style.css, PWA-Assets)
├── templates/         Login- und Einladungsseite (login.html, join.html)
├── data/              SQLite-DB + Legacy-Migrationsquelle (events.json, catalogue.json)
├── scripts/           Hilfsskripte (z. B. PostgreSQL → SQLite Migration)
├── homeassistant/     Home-Assistant-Add-on (config.yaml, Dockerfile, run.sh)
├── site/              Projektseite (GitHub Pages)
├── tests/             pytest (Unit) + Playwright E2E
├── .github/workflows/ CI (ruff, pytest, tsc, vitest, e2e, docker build)
├── pyproject.toml     uv/Dev-Abhängigkeiten
├── requirements.txt   Abhängigkeiten für Docker und Add-on (aus uv.lock erzeugt)
├── repository.yaml    Home-Assistant-Add-on-Repository
├── Dockerfile / docker-compose.yml
├── AGENTS.md          Architektur-Doku (autoritativ)
└── DESIGN.md
```

Das Frontend liegt als ES-Module unter `static/js/` (Eintrittspunkt `main.js`). Eine kompakte Übersicht aller Module findet sich in `AGENTS.md`.

---

## Option 1: Starten (ohne Docker)

Empfohlen: [uv](https://docs.astral.sh/uv/getting-started/installation/) für Paketmanagement.

```bash
uv venv --python 3.13
uv sync
python main.py
```

Dann im Browser: **http://localhost:5000** (debug=True)

> **Keine Datenbank nötig.** Standardmäßig wird SQLite unter
> `data/konzertplaner.db` genutzt. Tabellen werden beim ersten Start automatisch
> angelegt; falls die DB leer ist, wird einmalig aus `data/*.json` migriert.
>
> **PostgreSQL** (optional): `DATABASE_URL` auf eine
> `postgresql+psycopg://…`-URL setzen. Bestehende PostgreSQL-Daten lassen sich
> mit `uv run python scripts/migrate_pg_to_sqlite.py --source <pg-url> --target data/konzertplaner.db`
> nach SQLite übertragen.

---

## Option 2: Starten mit Docker

```bash
mkdir -p data                   # vor dem ersten Start, siehe unten
docker compose up --build        # im Vordergrund
docker compose up --build -d     # im Hintergrund
```

Dann im Browser: **http://localhost:5000**

Der Container läuft nicht als root, sondern schreibt mit der Benutzer-ID 1000 in den Ordner `data`. Fehlt der Ordner, legt Docker ihn unter Linux als root an, und die App kann ihre Datenbank nicht speichern. Hast du selbst eine andere ID (`id -u`), hilft `sudo chown 1000 data`.

Docker Compose nutzt SQLite; die Datenbank liegt im gemounteten Ordner `./data` und bleibt so über Neustarts erhalten. Für PostgreSQL stattdessen in `docker-compose.yml` die Variable `DATABASE_URL` auf eine `postgresql+psycopg://…`-URL setzen — die Compose-Datei enthält keinen Postgres-Service mehr, es wird also eine externe Datenbank erwartet.

---

## Option 3: Home-Assistant-App (früher Add-on)

Das Projekt kann als Home-Assistant-App (HAOS) installiert werden. Apps hießen dort früher Add-ons. Siehe [`homeassistant/DOCS.md`](homeassistant/DOCS.md). Kurzfassung:

1. In HA unter **Einstellungen → Apps → App installieren → Drei-Punkte-Menü → Repositories** die URL `https://github.com/inollmann/konzertplaner` hinzufügen.
2. App **Konzertplaner** installieren, in der Konfiguration ein Passwort setzen und starten.
3. Oberfläche über `http://<HA-HOST>:8069` öffnen (fester Port aus `config.yaml`).

Die Daten liegen unter `/data/konzertplaner.db` und sind damit in HA-Backups enthalten.

---

## Anmeldung & Konten (`KP_PASSWORD`)

Ist die Umgebungsvariable `KP_PASSWORD` gesetzt, verlangt die App eine Anmeldung. Das erste Konto heißt `admin` und bekommt dieses Passwort. **Ohne Passwort ist die App für jeden offen, der sie erreichen kann** — vor einer Freigabe ins Internet also unbedingt setzen.

```bash
KP_PASSWORD='ein-langes-passwort' python main.py
KP_PASSWORD='ein-langes-passwort' docker compose up --build
```

- Jedes Gerät bleibt nach der Anmeldung ein Jahr ab der letzten Nutzung angemeldet.
- Weitere Konten entstehen über Einladungslinks des Admins. Geteilte Events gehören allen Beteiligten gleichermaßen; Tags, Bewertungen und persönliche Notizen hat jedes Konto für sich.
- Passwort vergessen: `KP_PASSWORD` auf einen neuen Wert setzen und neu starten. Das setzt das Passwort des ersten Admin-Kontos zurück. Die Variable zu entfernen, öffnet die App nicht wieder.
- Über das Internet nur per HTTPS zugreifen (z. B. Tailscale Funnel).

---

## Setlists (`SETLISTFM_API_KEY`)

Mit einem kostenlosen Key von [setlist.fm](https://www.setlist.fm/settings/api) zeigt die App zu jedem Konzert die gespielte oder die voraussichtliche Setlist jeder Band. Die Bandkarte zählt daraus, welche Songs du schon live gehört hast. Ohne Key ist beides ausgeblendet, die eigenen Abende je Band bleiben.

```bash
SETLISTFM_API_KEY='…' python main.py
```

Docker Compose übernimmt die Variable aus der Shell oder einer `.env`-Datei, das Home-Assistant-Add-on hat dafür die Option `setlistfm_api_key`. An setlist.fm und MusicBrainz (Songlängen) gehen nur Bandnamen, Songtitel und Datum.

Ist auch ein YouTube-Key eingerichtet (siehe nächster Abschnitt), lässt sich jede Setlist mit „Anhören“ als YouTube-Liste abspielen. Die Suche teilt sich das Tageskontingent mit dem Song des Monats und nutzt höchstens 60 der 100 Suchen. Gefundene Videos merkt sich die App 30 Tage.

---

## Song des Monats (`YOUTUBE_API_KEY`)

Jedes Konto kann seinen Freunden pro Monat einen Song empfehlen. Man wählt ihn für den nächsten Monat und kann ihn bis Monatsende ersetzen; am Ersten (deutsche Zeit) steht er fest und wird für die Freunde sichtbar. Wer neu anfängt, darf einmal auch für den laufenden Monat wählen. Mit einem kostenlosen YouTube-Key sucht die App das passende Video, ohne Key lässt sich ein Link einfügen. Die Funktion gibt es nur mit aktiver Anmeldung.

1. In der [Google Cloud Console](https://console.cloud.google.com/) ein Projekt anlegen.
2. Unter **APIs & Dienste → Bibliothek** die **YouTube Data API v3** aktivieren.
3. Unter **Anmeldedaten** einen **API-Schlüssel** erstellen und ihn auf diese API beschränken.

```bash
YOUTUBE_API_KEY='…' python main.py
```

Ein Rechnungskonto ist nicht nötig, Kosten entstehen nicht: Sind die 100 Suchen pro Tag verbraucht, lehnt YouTube weitere ab. Das Home-Assistant-Add-on hat dafür die Option `youtube_api_key`. An YouTube und MusicBrainz gehen bei der Suche nur Interpret und Titel. Vorschaubilder lädt der Server, der Browser verbindet sich erst beim Abspielen mit YouTube.

---

## Push-Benachrichtigungen

Unter **Mein Konto → Push-Benachrichtigungen** meldet sich ein Gerät auch dann, wenn die App geschlossen ist: bei neuen Terminen, Ticket-Anfragen, geteilten Events, Freundschaftsanfragen, beim Song des Monats sowie am Tag vor und nach einem Konzert. Jede Art lässt sich abschalten. Neue Termine, Songs und Erinnerungen kommen nur zwischen 9 und 21 Uhr (deutsche Zeit).

Die Erinnerung am Vortag nennt Ort, Uhrzeit und die erwartete Setlist des Headliners (nur mit `SETLISTFM_API_KEY`), am Tag danach fragt die App nach einer Bewertung. Beides gilt für Termine, die mit „Tickets gekauft“ markiert sind.

- Voraussetzung sind eine aktive Anmeldung und der Aufruf über **HTTPS**. Auf iPhone und iPad (ab iOS 16.4) muss die App auf dem Home-Bildschirm liegen.
- Zu konfigurieren ist nichts, das Schlüsselpaar des Servers entsteht von selbst und liegt in der Datenbank.
- Der Server braucht ausgehenden Zugriff auf die Push-Dienste der Browser (Google, Mozilla, Apple, Microsoft). Die Nachrichten sind Ende-zu-Ende verschlüsselt, die Dienste sehen nur, dass und wann eine kommt.
- Abmelden, Entfernen des Geräts und Passwortwechsel beenden Push auf den betroffenen Geräten.

---

## Sensoren für Home Assistant

Unter **Mein Konto → Home Assistant** erstellt die App eine fertige Konfiguration für zwei Sensoren: das nächste Konzert (mit Datum, Ort und Beginn als Attributen) und die Tage bis dahin. Das geht mit jeder Installation, die Home Assistant im Netz erreicht, auch mit Docker. Einrichtung und eine Beispiel-Automation stehen in [`homeassistant/DOCS.md`](homeassistant/DOCS.md#sensoren-für-dashboards-und-automationen).

Ohne aktive Anmeldung gibt es „Mein Konto“ nicht. Die Abfrage `GET /api/homeassistant` ist dann ohne Schlüssel offen, der Block `headers` entfällt.

---

## Upgrade von einer älteren Version (PostgreSQL → SQLite)

Frühere Versionen nutzten standardmäßig PostgreSQL (Docker Compose mit `db`-Service).
Seit dieser Version ist **SQLite der Standard**: ohne gesetzte `DATABASE_URL` startet
die App mit einer **neuen, leeren** SQLite-Datenbank unter `data/konzertplaner.db`.
Die alten PostgreSQL-Daten sind **nicht verloren**, werden aber **nicht automatisch**
übernommen — beim Start erscheint lediglich ein Hinweis im Log, wenn die
Standard-Datenbank leer ist.

So übernimmst du bestehende PostgreSQL-Daten:

1. Die alte PostgreSQL-Instanz bzw. das Volume **nicht löschen**.
2. Migration ausführen:
   ```bash
   uv run python scripts/migrate_pg_to_sqlite.py \
       --source postgresql+psycopg://kp:kp@localhost:5432/kp \
       --target data/konzertplaner.db
   ```
3. App neu starten — Events, Artists, Venues und Bilder liegen jetzt in SQLite.

---

## Features

### Event-Verwaltung
- **Touren & Festivals** – Zwei Event-Typen mit unterschiedlichen Feldern (Tour = N Konzerte, Festival = einzelnes Datum/Venue)
- **Eventim-Suche** – Events direkt von Eventim suchen und importieren (proxy über `/api/eventim/*`)
- **Neues Event** – Modal mit Poster-/Logo-Upload (PNG/JPG/WebP), Artist (Co-Headlining), Tourname, Support Acts, beliebig viele Konzerttermine, mehrtägige Events, Tags ("Tickets gekauft", "Merkliste"), Preis, Ticket-Link, Notizen
- **Teilen & Ticket-Anfragen** – Events mit anderen Konten teilen, Tickets für andere eintragen (mit Bestätigung), doppelte Events zusammenlegen
- **Teilen** – Events in der App mit anderen Konten teilen, mit Benachrichtigung und Ticket-Anfragen

- **Meine Tickets** – Je Termin festhalten, ob das Papierticket da ist und wo es liegt, dazu Fotos für die Sammlung (das Ticket wird auf dem Gerät ausgeschnitten und gerade gezogen, die Sammlung ist ein Stapel zum Durchblättern) und optional ein PDF oder QR-Code für den Einlass. Nur für das eigene Konto sichtbar, auch bei geteilten Events. PDFs und Codes anstehender Konzerte liegen zusätzlich auf dem Gerät und öffnen sich ohne Netz (nur über HTTPS; beim Abmelden werden sie gelöscht)

### Ansichten
- **Konzertliste** – Alle Touren/Festivals als Cards, mit Unteransicht **Zeitstrahl** (virtuelle horizontale Timeline)
- **Kalender** – Monatskalender mit Konzert-Events und Hover-Details
- **Karte** – Interaktive Leaflet-Karte mit allen Venue-Standorten, gruppierten Markern, Farbcodierung (Tour/Festival/Gemischt), Drag & Drop, gecachte Koordinaten
- **Shows** – Bewertete Events gruppiert/sortiert, Histogramme
- **Verlegt oder abgesagt** – der Server vergleicht eingetragene Konzerte mit Eventim und meldet Absagen, neue Termine und neue Orte
- **Favoriten** – Artists verfolgen, Eventim-Lookup

### Bewertungen & Kataloge
- **Bewertungen** – Vergangene Konzerte bewerten (1–10 Punkte), Artist-Zusammenfassungen
- **Artist-Katalog** – Verwaltung aller Artists mit Logo und Foto
- **Venue-Katalog** – Verwaltung aller Venues
- Beide Kataloge sind gemeinsam, füllen sich aus den Events und vermeiden Duplikate (Schreibweise, Stadt im Venue-Namen)

### Filter & Suche
- Nach Tags filtern (Tickets gekauft, Merkliste) – funktioniert in Liste, Kalender und Karte
- Eventim-Direktsuche im Header

### Import/Export
- Export als HTML, CSV oder iCal (.ics)
- Kalender-Abo: ein geheimer, widerrufbarer Link je Konto hält den Kalender auf dem Handy aktuell („Mein Konto“, nur mit Anmeldung)
- Backup / Restore als eine JSON-Datei: eigene Events samt Bildern und Tickets, Künstler, Venues, Bewertungen und Einstellungen (ohne Profilbilder)
  - Lässt sich auf einem frischen Server einlesen; mehrfaches Einlesen legt nichts doppelt an
  - Bei vorhandenen Events und Künstlern werden nur fehlende Bilder und Angaben ergänzt; Bewertungen aus dem Backup ersetzen abweichende
  - Ältere Backups (Version 1 bis 3) bleiben lesbar, enthalten aber keine Bilder
- Statistiken (Konzerte, Ausgaben, etc.)
- Jahresrückblick zum Durchwischen: Shows, bester Abend, Städte, Ausgaben und ein Bild zum Teilen
- Bandkarte: alle eigenen Abende mit einer Band samt Bewertungen und, mit setlist.fm-Key, welche Songs man live gehört hat und wie oft

### Design & Anpassung
- Farbschemata Dark, Light und Midnight, eigene möglich
- Design-Tool (Farben/CSS, externes Tool unter `/design-tool`, nur für Admins)
- Custom CSS

### PWA
- Installierbar (manifest + Service Worker)

---

## Persistenz

- **SQLite** (Standard) via SQLModel — Events, Artists, Venues und Bilder; **PostgreSQL** per `DATABASE_URL` wählbar
- **Bilder** in `images`-Tabelle (BLOB/BYTEA), ausgeliefert über `/api/img/<uuid>`. Keine Bildspeicherung auf Festplatte
- **`data/*.json`** sind Legacy-Migrationsquelle: werden nur beim ersten Start gelesen, wenn die DB leer ist, danach nicht mehr
- **Multi-worker-safe** — kein In-Memory-State, jede Anfrage liest/schreibt die DB (bei SQLite einen einzelnen Prozess betreiben)
- **Browser-Cache** — Designs, Farben, Favoriten in localStorage

---

## Technologie

- **Backend**: Flask, SQLModel, SQLite (psycopg optional für PostgreSQL)
- **Frontend**: Vanilla JavaScript (ES Modules), CSS Variables, Leaflet.js + OpenStreetMap
- **Typen**: TypeScript-Check via `tsc --noEmit` (ambient types in `static/js/types.d.ts`)
- **PWA**: manifest.json + service-worker.js

---

## Entwicklung & Tests

```bash
# Lint / Format
uv run ruff check
uv run ruff format --check

# Python-Tests (Unit, in-memory sqlite)
uv run pytest --cov

# Python E2E (Playwright, separat markiert)
uv run playwright install --with-deps chromium
uv run pytest -m e2e

# Frontend-Tests (vitest, jsdom)
npm test

# Typecheck (Frontend)
npx tsc --noEmit
```

CI läuft automatisch auf Push und Pull Requests (`.github/workflows/ci.yml`) mit sieben Jobs: Lockfile und Versionen, ruff lint+format, pytest, tsc, vitest, Playwright E2E und Docker Build.
