#!/usr/bin/env bash
# Daily backup of the database and audio files (no extra tools needed: uses the app's own Node runtime).
#   BACKUP_DIR=/backup INSTALL_DIR=/opt/callcenter ./deploy/backup.sh      (keeps the last 14 days)
set -euo pipefail
INSTALL_DIR="${INSTALL_DIR:-/opt/callcenter}"
BACKUP_DIR="${BACKUP_DIR:-/backup/callcenter}"
DB_FILE="${DATABASE_FILE:-$(grep -E '^DATABASE_FILE=' "$INSTALL_DIR/.env" 2>/dev/null | head -n1 | cut -d= -f2-)}"
DB_FILE="${DB_FILE:-$INSTALL_DIR/data/callcenter.db}"
D="$(date +%F)"
mkdir -p "$BACKUP_DIR"
OUT="$BACKUP_DIR/callcenter-$D.db"
rm -f "$OUT"                                   # re-running on the same day replaces that day's copy
node --disable-warning=ExperimentalWarning "$INSTALL_DIR/src/backup.ts" "$DB_FILE" "$OUT"
[ -d "$(dirname "$DB_FILE")/audio" ] && tar -C "$(dirname "$DB_FILE")" -czf "$BACKUP_DIR/audio-$D.tgz" audio || true
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'callcenter-*.db' -o -name 'audio-*.tgz' \) -mtime +14 -delete
chmod 600 "$BACKUP_DIR"/callcenter-*.db 2>/dev/null || true
echo "backup done: $BACKUP_DIR ($D)"
