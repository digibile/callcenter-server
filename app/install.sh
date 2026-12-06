#!/usr/bin/env bash
# Installs (or upgrades) the call center on a Linux server with systemd.
#   sudo ./install.sh                                        install/upgrade into /opt/callcenter and start the service
#   sudo ./install.sh --admin-user admin --admin-password 'MyPass-12345' [--database-file /var/lib/cc/callcenter.db]
#   ./install.sh --verify                                    check a running install: health, admin login, then scrub ADMIN_PASSWORD from .env
# Options: --admin-user U  --admin-password P (10-64 chars from A-Za-z0-9 _ . + = , : @ ! % ^ * -)
#          --database-file PATH  --webhook-key KEY  --port N     (fresh install only; an existing .env is never overwritten)
#          --no-systemd  --no-user   (for testing without root)
# Env:     INSTALL_DIR (default /opt/callcenter)  SERVICE_USER (default callcenter)  PORT (default 8080)
# Without --admin-password a secure one is generated (or asked for when run in a terminal).
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/callcenter}"
SERVICE_USER="${SERVICE_USER:-callcenter}"
PORT="${PORT:-8080}"
NO_SYSTEMD=0; NO_USER=0; VERIFY=0
OPT_ADMIN_USER=""; OPT_ADMIN_PW=""; OPT_DB=""; OPT_WH_KEY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-systemd) NO_SYSTEMD=1 ;;
    --no-user) NO_USER=1 ;;
    --verify) VERIFY=1 ;;
    --admin-user) OPT_ADMIN_USER="${2:?--admin-user needs a value}"; shift ;;
    --admin-password) OPT_ADMIN_PW="${2:?--admin-password needs a value}"; shift ;;
    --database-file) OPT_DB="${2:?--database-file needs a value}"; shift ;;
    --webhook-key) OPT_WH_KEY="${2:?--webhook-key needs a value}"; shift ;;
    --port) PORT="${2:?--port needs a value}"; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
  shift
done

