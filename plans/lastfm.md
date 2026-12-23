# Last.fm

Implementierungsplan, Stand 2026-12-23. **Zurückgestellt**: Seit 1. Dezember 2026
bekommt nur noch einen API-Key, wer Last.fm Pro abonniert hat (rund 5 €/Monat). Songlängen kommen
stattdessen von MusicBrainz. Eine kostenlose Alternative für die Hörstatistik wäre ListenBrainz.

## Umfang

1. **Oft gehört**: Künstler, die man viel hört, aber noch nicht als Favorit hat, als
   Vorschläge im Tab „Favoriten“. Ein Klick übernimmt sie; Eventim-Termine und
   Benachrichtigungen laufen danach wie bei jedem Favoriten.
2. **Ähnliche Künstler** in der Detailansicht eines Favoriten, ebenfalls mit „Folgen“.
3. **Hilfsdaten** für die anderen Features: Songlängen (`setlists.md`) sowie Songvorschläge
   und Originallänge (`song-des-monats.md`). Diese brauchen nur den Key, kein Last.fm-Konto.

## Verbindung

- `LASTFM_API_KEY` (kostenlos, nicht-kommerziell), im HA-Add-on Option `lastfm_api_key`
  (`password?`). Ohne Key ist alles ausgeblendet.
- In „Mein Konto“ ein Feld „Last.fm-Name“. Kein Login: Die Hörstatistik ist über den Namen
  lesbar, wenn das Profil sie nicht verbirgt. Beim Speichern mit `user.getInfo` prüfen.
- Hinweis im Feld: Spotify lässt sich in den Last.fm-Einstellungen verbinden; ab dann
  werden gehörte Songs gezählt.
- Spalte `users.lastfm_name`; nur für das eigene Konto sichtbar, auch nicht für Freunde.

## Backend (neues Modul `lastfm.py`)

- `GET /api/lastfm/suggestions?period=12month` → `user.getTopArtists` (100), ohne schon
  gefolgte Künstler (`name_key`), mit Anzahl der Wiedergaben.
- `GET /api/lastfm/similar?artist=…` → `artist.getSimilar` (20), ohne schon gefolgte.
- `track_length(artist, title)` und `search_tracks(q)` für die anderen Module.
- Cache 24 h, Songlängen 30 Tage, höchstens 4 Anfragen/s. Fehler blenden den Bereich aus und
  stören die übrige Seite nicht.
- Der Server ruft ab: Der Key gelangt nie in den Browser.

## Oberfläche

- `favourites.js`: Bereich „Oft gehört“ unter den Favoriten, Zeitraum 3 / 12 Monate / gesamt;
  „Ähnliche Künstler“ in `renderFavDetail()`.
- `accounts.js`: Feld „Last.fm-Name“. Link zu Last.fm bei allen Daten.

## Tests

`tests/test_lastfm.py`: Abgleich mit Favoriten, unbekannter Name, verborgenes Profil, ohne
Key, Name taucht in keiner Antwort an andere Konten auf.
