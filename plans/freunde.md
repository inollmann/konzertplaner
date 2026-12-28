# Freunde (seit 0.6.3)

Gegenseitige Freundschaften zwischen Konten. Freunde sehen die Events des anderen
im neuen Tab „Freunde“, außer denen, die der andere dort ausgeblendet hat.

## Regeln

- Eine Freundschaft ist gegenseitig: A fragt an, B nimmt an. Danach sehen beide
  die Events des anderen. Ablehnen, Zurückziehen und Beenden löschen den Eintrag;
  danach kann neu angefragt werden.
- Fragt A an, während B schon bei A angefragt hat, sind beide sofort befreundet.
- Nur aktive Konten (nicht `disabled`) können angefragt werden; man selbst nicht.
- „In Freundschafts-Feed unsichtbar“ ist **persönlich** (wie Tags und Notiz): Jedes
  Mitglied eines geteilten Events entscheidet für sich, ob seine Freunde das Event
  über ihn sehen. Standard: aus (sichtbar).
- Ein Freund sieht ein Event, wenn mindestens ein befreundetes Mitglied es nicht
  ausgeblendet hat. Er sieht dann nur diese Mitglieder, keine anderen.
- Freunde sehen **nicht**: Notizen, `comment`, Mitgliederliste, Ticket-Anfragen,
  Tags oder Status von Nicht-Freunden. Sie sehen den Status (Tickets/Merkliste) des
  befreundeten Mitglieds je Konzert.
- Poster und Festival-Logos eines sichtbaren Freundes-Events sind für den Freund
  lesbar (Erweiterung von `_readable_image` in `db.py`).

## Datenmodell

- Neue Tabelle `friendships` (`Friendship` in `models.py`):
  `user_a`, `user_b` (Primärschlüssel; `user_a < user_b`, also sortiertes Paar),
  `requested_by`, `status` (`'pending' | 'accepted'`), `created_at`, `accepted_at`.
- Neue Spalte `event_members.friends_hidden` (BOOLEAN, Standard false), per
  `add_missing_columns()` für bestehende Datenbanken (`"BOOLEAN DEFAULT FALSE NOT NULL"`
  funktioniert in SQLite und PostgreSQL).
- `delete_user()` löscht die Freundschaften des Kontos und die Benachrichtigungen
  dazu.

## API (alle unter dem bestehenden deny-by-default-Login)

Personen haben immer die Form `{id, name, avatar}` wie bei `/api/directory`.

- `GET /api/friends` →
  ```json
  {
    "friends":  [{"id", "name", "avatar", "since": "ISO"}],
    "incoming": [{"id", "name", "avatar", "requested_at": "ISO"}],
    "outgoing": [{"id", "name", "avatar", "requested_at": "ISO"}],
    "others":   [{"id", "name", "avatar"}]
  }
  ```
  Jeweils nach Name sortiert. `others` = alle übrigen aktiven Konten.
- `POST /api/friends/requests` `{"user_id": "..."}` → `{"status": "pending" | "accepted"}`.
  Benachrichtigt den anderen (`friend_request`), bzw. bei sofortiger Annahme den
  Anfragenden (`friend_accepted`). 400, wenn man selbst, schon befreundet oder schon
  angefragt; 404 bei unbekanntem/deaktiviertem Konto.
- `POST /api/friends/<user_id>/accept` → `{"ok": true}`; nur bei offener Anfrage
  **an** einen selbst (sonst 404). Benachrichtigt den Anfragenden (`friend_accepted`).
- `POST /api/friends/<user_id>/decline` → `{"ok": true}`; lehnt eine Anfrage an
  einen selbst ab (keine Benachrichtigung).
- `DELETE /api/friends/<user_id>` → `{"ok": true}`; zieht eine eigene Anfrage
  zurück oder beendet die Freundschaft (keine Benachrichtigung). Offene
  `friend_request`-Benachrichtigungen zu einer zurückgezogenen/abgelehnten Anfrage
  werden gelöscht.