say()  { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
rand_hex() { # $1 = bytes
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"; else od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; fi
}
env_get() { grep -E "^$1=" "$INSTALL_DIR/.env" | head -n1 | cut -d= -f2-; }

verify() {
  [ -f "$INSTALL_DIR/.env" ] || fail "$INSTALL_DIR/.env not found"
  command -v curl >/dev/null 2>&1 || fail "curl is required for --verify"
  local base="http://127.0.0.1:$(env_get PORT)"
  for _ in $(seq 1 20); do curl -fs "$base/healthz" >/dev/null 2>&1 && break; sleep 1; done
  curl -fs "$base/healthz" | grep -q '"ok":true' || fail "service is not answering on $base/healthz (see: journalctl -u callcenter -n 50)"
  echo "health: OK"
  local user pass
  user="$(env_get ADMIN_USERNAME)"; pass="$(env_get ADMIN_PASSWORD)"
  if [ -n "$pass" ]; then
    echo "admin login: skipped (browser login now requires a numeric CAPTCHA)."
    sed -i 's/^ADMIN_PASSWORD=.*/ADMIN_PASSWORD=/' "$INSTALL_DIR/.env"
    echo "ADMIN_PASSWORD removed from .env (it is only needed on the first start)."
  else
    echo "admin login: skipped (no ADMIN_PASSWORD in .env)"
  fi
}

if [ "$VERIFY" = 1 ]; then verify; exit 0; fi

# ---- 1. prerequisites -------------------------------------------------------
command -v node >/dev/null 2>&1 || fail "Node.js is not installed. Install Node.js 22.18 or newer first (see INSTALL.fa.md, step 1)."
NODE_V="$(node -p 'process.versions.node')"
[ "$(printf '%s\n22.18.0\n' "$NODE_V" | sort -V | head -n1)" = "22.18.0" ] || fail "Node.js $NODE_V is too old; 22.18 or newer is required."
if [ "$NO_SYSTEMD" = 0 ] || [ "$NO_USER" = 0 ]; then [ "$(id -u)" = 0 ] || fail "run with sudo (or use --no-systemd --no-user for a test install)"; fi
[ "$NO_SYSTEMD" = 1 ] || command -v systemctl >/dev/null 2>&1 || fail "systemd not found; use --no-systemd and start the app yourself"
SRC="$(cd "$(dirname "$0")" && pwd)"
[ -f "$SRC/src/main.ts" ] || fail "run this script from the unpacked package (src/main.ts not found next to it)"
NODE_BIN="$(command -v node)"
echo "Node.js $NODE_V at $NODE_BIN"

# ---- 2. service user and files ---------------------------------------------
if [ "$NO_USER" = 0 ] && ! id "$SERVICE_USER" >/dev/null 2>&1; then
  say "creating system user $SERVICE_USER"
  useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi
say "copying files to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"

# ---- 2a. durable pre-deploy backup ------------------------------------------
# Back up the live SQLite database through SQLite's online backup API (WAL-safe)
# before replacing any application files. Never copy a live .db file directly.
backup_existing_data() {
  [ -f "$INSTALL_DIR/.env" ] || { echo "fresh install: no existing database to back up"; return 0; }
  local configured_db db_path audio_path backup_root backup_dir stamp
  configured_db="$(env_get DATABASE_FILE || true)"
  [ -n "$configured_db" ] || configured_db="$INSTALL_DIR/data/callcenter.db"
  case "$configured_db" in
    :memory:) echo "memory database: no persistent database backup required"; return 0 ;;
    /*) db_path="$configured_db" ;;
    *) db_path="$INSTALL_DIR/$configured_db" ;;
  esac
  audio_path="$(grep -E '^AUDIO_DIR=' "$INSTALL_DIR/.env" | head -n1 | cut -d= -f2- || true)"
  if [ -z "$audio_path" ]; then audio_path="$(dirname "$db_path")/audio"; elif [[ "$audio_path" != /* ]]; then audio_path="$INSTALL_DIR/$audio_path"; fi
  [ -f "$db_path" ] || { echo "existing database file not found; no database backup created"; return 0; }
  command -v python3 >/dev/null 2>&1 || fail "python3 is required to make a consistent SQLite pre-deploy backup; install python3 and retry"
  backup_root="${CALLCENTER_BACKUP_DIR:-/var/backups/callcenter}"
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_dir="$backup_root/predeploy-$stamp"
  mkdir -p "$backup_dir"
  chmod 700 "$backup_root" "$backup_dir"
  say "creating consistent SQLite backup"
  python3 - "$db_path" "$backup_dir/callcenter.db" <<'PYBACKUP'
import os, sqlite3, sys
source_path, backup_path = sys.argv[1:3]
source = sqlite3.connect("file:" + source_path + "?mode=ro", uri=True, timeout=30)
target = sqlite3.connect(backup_path, timeout=30)
try:
    source.backup(target)
    result = target.execute("PRAGMA integrity_check").fetchone()[0]
    if result != "ok":
        raise RuntimeError("SQLite backup integrity check failed: " + str(result))
    target.execute("PRAGMA journal_mode=DELETE")
    target.commit()
finally:
    target.close()
    source.close()
os.chmod(backup_path, 0o600)
print("database_backup=verified")
PYBACKUP
  if [ -d "$audio_path" ]; then
    say "archiving call recordings and audio files"
    tar -C "$(dirname "$audio_path")" -czf "$backup_dir/audio.tgz" "$(basename "$audio_path")"
    chmod 600 "$backup_dir/audio.tgz"
  fi
  printf '%s\n' "created_at_utc=$stamp" "database=$db_path" "audio_dir=$audio_path" > "$backup_dir/manifest.txt"
  chmod 600 "$backup_dir/manifest.txt"
  echo "pre-deploy data backup: $backup_dir"
}
backup_existing_data
if [ -d "$INSTALL_DIR/src" ]; then
  BK="$INSTALL_DIR/backup-code-$(date +%Y%m%d-%H%M%S).tgz"
  tar -C "$INSTALL_DIR" -czf "$BK" src public package.json && echo "upgrade: previous code saved to $BK"
fi
cp -r "$SRC/src" "$SRC/public" "$SRC/package.json" "$SRC/.env.example" "$INSTALL_DIR/"
[ ! -d "$SRC/deploy" ] || cp -r "$SRC/deploy" "$INSTALL_DIR/"
mkdir -p "$INSTALL_DIR/data"

# ---- 3. configuration (never overwritten on upgrade) ------------------------
GENERATED=0
if [ -f "$INSTALL_DIR/.env" ]; then
  echo ".env already exists: keeping it (data and settings are untouched)."
else
  say "creating .env"
  ADMIN_USER="${OPT_ADMIN_USER:-admin}"
  echo "$ADMIN_USER" | grep -Eq '^[A-Za-z0-9._-]{3,40}$' || fail "admin user must be 3-40 chars of letters, digits, . _ -"
  ADMIN_PW="$OPT_ADMIN_PW"; PW_GIVEN=1
  if [ -z "$ADMIN_PW" ] && [ -t 0 ] && [ -t 1 ]; then
    printf 'Admin password (10-64 chars; empty = generate one): '; read -rs ADMIN_PW; echo
  fi
  if [ -z "$ADMIN_PW" ]; then ADMIN_PW="$(rand_hex 12)"; PW_GIVEN=0; fi
  echo "$ADMIN_PW" | grep -Eq '^[A-Za-z0-9_.+=,:@!%^*-]{10,64}$' || fail "password must be 10-64 chars from: A-Z a-z 0-9 _ . + = , : @ ! % ^ * -"
  WH_KEY="${OPT_WH_KEY:-$(rand_hex 32)}"
  echo "$WH_KEY" | grep -Eq '^[A-Za-z0-9_.-]{16,128}$' || fail "webhook key must be 16-128 chars from: A-Z a-z 0-9 _ . -"
  DB_FILE="${OPT_DB:-$INSTALL_DIR/data/callcenter.db}"
  case "$DB_FILE" in /*) ;; *) fail "--database-file must be an absolute path" ;; esac
  echo "$DB_FILE" | grep -Eq '^[A-Za-z0-9_./-]+$' || fail "database path may only contain letters, digits and _ . / -"
  cat > "$INSTALL_DIR/.env" <<ENV
HOST=127.0.0.1
PORT=$PORT
TRUST_PROXY=1
WEBHOOK_API_KEY=$WH_KEY
ADMIN_USERNAME=$ADMIN_USER
ADMIN_PASSWORD=$ADMIN_PW
DATABASE_FILE=$DB_FILE
# Fill these in when Novatel gives you the values:
NOVATEL_API_BASE_URL=https://matama-net.ir
NOVATEL_API_TOKEN=
NOVATEL_TENANT=
NOVATEL_ADMIN_PHONE=
# Optional: comma-separated Novatel egress IPs allowed to call the webhook
WEBHOOK_ALLOWED_IPS=
# Optional Novatel IP Phone SIP registration. Keep disabled until the IP Phone account exists.
NOVATEL_SIP_ENABLED=0
NOVATEL_SIP_USERNAME=
NOVATEL_SIP_PASSWORD=
NOVATEL_SIP_DOMAIN=voice.navaphone.com
NOVATEL_SIP_PORT=5062
NOVATEL_SIP_TLS_METHOD=tlsv1_2
# Live Asterisk AI answering is disabled until Novatel confirms the DID route.
ASTERISK_AI_ENABLED=0
ASTERISK_INBOUND_ROUTE_CONFIRMED=0
ASTERISK_ARI_BASE_URL=http://127.0.0.1:8088/ari
ASTERISK_ARI_USERNAME=
ASTERISK_ARI_PASSWORD=
ASTERISK_ARI_APP_NAME=callcenter-ai
ASTERISK_INBOUND_ENDPOINT=novatel-endpoint
ASTERISK_HUMAN_CONTEXT=
ASTERISK_HUMAN_EXTENSION=
ASTERISK_HUMAN_PRIORITY=1
ASTERISK_AI_MAX_CALLS=5
ASTERISK_AI_OPERATOR_ID=ai-op-01
# Configure a Persian-capable OpenAI-compatible STT/TTS/NLU provider before enabling live AI.
AI_API_BASE_URL=
AI_API_KEY=
AI_STT_MODEL=
AI_TTS_MODEL=
AI_NLU_MODEL=
AI_TTS_VOICE_ID=default
AI_ORG_NAME=
ENV
  GENERATED=1
fi
chmod 600 "$INSTALL_DIR/.env"
DATA_DIR="$(dirname "$(env_get DATABASE_FILE)")"
mkdir -p "$DATA_DIR"
command -v npm >/dev/null 2>&1 || fail "npm is required to install production dependencies."
say "installing production dependencies"
npm install --omit=dev --no-audit --no-fund --prefix "$INSTALL_DIR"

[ "$NO_USER" = 1 ] || { chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"; chown -R "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"; }

# ---- 4. service -------------------------------------------------------------
if [ "$NO_SYSTEMD" = 0 ]; then
  say "installing systemd service"
  cat > /etc/systemd/system/callcenter.service <<UNIT
[Unit]
Description=Call center
After=network.target

[Service]
User=$SERVICE_USER
WorkingDirectory=$INSTALL_DIR
ExecStart=$NODE_BIN --env-file=$INSTALL_DIR/.env src/main.ts
Restart=on-failure
RestartSec=3
TimeoutStopSec=35
KillSignal=SIGTERM
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable callcenter >/dev/null
  systemctl restart callcenter
  say "checking the service"
  INSTALL_DIR="$INSTALL_DIR" verify || { echo "Look at: journalctl -u callcenter -n 50 --no-pager"; exit 1; }
else
  say "systemd skipped. Start manually with:"
  echo "  cd $INSTALL_DIR && node --env-file=.env src/main.ts"
fi

# ---- 5. summary -------------------------------------------------------------
say "DONE"
echo "App listens on 127.0.0.1:$PORT only. Put nginx/Caddy with HTTPS in front (deploy/nginx.conf.example)."
if [ "$GENERATED" = 1 ]; then
  cat <<SUM

  Save these now (shown only once; ADMIN_PASSWORD is removed from .env after the first check):
    Admin user:       $ADMIN_USER
    Admin password:   $( [ "${PW_GIVEN:-0}" = 1 ] && echo "(the one you gave)" || echo "$ADMIN_PW" )
    Webhook ApiKey:   $WH_KEY    <- give this to Novatel as the ApiKey header
    Webhook URL:      https://YOUR-DOMAIN/api/navatel/Voip/Call
SUM
fi
echo
echo "Next: INSTALL.fa.md, step 4 (HTTPS) and step 5 (Novatel)."
