#!/usr/bin/env bash
set -euo pipefail

ROOT=/opt/callcenter-asterisk
SRC="$(cd "$(dirname "$0")" && pwd)"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "Run as root."
command -v docker >/dev/null 2>&1 || fail "Docker is required; the script will not install Docker."
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required."
[ -s /opt/callcenter/.env ] || fail "/opt/callcenter/.env is missing."
[ -s "$SRC/Dockerfile" ] && [ -s "$SRC/compose.yaml" ] || fail "Asterisk deployment files are incomplete."

mkdir -p "$ROOT"/{config,data/cache,data/keys,data/moh,data/firmware/iax,log,spool,run}
install -m 0644 "$SRC/Dockerfile" "$ROOT/Dockerfile"
install -m 0644 "$SRC/compose.yaml" "$ROOT/compose.yaml"
[ -s "$SRC/configure-novatel-sip.sh" ] || fail "Novatel SIP configurator is missing."
install -m 0750 "$SRC/configure-novatel-sip.sh" "$ROOT/configure-novatel-sip.sh"
[ -s "$SRC/set-novatel-sip-credentials.py" ] || fail "Novatel SIP credential helper is missing."
install -m 0750 "$SRC/set-novatel-sip-credentials.py" "$ROOT/set-novatel-sip-credentials.py"

# Never overwrite an existing operator-managed configuration file.
for name in asterisk.conf modules.conf http.conf pjsip.conf extensions.conf rtp.conf logger.conf; do
  if [ ! -s "$ROOT/config/$name" ]; then
    install -m 0640 "$SRC/config/$name" "$ROOT/config/$name"
  fi
done

# Provision a private ARI identity and place the same credential in the app's
# existing environment file. No credential is printed or placed in the repository.
python3 - <<'PY'
from pathlib import Path
import os, secrets, stat, tempfile

app_env = Path("/opt/callcenter/.env")
config_dir = Path("/opt/callcenter-asterisk/config")
original = app_env.stat()
lines = app_env.read_text(encoding="utf-8").splitlines()
values = {}
for line in lines:
    if not line or line.lstrip().startswith("#") or "=" not in line:
        continue
    key, value = line.split("=", 1)
    values[key.strip()] = value.strip()

username = values.get("ASTERISK_ARI_USERNAME") or "callcenterai"
password = values.get("ASTERISK_ARI_PASSWORD") or secrets.token_hex(32)
if not username or not all(ch.isalnum() or ch in "._-" for ch in username):
    raise SystemExit("Invalid ARI username in existing app environment")
if not password or not all(ch.isalnum() or ch in "._-" for ch in password):
    raise SystemExit("Invalid ARI password in existing app environment")

updates = {
    "ASTERISK_ARI_BASE_URL": "http://127.0.0.1:8088/ari",
    "ASTERISK_ARI_USERNAME": username,
    "ASTERISK_ARI_PASSWORD": password,
    "ASTERISK_ARI_APP_NAME": values.get("ASTERISK_ARI_APP_NAME") or "callcenter-ai",
    "ASTERISK_INBOUND_ENDPOINT": values.get("ASTERISK_INBOUND_ENDPOINT") or "novatel-endpoint",
    # Explicitly keep live answering disabled until Novatel confirms routing.
    "ASTERISK_AI_ENABLED": "0",
    "ASTERISK_INBOUND_ROUTE_CONFIRMED": "0",
}
seen = set()
out = []
for line in lines:
    if not line or line.lstrip().startswith("#") or "=" not in line:
        out.append(line)
        continue
    key = line.split("=", 1)[0].strip()
    if key in updates:
        if key not in seen:
            out.append(f"{key}={updates[key]}")
            seen.add(key)
    else:
        out.append(line)
for key, value in updates.items():
    if key not in seen:
        out.append(f"{key}={value}")

fd, temp_name = tempfile.mkstemp(prefix=".env.asterisk.", dir=str(app_env.parent))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\n".join(out).rstrip() + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temp_name, stat.S_IMODE(original.st_mode))
    os.chown(temp_name, original.st_uid, original.st_gid)
    os.replace(temp_name, app_env)
finally:
    try:
        os.unlink(temp_name)
    except FileNotFoundError:
        pass

ari_conf = (
    "[general]\n"
    "enabled = yes\n"
    "pretty = no\n"
    "allowed_origins = http://127.0.0.1\n\n"
    f"[{username}]\n"
    "type = user\n"
    "read_only = no\n"
    "password_format = plain\n"
    f"password = {password}\n"
)
ari_path = config_dir / "ari.conf"
ari_path.write_text(ari_conf, encoding="utf-8")
os.chmod(ari_path, 0o640)
os.chown(ari_path, 0, 10001)
print("ARI credentials provisioned in protected server files; live AI gates remain disabled.")
PY

