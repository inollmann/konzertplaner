#!/usr/bin/env bash
set -e

CONFIG_PATH=/data/options.json

LOG_LEVEL="$(jq --raw-output '.log_level // "info"' "$CONFIG_PATH")"
DATABASE_URL="$(jq --raw-output '.database_url // ""' "$CONFIG_PATH")"
KP_PASSWORD="$(jq --raw-output '.password // ""' "$CONFIG_PATH")"

# Fail closed: never start without a usable password (and never log it).
if [ "${#KP_PASSWORD}" -lt 10 ]; then
    echo "[konzertplaner] FEHLER: Es ist kein Passwort oder eines mit weniger als 10 Zeichen gesetzt." >&2
    echo "[konzertplaner] Bitte in der Add-on-Konfiguration die Option 'password' setzen und das Add-on neu starten." >&2
    exit 1
fi
export KP_PASSWORD

# Enable Flask's debug mode/reloader only for verbose log levels. The Werkzeug
# debugger stays off regardless: main.py disables it when a password is set.
if [ "$LOG_LEVEL" = "debug" ] || [ "$LOG_LEVEL" = "trace" ]; then
    export KP_DEBUG=1
else
    export KP_DEBUG=0
fi

export PORT=5000

# Default to the built-in SQLite database inside the add-on's persistent
# /data volume. Set the `database_url` option to use PostgreSQL instead.
if [ -z "$DATABASE_URL" ]; then
    DATABASE_URL="sqlite:////data/konzertplaner.db"
fi
export DATABASE_URL

# Optional key for the setlists. Never log it.
SETLISTFM_API_KEY="$(jq --raw-output '.setlistfm_api_key // ""' "$CONFIG_PATH")"
export SETLISTFM_API_KEY

# Optional key for the video search of the song of the month. Never log it.
YOUTUBE_API_KEY="$(jq --raw-output '.youtube_api_key // ""' "$CONFIG_PATH")"
export YOUTUBE_API_KEY

echo "[konzertplaner] log_level=$LOG_LEVEL"
echo "[konzertplaner] database=$DATABASE_URL"

exec python3 /app/main.py
