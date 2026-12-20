# Benutzerkonten & Teilen (0.4.0)

> Rechte, Freigaben und Profil sind seit 0.5.0 in [multi-user-0.5.md](multi-user-0.5.md) neu geregelt.

Spezifikation und Vertrag zwischen Backend und Frontend.

## Grundsätze

- Deny by default. Jeder Datenzugriff in `db.py` bekommt die `user_id` übergeben; nicht sichtbare Events liefern 404, fehlende Schreibrechte 403.
- Inhalte anderer Konten sind **nicht vertrauenswürdig** (Stored XSS zwischen Konten = Übernahme des Admin-Kontos).
- Keine offene Registrierung. Konten entstehen nur über einmalige Einladungslinks des Admins.

## Tabellen

| Tabelle | Inhalt |
|---|---|
| `users` | `id` (uuid-String), `username` (kleingeschrieben, eindeutig), `name` (Anzeigename), `password_hash` (werkzeug scrypt), `is_admin`, `disabled`, `created_at` |
| `user_sessions` | `id` (öffentliche Kennung), `token_hash` (sha256, eindeutig), `user_id`, `user_agent`, `created_at`, `last_seen` |
| `user_invites` | `id`, `token_hash`, `user_id` (nur bei Passwort-Reset), `created_at`, `expires_at` (7 Tage), einmalig: wird beim Einlösen atomar gelöscht |
| `event_shares` | PK (`event_id`, `user_id`), `can_edit` |
| `event_tags` | PK (`event_id`, `user_id`, `concert_id`; `""` = Festival), `tags` JSON |
| `artist_follows` | PK (`artist_id`, `user_id`) |
| `user_kv` | PK (`user_id`, `key`), `value` JSON, `updated_at` |

Neue Spalten: `events.owner_id`, `images.owner_id` (beide nullable, per `ALTER TABLE` in `init_db`). Die alte Tabelle `kv` bleibt nur für Server-Caches (`repo-update`) und ist nicht mehr über `/api/kv` erreichbar.

## Anmeldung

- Login aktiv, wenn `KP_PASSWORD` gesetzt ist **oder** ein Konto mit Passwort existiert (Entfernen der Variable darf die App nie öffnen). Sonst offener Lokalmodus: alle Anfragen laufen als Admin-Konto, Kontoverwaltung und Teilen sind ausgeblendet (`enabled: false`).
- Beim Start gibt es immer genau ein erstes Admin-Konto (`username` `admin`, `name` `Admin`). `KP_PASSWORD` setzt dessen Passwort beim Anlegen. Ein Fingerabdruck (HMAC mit dem App-Geheimnis) wird gespeichert: Ändert sich `KP_PASSWORD` später, wird das Passwort des ersten Admins darauf zurückgesetzt und seine Sitzungen beendet (Rettungsweg). Unverändertes `KP_PASSWORD` überschreibt ein in der App geändertes Passwort nicht.
- Das signierte Cookie `kp_session` enthält nur noch ein zufälliges Token. Gültig ist es, solange die Zeile in `user_sessions` existiert, das Konto aktiv ist und `last_seen` höchstens 365 Tage alt ist. `last_seen` höchstens einmal pro Stunde schreiben. Die Cookie-Eigenschaften aus 0.3.0 bleiben.
- Unbekannter Benutzername: gleiche Antwort und gleicher Hash-Aufwand (Dummy-Hash), Text „Benutzername oder Passwort falsch“. Drosselung wie 0.3.0, auch für `current` bei Passwortänderung.
- Passwörter 10–200 Zeichen; Benutzername `[a-z0-9._-]{2,32}`; Anzeigename 1–60 Zeichen.

## Übernahme bestehender Daten

Idempotent beim Start, in einer Transaktion: Events und Bilder ohne `owner_id` gehen an den ersten Admin; Tags aus `events.attrs` → `event_tags`; `artists.followed` → `artist_follows`; `kv` (`ratings`, `notifications`, `location`, `venueCache`) → `user_kv`. Ist eine dateibasierte SQLite-DB noch im alten Schema und nicht leer, vorher per sqlite-Backup-API eine Kopie `<name>-vor-0.4.0.db` daneben anlegen (nicht überschreiben; schlägt die Kopie fehl, Start abbrechen).

## Rechte

| Aktion | Besitzer | geteilt „bearbeiten“ | geteilt „ansehen“ |
|---|---|---|---|
| Sehen, eigene Tags setzen, Einladungslink | ja | ja | ja |
| Ändern | ja | ja | 403 |
| Löschen, Teilen verwalten | ja | 403 | 403 |
| Freigabe selbst verlassen | – | ja | ja |