# Configure only an explicitly enabled Novatel outbound registration. The
# script validates credentials, writes a root-owned PJSIP profile, and never
# opens firewall ports or adds an inbound DID route.
"$ROOT/configure-novatel-sip.sh"

# The container runs with this fixed unprivileged UID/GID. No host Asterisk
# package, /etc/asterisk file, SIP port, firewall rule, or public route is changed.
chown -R root:10001 "$ROOT/config"
chmod 0750 "$ROOT/config"
find "$ROOT/config" -type f -exec chmod 0640 {} \;
for dir in data log spool run; do
  chown -R 10001:10001 "$ROOT/$dir"
  chmod 0750 "$ROOT/$dir"
done
chmod 0700 "$ROOT"
chmod 0600 /opt/callcenter/.env

# The deployment workflow transfers the exact CI-built image. Never fall back
# to an implicit registry pull or an unreviewed host-side build.
docker image inspect callcenter-asterisk:22.12.0 >/dev/null 2>&1 \
  || fail "CI-built Asterisk image callcenter-asterisk:22.12.0 is not loaded."

cd "$ROOT"
docker compose -p callcenter-asterisk -f compose.yaml up -d
# Config files are bind-mounted; restart to load a newly generated SIP profile.
docker compose -p callcenter-asterisk -f compose.yaml restart asterisk

ready=0
for attempt in $(seq 1 60); do
  state="$(docker inspect --format '{{.State.Health.Status}}' callcenter-asterisk 2>/dev/null || true)"
  if [ "$state" = healthy ]; then ready=1; break; fi
  if [ "$state" = unhealthy ] || [ "$state" = exited ]; then
    docker logs --tail 100 callcenter-asterisk || true
    fail "Asterisk container did not become healthy."
  fi
  sleep 2
done
[ "$ready" = 1 ] || { docker logs --tail 100 callcenter-asterisk || true; fail "Asterisk health check timed out."; }

for module in chan_websocket res_http_websocket res_ari res_ari_channels res_ari_bridges chan_pjsip res_pjsip res_srtp; do
  loaded=0
  for attempt in $(seq 1 30); do
    module_status="$(docker exec callcenter-asterisk asterisk -rx "module show like $module" 2>/dev/null || true)"
    if printf '%s\n' "$module_status" | grep -F "$module.so" | grep -q "Running"; then
      loaded=1
      break
    fi
    sleep 1
  done
  if [ "$loaded" != 1 ]; then
    docker exec callcenter-asterisk asterisk -rx "module show like $module" || true
    docker logs --tail 100 callcenter-asterisk || true
    fail "Required Asterisk module did not become active: $module"
  fi
done

ARI_NETRC="$(mktemp)"
chmod 0600 "$ARI_NETRC"
trap 'rm -f "$ARI_NETRC"' EXIT
python3 - "$ARI_NETRC" /opt/callcenter/.env <<'PY'
from pathlib import Path
import sys
values = {}
for line in Path(sys.argv[2]).read_text(encoding="utf-8").splitlines():
    if line and not line.lstrip().startswith("#") and "=" in line:
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
user = values.get("ASTERISK_ARI_USERNAME", "")
password = values.get("ASTERISK_ARI_PASSWORD", "")
if not user or not password or any(ch.isspace() or ch in '"' for ch in user + password):
    raise SystemExit("ARI credential format is invalid")
Path(sys.argv[1]).write_text(f"machine 127.0.0.1 login {user} password {password}\n", encoding="utf-8")
PY
ARI_JSON="$(curl --connect-timeout 2 --max-time 5 -fsS --netrc-file "$ARI_NETRC" http://127.0.0.1:8088/ari/asterisk/info)" \
  || fail "Local ARI authentication or HTTP endpoint check failed."
ARI_VERSION="$(printf '%s' "$ARI_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["system"]["version"])' )"
unset ARI_JSON
rm -f "$ARI_NETRC"
trap - EXIT
printf 'ASTERISK_CONTAINER=healthy\nASTERISK_VERSION=%s\n' "$ARI_VERSION"
ss -ltn | grep -F '127.0.0.1:8088' >/dev/null || fail "ARI HTTP listener is not loopback-only."
printf 'ARI_BIND=127.0.0.1:8088\n'
if grep -q '^NOVATEL_SIP_ENABLED=1$' /opt/callcenter/.env; then
  REG_STATUS="$(docker exec callcenter-asterisk asterisk -rx 'pjsip show registrations' 2>/dev/null | grep -q 'Registered' && echo Registered || echo NotRegistered)"
  printf 'NOVATEL_SIP_REGISTRATION=%s\n' "$REG_STATUS"
else
  printf 'NOVATEL_SIP_REGISTRATION=disabled\n'
fi
printf 'INBOUND_ROUTE=unchanged\nAI_ANSWERING=disabled\n'
