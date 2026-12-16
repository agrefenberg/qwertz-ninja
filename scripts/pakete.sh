#!/usr/bin/env bash
# Baut die beiden Auslieferungspakete aus dem aktuellen git-Stand:
#   qwertz-ninja.zip        ohne Raspberry-Pi-Einrichtung (z. B. für den Mac mini)
#   qwertz-ninja-raspi.zip  mit pi-einrichten.sh, start.sh und sicherung.sh
#   scripts/pakete.sh <Zielordner>
# Beide Pakete enthalten server/VERSION.json mit Prüfsummen und lassen sich deshalb auch
# im Admin-Bereich unter „Update“ hochladen.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=$(realpath "${1:?Zielordner angeben}")
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

rm -f "$OUT/qwertz-ninja-raspi.zip" "$OUT/qwertz-ninja.zip"
mkdir -p "$TMP/raspi" "$TMP/mac"

git archive HEAD | tar -x -C "$TMP/raspi"
node scripts/version-json.mjs "$TMP/raspi" --pruefsummen >/dev/null
(cd "$TMP/raspi" && zip -qrX "$OUT/qwertz-ninja-raspi.zip" .)

git archive HEAD | tar -x -C "$TMP/mac"
rm -f "$TMP/mac/pi-einrichten.sh" "$TMP/mac/start.sh" "$TMP/mac/lan-adressen.sh" "$TMP/mac/sicherung.sh" "$TMP/mac/installieren.sh"
python3 scripts/readme-ohne-pi.py "$TMP/mac/README.md"
node scripts/version-json.mjs "$TMP/mac" --pruefsummen >/dev/null
(cd "$TMP/mac" && zip -qrX "$OUT/qwertz-ninja.zip" .)
echo "Pakete in $OUT (Stand $(git log -1 --format='%h vom %cd' --date=format:'%d.%m.%Y'))"