- Admins sehen fremde Events **nicht**.
- Künstler/Venues: gemeinsamer Katalog, alle dürfen anlegen und ändern, nur Admins löschen. `followed` gilt pro Konto. Aus Events abgeleitete Namen (`/api/bands`, `/api/venues`, Stubs) nur aus sichtbaren Events.
- Bilder: lesbar, wenn im Künstlerkatalog verwendet, in einem sichtbaren Event verwendet oder selbst hochgeladen; sonst 404. Neu gesetzte Bild-IDs (Event, Künstler) nur, wenn für das Konto lesbar, sonst 400.

## API

Events enthalten zusätzlich `owner: {id, name}`, `access: "owner"|"edit"|"view"`, `rev` (String) und nur für Besitzer `shares: [{user_id, name, can_edit}]`. `tags` (Festival/Konzert) sind immer die des angemeldeten Kontos.

| Route | Verhalten |
|---|---|
| `GET /api/auth/status` (öffentlich) | `{enabled, authenticated, user: {id, username, name, is_admin} \| null}`; im Lokalmodus ist `user` das Admin-Konto |
| `POST /api/auth/logout` | löscht die Sitzung serverseitig |
| `PUT /api/account` | `{name?, username?}` → User |
| `PUT /api/account/password` | `{current, new}`; beendet alle anderen Sitzungen |
| `GET /api/account/sessions` | `[{id, user_agent, created_at, last_seen, current}]` |
| `DELETE /api/account/sessions/<id>` | nur eigene |
| `GET /api/directory` | `[{id, name}]` andere aktive Konten |
| `GET /api/users` (Admin) | `[{id, username, name, is_admin, disabled, created_at, last_seen, event_count}]` |
| `PUT /api/users/<id>` (Admin) | `{disabled}`; beendet Sitzungen |
| `DELETE /api/users/<id>` (Admin) | löscht Konto samt eigenen Events, Freigaben, Tags, Follows, kv, Sitzungen |
| `POST /api/users/<id>/reset` (Admin) | `{url, expires_at}` |
| `GET/POST /api/invites` (Admin) | offene `[{id, created_at, expires_at}]` / neu `{id, url, expires_at}` |
| `DELETE /api/invites/<id>` (Admin) | zurückziehen |
| `PUT /api/events/<id>/shares` | `{shares: [{user_id, can_edit}]}` ersetzt alle → Event |
| `DELETE /api/events/<id>/share` | eigene Freigabe verlassen |
| `PUT /api/events/<id>/tags` | `{concert_id: string\|null, tags: []}` → Event |
| `PUT /api/events/<id>` | enthält der Body `rev` und passt er nicht → 409 `{error}`; ohne `rev` wie bisher |

Das eigene Konto und der erste Admin lassen sich nicht sperren oder löschen (400). `url` ist ein Pfad (`/join/<token>`), der Ursprung kommt aus dem Browser. Fehler immer als `{error: "<deutsch>"}`. Fehlende Admin-Rechte: 403.

Seiten: `GET/POST /login` mit `username`, `password`, `next` (Template-Kontext `next_url`, `error`, `username`). `GET/POST /join/<token>` öffentlich, rendert `templates/join.html` mit `mode` (`"invite"`, `"reset"`, `"invalid"`), `error`, `username`, `name`; Formularfelder `name`, `username` (nur invite), `password`, `password2`; Erfolg meldet an und leitet nach `/`. `no-store`, `Referrer-Policy: no-referrer`. Wer bereits angemeldet ist, wird beim Einlösen auf das neue Konto umgemeldet.

## Eingaben härten (Server)

Event- und Konzert-IDs `[A-Za-z0-9_-]{1,64}` (sonst neue ID), Konzert-IDs je Event eindeutig; `ticket_link` nur `http(s)://`, sonst verwerfen; Bild-IDs nur UUIDs; Daten nur `YYYY-MM-DD`; Uhrzeit, Namen, Listen nur Strings; Tags nur `tickets`/`watchlist`. Antworten mit `X-Content-Type-Options: nosniff`. `MAX_CONTENT_LENGTH` 32 MB.

## Browser

`localStorage` gehört zum Gerät, nicht zum Konto. Die persönlichen Schlüssel (`kp-ratings`, `kp-notifs`, `kp-location`, `kp-venue-cache`) müssen bei Kontowechsel und beim Abmelden gelöscht und der State zurückgesetzt werden, **bevor** `syncKv` lokale Werte hochlädt. `kp-user` merkt sich die Konto-ID; fehlt der Eintrag, dürfen lokale Werte nur beim Admin übernommen werden.
