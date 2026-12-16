#!/usr/bin/env bash
# Startet QWERTZ Ninja (neu), z. B. nach einem Update.
# Mit QN_DOMAIN in der Datei .env läuft die App mit HTTPS, sonst nur im lokalen Netz.
set -euo pipefail
cd "$(dirname "$0")"

compose_file() {
  if [ -f .env ] && grep -qE '^QN_DOMAIN=.+' .env; then echo docker-compose.https.yml; else echo docker-compose.yml; fi
}

# Versionsangabe für den Admin-Bereich (nur bei einer Installation per git).
if [ -d .git ] && command -v git >/dev/null; then
  g() { git -c safe.directory="$PWD" "$@"; }
  if commit=$(g rev-parse HEAD 2>/dev/null) && datum=$(g log -1 --format=%cI 2>/dev/null); then
    printf '{\n  "commit": "%s",\n  "datum": "%s"\n}\n' "$commit" "$datum" > server/VERSION.json
  fi
fi
# Ordner für Updates aus dem Admin-Bereich (gehört dem Benutzer node im Container)
mkdir -p updates
if [ "$(id -u)" -eq 0 ]; then chown 1000:1000 updates; fi

# Im HTTPS-Betrieb ist die App im Schulnetz zusätzlich ohne HTTPS erreichbar, z. B. http://qwertz.local
QN_LAN_HOSTS=$(bash ./lan-adressen.sh)
export QN_LAN_HOSTS
docker compose -f "$(compose_file)" up -d --build --remove-orphans
docker image prune -f >/dev/null
# Alten Build-Cache aufräumen, damit die SD-Karte nicht volläuft.
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
echo "QWERTZ Ninja läuft ($(compose_file))."
if [ "$(compose_file)" = docker-compose.https.yml ]; then echo "Im Schulnetz auch ohne HTTPS: ${QN_LAN_HOSTS#http://localhost, }"; fi
