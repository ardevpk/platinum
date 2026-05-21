#!/usr/bin/env python3
"""
Project rename: DaytoNah/daytonah/dnah → Aegent Cloud / aegent-cloud / aec.

Tier 1 (renamed):
  DaytoNah / Daytonah / daytonah → Aegent Cloud / aegent-cloud
  DNAH_X env var names           → AEC_X (code reads both for back-compat)
  dnah                           → aec (in PROSE / identifiers)

Tier 2 (PRESERVED verbatim — runtime-bound to the live cluster):
  dnah-br0, dnah-tap-, dnah-clo-, dnah-fork-, dnah-vm-  (kernel ifaces / cgroups)
  dnah-init, dnah-app, dnah-share, /mnt/dnah-share       (guest-baked names)
  dnah-base                                              (live template name in DB)
  dnah_live_                                             (issued token prefix)
  dnah_filter, dnah_nat, daytonah_filter, daytonah_nat   (live nft tables)
  daytonah-*.service                                     (live systemd units)
  /var/dnah, /etc/dnah, /opt/daytonah                    (live disk paths)
  dnah.slice, dnah-vms.slice                             (live cgroup slices)
  daytonah-cp, dnah-h1, dnah-h2                          (ssh aliases in /Users)

Renaming any Tier-2 token without simultaneous cluster migration would break
prod. Those stay as documented operator-facing strings; install scripts for
NEW deploys can override via env where relevant.

Usage:
  scripts/rename-to-aec.py --dry-run     # preview
  scripts/rename-to-aec.py               # apply
"""
import os, re, sys, argparse

# Frozen tokens: matched first, swapped for placeholders, restored after rename.
# Order matters: longer/more-specific patterns first so they don't get
# partially eaten by shorter ones.
FROZEN_PATTERNS = [
    r'daytonah_filter', r'daytonah_nat',
    r'daytonah-control-plane', r'daytonah-host-agent',
    r'daytonah-edge-proxy', r'daytonah-network',
    r'daytonah-cp', r'daytonah-host-\d+', r'daytonah-h\d+',
    r'daytonah\.conf',                       # /etc/modules-load.d/daytonah.conf
    r'/opt/daytonah',
    r'dnah-br0',
    r'dnah-tap-', r'dnah-clo-', r'dnah-fork-', r'dnah-vm-', r'dnah-vms\.slice',
    r'dnah-init', r'dnah-app', r'dnah-share', r'dnah-netconf', r'dnah-ip',
    r'/mnt/dnah-share',
    r'dnah-base',
    r'dnah_live_',
    r'dnah_filter', r'dnah_nat',
    r'/var/dnah', r'/etc/dnah', r'dnah\.env',
    r'/var/lib/daytonah',                    # host-id persistence dir on prod hosts
    r'dnah\.slice',
    r'dnah-h\d+',                            # ssh aliases dnah-h1, dnah-h2
    r'dnah_token_revoked',                   # postgres NOTIFY channel name
    r'dnah-vm-',                             # systemd scope unit prefix
    # Postgres DB name + admin user — runtime-bound to live prod DB.
    # Renaming requires ALTER DATABASE / ALTER USER on prod, so freeze.
    r'daytonah_admin',                       # PG user (DATABASE_URL, GRANT, ALTER USER)
    r':\d+/daytonah\b',                      # postgres://...:5432/daytonah (DB name in URL)
    r'-d\s+daytonah\b',                      # psql -d daytonah
    r'-U\s+daytonah_admin',                  # psql -U daytonah_admin (covered above but explicit)
    r'POSTGRES_DB[=:]\s*daytonah\b',         # env / compose
    r'PGDATABASE[=:]\s*daytonah\b',
    r'DATABASE\s+daytonah\b',                # CREATE DATABASE / GRANT ... ON DATABASE
    r"'daytonah'",                           # 'daytonah' in shell log strings + SQL string literals
    r'-qw?\s+daytonah\b',                    # grep -q/-qw daytonah (DB existence check)
    r'host\s+daytonah\s+daytonah_admin',     # pg_hba HBA entry (DB + user)
    r'grep\s+-q\s+"daytonah"',               # pg_hba existence check
    # Wire-protocol identifiers — HTTP headers passed CP→edge, CP→webhooks
    # (user-facing — customers handle x-dnah-event in their webhook handlers),
    # CP→guest-init (x-dnah-mode). Rebranding requires coordinated multi-component
    # upgrade and a customer migration window, so freeze for now.
    r'x-dnah-',                              # all x-dnah-* request/response headers
    r'X-Dnah-',                              # case-insensitive HTTP header variants
    # System user `daytonah` — created by bootstrap, used by systemd User=
    # directives. Renaming on a live host requires usermod + chown of all
    # /var/dnah/data, so freeze to keep bootstrap + units self-consistent.
    r'User=daytonah\b',                      # systemd User=
    r'Group=daytonah\b',                     # systemd Group=
    r'daytonah:daytonah',                    # chown user:group
    r'--create-home\s+daytonah\b',           # useradd --create-home daytonah
    r'-G\s+kvm\s+daytonah\b',                # usermod -a -G kvm daytonah
    r'id\s+daytonah\b',                      # id daytonah >/dev/null (existence check)
    r'daytonah\s+(soft|hard)\s+(nofile|nproc)',  # /etc/security/limits.d rows
    r'daytonah\s+system\s+user',             # log line in bootstrap
]

