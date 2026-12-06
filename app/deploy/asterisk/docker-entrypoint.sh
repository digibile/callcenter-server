#!/bin/sh
set -eu

install -d -o asterisk -g asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /run/asterisk
chown -R asterisk:asterisk /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /run/asterisk

if [ "$(id -u)" -eq 0 ]; then
  exec gosu asterisk:asterisk "$@"
fi

exec "$@"
