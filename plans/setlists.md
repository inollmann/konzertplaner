# Setlists (setlist.fm)

Implementierungsplan, Stand 2026-12-23, an echten Daten von setlist.fm und MusicBrainz geprüft.
Reihenfolge der Musik-Features: **Setlists → Song des Monats (`song-des-monats.md`) → Last.fm (`lastfm.md`, zurückgestellt)**.

Zu jedem Konzert zeigt die Detailansicht je Band die gespielte oder die voraussichtliche
Setlist. Gibt es zur gespeicherten Tour noch keine, wird sie aus den letzten Touren
geschätzt, passend zur Spielzeit des Slots der Band.

## 1. Slot und Spielzeit

Der Slot folgt aus der **Reihenfolge** der Bands im Event; kein neues Feld im Event:

| Slot | Woher | Annahme Spielzeit |
|---|---|---|
| Headliner | alle in `Tour.artist` (auch Co-Headliner) | keine Zielzeit, volle Setlist |
| Haupt-Support | erste anwesende Band aus `Tour.support` | 45 min |
| Opener (3., 4., … Band) | alle weiteren | 30 min |

- „Anwesend“ = in `support_present` des Termins. Fehlt die 1. Support-Band an einem
  Termin, rückt die nächste auf. Sortiert wird nach `Tour.support`, nicht nach
  `support_present`.
- Bei nur einer Support-Band: Haupt-Support.
- Die Pills im Editor sind schon per Drag sortierbar. Neu ist nur ein Hinweis unter dem
  Feld: „Reihenfolge = Running Order, Haupt-Support zuerst“. Bestehende Events können
  falsch sortiert sein; deshalb zeigt jede Setlist ihren angenommenen Slot an.
- Festival (`bands_to_watch`): Die Reihenfolge sagt nichts über den Slot. Standard 45 min,
  im Setlist-Bereich umschaltbar (30 / 45 / 60 / 90 min, nur Ansicht, nicht gespeichert).

setlist.fm liefert **keine Spielzeiten und keinen Slot** vergangener Konzerte. Beides
wird über die Songanzahl geschätzt:

    Minuten ≈ Summe der Songlängen + 0,5 min Pause je Song

Songlängen kommen von **MusicBrainz** (kostenlos, ohne Key; die MBID der Band ist dieselbe):
eine Suche je Band `GET https://musicbrainz.org/ws/2/recording?fmt=json&limit=100&query=arid:<mbid> AND recording:("A" OR "B" …)`,
Median aller Aufnahmen mit gleichem Titel. Fehlende Songs bekommen den Median der Band, ohne
jede Länge 4 min. Echte Längen sind nötig: thrown spielt 21 Songs mit unter 2 min, Polaris in
45 min etwa 9. MusicBrainz antwortet oft mit 503 → bis zu 5 Versuche, 1,1 s Abstand; scheitern
alle, nichts Falsches lange cachen (10 min) und mit 4 min rechnen.
Songs mit `tape: true` (Intro vom Band) zählen nicht mit und werden nicht als Song gezeigt.

## 2. Suche je Band

Jede Band wird **einzeln** gesucht. Die erste Stufe mit Treffer gewinnt, die Stufen
können sich also je Band unterscheiden (Headliner aus der Tour, Opener geschätzt).

1. **Gespielt**: Setlist dieser Band an genau diesem Datum mit Songs. Bei mehreren am
   selben Tag entscheidet die Stadt. Anzeige „Gespielt“.
2. **Diese Tour**: Setlists derselben Tour, vor oder nach dem Termin (der Termin selbst hat
   ja keine). Tournamen fehlen auf setlist.fm sehr oft, bei Supports fast immer. Deshalb:
   - **Headliner**: Tourname passt zu `tour_name` (`name_key`, Jahreszahlen ignoriert, eins
     enthält das andere; leer, „Tour“ und „Live“ passen nie) und liegt höchstens 6 Monate vom
     Termin entfernt. Sonst der zusammenhängende Block um den Termin: benachbarte Konzerte mit
     höchstens 10 Tagen Abstand, gleichem Tournamen (auch „keiner“); das nächste Konzert liegt
     höchstens 10 Tage vom Termin entfernt.
   - **Support/Opener**: gleiches Datum und gleiche Venue (`venue.id`) wie eine Setlist des
     Headliners aus „diese Tour“; auch die ohne eingetragene Songs zählen für den Abgleich.
   - Festival: Stufe entfällt.
   Anzeige „Von dieser Tour (N Konzerte)“.
