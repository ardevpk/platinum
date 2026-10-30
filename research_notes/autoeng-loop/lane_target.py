#!/usr/bin/env python3
"""Resolve the isolated lane's configured SSH identities before a rollout."""
import argparse
import ipaddress
import json
from pathlib import Path
import re
import shlex
import subprocess
from urllib.parse import urlsplit


def read_object(path):
    path = Path(path)
    stat = path.stat()
    if stat.st_uid != 0 or stat.st_mode & 0o022:
        raise ValueError(f"target authority must be root-owned and not writable by others: {path}")
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError("target authority must contain an object")
    return value


def ssh_record(value):
    if not isinstance(value, dict):
        raise ValueError("missing SSH target record")
    host, key = value.get("host"), value.get("key")
    if not isinstance(host, str) or host.count("@") != 1:
        raise ValueError("SSH targets must name an explicit user and IP address")
    user, address = host.split("@")
    if not re.fullmatch(r"[a-z_][a-z0-9_-]*", user):
        raise ValueError("invalid SSH user")
    parsed = ipaddress.ip_address(address)
    if parsed.version != 4:
        raise ValueError("canonical lane rollout requires IPv4 SSH destinations")
    address = str(parsed)
    if not isinstance(key, str) or not key.startswith("/") or any(c.isspace() for c in key):
        raise ValueError("SSH key must be an absolute file path without whitespace")
    key = Path(key).resolve(strict=True)
    if not key.is_file():
        raise ValueError("SSH key path is not a file")
    return {"host": f"{user}@{address}", "user": user, "address": address, "key": str(key)}


def resolve(config_path="/etc/giga/pr-benchmark.json"):
    config = read_object(config_path)
    targets_path = config.get("targets_file")
    if not isinstance(targets_path, str) or not Path(targets_path).is_absolute():
        raise ValueError("benchmark configuration lacks its absolute target authority")
    lane = read_object(targets_path).get("lane")
    if not isinstance(lane, dict):
        raise ValueError("isolated lane target is unavailable")
    meta = lane.get("meta")
    if not isinstance(meta, dict) or meta.get("lock") != "/run/giga-lane.lock":
        raise ValueError("refusing a target without isolated-lane ownership")
    api = lane.get("api")
    if not isinstance(api, str):
        raise ValueError("lane API is unavailable")
    url = urlsplit(api)
    if (url.scheme not in ("http", "https") or not url.hostname or url.username or url.password
            or url.path not in ("", "/") or url.query or url.fragment):
        raise ValueError("invalid lane API origin")
    cp = ssh_record(meta.get("cp_ssh"))
    if cp["user"] != "root" or url.hostname != cp["address"]:
        raise ValueError("lane API and privileged CP SSH identity disagree")
    unit = meta.get("cp_unit")
    if not isinstance(unit, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.@-]*", unit):
        raise ValueError("invalid lane control-plane unit")
    unit = unit.removesuffix(".service")
    entries = meta.get("hosts_ssh")
    if not isinstance(entries, list) or not entries:
        raise ValueError("lane has no configured hosts")
    hosts = [ssh_record(entry) for entry in entries]
    addresses = [host["address"] for host in hosts]
    if len(set(addresses)) != len(addresses) or cp["address"] in addresses:
        raise ValueError("lane host identities are duplicated or include the control plane")
    loadlab_root = config.get("loadlab_root")
    source_hash = config.get("source_sha256")
    if (not isinstance(loadlab_root, str) or not Path(loadlab_root).is_absolute()
            or not Path(loadlab_root).is_dir()):
        raise ValueError("benchmark configuration lacks its existing absolute Load Lab root")
    if not isinstance(source_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", source_hash):
        raise ValueError("benchmark configuration lacks its exact instrument source hash")
    worker_env = {"GIGA_TARGETS": str(Path(targets_path).resolve()),
                  "GIGA_LOADLAB_DIR": str(Path(loadlab_root).resolve()),
                  "GIGA_SOURCE_SHA256": source_hash}
    if any(c in value for value in worker_env.values() for c in "\0\r\n"):
        raise ValueError("benchmark worker environment contains a control character")
    credentials = {}
    for name, value in (("key_file", lane.get("key_file")), ("admin_key_file", meta.get("admin_key_file"))):
        if not isinstance(value, str) or not Path(value).is_absolute() or not Path(value).is_file():
            raise ValueError(f"lane proof requires an existing absolute {name}")
        credentials[name] = str(Path(value).resolve())
    return {"api": api.rstrip("/"), "cp": cp, "unit": unit, "hosts": hosts,
            "targets_file": worker_env["GIGA_TARGETS"], "worker_env": worker_env, **credentials}


def check(target):
    options = ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]
    probes = [(target["cp"], "test -r /etc/platinum/control-plane.env && command -v systemctl >/dev/null")]
    probes.extend((host, "sudo -n true && command -v systemctl >/dev/null") for host in target["hosts"])
    for record, command in probes:
        result = subprocess.run(["ssh", "-i", record["key"], *options, record["host"], command],
                                capture_output=True, text=True, timeout=60)
        if result.returncode:
            raise RuntimeError(f"SSH preflight failed for {record['host']}: {result.stderr.strip()}")


def write_ssh_config(path, hosts):
    lines = []
    for host in hosts:
        lines.extend((f"Host {host['address']}", f"  HostName {host['address']}", f"  User {host['user']}",
                      f"  IdentityFile {json.dumps(host['key'])}", "  IdentitiesOnly yes", "  BatchMode yes",
                      "  StrictHostKeyChecking yes", "  ConnectTimeout 15"))
    path.write_text("\n".join(lines) + "\n")
    path.chmod(0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", default="/etc/giga/pr-benchmark.json")
    parser.add_argument("--check", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--shell", action="store_true")
    modes.add_argument("--worker-environment", action="store_true")
    parser.add_argument("--ssh-config", type=Path)
    args = parser.parse_args()
    try:
        target = resolve(args.config)
        if args.check:
            check(target)
        if args.ssh_config:
            write_ssh_config(args.ssh_config, target["hosts"])
        if args.worker_environment:
            print("# Managed by lane_target.py: nonsecret benchmark authority.")
            print("[Service]")
            for name, value in target["worker_env"].items():
                print("Environment=" + json.dumps(name + "=" + value.replace("%", "%%"), ensure_ascii=False))
        elif args.shell:
            for name, value in (("LANE_CP", target["cp"]["host"]), ("CP_KEY", target["cp"]["key"]),
                                ("CP_URL", target["api"]), ("CP_UNIT", target["unit"])):
                print(f"{name}={shlex.quote(value)}")
            for name, value in target["worker_env"].items():
                print(f"{name}={shlex.quote(value)}")
            print("LANE_HOSTS=(" + " ".join(shlex.quote(host["address"]) for host in target["hosts"]) + ")")
        else:
            print(json.dumps({"checked": args.check, "api": target["api"], "cp": target["cp"]["host"],
                              "unit": target["unit"], "hosts": [host["address"] for host in target["hosts"]]}))
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"lane target error: {error}\n")


if __name__ == "__main__":
    main()
