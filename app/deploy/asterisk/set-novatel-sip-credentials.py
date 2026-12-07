#!/usr/bin/env python3
"""Securely collect Novatel IP Phone credentials and apply the protected SIP profile."""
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

# Generate or remove only the managed Novatel profile. This does not open ports,
# create inbound routes, or enable AI answering.
configurator = Path(__file__).with_name("configure-novatel-sip.sh")
if not configurator.is_file():
    raise SystemExit("Credentials were saved, but the Novatel configurator is missing.")
try:
    subprocess.run(
        ["bash", str(configurator)],
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
except (FileNotFoundError, subprocess.CalledProcessError):
    raise SystemExit("Credentials were saved, but SIP profile generation failed. Check the configurator safely.")

# PJSIP TLS transports are not safely reloadable in-place. Restart only the
# dedicated Asterisk container, then verify both health and the intended profile state.
print("Applying SIP configuration. Restarting Asterisk may interrupt active calls.")
try:
    subprocess.run(
        ["docker", "restart", "callcenter-asterisk"],
        check=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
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
)
if registration.returncode != 0:
    raise SystemExit("Asterisk is healthy, but PJSIP registration status could not be read.")

profile_loaded = "navatel-registration" in registration.stdout
enabled = keys["NOVATEL_SIP_ENABLED"] == "1"
if enabled and not profile_loaded:
    raise SystemExit("Asterisk is healthy, but the enabled Novatel registration profile was not loaded.")
if not enabled and profile_loaded:
    raise SystemExit("Asterisk is healthy, but the disabled Novatel registration profile is still loaded.")

print("Novatel SIP settings saved securely. No credential was displayed.")
if enabled:
    statuses = re.findall(r"\b(Registered|Rejected|Unregistered|Request Sent|No Authentication)\b", registration.stdout, re.IGNORECASE)
    status = statuses[-1] if statuses else "Unknown"
    print(f"Novatel PJSIP profile loaded; registration status: {status}.")
else:
    print("Novatel SIP registration is disabled; managed PJSIP profile is absent.")