3. **Letzte Touren**: die letzten Setlists mit Songs, höchstens 24 Monate vor dem Termin
   und höchstens 20 Stück. Reichen 3 Treffer nicht, ohne Altersgrenze.
   Anzeige „Geschätzt aus den letzten Touren“.
4. Nichts gefunden: „Keine Setlists gefunden“ mit Link zur Suche auf setlist.fm.

Unvollständige Setlists zählen in Stufe 2 und 3 nicht: unter 3 Songs oder weniger als die
Hälfte des Medians der Band (kommt vor: 1 oder 2 Songs eingetragen).

### Passend zum Slot auswählen (Stufe 3)

- **Headliner**: Gibt es mindestens 3 Setlists ab geschätzt 50 min, zählen nur diese (die Band
  kann zuletzt fast nur Support gespielt haben; deshalb bis zu 5 Seiten laden). Danach Setlists mit weniger als 60 % der Songs des oberen Quartils weglassen.
  Das sind meist Festival- und Support-Auftritte.
- **Support/Opener**: Setlists bevorzugen, deren geschätzte Dauer höchstens 25 % von der
  Zielzeit abweicht.
  - Mindestens 3 davon: nur diese verwenden.
  - Sonst (die Band spielte zuletzt nur eigene, lange Shows): alle verwenden und die
    Vorhersage auf die Zielzeit **kürzen**. Anzeige zusätzlich „auf 45 min gekürzt“.

### Aus mehreren Setlists eine Vorhersage machen (Stufen 2 und 3)

1. Songs über normalisierten Namen zusammenfassen; Häufigkeit = Anteil der Setlists.
   Neuere Setlists zählen mehr (Halbwertszeit 6 Monate).
2. Nach Häufigkeit auffüllen, bis die Zielzeit erreicht ist (Support/Opener) bzw. bis die
   Medianzahl an Songs erreicht ist (Headliner und Stufe 2).
3. Ausgewählte Songs nach ihrer mittleren relativen Position sortieren. Die Zugabe steht
   getrennt; bei Support/Opener entfällt sie.
4. Anzeige je Song „8 von 10“, Songs unter 50 % abgeschwächt („vielleicht“).

## 3. Backend

Neues Modul `setlists.py`: oben der reine Teil (`slots()`, `estimate_minutes()`,
`pick_reference()`, `predict()`), unten der Abruf. Nur der reine Teil enthält die Regeln
aus 1 und 2, damit sie ohne Netz testbar sind.

- Key: `SETLISTFM_API_KEY`. Ohne Key ist das Feature unsichtbar.
  HA-Add-on: Option `setlistfm_api_key` (`password?`) in `config.yaml`, Export in `run.sh`.
- Band → MBID: neue Spalte `artists.setlistfm_mbid` (über `add_missing_columns()`).
  Gefunden mit `GET /search/artists?artistName=…&sort=relevance`, nur bei **exakt**
  gleichem Namen (`name_key`). Gleichnamige Bands sind häufig (4× „Polaris“, 3× „Architects“):
  von höchstens 4 Kandidaten `total` ihrer Setlists vergleichen. Hat eine mindestens 20 und
  mindestens 5-mal so viele wie die nächste, gilt sie, sonst `ambiguous`. `choices` ist bei
  mehreren Kandidaten immer gefüllt, damit sich die Wahl korrigieren lässt.
- Abruf: `GET /artist/{mbid}/setlists?p=1…3` (Headliner bis 5) (neueste zuerst, 20 je Seite), Datum ist
  `dd-MM-yyyy`. 404 heißt „keine Treffer“. Angekündigte Konzerte (leere Sets) überspringen.
  Für vergangene Termine jenseits der 3 Seiten `GET /search/setlists?artistMbid=&date=`.
- Tabelle `setlist_cache` (`key` PK, `value` JSON, `fetched_at`): 24 h, negative
  Treffer 7 Tage, abgelaufene Einträge beim Schreiben löschen. Die Nutzungsbedingungen
  erlauben nur **kurzes** Zwischenspeichern, also keine dauerhafte Kopie anlegen.
- Limit laut Community 2 Anfragen/s und 1.440/Tag: prozessweites Lock mit 0,5 s Abstand;
  bei 429 veralteten Cache nutzen, sonst Meldung. Eine Tour mit 4 Bands braucht beim
  ersten Mal rund 8–16 Anfragen, danach keine.
- Liegt der Termin vor den geladenen Seiten, zusätzlich
  `GET /search/setlists?artistMbid=&year=` (höchstens 3 Seiten).
- Beide Dienste: `User-Agent: concert-planner/1.0`, 15 s Timeout, keine Weiterleitungen.
- Gesendet werden nur Bandnamen/MBID und Datum, keine Kontodaten.

