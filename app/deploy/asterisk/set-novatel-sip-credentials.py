#!/usr/bin/env python3
"""Securely collect Novatel IP Phone credentials and update the protected env file."""
from getpass import getpass
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

env_file = Path(os.environ.get("CALLCENTER_ENV_FILE", "/opt/callcenter/.env"))
if os.geteuid() != 0:
    raise SystemExit("Run with sudo/root.")
if not env_file.is_file():
    raise SystemExit(f"Environment file not found: {env_file}")

original = env_file.stat()
lines = env_file.read_text(encoding="utf-8").splitlines()
keys = {
    "NOVATEL_SIP_ENABLED": "0",
    "NOVATEL_SIP_USERNAME": "",
    "NOVATEL_SIP_PASSWORD": "",
    "NOVATEL_SIP_DOMAIN": "voice.navaphone.com",
    "NOVATEL_SIP_PORT": "5062",
    "NOVATEL_SIP_TLS_METHOD": "tlsv1_2",
}

if len(sys.argv) > 1 and sys.argv[1] == "--disable":
    pass
else:
    username = input("Novatel IP Phone username: ").strip()
    password = getpass("Novatel IP Phone password (input hidden): ")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,128}", username):
        raise SystemExit("Username contains unsupported characters.")
    if not re.fullmatch(r"[A-Za-z0-9._~+=:@%!-]{8,256}", password):
        raise SystemExit("Password contains unsupported characters or has an invalid length.")
    keys["NOVATEL_SIP_ENABLED"] = "1"
    keys["NOVATEL_SIP_USERNAME"] = username
    keys["NOVATEL_SIP_PASSWORD"] = password

out = []
seen = set()
for line in lines:
    if not line or line.lstrip().startswith("#") or "=" not in line:
        out.append(line)
        continue
    key = line.split("=", 1)[0].strip()
    if key in keys:
        if key not in seen:
            out.append(f"{key}={keys[key]}")
            seen.add(key)
    else:
        out.append(line)
for key, value in keys.items():
    if key not in seen:
        out.append(f"{key}={value}")

fd, temp_name = tempfile.mkstemp(prefix=".env.novatel-sip.", dir=str(env_file.parent))
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write("\n".join(out).rstrip() + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temp_name, stat.S_IMODE(original.st_mode) & 0o600 or 0o600)
    os.chown(temp_name, original.st_uid, original.st_gid)
    os.replace(temp_name, env_file)
finally:
    try:
        os.unlink(temp_name)
    except FileNotFoundError:
        pass

print("Novatel SIP settings saved securely. No credential was displayed.")
print("SIP registration is enabled." if keys["NOVATEL_SIP_ENABLED"] == "1" else "SIP registration is disabled.")
