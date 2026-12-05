#!/usr/bin/env python3
"""Render Asterisk PJSIP config from a root-only environment file."""
from pathlib import Path
import os
import re
import sys

ENV_FILE = Path(os.environ.get("SIP_ENV_FILE", "/etc/callcenter-sip.env"))
OUT_DIR = Path(os.environ.get("ASTERISK_CONFIG_DIR", "/etc/asterisk"))
DOMAIN_DEFAULT = "voice.navaphone.com"

def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise ValueError("Malformed environment line")
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values

def safe(value: str, label: str, pattern: str, max_len: int) -> str:
    if not value or len(value) > max_len or not re.fullmatch(pattern, value):
        raise ValueError(f"Invalid {label}; check /etc/callcenter-sip.env")
    return value

def main() -> int:
    if os.geteuid() != 0 and os.environ.get("SIP_ALLOW_UNPRIVILEGED") != "1":
        print("Run as root (or set SIP_ALLOW_UNPRIVILEGED=1 for isolated tests).", file=sys.stderr)
        return 2
    if not ENV_FILE.is_file():
        print("Missing /etc/callcenter-sip.env; copy the example and fill credentials.", file=sys.stderr)
        return 2
    try:
        v = read_env(ENV_FILE)
        domain = safe(v.get("NOVATEL_SIP_DOMAIN", DOMAIN_DEFAULT), "SIP domain", r"[A-Za-z0-9.-]+", 253)
        if domain.lower() != DOMAIN_DEFAULT:
            raise ValueError("This profile is restricted to the documented Novatel SIP domain")
        port = safe(v.get("NOVATEL_SIP_PORT", "5062"), "SIP TLS port", r"5062", 4)
        username = safe(v.get("NOVATEL_SIP_USERNAME", ""), "SIP username", r"[A-Za-z0-9_.@+-]+", 128)
        password = safe(v.get("NOVATEL_SIP_PASSWORD", ""), "SIP password", r"[A-Za-z0-9_.!@#$%^&*()+,=:/?~-]+", 256)
        from_user = safe(v.get("NOVATEL_SIP_FROM_USER", username), "SIP From user", r"[A-Za-z0-9_.@+-]+", 128)
        template_dir = Path(__file__).resolve().parent
        pjsip = (template_dir / "pjsip.conf.template").read_text(encoding="utf-8")
        dialplan = (template_dir / "extensions.conf.template").read_text(encoding="utf-8")
        for key, value in {"DOMAIN": domain, "PORT": port, "USERNAME": username, "PASSWORD": password, "FROM_USER": from_user}.items():
            pjsip = pjsip.replace("{{" + key + "}}", value)
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        for name, content in (("pjsip-novatel.conf", pjsip), ("extensions-novatel.conf", dialplan)):
            target = OUT_DIR / name
            tmp = target.with_suffix(target.suffix + ".tmp")
            tmp.write_text(content, encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(target)
        print("Asterisk configuration rendered. Credentials were not printed.")
        print("Include pjsip-novatel.conf and extensions-novatel.conf from the main Asterisk config.")
        return 0
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