`GET /api/events/<eid>/setlists?concert_id=…` (über `_require_event`, sonst 404):

```json
{"acts": [{
  "name": "…", "slot": "headliner|main_support|opener|festival", "target_minutes": 45,
  "source": "played|tour|recent|none|ambiguous", "based_on": 10, "shortened": true,
  "estimated_minutes": 44,
  "songs": [{"name": "…", "share": 0.8, "encore": false, "cover": "…"}],
  "url": "https://www.setlist.fm/…",
  "choices": [{"mbid": "…", "name": "…", "disambiguation": "…"}]
}]}
```

`artist_id` (Katalog-ID oder null) steht zusätzlich je Band dabei.
`PUT /api/artists/<aid>/setlistfm` `{"mbid": …}` speichert die Auswahl (gilt für alle Konten).

`GET /api/auth/status` bekommt für angemeldete Konten `"features": {"setlists": bool}` (Key gesetzt).

## 4. Oberfläche

- Neues Modul `static/js/setlists.js`. In `buildDetailHTML()` (`list.js`) bekommt jeder
  Termin einen Knopf „Setlists“. Geladen wird erst beim Aufklappen.
- Je Band ein Abschnitt: Name, Slot („Haupt-Support · ca. 45 min“), Herkunft, Songliste.
- Der Link zu setlist.fm ist Pflicht: normaler `<a>`, ohne `nofollow`.
- Songtitel sind fremde Inhalte: immer `esc()`.

## 5. Tests

- `tests/test_setlists.py`: Slots (Co-Headliner, fehlender 1. Support, Festival), Vorrang
  der Stufen je Band, Tour über Headliner-Venue erkannt, „Tour“ passt nie, Support mit und
  ohne kurze Setlists, Kürzen auf 45/30 min, Headliner ohne Festival-Sets, `tape`,
  leere Sets, 404, 429, mehrdeutige Band, kein Zugriff ohne Mitgliedschaft.
- `static/js/setlists.test.js`: Darstellung und Escaping.

## 6. Später

Song-Statistik im Shows-Tab („4× live gehört“). Sie braucht die Setlists aller besuchten
Konzerte. Vorher in den Nutzungsbedingungen klären, ob das Speichern dafür erlaubt ist.

## 7. Hinweis auf Neues

Neue Kern-Features stellt ein Popup jedem Konto **einmal** vor, auf allen Geräten zusammen.
`static/js/news.js`: Liste `NEWS = [{id, feature, icon, title, text, action?}]`; mehrere neue
Einträge stehen in einem Popup. Gesehenes liegt im Konto (`/api/kv/news`, `{"seen": {id: true}}`),
nicht im `localStorage`. Erst zeigen, wenn die App geladen ist und kein anderes Fenster (z. B. die
Profil-Abfrage) offen ist. Einträge, deren `feature` nicht verfügbar ist, warten, bis es das ist.
Kann der Stand nicht geladen werden, erscheint nichts.

## 8. Setlist anhören

Knopf „Anhören“ je Band mit Songs, erwartet oder gespielt. Er braucht zusätzlich `YOUTUBE_API_KEY`
(`features.setlist_videos`) und öffnet ein eigenes Fenster (`static/js/setlist-player.js`).

- `POST /api/setlist-videos` `{"artist": …, "songs": [{"name": …, "cover": bool}]}` →
  `{"status": "ok" | "quota" | "error", "videos": ["<id>" | null, …]}` in der Reihenfolge der Songs.
- YouTube erlaubt 100 Suchen am Tag, aber 10.000 Einheiten für alles andere (Stand 12/2026).
  Darum zuerst die Uploads der Kanäle der Band (`playlistItems.list`, 1 Einheit je 50 Videos).
  Die Kanäle verrät die erste Suche. Einzeln gesucht wird nur, was dann noch fehlt, und jeder
  Treffer wird mit allen fehlenden Songs verglichen. Nach 5 erfolglosen Suchen in Folge ist Schluss.
- Höchstens 60 Suchen am Tag für alle und 30 je Konto; der Rest bleibt dem Song des Monats.
- Gemerkt wird je Band nur die Video-ID, 30 Tage lang; „nicht gefunden“ 7 Tage.
- Es wählt niemand nach: Nur Videos mit genau diesem Titel und ohne falsche Länge zählen
  (`songs.pick_video()`), sonst steht beim Song ein Link zur YouTube-Suche.
- Der Player ist ein iframe mit `playlist=<id>,<id>…`. Ein Klick auf einen Song lädt ihn ab dort
  neu. Vor dem Abspielen geht vom Browser nichts an YouTube.
