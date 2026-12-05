#!/usr/bin/env bash
# Install Asterisk 22.12.0 with loopback-only ARI and no active SIP listeners.
# This script intentionally does NOT configure a Novatel trunk, DID route, or AI answering.
set -euo pipefail
umask 077

ASTERISK_VERSION="22.12.0"
APP_DIR="${APP_DIR:-/opt/callcenter}"
APP_ENV="$APP_DIR/.env"
AST_DIR="/etc/asterisk"
SRC_ROOT="/usr/local/src"
SRC_DIR="$SRC_ROOT/asterisk-$ASTERISK_VERSION"
ARCHIVE="$SRC_ROOT/asterisk-$ASTERISK_VERSION.tar.gz"
BASE_URL="https://downloads.asterisk.org/pub/telephony/asterisk"
LOCK_FILE="/var/lock/callcenter-asterisk-install.lock"

say() { printf '\n==> %s\n' "$1"; }
fail() { printf '\nERROR: %s\n' "$1" >&2; exit 1; }
backup_file() {
  local f="$1"
  if [ -e "$f" ]; then
    cp -a "$f" "$f.pre-callcenter-asterisk-$(date +%Y%m%d-%H%M%S)"
  fi
}
read_env() {
  local key="$1"
  [ -r "$APP_ENV" ] || return 0
  awk -F= -v key="$key" '$1 == key { value = substr($0, index($0, "=") + 1) } END { print value }' "$APP_ENV"
}
port_is_listening() {
  local port="$1"
  ss -H -lntup 2>/dev/null | awk -v suffix=":$port" '$4 ~ (suffix "$") { found=1 } END { exit(found ? 0 : 1) }'
}
module_loaded() {
  local module="$1"
  timeout 6 asterisk -rx "module show like $module" 2>/dev/null | grep -F "$module" | grep -q "Running"
}

[ "$(id -u)" -eq 0 ] || fail "Run this installer as root."
[ -s "$APP_ENV" ] || fail "Callcenter environment file not found at $APP_ENV."
command -v flock >/dev/null 2>&1 || fail "flock is required."
exec 9>"$LOCK_FILE"
flock -n 9 || fail "Another Asterisk installation is already running."

. /etc/os-release
[ "${ID:-}" = "ubuntu" ] || fail "This installer is validated for Ubuntu 22.04."
[ "${VERSION_ID:-}" = "22.04" ] || fail "This installer expects Ubuntu 22.04."

install -d -o root -g root -m 0755 "$SRC_ROOT"
CPU_COUNT="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
MEM_MB="$(awk '/MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
DISK_GB="$(df -BG --output=avail "$SRC_ROOT" 2>/dev/null | tail -n 1 | tr -dc '0-9')"
[ "$CPU_COUNT" -ge 2 ] || fail "At least two logical CPUs are required for a safe source build."
[ "$MEM_MB" -ge 3500 ] || fail "At least 3.5 GB available memory is required for the source build."
[ -n "$DISK_GB" ] && [ "$DISK_GB" -ge 10 ] || fail "At least 10 GB free disk is required under /usr/local/src."

if command -v asterisk >/dev/null 2>&1; then
  INSTALLED_VERSION="$(asterisk -V 2>/dev/null || true)"
  case "$INSTALLED_VERSION" in
    *"Asterisk $ASTERISK_VERSION"*) say "Asterisk $ASTERISK_VERSION is already installed; checking its local-only configuration." ;;
    *) fail "An Asterisk binary already exists ($INSTALLED_VERSION). Refusing to replace an unmanaged version." ;;
  esac
