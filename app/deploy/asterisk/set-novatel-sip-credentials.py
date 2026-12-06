#!/usr/bin/env python3
"""Securely collect Novatel IP Phone credentials and update the protected env file."""
from getpass import getpass
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time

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

# Applying credentials is a complete operation: generate/remove the protected
# PJSIP profile, then restart Asterisk so TLS transport changes are loaded.
# The container restart is required because PJSIP transports are not safely
# reloadable in-place. Never print the environment or generated profile.
configurator = Path(__file__).with_name("configure-novatel-sip.sh")
if not configurator.is_file():
    raise SystemExit(f"Novatel configurator not found: {configurator}")
try:
    subprocess.run(
        ["bash", str(configurator)],
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
    )
except subprocess.CalledProcessError:
    raise SystemExit("Credentials were saved, but SIP configuration generation failed. Check the configurator safely.")

try:
    subprocess.run(
        ["docker", "restart", "callcenter-asterisk"],
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
except (FileNotFoundError, subprocess.CalledProcessError):
    raise SystemExit("SIP profile was generated, but Asterisk restart failed. Check the container before retrying.")

for _ in range(60):
    health = subprocess.run(
        ["docker", "inspect", "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", "callcenter-asterisk"],
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
    ).stdout.strip()
    if health == "healthy":
        break
    if health in ("unhealthy", "exited", "dead"):
        raise SystemExit("Asterisk did not become healthy after applying SIP configuration.")
    time.sleep(2)
else:
    raise SystemExit("Timed out waiting for Asterisk health after applying SIP configuration.")

registration = subprocess.run(
    ["docker", "exec", "callcenter-asterisk", "asterisk", "-rx", "pjsip show registrations"],
    check=False,
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
    text=True,
).stdout
if "navatel-registration" not in registration:
    raise SystemExit("Asterisk is healthy, but the Novatel registration object was not loaded. Inspect PJSIP configuration.")

print("Novatel SIP settings saved securely. No credential was displayed.")
print("SIP registration is enabled." if keys["NOVATEL_SIP_ENABLED"] == "1" else "SIP registration is disabled.")
print("Novatel PJSIP profile loaded; registration status:")
for line in registration.splitlines():
    if "navatel-registration" in line or "Registered" in line or "Rejected" in line or "Unregistered" in line:
        print(line.strip())
