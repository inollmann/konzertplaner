# Multi-User-Konzept (0.5.0)

Baut auf `benutzerkonten.md` (0.4.0) auf. Bei Widerspruch gilt dieses Dokument. Grundsätze bleiben: deny by default, Zugriff wird nur in `db.py` entschieden, Inhalte anderer Konten sind nicht vertrauenswürdig.

## 1. Profil

- `users` bekommt `first_name`, `last_name` (je 1–40 Zeichen) und `avatar_id`. Der Benutzername dient nur der Anmeldung und wird anderen (außer Admins in der Benutzerliste) nie gezeigt. Altbestand: `name` am ersten Leerzeichen teilen; „Admin“ zählt als nicht angegeben (beide Felder leer). Die alte Spalte `name` wird danach nicht mehr benutzt.
- `profile_complete` = Vor- und Nachname vorhanden. Sonst fragt die App nach der Anmeldung in einem nicht schließbaren Dialog danach (Abmelden bleibt möglich).
- **Anzeigename** (zentral im Backend berechnet, über alle Konten): Vorname, wenn er einmalig ist (ohne Groß-/Kleinschreibung). Sonst Vorname + kürzester eindeutiger Anfang des Nachnamens mit Punkt („Tim C.“, „Tim L.“, bei Bedarf „Tim Ca.“), notfalls voller Nachname. Ohne Nachnamen nur der Vorname, ohne Vornamen „Admin“ bzw. „Unbekannt“.
- **Profilbild**: `POST /api/account/avatar` (multipart `avatar`, max. 2 MB, PNG/JPEG/WebP anhand der Magic Bytes, nicht der Endung), `DELETE /api/account/avatar`. Im Browser quadratisch zugeschnitten und auf 512 px verkleinert. Altes Bild löschen. Für alle angemeldeten Konten lesbar. Ohne Bild: Kreis mit dem ersten Buchstaben des Vornamens.
- Person in JSON immer: `{id, name, avatar}` (`name` = Anzeigename, `avatar` = Bild-ID oder null). Das eigene `user` in `/api/auth/status` zusätzlich `username, first_name, last_name, is_admin, profile_complete`. `PUT /api/account` nimmt `first_name, last_name, username`.

## 2. Events gehören allen Beteiligten gleichermaßen

- Neue Tabelle `event_members`: PK (`event_id`, `user_id`), `added_by`, `created_at`, `note`. Besitzer, `event_shares`, „ansehen/bearbeiten“, `owner`, `access`, `shares` entfallen.
- Sichtbar, änderbar (weiter mit `rev`/409) und weiterteilbar nur für Mitglieder; alle anderen 404.
- `DELETE /api/events/<id>` entfernt das Event **nur aus der eigenen Liste** (Mitgliedschaft, eigene Tags). Bewertungen des Kontos zu diesem Event ebenfalls entfernen. Verlässt das letzte Mitglied das Event, wird es samt offener Anfragen gelöscht. Niemand kann andere entfernen.
- `POST /api/events/<id>/members` `{user_ids: []}` fügt aktive Konten sofort hinzu und benachrichtigt jedes neue. Bereits Beteiligte werden übersprungen. Antwort: Event.
- Konto löschen: Mitgliedschaften, Anfragen und Benachrichtigungen entfernen; Events ohne verbleibende Mitglieder löschen, geteilte bleiben den anderen erhalten.
- **Zwei Notizfelder**: `comment` = „Weitere Informationen“ (gemeinsam), `note` = „Persönliche Notizen“ (nur eigenes Konto, nie für andere sichtbar). `note` in `POST`/`PUT /api/events` und `PUT /api/events/<id>/note` `{note}`; ändert `rev` nicht. Max. 10 000 Zeichen.
- Individuell sind: Tags, Bewertungen, persönliche Notizen.
- Geteilt wird **nur innerhalb der App** mit vorhandenen Konten. Die Einladungslinks zu Events (`/invite/…`, `/api/events/<id>/invite`, `/api/invite/import`) entfallen ersatzlos; Links zum Anlegen eines Kontos (`/join/…`) bleiben.

Event-JSON zusätzlich: `rev`, `note`, `members: [Person]`, am Festival bzw. je Konzert `tags` (eigene) und `attendees: [{...Person, status: "tickets"|"watchlist"}]` (alle Mitglieder mit Tag, einschließlich des eigenen Kontos; beide Tags → `tickets`), sowie `requests: [{id, concert_id, from: Person, to: Person, message?}]` nur offene; `message` nur für Absender und Empfänger.

## 3. Ticket-Anfragen

Tabelle `ticket_requests`: `id, event_id, concert_id ("" = Festival), from_user, to_user, message, status (pending|accepted|declined), created_at, decided_at`. Höchstens eine offene je Event, Konzert und Empfänger (409, auch bei Gleichzeitigkeit).

