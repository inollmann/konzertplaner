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

## 0.4.0

- **Wichtig:** Vor dem Update ein Backup des Add-ons anlegen.
- **Wichtig:** Alle Geräte müssen sich einmal neu anmelden, mit dem
  Benutzernamen `admin` und dem bisherigen Passwort.
- Benutzerkonten: Der Admin lädt weitere Personen per Link ein. Jedes Konto hat
  eigene Events, Tags, Bewertungen und Favoriten.
- Events lassen sich mit anderen Konten teilen, zum Ansehen oder zum Bearbeiten.
- Alle bisherigen Daten gehören nach dem Update dem Konto `admin`.
- Eine neue Option `password` setzt das Passwort des ersten Admin-Kontos zurück.
- Behoben: Die Option `database_url` (PostgreSQL) wurde nicht an die App
  weitergegeben. Wer sie gesetzt hat, arbeitete bisher unbemerkt mit einer
  Datenbank im Container, die bei Updates verloren geht. In diesem Fall vor dem
  Update in der App unter **Backup** exportieren und danach importieren.
