# Song des Monats

Implementierungsplan, Stand 2026-12-23. Noch nicht umgesetzt.

Jedes Konto wählt pro Monat einen Song, den die Freunde einmal hören sollten. Man gibt nur
Interpret und Titel ein; das passende YouTube-Video sucht die App.

## Regeln

- Ein Song je Konto und Monat, im laufenden Monat änderbar. Vergangene Monate bleiben als
  Archiv und lassen sich nur noch löschen.
- Optional ein kurzer Kommentar (max. 300 Zeichen).
- Sichtbar für Freunde (`db.friends_of`) und einen selbst, für sonst niemanden, auch nicht
  für Admins. Endet die Freundschaft, ist auch das Archiv weg.
- Benachrichtigung `song_pick` an Freunde bei der ersten Wahl im Monat, nicht bei Änderungen.
- Im Lokalmodus ausgeblendet, wie der Tab „Freunde“.

## Das richtige Video finden

Vollautomatisch ist „garantiert richtig“ nicht möglich. Deshalb zwei Schritte: Die App
sortiert falsche Versionen aus und schlägt das beste Video vor, **die Person hört vor dem
Speichern kurz rein und bestätigt**. Die Freunde sehen nur das bestätigte Video.

### 1. Song festlegen
MusicBrainz (kostenlos, ohne Key) liefert per Suche die übliche Schreibweise und die Länge des
Originals. Findet es nichts, gelten die Eingaben, ohne Längenvergleich.

### 2. Kandidaten holen
- `search.list`: `q="<Interpret> <Titel>"`, `type=video`, `videoEmbeddable=true`,
  `regionCode=DE`, `maxResults=15`.
- `videos.list` für alle Treffer: `snippet,contentDetails,status`.

### 3. Aussortieren
- nicht einbettbar, nicht öffentlich oder in Deutschland gesperrt
- Titel des Songs fehlt im Videotitel
- Interpret steht weder im Kanal noch im Videotitel
- Hinweis auf eine andere Version, **der nicht in der Eingabe steht**: live, cover, remix,
  acoustic/akustik, unplugged, instrumental, karaoke, demo, sped up, slowed, reverb,
  nightcore, 8D, reaction, tutorial, tribute, edit, session, „full album“.
  Als ganze Wörter und nur im Rest des Titels ohne Songtitel und Interpret prüfen: „Live
  Forever“ oder die Band „Live“ dürfen nicht herausfallen.
- Wer „Titel (live)“ eingibt, will die Live-Version: Dann ist der Hinweis Pflicht.

### 4. Bewerten

| Merkmal | Punkte |
|---|---|
| Kanal „<Interpret> - Topic“ oder Beschreibung „Provided to YouTube by“ (Studioversion vom Label) | +50 |
| Kanal = Interpret oder `<Interpret>VEVO` | +45 |
| Titel enthält „official“ | +10 |
| Länge höchstens 3 s neben dem Original | +25 |
| Länge höchstens 15 s daneben | +10 |
| Länge mehr als 25 % daneben | −40 (offizielle Videos mit Intro: −10) |

- **Sicher** (≥ 60 Punkte): Video vorausgewählt, bis zu 3 Alternativen darunter.
- **Unsicher**: nichts vorausgewählt, Hinweis „Bitte auswählen“, bis zu 5 Kandidaten.
- **Kein Treffer**: Link zur YouTube-Suche und Feld für einen eigenen Link als Notlösung.
  Aus dem Link wird nur die Video-ID übernommen (`[A-Za-z0-9_-]{11}`, nur YouTube-Hosts).

## YouTube-Limits

- Key `YOUTUBE_API_KEY` (kostenlos). Standard sind **100 Suchen pro Tag** für die ganze
  Installation; `videos.list` kostet 1 von 10.000 Einheiten. Bei einem Song je Person und
  Monat reicht das weit. Gesucht wird nur per Knopf, nie beim Tippen; gleiche Suchen
  24 h zwischenspeichern; höchstens 20 Suchen je Konto und Tag.
- Kontingent leer oder kein Key: wie „Kein Treffer“.
- Gespeichert wird nur die Video-ID. Titel und Kanal von YouTube müssten nach 30 Tagen
  erneuert werden; angezeigt werden die eigenen Angaben zu Interpret und Titel.

## Datenmodell

`song_picks` (`SongPick` in `models.py`): `user_id` + `month` (`YYYY-MM`) als
Primärschlüssel, `artist`, `title`, `comment`, `video_id` (null = nur Such-Link),
`created_at`, `updated_at`. `delete_user()` löscht die Einträge und die
`song_pick`-Benachrichtigungen des Kontos.

Der Client sendet den Monat (Zeitzone des Geräts). Der Server akzeptiert ihn nur, wenn er
irgendwo auf der Welt gerade aktuell ist (UTC −12 h bis +14 h).

## API (neues Modul `songs.py`)

- `GET /api/songs?month=YYYY-MM` → `{"mine": …|null, "friends": [{"person", "artist",
  "title", "comment", "video_id"}], "months": ["2027-01", …]}`
- `POST /api/songs/search` `{"artist", "title"}` → `{"confident": bool, "candidates":
  [{"video_id", "title", "channel", "duration"}], "search_url"}`
- `PUT /api/songs/<month>` `{"artist", "title", "comment", "video_id"}`: prüft die Video-ID
  mit `videos.list` (existiert, einbettbar), wenn ein Key gesetzt ist.
- `DELETE /api/songs/<month>`

## Oberfläche

- Bereich „Song des Monats“ oben im Tab „Freunde“, über dem Feed: eigener Song (oder „Song
  auswählen“), daneben die Karten der Freunde, Pfeile zum Blättern durch die Monate.
- Karte: Avatar, Interpret – Titel, Kommentar, Player, Link „Auf YouTube öffnen“.
- Der Player lädt erst nach Klick auf „Abspielen“, vorher geht nichts an Google:
  `https://www.youtube-nocookie.com/embed/<id>` mit
  `referrerpolicy="strict-origin-when-cross-origin"` (ohne Referrer zeigt YouTube
  Fehler 153).
- Auswahl-Fenster: Interpret + Titel → „Video suchen“ → Vorschlag mit Player →
  „Das ist der richtige“ / andere Version wählen → speichern.
- `notifications.js`: `song_pick` öffnet den Bereich.
- Nach der Aktualisierung einmal je Konto per Popup vorstellen (Eintrag in `news.js`).

## Tests

- `tests/test_songs.py`: Bewertung mit festen Beispielen (Studio gegen Live, Cover, Remix,
  Sped-up; „Live Forever“; Eingabe „(live)“; falscher Interpret mit gleichem Titel;
  gesperrt in DE), Sichtbarkeit nur für Freunde, Monatsgrenze, Kontingent leer, ohne Key,
  Konto löschen.
- `static/js/songs.test.js`: Darstellung, Escaping, Player erst nach Klick.

## Offen

- API noch nicht live getestet. Vor der Umsetzung rund 20 echte Songs (auch kleine Bands)
  durchprobieren und die Punkte anpassen.
