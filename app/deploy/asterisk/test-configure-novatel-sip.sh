#!/usr/bin/env bash
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/configure-novatel-sip.sh"
TMP="$(mktemp -d)"
trap 'sudo rm -rf "$TMP"' EXIT
mkdir -p "$TMP/config"
printf '[global]\ntype=global\n' > "$TMP/config/pjsip.conf"
cat > "$TMP/app.env" <<'ENV'
NOVATEL_SIP_ENABLED=0
NOVATEL_SIP_USERNAME=
NOVATEL_SIP_PASSWORD=
NOVATEL_SIP_DOMAIN=voice.navaphone.com
NOVATEL_SIP_PORT=5062
NOVATEL_SIP_TLS_METHOD=tlsv1_2
ENV

run_configurator() {
  sudo env ASTERISK_ROOT="$TMP" CALLCENTER_ENV_FILE="$TMP/app.env" bash "$SCRIPT"
}

bash -n "$SCRIPT"
disabled_output="$(run_configurator)"
grep -q 'NOVATEL_SIP=disabled' <<<"$disabled_output"
test ! -e "$TMP/config/pjsip.novatel.conf"

cat > "$TMP/app.env" <<'ENV'
NOVATEL_SIP_ENABLED=1
NOVATEL_SIP_USERNAME=ci_ip_phone
NOVATEL_SIP_PASSWORD=CiOnlySecret123!
NOVATEL_SIP_DOMAIN=voice.navaphone.com
NOVATEL_SIP_PORT=5062
NOVATEL_SIP_TLS_METHOD=tlsv1_2
ENV
enabled_output="$(run_configurator)"
grep -q 'NOVATEL_SIP=enabled' <<<"$enabled_output"
! grep -q 'CiOnlySecret123' <<<"$enabled_output"
sudo grep -q '^protocol=tls$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^bind=0.0.0.0:5062$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^media_encryption=sdes$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^dtmf_mode=info$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^allow=ulaw$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^allow=alaw$' "$TMP/config/pjsip.novatel.conf"
sudo grep -q '^#include pjsip.novatel.conf$' "$TMP/config/pjsip.conf"
sudo test -s "$TMP/config/keys/novatel-client.crt"
sudo test -s "$TMP/config/keys/novatel-client.key"
test "$(sudo stat -c '%a' "$TMP/config/keys/novatel-client.key")" = 640

# Disabling the feature must remove the generated registration and include.
sed -i 's/^NOVATEL_SIP_ENABLED=1$/NOVATEL_SIP_ENABLED=0/' "$TMP/app.env"
disabled_output="$(run_configurator)"
grep -q 'NOVATEL_SIP=disabled' <<<"$disabled_output"
test ! -e "$TMP/config/pjsip.novatel.conf"
! sudo grep -q '^#include pjsip.novatel.conf$' "$TMP/config/pjsip.conf"

# Provider domain is fixed to the documented value; reject accidental misroutes.
sed -i 's/^NOVATEL_SIP_ENABLED=0$/NOVATEL_SIP_ENABLED=1/; s/^NOVATEL_SIP_DOMAIN=.*/NOVATEL_SIP_DOMAIN=attacker.invalid/' "$TMP/app.env"
if run_configurator >/dev/null 2>&1; then
  echo "unsafe provider domain was accepted" >&2
  exit 1
fi

echo "Novatel SIP configurator tests passed."