else
  for p in 5060 5062 8088 8089; do
    if port_is_listening "$p"; then fail "Port $p is already listening. No PBX settings will be changed."; fi
  done

  say "Installing Asterisk build prerequisites"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl wget pkg-config python3 python3-dev \
    libedit-dev libjansson-dev libxml2-dev libsqlite3-dev uuid-dev libssl-dev \
    libncurses5-dev libnewt-dev libcurl4-openssl-dev libspeexdsp-dev \
    libopus-dev libasound2-dev libxslt1-dev libtool-bin liburiparser-dev

  install -d -o root -g root -m 0755 "$SRC_ROOT"
  say "Downloading official Asterisk $ASTERISK_VERSION source archive"
  curl --fail --location --silent --show-error --retry 5 --retry-delay 3 \
    "$BASE_URL/asterisk-$ASTERISK_VERSION.tar.gz" -o "$ARCHIVE"
  curl --fail --location --silent --show-error --retry 5 --retry-delay 3 \
    "$BASE_URL/asterisk-$ASTERISK_VERSION.sha256" -o "$ARCHIVE.sha256"

  SHA256="$(grep -Eo '[A-Fa-f0-9]{64}' "$ARCHIVE.sha256" | head -n 1 || true)"
  [ "${#SHA256}" -eq 64 ] || fail "The official Asterisk SHA-256 file could not be parsed."
  printf '%s  %s\n' "$SHA256" "$ARCHIVE" | sha256sum --check --status || fail "Asterisk source checksum verification failed."

  say "Extracting and configuring Asterisk"
  rm -rf "$SRC_DIR"
  tar -xzf "$ARCHIVE" -C "$SRC_ROOT"
  [ -x "$SRC_DIR/configure" ] || fail "Asterisk configure script is missing."
  cd "$SRC_DIR"
  ./configure --with-pjproject-bundled

  say "Selecting ARI, WebSocket media, and PJSIP modules"
  make menuselect.makeopts
  ./menuselect/menuselect \
    --enable chan_websocket \
    --enable res_http_websocket \
    --enable res_ari \
    --enable res_ari_asterisk \
    --enable res_ari_bridges \
    --enable res_ari_channels \
    --enable res_ari_events \
    --enable app_stasis \
    --enable res_stasis \
    --enable chan_pjsip \
    menuselect.makeopts

  say "Compiling Asterisk (two build jobs)"
  make -j2
  say "Installing Asterisk binaries and modules"
  make install
  ldconfig
fi

say "Preparing the dedicated Asterisk service account"
if ! getent group asterisk >/dev/null 2>&1; then
  groupadd --system asterisk
fi
if ! id asterisk >/dev/null 2>&1; then
  useradd --system --gid asterisk --home-dir /var/lib/asterisk --shell /usr/sbin/nologin asterisk
fi
install -d -o asterisk -g asterisk -m 0750 \
  /var/lib/asterisk /var/lib/asterisk/keys /var/log/asterisk \
  /var/spool/asterisk /var/spool/asterisk/voicemail /run/asterisk
install -d -o root -g asterisk -m 0750 "$AST_DIR"

if [ ! -f "$AST_DIR/asterisk.conf" ]; then
  cat > "$AST_DIR/asterisk.conf" <<'ASTERISK_CONF'
[directories]
astetcdir => /etc/asterisk
astmoddir => /usr/lib/asterisk/modules
astvarlibdir => /var/lib/asterisk
astdbdir => /var/lib/asterisk
astkeydir => /var/lib/asterisk/keys
astdatadir => /var/lib/asterisk
astspooldir => /var/spool/asterisk
astrundir => /run/asterisk
astlogdir => /var/log/asterisk
astsbindir => /usr/sbin

[options]
defaultlanguage = en
documentation_language = en_US
ASTERISK_CONF
fi

backup_file "$AST_DIR/http.conf"
backup_file "$AST_DIR/ari.conf"
backup_file "$AST_DIR/modules.conf"
backup_file "$AST_DIR/extensions.conf"
backup_file "$AST_DIR/logger.conf"

say "Configuring Asterisk HTTP and ARI on loopback only"
python3 - "$AST_DIR/http.conf" "$AST_DIR/ari.conf" "$AST_DIR/modules.conf" <<'PY'
import os
import re
import sys
import tempfile

http_path, ari_path, modules_path = sys.argv[1:4]

def patch_section(path, section_name, overrides, appended_lines=None):
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
    except FileNotFoundError:
        lines = []
    output = []
    in_target = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            in_target = stripped[1:-1].strip().lower() == section_name.lower()
            if in_target:
                continue
        if in_target:
            match = re.match(r"^\s*([^=]+?)\s*(?:=>|=)", line)
            if match and match.group(1).strip().lower() in overrides:
                continue
        output.append(line)
    output.extend(["", f"[{section_name}]"])
    output.extend(f"{key} = {value}" for key, value in overrides.items())
    if appended_lines:
        output.extend(appended_lines)
    output.append("")
    directory = os.path.dirname(path)
    fd, temp_path = tempfile.mkstemp(prefix=".cc-asterisk-", dir=directory, text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write("\n".join(output))
            os.fchmod(handle.fileno(), 0o640)
        os.replace(temp_path, path)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)

patch_section(http_path, "general", {
    "enabled": "yes",
    "bindaddr": "127.0.0.1",
    "bindport": "8088",
    "tlsenable": "no",
})

patch_section(ari_path, "general", {
    "enabled": "yes",
    "pretty": "no",
})

# Keep every existing module directive except SIP drivers. No SIP channel will be loaded.
try:
    lines = open(modules_path, encoding="utf-8").read().splitlines()
except FileNotFoundError:
    lines = []
