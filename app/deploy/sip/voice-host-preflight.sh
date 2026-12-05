#!/usr/bin/env bash
# Read-only host preflight for optional Asterisk/Novatel voice integration.
# Never prints environment variable values, SIP credentials, API keys, or ARI passwords.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/callcenter}"
APP_ENV="$APP_DIR/.env"
SIP_ENV="${SIP_ENV:-/etc/callcenter-sip.env}"
ASTERISK_ENV="${ASTERISK_ENV:-/etc/asterisk/ari.conf}"

section() { printf '\n===== %s =====\n' "$1"; }
has_value() {
  local file="$1" key="$2"
  [ -r "$file" ] || return 1
  awk -F= -v key="$key" '
    $1 == key {
      value = substr($0, index($0, "=") + 1)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
      if (value != "" && value !~ /^#/) found = 1
    }
    END { exit(found ? 0 : 1) }
  ' "$file"
}
presence() {
  local file="$1" key="$2"
  if has_value "$file" "$key"; then printf 'configured\n'; else printf 'missing\n'; fi
}
gate() {
  local key="$1" state
  state="$(awk -F= -v key="$key" '$1 == key {v=substr($0,index($0,"=")+1); gsub(/[[:space:]]/,"",v); print v; exit}' "$APP_ENV" 2>/dev/null || true)"
  case "$state" in 1) printf 'ON (explicit)\n' ;; 0) printf 'OFF (explicit)\n' ;; *) printf 'OFF (not explicitly enabled)\n' ;; esac
}

section "HOST"
printf 'date_utc=%s\n' "$(date -u +%FT%TZ)"
printf 'os=%s\n' "$( . /etc/os-release 2>/dev/null; printf '%s %s' "${ID:-unknown}" "${VERSION_ID:-unknown}")"
printf 'architecture=%s\n' "$(uname -m)"
printf 'cpu_logical=%s\n' "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo unknown)"
if command -v free >/dev/null 2>&1; then
  printf 'memory_total_mb='; free -m | awk '/^Mem:/ {print $2}'
  printf 'memory_available_mb='; free -m | awk '/^Mem:/ {print $7}'
  printf 'swap_total_mb='; free -m | awk '/^Swap:/ {print $2}'
  printf 'swap_used_mb='; free -m | awk '/^Swap:/ {print $3}'
fi
df -P -BG / | awk 'NR==2 {printf "root_disk_total=%s\nroot_disk_used=%s\nroot_disk_available=%s\n", $2, $3, $4}'

section "ASTERISK"
if command -v asterisk >/dev/null 2>&1; then
  asterisk -V 2>&1 | sed -E 's/[^[:print:]]//g' | head -n 1
  if systemctl is-active --quiet asterisk; then
    echo "service=active"
    for module in chan_pjsip.so chan_websocket.so res_ari.so res_ari_channels.so; do
      if timeout 4 asterisk -rx "module show like $module" 2>/dev/null | grep -F "$module" | grep -q "Running"; then
        printf '%s=loaded\n' "$module"
      else
        printf '%s=not_loaded\n' "$module"
      fi
    done
    timeout 4 asterisk -rx "http show status" 2>/dev/null | grep -E 'Server Enabled|Bind Address|Bind Port|TLS Bind' | head -n 8 || true
  else
    echo "service=installed_but_inactive"
  fi
else
  echo "binary=not_installed"
  if command -v apt-cache >/dev/null 2>&1; then
    printf 'apt_candidate='
    apt-cache policy asterisk 2>/dev/null | awk '/Candidate:/ {print $2; found=1} END {if (!found) print "unavailable"}'
  fi
fi
if [ -s /etc/asterisk/pjsip-novatel.conf ]; then echo "novatel_pjsip_config=present"; else echo "novatel_pjsip_config=missing"; fi
if [ -s /etc/asterisk/extensions-novatel.conf ]; then echo "novatel_dialplan_config=present"; else echo "novatel_dialplan_config=missing"; fi

section "LISTENING_PORTS"
if command -v ss >/dev/null 2>&1; then
  ss -H -lntup 2>/dev/null | awk '
    /:5060([[:space:]]|$)/ || /:5062([[:space:]]|$)/ || /:8088([[:space:]]|$)/ ||
    /:8089([[:space:]]|$)/ || /:8080([[:space:]]|$)/ {
      gsub(/users:\(\("[^"]+"/, "users:((" , $0); print
    }
  ' || true
else
  echo "ss=unavailable"
fi

section "CALLCENTER_APP"
printf 'node='; node --version 2>/dev/null || echo unavailable
if [ -d "$APP_DIR" ]; then echo "app_dir=present"; else echo "app_dir=missing"; fi
if [ -f "$APP_ENV" ]; then echo "app_env=present"; else echo "app_env=missing"; fi
if [ -d "$APP_DIR/node_modules/ws" ]; then echo "ws_dependency=present"; else echo "ws_dependency=missing"; fi
printf 'asterisk_ai_enabled='; gate ASTERISK_AI_ENABLED
printf 'inbound_route_confirmed='; gate ASTERISK_INBOUND_ROUTE_CONFIRMED
for key in ASTERISK_ARI_BASE_URL ASTERISK_ARI_USERNAME ASTERISK_ARI_PASSWORD ASTERISK_HUMAN_CONTEXT ASTERISK_HUMAN_EXTENSION AI_API_BASE_URL AI_API_KEY AI_STT_MODEL AI_TTS_MODEL AI_NLU_MODEL; do
  printf '%s=%s\n' "$key" "$(presence "$APP_ENV" "$key")"
done

section "SIP_SECRET_PRESENCE"
for key in NOVATEL_SIP_USERNAME NOVATEL_SIP_PASSWORD NOVATEL_SIP_FROM_USER; do
  printf '%s=%s\n' "$key" "$(presence "$SIP_ENV" "$key")"
done
if [ -s "$ASTERISK_ENV" ]; then echo "ari_conf_file=present"; else echo "ari_conf_file=missing"; fi

section "GPU"
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then
  echo "nvidia_gpu=detected"
  nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null | sed -E 's/^[[:space:]]+|[[:space:]]+$//g'
else
  echo "nvidia_gpu=not_detected"
fi

section "END"
echo "mode=read_only"
echo "secrets=values_never_printed"
