# Changelog

## 0.1.0

- Erstes Home-Assistant-Add-on.
- SQLite als Standard-Datenbank im persistenten `/data`-Ordner.
- Port-basierter Zugriff (Standard `8069`) über die WebUI-Weiterleitung.
- Optionen: `log_level`, `database_url` (optional für PostgreSQL).

## 0.2.0

- Konzertliste-Redesign
- Festival-Import
- Eventim-Fix

## 0.3.0

- **Wichtig:** Nach dem Update muss in der Add-on-Konfiguration die neue Option
  `password` (mindestens 10 Zeichen) gesetzt werden, vorher startet das Add-on
  nicht.
- Anmeldung mit Passwort. Jedes Gerät bleibt ein Jahr ab der letzten Nutzung
  angemeldet.
- Einladungslinks funktionieren nur noch nach Anmeldung.
- Erscheint die App nach dem Update leer, einmal neu laden (alter
  Zwischenspeicher im Browser).