# Renames applied AFTER freezing.
# DaytoNah / Daytonah → AegentCloud (PascalCase, NO SPACE) — these are code
# identifiers (TS/Python class names, type names). A space would produce
# invalid syntax. The brand-with-space "Aegent Cloud" is only used in a
# handful of prose headers, which we fix by hand after the bulk rename.
RENAMES = [
    # NO trailing \b — match compounds too (DaytoNahError, DaytoNahLike,
    # DaytoNahOptions → AegentCloud{Error,Like,Options}). The leading \b
    # still prevents matching inside an unrelated identifier.
    (re.compile(r'\bDaytoNah'),     'AegentCloud'),
    (re.compile(r'\bDaytonah\b'),   'AegentCloud'),
    # Python module import context — module name must be a valid Python
    # identifier (underscore, not hyphen). Match BEFORE the general lowercase
    # rule so `from daytonah import X` becomes `from aegent_cloud import X`,
    # not the invalid `from aegent-cloud import X`.
    (re.compile(r'\bfrom\s+daytonah\b'),   'from aegent_cloud'),
    (re.compile(r'\bimport\s+daytonah\b'), 'import aegent_cloud'),
    (re.compile(r'\bdaytonah/__init__'),   'aegent_cloud/__init__'),
    (re.compile(r'sdk-py/daytonah\b'),     'sdk-py/aegent_cloud'),
    (re.compile(r'\bdaytonah\b'),   'aegent-cloud'),
    (re.compile(r'\bDNAH_'),        'AEC_'),
    (re.compile(r'\bDNAH\b'),       'AEC'),
    (re.compile(r'\bdnah\b'),       'aec'),
]

# Files to skip entirely.
SKIP_DIRS = {'.git', 'node_modules', 'dist', 'build', '.next', '.turbo'}
SKIP_EXT = {'.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.tar', '.gz',
            '.lock', '.lockb', '.so', '.dylib', '.bin', '.ext4', '.sqlite'}
# Don't rewrite the rename script itself.
SKIP_FILES = {'scripts/rename-to-aec.py'}

# Memory / scratch files we shouldn't touch — they describe past state.
SKIP_BY_PREFIX = ('.git/',)

def freeze(text):
    placeholders = []
    pattern = re.compile('|'.join(FROZEN_PATTERNS))
    def repl(m):
        placeholders.append(m.group(0))
        return f'FROZ{len(placeholders)-1}'
    return pattern.sub(repl, text), placeholders

def thaw(text, placeholders):
    for i, p in enumerate(placeholders):
        text = text.replace(f'FROZ{i}', p)
    return text

def rename_text(text):
    frozen, placeholders = freeze(text)
    for rx, repl in RENAMES:
        frozen = rx.sub(repl, frozen)
    return thaw(frozen, placeholders)

def walk(root):
    for d, dirs, files in os.walk(root):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for f in files:
            p = os.path.join(d, f)
            rel = os.path.relpath(p, root)
            if rel.startswith(SKIP_BY_PREFIX): continue
            if rel in SKIP_FILES: continue
            ext = os.path.splitext(f)[1].lower()
            if ext in SKIP_EXT: continue
            yield p, rel

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--root', default='.')
    args = ap.parse_args()

    n_changed = 0
    n_total_subs = 0
    samples = []
    for path, rel in walk(args.root):
        try:
            with open(path, 'r', encoding='utf-8') as fp:
                orig = fp.read()
        except (UnicodeDecodeError, IsADirectoryError, FileNotFoundError):
            continue
        new = rename_text(orig)
        if new == orig: continue
        subs = sum(1 for a, b in zip(orig.split('\n'), new.split('\n')) if a != b)
        n_changed += 1
        n_total_subs += subs
        if len(samples) < 5:
            samples.append((rel, subs))
        if not args.dry_run:
            with open(path, 'w', encoding='utf-8') as fp:
                fp.write(new)

    print(f"files {'WOULD CHANGE' if args.dry_run else 'CHANGED'}: {n_changed}")
    print(f"total line-substitutions: {n_total_subs}")
    print(f"sample files affected:")
    for rel, n in samples:
        print(f"  {rel}  ({n} lines)")

if __name__ == '__main__':
    main()