output = []
in_modules = False
for line in lines:
    stripped = line.strip()
    if stripped.startswith("[") and stripped.endswith("]"):
        in_modules = stripped[1:-1].strip().lower() == "modules"
        if in_modules:
            output.append("[modules]")
            continue
    if in_modules:
        match = re.match(r"^\s*([^=]+?)\s*(?:=>|=)", line)
        if match:
            key = match.group(1).strip().lower()
            value = line.split("=>", 1)[-1].split("=", 1)[-1].strip().lower()
            if key == "autoload":
                continue
            if key == "noload" and value in {"chan_sip.so", "chan_pjsip.so", "res_pjsip.so"}:
                continue
    output.append(line)
if not any(x.strip().lower() == "[modules]" for x in output):
    output.extend(["", "[modules]"])
output.extend([
    "autoload = yes",
    "noload => chan_sip.so",
    "noload => chan_pjsip.so",
    "noload => res_pjsip.so",
    "",
])
fd, temp_path = tempfile.mkstemp(prefix=".cc-asterisk-", dir=os.path.dirname(modules_path), text=True)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\n".join(output))
        os.fchmod(handle.fileno(), 0o640)
    os.replace(temp_path, modules_path)
finally:
    if os.path.exists(temp_path):
        os.unlink(temp_path)
PY

ARI_USERNAME="$(read_env ASTERISK_ARI_USERNAME)"
ARI_PASSWORD="$(read_env ASTERISK_ARI_PASSWORD)"
if ! printf '%s' "$ARI_USERNAME" | grep -Eq '^ccai_[a-f0-9]{8,16}$' || [ -z "$ARI_PASSWORD" ]; then
  ARI_USERNAME="ccai_$(openssl rand -hex 6)"
  ARI_PASSWORD="$(openssl rand -hex 32)"
fi

# Add a dedicated ARI user section, preserving all existing ARI accounts.
ARI_USERNAME="$ARI_USERNAME" ARI_PASSWORD="$ARI_PASSWORD" ARI_FILE="$AST_DIR/ari.conf" python3 <<'PY'
import os
import re
import tempfile

path = os.environ["ARI_FILE"]
username = os.environ["ARI_USERNAME"]
password = os.environ["ARI_PASSWORD"]
text = open(path, encoding="utf-8").read() if os.path.exists(path) else ""
if not re.fullmatch(r"ccai_[a-f0-9]{8,16}", username):
    raise SystemExit("Generated ARI username failed validation")
if not re.fullmatch(r"[a-f0-9]{64}", password):
    raise SystemExit("Generated ARI password failed validation")
if not re.search(r"(?m)^\[" + re.escape(username) + r"\]\s*$", text):
    text = text.rstrip() + f"\n\n[{username}]\ntype = user\nread_only = no\npassword = {password}\n"
directory = os.path.dirname(path)
fd, temp_path = tempfile.mkstemp(prefix=".cc-ari-", dir=directory, text=True)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text.rstrip() + "\n")
        os.fchmod(handle.fileno(), 0o640)
    os.replace(temp_path, path)
finally:
    if os.path.exists(temp_path):
        os.unlink(temp_path)
PY

# Preserve existing file owner/group when updating the callcenter app environment.
ENV_OWNER="$(stat -c '%U' "$APP_ENV")"
ENV_GROUP="$(stat -c '%G' "$APP_ENV")"
ARI_USERNAME="$ARI_USERNAME" ARI_PASSWORD="$ARI_PASSWORD" APP_ENV="$APP_ENV" python3 <<'PY'
import os
import tempfile

path = os.environ["APP_ENV"]
values = {
    "ASTERISK_AI_ENABLED": "0",
    "ASTERISK_INBOUND_ROUTE_CONFIRMED": "0",
    "ASTERISK_ARI_BASE_URL": "http://127.0.0.1:8088/ari",
    "ASTERISK_ARI_USERNAME": os.environ["ARI_USERNAME"],
    "ASTERISK_ARI_PASSWORD": os.environ["ARI_PASSWORD"],
    "ASTERISK_ARI_APP_NAME": "callcenter-ai",
}
lines = open(path, encoding="utf-8").read().splitlines()
keys = set(values)
lines = [line for line in lines if line.split("=", 1)[0] not in keys]
lines.extend(f"{key}={value}" for key, value in values.items())
fd, temp_path = tempfile.mkstemp(prefix=".cc-env-", dir=os.path.dirname(path), text=True)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines) + "\n")
        os.fchmod(handle.fileno(), 0o600)
    os.replace(temp_path, path)
finally:
    if os.path.exists(temp_path):
        os.unlink(temp_path)
PY
chown "$ENV_OWNER:$ENV_GROUP" "$APP_ENV"
chmod 600 "$APP_ENV"