| Route | Verhalten |
|---|---|
| `POST /api/events/<id>/ticket-requests` | `{user_id, concert_id, message}` (max. 300 Zeichen); Absender muss Mitglied sein, Empfänger aktiv und nicht man selbst; hat er schon „tickets“ → 400. Empfänger muss **kein** Mitglied sein und sieht das Event bis zur Annahme nicht (nur die Angaben in der Benachrichtigung). |
| `POST /api/ticket-requests/<id>/accept` | nur Empfänger; `{merge_from?: event_id}`. Macht ihn bei Bedarf zum Mitglied und setzt `tickets` für das Konzert. |
| `POST /api/ticket-requests/<id>/decline` | nur Empfänger; ändert sonst nichts. |
| `DELETE /api/ticket-requests/<id>` | nur Absender, zieht eine offene Anfrage samt Benachrichtigung zurück. |

Der Absender erfährt Annahme und Ablehnung. Bereits entschiedene Anfragen → 409. Wird das Konzert entfernt oder der Typ gewechselt, verfallen offene Anfragen. Verlässt der Absender das Event, bleibt die Anfrage gültig, solange das Event existiert.

## 4. Doppelte Events zusammenlegen

- Doppelt sind zwei eigene Events, wenn es Touren mit einem gemeinsamen Artist und mindestens einem Konzert mit gleichem Datum und gleichem Venue-Schlüssel sind, oder Festivals mit gleichem Namen und Startdatum (normalisiert wie in 6).
- Unabhängig davon sind zwei Events doppelt, wenn sie eine Eventim-ID (productId) gemeinsam haben: gespeichert beim Import (`Concert.eventim_id`, `Festival.eventim_ids`) oder, bei älteren Events, aus dem Ticketlink `eventim.de|at|ch/event/…-<productId>/` abgeleitet; Umbenennungen von Venue oder Name ändern daran nichts. Beim Zusammenlegen von Touren werden Konzerte zuerst über die Eventim-ID, dann über Datum und Venue zugeordnet.
- `POST /api/events/<ziel>/merge` `{from}`: man muss Mitglied beider sein, beide müssen nach obiger Regel doppelt sein (sonst 400). Verschiebt **nur das eigene Konto** von `from` nach `ziel`: eigene Tags der passenden Konzerte (Vereinigung), eigene Bewertungen und persönliche Notiz (anhängen, falls beide gefüllt). Konzerte, die im Ziel fehlen, werden ergänzt; fehlendes Poster/Logo, Preis, Ticketlink, Uhrzeit aufgefüllt, Vorhandenes nie überschrieben. Weicht `from.comment` ab, wandert er in die **persönliche** Notiz (er war für die anderen nicht sichtbar). Offene Anfragen zu `from` wandern mit, wenn `from` dabei gelöscht wird. Danach `from` verlassen wie bei DELETE. Alles in einer Transaktion.
- Vorschläge kommen als `duplicates: [{id, title}]` in der Benachrichtigung (nur eigene Events des Empfängers) und in jedem eigenen Event (die anderen eigenen Events mit gemeinsamem Merkmal; Hinweis in der Detailansicht, zusammengelegt wird in das Event mit mehr Beteiligten, bei Gleichstand in das ältere); die App fragt, zusammengelegt wird nie ungefragt.

## 5. Benachrichtigungen

- Tabelle `notifications`: `id, user_id, type (share|ticket_request|ticket_accepted|ticket_declined), actor_id, event_id, request_id, read, created_at`; höchstens 100 je Konto (älteste gelesene zuerst löschen, offene Anfragen nie).
- `GET /api/notifications` → neueste zuerst `[{id, type, read, created_at, actor: Person|null, event: {id, title, event_type, date, end_date, city, venue, visible}|null, request: {id, status, message, concert_id}|null, duplicates}]`. Angaben zum Event kommen live aus der DB und beschränken sich auf diese Felder.
- `POST /api/notifications/read` `{ids: [] | null}` (null = alle). Nur eigene.
- Der Browser fragt alle 60 s bei sichtbarem Tab und beim Zurückkehren ab; kommt Neues, werden die Events neu geladen.
- Hinweise auf neue Termine von Favoriten bleiben wie bisher (kv `notifications`) und erscheinen gemischt in derselben Liste.
- Versionshinweise entfallen vollständig: `updates.js`, `/api/repo-update`, GitHub-Abfrage, SHA-Ermittlung, kv-Cache, Toast, CSS, `.git`-Mount in `docker-compose.yml`, Doku; alte `kp-update-*`-Schlüssel beim Start löschen.

## 6. Gemeinsamer Artist- und Venue-Katalog ohne Duplikate

