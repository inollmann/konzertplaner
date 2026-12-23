# Setlists (setlist.fm)

Implementierungsplan, Stand 2026-12-23. Noch nicht umgesetzt.
Reihenfolge der Musik-Features: **Setlists → Song des Monats (`song-des-monats.md`) → Last.fm (`lastfm.md`)**.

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

Songlängen kommen aus Last.fm `track.getInfo` (nur mit Last.fm-Key), sonst 4 min je Song.
Songs mit `tape: true` (Intro vom Band) zählen nicht mit und werden nicht als Song gezeigt.

## 2. Suche je Band

Jede Band wird **einzeln** gesucht. Die erste Stufe mit Treffer gewinnt, die Stufen
können sich also je Band unterscheiden (Headliner aus der Tour, Opener geschätzt).

1. **Gespielt**: Setlist dieser Band an genau diesem Datum mit Songs. Bei mehreren am
   selben Tag entscheidet die Stadt. Anzeige „Gespielt“.
2. **Diese Tour**: Setlists der laufenden Tour, vor dem Termin. Dazu zählt eine Setlist, wenn
   - ihr Tourname zu `tour_name` passt (`name_key`, ohne Jahreszahl; der Standardwert
     „Tour“ passt nie), oder
   - sie an Datum + Stadt eines anderen Termins dieses Events liegt.
   Für Supports trägt setlist.fm oft den Namen der *eigenen* Tour oder gar keinen ein.
   Deshalb zählt auch: gleiches Datum und gleiche Venue wie eine Setlist, die beim
   Headliner als „diese Tour“ erkannt wurde.
   Anzeige „Von dieser Tour (N Konzerte)“.
3. **Letzte Touren**: die letzten Setlists mit Songs, höchstens 24 Monate vor dem Termin
   und höchstens 20 Stück. Reichen 3 Treffer nicht, ohne Altersgrenze.
   Anzeige „Geschätzt aus den letzten Touren“.
4. Nichts gefunden: „Keine Setlists gefunden“ mit Link zur Suche auf setlist.fm.

### Passend zum Slot auswählen (Stufe 3)

- **Headliner**: Setlists mit weniger als 60 % der Songs des oberen Quartils weglassen.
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
  gleichem Namen (`name_key`). Bei mehreren gleichnamigen Bands wird nicht geraten: Die
  Oberfläche zeigt die Auswahl mit `disambiguation`, die Wahl wird gespeichert.
- Abruf: `GET /artist/{mbid}/setlists?p=1…3` (neueste zuerst, 20 je Seite), Datum ist
  `dd-MM-yyyy`. 404 heißt „keine Treffer“. Angekündigte Konzerte (leere Sets) überspringen.
  Für vergangene Termine jenseits der 3 Seiten `GET /search/setlists?artistMbid=&date=`.
- Tabelle `setlist_cache` (`key` PK, `value` JSON, `fetched_at`): 24 h, negative
  Treffer 7 Tage, abgelaufene Einträge beim Schreiben löschen. Die Nutzungsbedingungen
  erlauben nur **kurzes** Zwischenspeichern, also keine dauerhafte Kopie anlegen.
- Limit laut Community 2 Anfragen/s und 1.440/Tag: prozessweites Lock mit 0,5 s Abstand;
  bei 429 veralteten Cache nutzen, sonst Meldung. Eine Tour mit 4 Bands braucht beim
  ersten Mal rund 8–16 Anfragen, danach keine.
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

`PUT /api/artists/<aid>/setlistfm` `{"mbid": …}` speichert die Auswahl.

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

## Offen

- API noch nicht live getestet (Host in der Entwicklungsumgebung gesperrt). Vor der
  Umsetzung mit echtem Key an 3–4 bekannten Touren prüfen, vor allem die Schwellen
  25 % / 60 % und die Tour-Erkennung bei Supports.
