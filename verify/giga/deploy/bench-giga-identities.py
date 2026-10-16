#!/usr/bin/env python3
"""Bench-only giga identities (2026-10-16): a user-scoped OWNER key in the bench org (A), and a
second org (B) with its own owner + key, so account and isolation checks run on bench as on Dev.
Idempotent: reuses rows that exist; writes keys only when the key file is missing. Never prints a key."""
import hashlib, os, secrets, subprocess, time

ORG_A = "org_01M4V3HB6DPWGGAQ5VY7W89R5E"
ALPH = "0123456789abcdefghjkmnpqrstvwxyz"

def ulid():
    t = int(time.time() * 1000); s = ""
    for _ in range(10): s = ALPH[t % 32] + s; t //= 32
    return (s + "".join(secrets.choice(ALPH) for _ in range(16))).upper()

def psql(sql):
    r = subprocess.run(["sudo", "-u", "postgres", "psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", "platinum"],
                       input=sql, text=True, capture_output=True)
    if r.returncode: raise SystemExit(r.stderr)
    return r.stdout.strip()

def q(s): return "'" + s.replace("'", "''") + "'"

def ensure(label, org, email, key_file, org_name=None):
    if org_name and not psql(f"select 1 from bauth_organization where id={q(org)}"):
        psql(f"insert into bauth_organization (id, name, slug, created_at) values ({q(org)}, {q(org_name)}, {q(org_name)}, now())")
        print(f"{label}: created org {org}")
    uid = psql(f"select id from bauth_user where email={q(email)}")
    if not uid:
        uid = "user_" + ulid()
        psql(f"insert into bauth_user (id, email, email_verified, name, role, created_at, updated_at) "
             f"values ({q(uid)}, {q(email)}, true, {q('giga eval ' + label)}, 'user', now(), now())")
        print(f"{label}: created user {uid}")
    if not psql(f"select 1 from bauth_member where organization_id={q(org)} and user_id={q(uid)}"):
        psql(f"insert into bauth_member (id, organization_id, user_id, role, created_at) values ({q('mem_' + ulid())}, {q(org)}, {q(uid)}, 'owner', now())")
        print(f"{label}: {uid} is owner of {org}")
    if os.path.exists(key_file):
        print(f"{label}: key file exists, left alone"); return
    pub = "".join(secrets.choice(ALPH) for _ in range(8)); sec = "".join(secrets.choice(ALPH) for _ in range(32))
    token = f"pt_live_{pub}_{sec}"
    kid = "key_" + ulid()
    psql(f"insert into api_keys (id, org_id, user_id, prefix, hash, scopes, name, created_at, expires_at) values "
         f"({q(kid)}, {q(org)}, {q(uid)}, {q('pt_live_' + pub)}, {q(hashlib.sha256(token.encode()).hexdigest())}, "
         f"'[\"*\"]'::jsonb, {q('giga-eval-bench-' + label)}, now(), now() + interval '90 days')")
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f: f.write(token + "\n")
    print(f"{label}: key {kid} written to {key_file} (600)")

os.makedirs("/etc/giga", exist_ok=True)
ensure("a", ORG_A, "giga-a@bench.invalid", "/etc/giga/bench-user.key")
org_b = psql("select id from bauth_organization where slug='giga-iso-b'") or ("org_" + ulid())
ensure("b", org_b, "giga-b@bench.invalid", "/etc/giga/bench-orgb.key", org_name="giga-iso-b")