- `GET /api/friends/feed` → Liste der sichtbaren Freundes-Events, nach frühestem
  Datum sortiert. Jedes Element ist `Event.to_dict()` **ohne** `comment`, ohne
  `tags` (leer), ohne `note`/`members`/`requests`/`rev`, plus:
  - `"friends"`: befreundete Mitglieder, die es zeigen (`[{id, name, avatar}]`)
  - `"in_my_list"`: ob man selbst Mitglied ist
  - Festival: `"attendees"`; Tour: je Konzert `"attendees"` — wie bei eigenen
    Events `[{id, name, avatar, status: "tickets" | "watchlist"}]`, aber nur von
    den Freunden aus `"friends"`.
- `GET /api/friends/shared` → eigene Termine, die auch Freunde markiert haben:
  `[{"event_id", "concert_id", "friends": [{"id", "status"}]}]`, `concert_id` ist beim
  Festival `""`. Gleicher Termin heißt: dasselbe Event oder ein eigenes des Freundes mit
  gleichem Künstler, Datum und Ort (Festival: Name und Datum) oder gleicher Eventim-ID.
  Enthalten sind nur IDs eigener Events und nur Freunde, die ihr Event zeigen, auch wenn
  beide Mitglied desselben Events sind. Anzeige unter „Gemeinsam“, Regeln in
  `shared-shows.js`.
- `GET /api/directory` bekommt je Person zusätzlich `"friend": true/false`
  (Sortierung bleibt; das Teilen-Fenster sortiert Freunde selbst nach vorne).
- Eigene Events (`/api/events`, Event-JSON aus `event_json`) bekommen das
  persönliche Feld `"friends_hidden": bool`. `POST /api/events` und
  `PUT /api/events/<id>` nehmen es wie `note` an (nur wenn im Payload vorhanden;
  nur `true`/`false`, sonst 400). Es ändert `rev` nicht.

## Benachrichtigungen

Neue Typen in `notifications`: `friend_request` und `friend_accepted`
(`actor_id` = die andere Person, `event_id` = null). `list_notifications()` liefert
sie wie die anderen (`event: null`, `request: null`); zusätzlich bei
`friend_request` `"friend_status": "pending" | "accepted" | null` (aktueller Stand,
null = zurückgezogen/abgelehnt/beendet), damit die Liste passende Knöpfe zeigt.

## Oberfläche

- Neuer Tab „Freunde“ nach „Favoriten“. Ohne Filterleiste.
- Oben die Personen:
  - Offene Anfragen an mich mit „Annehmen“ / „Ablehnen“,
  - eigene offene Anfragen mit „Zurückziehen“,
  - Freunde (mit „Entfernen“ hinter einer Rückfrage),
  - übrige Konten mit „Anfragen“.
  Kompakt: auf breiten Bildschirmen als schmale Spalte neben dem Feed, am Handy
  über dem Feed (einklappbar, offen solange es keine Freunde gibt).
- Feed: Events der Freunde, „Anstehend“ (Standard) / „Vergangen“, Auswahl je Freund
  (Chips „Alle“ + Namen). Karten kompakt: Typ, Titel, Datum(e), Ort, Poster-Miniatur,
  Avatare der Freunde mit Status. Klick öffnet ein schreibgeschütztes Detail-Fenster;
  ist man selbst Mitglied (`in_my_list`), stattdessen die eigene Eventkarte
  (`openDetail`). Leerer Zustand mit Hinweis.
- Benachrichtigungen: `friend_request` mit „Annehmen“ / „Ablehnen“, solange
  `friend_status === 'pending'`; Klick auf beide Typen öffnet den Tab „Freunde“.
- Event-Editor (Tour und Festival): Checkbox „In Freundschafts-Feed unsichtbar“,
  gespeichert als `friends_hidden`.
- Teilen-Fenster: Freunde zuerst (Abschnitt „Freunde“), dann „Weitere Personen“.
- „Tickets gekauft“ statt „Tickets“ in Eventkarten, Detailansicht, Event-Editor und
  HTML-Export. Filter-Chips behalten „Tickets gekauft“ / „Tickets“ wie bisher.
