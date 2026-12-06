#!/usr/bin/env bash
set -euo pipefail

DOC_SOURCE=/usr/share/asterisk-documentation
DOC_TARGET=/var/lib/asterisk/documentation

# The persistent /var/lib/asterisk volume is intentionally empty on first boot
# and masks the documentation installed in the image. Restore the immutable
# image copy into the writable data volume before Asterisk initializes Stasis.
if [ ! -s "$DOC_TARGET/core-en_US.xml" ]; then
  test -s "$DOC_SOURCE/core-en_US.xml" || {
    echo "Asterisk core XML documentation is missing from the image." >&2
    exit 1
  }
  mkdir -p "$DOC_TARGET"
  cp -a "$DOC_SOURCE/." "$DOC_TARGET/"
fi

exec /usr/sbin/asterisk "$@"