# Minimal dialplan and logging defaults: no inbound SIP route is configured.
if [ ! -f "$AST_DIR/extensions.conf" ]; then
  cat > "$AST_DIR/extensions.conf" <<'EXTENSIONS'
[general]
static = yes
writeprotect = no
autofallthrough = yes

[globals]
EXTENSIONS
fi
if [ ! -f "$AST_DIR/logger.conf" ]; then
  cat > "$AST_DIR/logger.conf" <<'LOGGER'
[general]
dateformat = %F %T

[logfiles]
console => notice,warning,error
messages => notice,warning,error
LOGGER
fi
if [ ! -f "$AST_DIR/rtp.conf" ]; then
  cat > "$AST_DIR/rtp.conf" <<'RTP'
[general]
rtpstart = 10000
rtpend = 20000
RTP
fi

for config_file in asterisk.conf http.conf ari.conf modules.conf extensions.conf logger.conf rtp.conf; do
  if [ -f "$AST_DIR/$config_file" ]; then
    chown root:asterisk "$AST_DIR/$config_file"
    chmod 640 "$AST_DIR/$config_file"
  fi
done
chown -R asterisk:asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /run/asterisk

say "Creating loopback-only Asterisk systemd service"
cat > /etc/systemd/system/asterisk.service <<'UNIT'
[Unit]
Description=Asterisk Voice Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=asterisk
Group=asterisk
RuntimeDirectory=asterisk
RuntimeDirectoryMode=0750
ExecStart=/usr/sbin/asterisk -f -U asterisk -G asterisk -C /etc/asterisk/asterisk.conf
ExecStop=/usr/sbin/asterisk -rx "core stop gracefully"
Restart=on-failure
RestartSec=5
TimeoutStopSec=40
KillMode=mixed
UMask=0007
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/etc/asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /run/asterisk

[Install]
WantedBy=multi-user.target
UNIT
chmod 644 /etc/systemd/system/asterisk.service
systemctl daemon-reload
systemctl enable asterisk >/dev/null
systemctl restart asterisk

say "Verifying Asterisk version, required modules, and local ARI"
systemctl is-active --quiet asterisk || fail "Asterisk service did not start."
VERSION_LINE="$(asterisk -V 2>/dev/null || true)"
printf 'installed=%s\n' "$VERSION_LINE"
case "$VERSION_LINE" in *"Asterisk $ASTERISK_VERSION"*) ;; *) fail "Asterisk version does not match the pinned source version." ;; esac

for module in chan_websocket.so res_http_websocket.so res_ari.so res_ari_asterisk.so res_ari_bridges.so res_ari_channels.so res_ari_events.so app_stasis.so res_stasis.so; do
  module_loaded "$module" || fail "Required Asterisk module did not load: $module"
done

if ! ss -H -ltn 2>/dev/null | awk '$4 == "127.0.0.1:8088" {found=1} END {exit(found ? 0 : 1)}'; then
  fail "Asterisk HTTP/ARI is not listening on 127.0.0.1:8088."
fi
for p in 5060 5062 8089; do
  if port_is_listening "$p"; then fail "Unexpected listener on port $p; SIP and public TLS listeners must remain disabled."; fi
done

# Use a mode-600 curl config so the ARI password is not placed in process arguments or logs.
CURL_CONFIG="$(mktemp /run/callcenter-ari-curl.XXXXXX)"
trap 'rm -f "$CURL_CONFIG"' EXIT
chmod 600 "$CURL_CONFIG"
printf 'user = "%s:%s"\n' "$ARI_USERNAME" "$ARI_PASSWORD" > "$CURL_CONFIG"
curl --fail --silent --show-error --connect-timeout 2 --max-time 5 \
  --config "$CURL_CONFIG" http://127.0.0.1:8088/ari/asterisk/info -o /dev/null \
  || fail "Authenticated loopback ARI health check failed."
rm -f "$CURL_CONFIG"
trap - EXIT

# Reload the app so its environment includes the newly created local ARI credentials.
systemctl restart callcenter
systemctl is-active --quiet callcenter || fail "Callcenter service failed after Asterisk environment update."
curl --fail --silent --show-error --connect-timeout 2 --max-time 5 \
  http://127.0.0.1:8080/healthz -o /dev/null || fail "Callcenter health check failed."

say "Asterisk $ASTERISK_VERSION is installed. ARI is loopback-only; SIP ports and AI answering remain disabled."
echo "asterisk_service=active"
echo "ari_listener=127.0.0.1:8088"
echo "chan_websocket=loaded"
echo "sip_listeners=none"
echo "ai_answering=disabled"
echo "novatel_route=unchanged"
echo "secret_values=never_printed"