- Beim Speichern eines Events landen alle Artists (Headliner, Support, Festival-Bands) und Venues automatisch im Katalog. Einmalig beim Upgrade auch die aus vorhandenen Events. Anlegen und Ändern dürfen alle, Löschen und Zusammenführen nur Admins.
- **Schlüssel**: Unicode NFKC, casefold, Leerraum zusammengefasst und getrimmt. Keine weitergehende Ähnlichkeitssuche.
- **Automatische Ersetzung** bei jedem Schreiben (Events, Import, Katalog): gleicher Schlüssel → vorhandene Schreibweise, auch in `support_present`; die Liste danach ohne Doppelte. Städte übernehmen die vorhandene Schreibweise.
- Venue mit Stadt im Namen: steht die Stadt als eigenes Wort am Ende oder Anfang (getrennt durch Leerzeichen, Komma, Bindestrich, Schrägstrich oder in Klammern), gilt der Name ohne Stadt als gleichwertig, in beide Richtungen, aber **nur, wenn es das andere Venue in derselben Stadt bereits gibt**. Ohne Stadtangabe: `name` = vorhandener Name + dessen Stadt → Name und Stadt übernehmen, nur bei eindeutigem Treffer. Sonst bleibt der eingegebene Name („Stadthalle Köln“, „Kölnarena“).
- `POST` in den Katalog mit vorhandenem Schlüssel liefert den vorhandenen Eintrag (leere Felder ergänzen, `followed` setzen). Umbenennen auf einen vorhandenen Schlüssel → 409. Umbenennen ändert den Namen in allen Events (`rev` erhöhen) und in den Bewertungen aller Konten mit.
- **Vorhandene Duplikate** führt nur der Admin zusammen: `GET /api/catalogue/duplicates` → `[{kind: "artist"|"venue", keep: id, items: [{id, name, city?, logo?, event_count}]}]`; `POST /api/catalogue/merge` `{kind, keep, remove: [ids]}`. Passt Events, Follows und Bewertungen aller Konten an (bei Konflikt gewinnt der vorhandene Wert von `keep`), ergänzt fehlende Bilder/Eventim-Felder, löscht die anderen und merkt sich deren Schlüssel in `catalogue_aliases`, damit sie künftig ersetzt werden, auch bei `PUT /api/kv/ratings`.

## 7. Admin

- `GET /api/admin/storage`: `{total_bytes, images: {count, bytes}, free_bytes|null, copies: [{name, bytes}], accounts: [{...Person, events, images, image_bytes}]}`. SQLite: Datei + WAL, `copies` sind die `-vor-*.db`-Sicherungen; PostgreSQL: `pg_database_size`. Nur Größen und Anzahlen, keine Inhalte.
- `user_invites.created_by`; `join.html` bekommt `inviter` (Anzeigename oder leer): „Du wurdest von <Name> eingeladen, ein Konzertplaner-Konto anzulegen.“ Formularfelder jetzt `first_name, last_name, username, password, password2`.
- `GET /api/users` enthält Person + `username, first_name, last_name, is_admin, disabled, created_at, last_seen, event_count`.
- `/design-tool` und dessen Datei unter `/static/` nur für Admins (403), Menüpunkt ebenso.

## 8. Übernahme von 0.4.0

In einer Transaktion, idempotent, vorher Sicherung `<name>-vor-0.5.0.db` (Regeln wie bei 0.4.0; ein Upgrade direkt von 0.3.0 muss ebenfalls funktionieren): `owner_id` und `event_shares` → `event_members` (alle gleichberechtigt); danach `owner_id` leeren und `event_shares` leeren. Events ganz ohne Mitglied gehen an den ersten Admin. `comment` von Events mit genau **einem** Mitglied wandert einmalig in dessen persönliche Notiz (bisher nur für diese Person gedacht), bei geteilten Events bleibt er gemeinsam. Sitzungen bleiben gültig.

## 9. Oberfläche

- Menü: unten links fest stehend eigenes Profilbild und Vorname; Klick öffnet „Mein Konto“ (Vor-/Nachname, Benutzername, Bild hochladen/zuschneiden/entfernen, Passwort, Geräte). Der bisherige Menüpunkt „Mein Konto“ entfällt. Im Lokalmodus ausgeblendet.
- Events (Liste und Details): runde Profilbilder der `attendees` je Konzert bzw. Festival, Ring in `--tickets-color` bzw. `--watch-color`, Status zusätzlich als Text für Screenreader/Tooltip. Viele Personen: überlappend, ab 5 „+n“. Offene Anfragen gestrichelt/abgeblendet mit „angefragt“. Bei einem Event nur mit eigenem Konto keine Bilder in der Liste anzeigen.
- Detail: „Teilen“ (Personen auswählen), „Ticket für jemanden“ je Konzert (Person, Nachricht), „Weitere Informationen“ und „Persönliche Notizen“ klar unterschieden („für alle sichtbar, die das Event haben“ / „nur für dich sichtbar“). Löschen heißt „Aus meiner Liste entfernen“ und nennt die Folge (bleibt bei anderen / wird endgültig gelöscht).
- Glocke: Anfragen mit Annehmen/Ablehnen direkt in der Liste, Nachricht sichtbar; bei `duplicates` Nachfrage, ob zusammengelegt werden soll.
- Admin: „Datenbank“ (Größen, Duplikate prüfen und einzeln zusammenführen mit wählbarem Zielnamen).
