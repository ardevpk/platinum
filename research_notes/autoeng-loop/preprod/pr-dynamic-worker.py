#!/usr/bin/env python3
"""pr-dynamic-worker.py: the bench CP's side of a feature PR's dynamic tests, so they no longer stop when
the laptop sleeps (2026-11-08: the Mac runner was dark 15:35-17:40Z and most of the night).

The controller (.github/workflows/pr-dynamic.yml, infra/ci/pr_dynamic_controller.py, #3117) decides which
heads run and posts `Benchmaxxer / dynamic`; it reaches this machine only through the confined
`submit`/`status` verbs (/opt/pr-dynamic-bridge/bridge.sh). Contract:
  queue    /var/lib/pr-dynamic/queue/<pr>-<sha40>    an empty file; its mtime orders the heads of one PR
  places   /var/lib/pr-dynamic/first-seen/<pr>       the PR's place in line: when the worker first saw it queued
  results  /var/lib/pr-dynamic/results/<sha40>.json  {"pr","sha","state","description","at", ...}
           state: running | success | failure (the PR's) | error (the infrastructure's; resubmitted)

For each queued head, in the PR's place in line (place_of), one at a time:
  1. fetch the PR head into a shallow, partial mirror with a read-only deploy key; a head the PR has
     moved past is dropped (the controller submits the new one)
  2. read the giga checks its evidence names; none -> failure
  3. stage main's giga (the light proof) and the head's giga, fresh, as giga-pr
  4. lane-roll.sh --prepare on this machine: the host binaries built natively as giga-pr, prod's CH,
     guest kernel, boot env and parity config from the snapshot the release gate leaves here
  5. remote.sh as giga-pr with its lane-only keys, under lane-run with a plan-class label, so a release
     gate waiting for the lane goes first; the named checks run in the same hold, at prod's DB round trip
  6. the verdict (pr-dynamic.py's summarize and verdict_of: an outage is an error, not a failure)

Nothing of a head runs as root here. Run by pr-dynamic-worker.service; `--once` handles one item.
"""
import argparse, importlib.util, json, os, re, shlex, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
AUTO = os.path.dirname(HERE)
LINK = os.path.dirname(os.path.dirname(AUTO))  # /opt/pr-dynamic-worker/current on the bench (abspath keeps the link)
_spec = importlib.util.spec_from_file_location("prd", os.path.join(HERE, "pr-dynamic.py"))
prd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(prd)

Q = "/var/lib/pr-dynamic/queue"
RES = "/var/lib/pr-dynamic/results"
G = "/var/lib/pr-dynamic/repo.git"
RUNS = "/var/lib/giga-pr/runs"
BUILD = "/var/lib/giga-pr/build"
ROLL = "/var/lib/giga-pr-roll"
SNAP = "/var/lib/lane-roll-cache/prod"
USER = "giga-pr"
NAME = re.compile(r"^([1-9][0-9]{0,6})-([0-9a-f]{40})$")
BUNDLE = ("tree.tar.zst", "remote.sh", "ch_round.py", "cloud-hypervisor", "ch.sha256", "prod-config.tsv",
          "ledger.seed", "boot.env", "vmlinux")
GO_CACHE_MAX = 2 << 30
# Per-run outputs (the verdict is already in RES) and bun's code cache under /tmp grow without bound: on
# 11-09 the cache alone was 5.9 GB and the bench root sat at 93 %.
# 3 h, not 2 days: one busy day left 28 per-commit roll trees (4.3 GB, 114-392 MB each) and the root at 91 %
# (11-09 10:20; a climber's measurements went INVALID on low disk). The newest KEEP_RUNS stay whatever their
# age: the run in progress is always among them.
OLD_RUN_S = 3 * 3600
KEEP_RUNS = 6
BUN_CACHE = "/tmp/node-compile-cache"
BUN_CACHE_S = 12 * 3600

# The release gate (preprod-gate.sh), run here instead of on a laptop that sleeps: a staging candidate is
# queued as GQ/<sha40> (bridge gate-submit, or the Mac watcher) and gated before any PR head waits.
GQ = "/var/lib/release-gate/queue"
GRES = "/var/lib/release-gate/results"
GREPO = "/var/lib/release-gate/repo.git"    # full bare clone of main, staging, prod: report.py walks prod..candidate
GLOGS = "/var/lib/release-gate/logs"
GATE_SH = os.path.join(HERE, "preprod-gate.sh")
GATE_TIMEOUT_S = 3 * 3600
GATE_RETRY_S = 20 * 60
GATE_TRIES = 3
SHA40 = re.compile(r"^[0-9a-f]{40}$")
# A queue entry is <sha40> (a release gate: its result is the commit's verdict) or <sha40>.reference (a
# deliberate re-baseline after a lane change: preprod-gate.sh --set-reference; its result is kept apart in
# <sha40>.reference.json so no controller or watcher ever posts it as the commit's preprod-gate).
GATE_KEY = re.compile(r"^([0-9a-f]{40})(\.reference)?$")
VERDICT = re.compile(r"^(PASS|FAIL|REVIEW)  Release.*$", re.M)


def log(*a):
    print(time.strftime("%H:%M:%S", time.gmtime()), *a, flush=True)


def sh(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def git(*a, **kw):
    return sh(["git", "-C", G, *a], **kw)


def utc():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def write_result(pr, sha, state, description, **extra):
    os.makedirs(RES, exist_ok=True)
    d = {"pr": pr, "sha": sha, "state": state, "description": description[:139], "at": utc(), **extra}
    tmp = f"{RES}/{sha}.json.tmp"
    with open(tmp, "w") as f:
        json.dump(d, f)
    os.replace(tmp, f"{RES}/{sha}.json")


def result_state(sha):
    try:
        return json.load(open(f"{RES}/{sha}.json")).get("state")
    except (OSError, ValueError):
        return None


def queued():
    """(mtime, pr, sha, path), oldest first."""
    return queued_in(Q)


def queued_in(q):
    out = []
    for f in os.listdir(q) if os.path.isdir(q) else []:
        m = NAME.match(f)
        if m:
            p = os.path.join(q, f)
            try:
                out.append((os.stat(p).st_mtime, int(m.group(1)), m.group(2), p))
            except OSError:
                pass
    return sorted(out)


# A PR's place in line (2026-11-16) is the worker's own record of when it first saw a head of that PR queued,
# frozen from then on. A queue file's mtime orders only the heads of one PR (the newest supersedes the rest).
# Before, the mtime was the place too, so anyone who could touch a file could reorder the queue: agents backdated
# their PRs' files to move them up, and the next agent did the same (an owner's colleague complained). A new head
# of a PR still queued keeps the PR's place, since the record outlives the head it was taken from; a PR with
# nothing queued loses its record, so its next head starts at the back, as after a run. The first sight takes
# the file's mtime (never later than now), so the bridge's queue time stays the place and nothing already
# queued moves when this ships.
FIRST = "/var/lib/pr-dynamic/first-seen"

# What the controller still asks about (2026-11-18). Every controller pass (GitHub's 5-min schedule, run 5-10 min
# late) reads `status` for the pending head of every eligible open PR, and the bridge stamps POLL/<sha> on each read.
# A head the controller stopped asking about, while it keeps asking about others, belongs to a PR that was closed,
# merged at another commit, or left the eligible set: running it tests nothing anyone will read. 2026-11-18 07:50Z:
# #3542 (closed 11-17 15:54) took a whole-suite lane run (~20 min) while #3574, the fix for main's red api-unit,
# waited 35th; #3573 and #3575 (closed as duplicates) were queued behind it. A head with no stamp yet (submitted in
# this pass, or queued before the bridge stamped) is kept, and so is everything while the controller itself is quiet
# (no stamp at all within CONTROLLER_ALIVE_S: a GitHub or runner outage must not empty the queue).
POLL = "/var/lib/pr-dynamic/polled"
ABANDONED_S = 3600
CONTROLLER_ALIVE_S = 20 * 60


def abandoned(sha, d=None, now=None):
    """Seconds since the controller last asked about `sha`, when it has stopped (see POLL), else None."""
    d = POLL if d is None else d
    now = time.time() if now is None else now
    try:
        stamps = [e.stat().st_mtime for e in os.scandir(d) if e.is_file()]
    except OSError:
        return None
    if not stamps or now - max(stamps) > CONTROLLER_ALIVE_S:
        return None                     # the controller is not proven alive: keep every head
    try:
        age = now - os.stat(os.path.join(d, sha)).st_mtime
    except OSError:
        return None                     # never asked about yet: new, or queued before the stamps
    return age if age > ABANDONED_S else None


def place_of(pr, mtime, d=None, since=None):
    """The PR's place in line: its recorded first sight, else this head's mtime, recorded now. A PR first seen now
    was not in the queue at the previous scan (`since`, when known), so it cannot have arrived before it: an older
    mtime is clamped to it. 2026-11-16: #3490 (opened 12:29Z, submitted 12:30:34Z) was first seen at 12:40:32 with
    a queue file hand-dated 11-13 23:59, was recorded there, and took the next lane slot ahead of 40 PRs. The
    bridge stamps a new head now, so only a hand-written file is older than the scan before it."""
    d = FIRST if d is None else d
    p = os.path.join(d, str(pr))
    try:
        return float(open(p).read().split()[0])
    except (OSError, ValueError, IndexError):
        pass
    t = min(mtime, time.time())
    if since is not None:
        t = max(t, since)
    try:
        os.makedirs(d, exist_ok=True)
        with open(f"{p}.tmp", "w") as f:
            f.write(f"{t:.3f}\n")
        os.replace(f"{p}.tmp", p)
    except OSError:
        pass
    return t


# A head whose run ended in an infrastructure error (state "error": a stale merge re-submitted for a fresh one,
# a lane that never came up, a worker error) is re-submitted by the controller ~20 min later. Its PR keeps its place
# meanwhile: a hold beside the record (<pr>.hold, an expiry) keeps forget_places off it for PLACE_HOLD_S. Before,
# the record went with the head, and #3364 (2026-11-16 11:41, a stale-merge error) went to the back of a 46-deep
# queue for a fault that was not its own. A failure is the PR's, and its next head goes to the back as before.
PLACE_HOLD_S = 2 * 3600


def hold_place(pr, d=None, now=None):
    d = FIRST if d is None else d
    until = (time.time() if now is None else now) + PLACE_HOLD_S
    p = os.path.join(d, f"{pr}.hold")
    try:
        with open(f"{p}.tmp", "w") as f:
            f.write(f"{until:.0f}\n")
        os.replace(f"{p}.tmp", p)
    except OSError:
        pass


def _held(d, pr, now):
    try:
        return float(open(os.path.join(d, f"{pr}.hold")).read().split()[0]) > now
    except (OSError, ValueError, IndexError):
        return False


SCANNED = ".scanned"      # in FIRST: when the previous pr_heads scan listed the queue


def last_scan(d=None):
    try:
        return float(open(os.path.join(FIRST if d is None else d, SCANNED)).read().split()[0])
    except (OSError, ValueError, IndexError):
        return None             # first scan of this worker (or the file was lost): mtimes as they are


def mark_scan(t, d=None):
    d = FIRST if d is None else d
    p = os.path.join(d, SCANNED)
    try:
        os.makedirs(d, exist_ok=True)
        with open(f"{p}.tmp", "w") as f:
            f.write(f"{t:.3f}\n")
        os.replace(f"{p}.tmp", p)
    except OSError:
        pass


def forget_places(keep, d=None, now=None):
    """Drop the place of every PR with nothing queued any more (its next head goes to the back), unless an
    infrastructure error holds it; and holds that have run out."""
    d = FIRST if d is None else d
    now = time.time() if now is None else now
    for f in os.listdir(d) if os.path.isdir(d) else []:
        pr = f[:-5] if f.endswith(".hold") else f
        if not pr.isdigit() or int(pr) in keep or _held(d, pr, now):
            continue
        try:
            os.unlink(os.path.join(d, f))
        except OSError:
            pass


class Infra(Exception):
    """The infrastructure failed, not the PR: the result is an error, which the controller resubmits."""


NO_PULL_HEAD = re.compile(r"couldn't find remote ref refs/pull/\d+/head")


def fetch(pr, sha):
    """The PR's head as refs/pr/<pr>, from refs/pull/<pr>/head, so a head the PR has moved past reads as moved.
    When GitHub has no refs/pull/<pr>/head the head is fetched by its sha (GitHub serves any reachable commit).
    2026-11-19..22: GitHub lost refs/pull/3627/head while the PR, its branch and refs/pull/3627/merge stayed;
    every run failed "couldn't find remote ref", the controller resubmitted it, and #3627 never ran: 82 laps."""
    branches = ("+refs/heads/main:refs/heads/main", "+refs/heads/prod:refs/heads/prod")
    r = git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", f"+refs/pull/{pr}/head:refs/pr/{pr}", *branches,
            timeout=300)
    if r.returncode != 0 and NO_PULL_HEAD.search(r.stderr or "") and re.fullmatch(r"[0-9a-f]{40}", sha or ""):
        log(f"#{pr} {sha[:9]}: GitHub has no refs/pull/{pr}/head; fetching the head by its sha")
        r = git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", f"+{sha}:refs/pr/{pr}", *branches,
                timeout=300)
    if r.returncode != 0:
        raise Infra(f"fetch failed: {r.stderr.strip()[-120:]}")
    return git("rev-parse", f"refs/pr/{pr}").stdout.strip()


def merge_of(pr, sha):
    """GitHub's merge of this head into main (refs/pull/<pr>/merge), the commit CI tests, when it is current:
    its second parent must be this head (GitHub recomputes the ref after a push, not at once). None when there
    is no merge (a conflict) or it is an older head's. 2026-11-09: #3167 and #3163 went red minutes after #3164
    added events_timeline to main: their heads lacked the code main's light suite now checks."""
    r = git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", f"+refs/pull/{pr}/merge:refs/prmerge/{pr}",
            timeout=300)
    if r.returncode != 0:
        return None
    m = git("rev-parse", f"refs/prmerge/{pr}").stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", m or ""):
        return None
    # The raw object, not m^2: in this shallow clone a commit's parents are grafted away, its header is not.
    parents = re.findall(r"^parent ([0-9a-f]{40})$", git("cat-file", "commit", m).stdout, re.M)
    return m if len(parents) == 2 and parents[1] == sha else None


def merge_onto_main(pr, sha, main_sha):
    """This head merged onto CURRENT main, built here when GitHub's merge ref sits on an older main.
    Returns (commit, None), (None, "conflict"), or (None, why) when it could not be built (the caller then keeps
    GitHub's merge, as before).

    2026-11-12 17:17-19:10: GitHub never refreshed refs/pull/<n>/merge after main moved, and reading the PR did not
    make it either. Every run then failed "behind main" on the stale merge, the result became an error, the
    controller re-submitted, and the next run rolled the SAME stale merge: #3236, #3238, #3273-#3275, #3281-#3283
    looped, 26 lane minutes a lap. The Mac waiter's update-branch used to break the loop.
    The mirror is shallow (--depth=1, blob:none), so first deepen both sides to find their merge base."""
    if not (re.fullmatch(r"[0-9a-f]{40}", sha or "") and re.fullmatch(r"[0-9a-f]{40}", main_sha or "")):
        return None, "not a sha"
    # The head by its sha, not refs/pull/<pr>/head: that ref can be missing (fetch(), #3627), and one missing
    # refspec fails the whole fetch, so main would not deepen either.
    git("fetch", "-q", "--filter=blob:none", "--shallow-since=21 days ago", "origin",
        "+refs/heads/main:refs/heads/main", f"+{sha}:refs/pr/{pr}", timeout=300)
    base = git("merge-base", main_sha, sha).stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", base or ""):
        return None, "no merge base within 21 days"
    r = git("merge-tree", "--write-tree", "--no-messages", main_sha, sha, timeout=300)
    tree = (r.stdout or "").split("\n", 1)[0].strip()
    if r.returncode == 1:
        return None, "conflict"
    if r.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", tree):
        return None, f"merge-tree failed ({r.returncode})"
    env = dict(os.environ, GIT_AUTHOR_NAME="pr-dynamic", GIT_AUTHOR_EMAIL="pr-dynamic@bench.invalid",
               GIT_COMMITTER_NAME="pr-dynamic", GIT_COMMITTER_EMAIL="pr-dynamic@bench.invalid")
    c = git("commit-tree", tree, "-p", main_sha, "-p", sha, "-m",
            f"Merge {sha[:12]} into main {main_sha[:12]} (pr-dynamic: GitHub's merge ref was on an older main)", env=env)
    commit = c.stdout.strip()
    if c.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", commit):
        return None, f"commit-tree failed ({c.returncode})"
    return commit, None


def merge_main_parent(m):
    """The main side (first parent) of a merge GitHub computed, read from the raw object (shallow clone)."""
    parents = re.findall(r"^parent ([0-9a-f]{40})$", git("cat-file", "commit", m).stdout, re.M)
    return parents[0] if len(parents) == 2 else None


def failed_only_on_skips(rows, checks, verdict_line, full):
    """True when a head failed only because named checks SKIPped: the roll passed, the light proof had no fail or
    error, the heavy tier found nothing new, and every named check passed or skipped. A skip says this lane cannot
    run the check, which main moving does not change, so a stale-merge re-submit spends another full run to skip
    again: #3246 (2026-11-13) skipped web.cm_qr_link twice, 20 and 28 min, re-submitted after each."""
    if "PASS roll" not in (verdict_line or "") or not re.search(r"giga: \d+ pass, 0 fail, 0 error", verdict_line):
        return False
    if full and full.get("new"):
        return False
    st = [(rows.get(c) or {}).get("status") for c in checks]
    return bool(st) and "skip" in st and all(x in ("pass", "skip") for x in st)


STALE_MERGE_PREFIX = "⚠️ ran on a merge with main "


def stale_merge_note(state, tested, sha, base, main_now):
    """A failure on GitHub's merge of this head into an older main: what to say instead of blaming the head,
    with the result turned into an error, so the controller re-submits it (RESUBMIT_ERROR_MIN) and its read
    of the PR makes GitHub compute a fresh merge. None otherwise; a pass on an older main stays a pass.
    #3206 f87f711cb (2026-11-10): requeued at 10:29:35, a minute after #3207 fixed main's webhook check; it
    rolled 57e529191 = "Merge f87f711cb into 4c8ca9086", the main before the fix, and failed the fixed check.
    Once per head (resent_for_stale_merge): main moves during most ~20-minute runs, so a head failing the
    same way on every merge was sent back after every run."""
    if state != "failure" or tested == sha or not base or not main_now or base == main_now:
        return None
    return (f"{STALE_MERGE_PREFIX}{base[:9]}, main is now {main_now[:9]}: re-submitted for a fresh "
            f"merge · ")


def resent_for_stale_merge(sha):
    """True when this head was already sent back once for a fresh merge: its failure on the new merge stands.
    The bridge keeps the error it re-queued the head on as <sha>.json.prev-error. #3578 36e332a8b
    (2026-11-19): the same browser_tools ERROR on four fresh merges, each discarded because main had moved,
    about 20 lane-minutes a run."""
    try:
        prev = json.load(open(f"{RES}/{sha}.json.prev-error"))
    except (OSError, ValueError):
        return False
    return str(prev.get("description", "")).startswith(STALE_MERGE_PREFIX)


# A PR that changes only these runs the light suite and the lifecycle probe: heavy and destructive checks
# exercise the product, and none of these paths ships in it. Anything else runs the whole suite.
# Test files never ship in the product either (the rule is "every PR that changes RUNTIME code"): a PR that
# touches only *.test.ts(x), *_test.go or test_*.py stays light. 2026-11-09 #3191, a one-test flake fix, sat
# behind four regress heads for a 27 min whole-suite run. Test helpers (e.g. src/test/*.ts) still run it all.
LIGHT_ONLY = re.compile(r"^(evidence/|research_notes/|docs/|reports/|\.github/|infra/ci/|[^/]+\.md$"
                        r"|.*\.test\.tsx?$|.*_test\.go$|(?:.*/)?test_[^/]+\.py$)")


def changed_files(tested, head):
    """The files the PR changes: from the merge's first parent (main when GitHub merged it) to the merge; for a
    bare head, from main's tip (wider, which only errs toward the whole suite). None when it cannot tell."""
    if tested != head:
        parents = re.findall(r"^parent ([0-9a-f]{40})$", git("cat-file", "commit", tested).stdout, re.M)
        if len(parents) != 2:
            return None
        base = parents[0]
        if git("cat-file", "-e", f"{base}^{{tree}}").returncode != 0 and \
                git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", base, timeout=300).returncode != 0:
            return None
    else:
        base = "refs/heads/main"
    r = git("diff", "--name-only", base, tested)
    return r.stdout.split() if r.returncode == 0 else None


# The website (apps/web) ships, but not in what the heavy and destructive tiers exercise: they drive the lane's API,
# hosts and guests, and nothing there imports apps/web (two API unit tests read its files, and CI runs those). Its
# own checks are web.*, all cost="light", and the light suite builds and serves the PR's apps/web. So a web-only PR
# runs the light suite and the lifecycle probe; its full run only re-tested main (2026-11-16: ten web/docs PRs in a
# day, ~14 min of heavy+destructive each, ~2.3 h of lane time; pointed out by the #3490 session). Anything outside
# apps/web (a shared package, the root lockfile) still runs everything, and the release gate runs the whole suite on
# every staging commit.
WEB_ONLY = "apps/web/"


def needs_full(files):
    """True unless the PR provably changes only LIGHT_ONLY paths and the website."""
    return not files or any(not (LIGHT_ONLY.match(f) or f.startswith(WEB_ONLY)) for f in files)


# A non-feature PR whose diff is only Markdown and package version strings needs no lane run at all, and does not
# wait for one: it is settled when the worker first sees it queued, ahead of the line (one_pass). Nothing the lane
# rolls or runs reads these files: no API, host or giga code opens a .md (comments cite them), and a version line
# is a string the lane never checks. The light suite would only re-test main. Markdown under apps/web/ and docs/
# still runs it, because the light suite builds the website from them (scripts/sync-docs.mjs). The release gate
# still runs the whole suite on every staging commit. Owner, 2026-12-04: a colleague waited all day for
# #4004 (agent skills: SKILL.md/AGENTS.md, their .claude/.opencode symlinks, a .gitignore line, the PR template), queued
# 25 h and never run, plus #4048 (CHANGELOGs + version bumps) and #4058 (one .opencode SKILL.md): ~50th of ~70
# heads, each set for the whole suite. Agent instruction folders (.agents/, .claude/, .opencode/) are read by
# coding agents only; a .gitignore by git only, and the lane builds from a git archive outside any repository
# (lane-roll.sh). Markdown under apps/web/ and docs/ still runs the light suite.
NO_LANE_DOC = re.compile(r"^(?!apps/web/|docs/)(?:[^/]+/)*[^/]+\.mdx?$")
NO_LANE_OTHER = re.compile(r"^(?:\.agents/|\.claude/|\.opencode/)|(?:^|/)\.gitignore$")
# Unit tests: CI runs them (api-unit, api-int, go, sdk), the lane never does, and nothing ships them. A giga check
# (verify/giga/checks_*.py) is lane code and runs the lane (edited checks run as named checks). Test helpers that
# are not *.test.* files (src/test/*.ts) still run it. 2026-12-05: the fix for a unit-test flake that failed
# api-unit on 20 of 47 PR runs (cdp-proxy.test.ts) was test-only, and would have waited ~40 heads for a slot.
NO_LANE_TEST = re.compile(r"^(?!verify/giga/checks_)(?:.*\.test\.[cm]?[jt]sx?|.*_test\.go|(?:.*/)?test_[^/]+\.py)$")
VERSION_FILE = re.compile(r"^packages/[^/]+/(?:package\.json|pyproject\.toml|uv\.lock)$")
# The only line a version bump changes. A uv.lock dependency bump also changes its sdist/wheel URL and hash lines,
# so it never passes; the package's own (editable) entry has only this line.
VERSION_LINE = re.compile(r'^[+-][ \t]*(?:"version"[ \t]*:[ \t]*"[^"\n]*",?|version[ \t]*=[ \t]*"[^"\n]*")[ \t]*$')


def version_only(diff, files):
    """True when `diff` (git diff over exactly `files`) changes only version lines, and changes each file."""
    seen, cur = set(), None
    for line in (diff or "").splitlines():
        m = re.match(r"^diff --git a/(\S+) b/(\S+)$", line)
        if m:
            cur = m.group(2)
            continue
        if line.startswith(("+++", "---")) or not line.startswith(("+", "-")):
            continue
        if cur not in files or not VERSION_LINE.match(line):
            return False
        seen.add(cur)
    return seen == set(files)


def no_lane_reason(files, diff=""):
    """Why the PR needs no lane run (a short phrase), or None when the lane must run it. `diff` is the PR's diff
    of its VERSION_FILE paths."""
    if not files:
        return None
    docs = [f for f in files if NO_LANE_DOC.match(f)]
    other = [f for f in files if NO_LANE_OTHER.search(f) and f not in docs]
    tests = [f for f in files if NO_LANE_TEST.match(f) and f not in docs and f not in other]
    versions = [f for f in files if VERSION_FILE.match(f)]
    if len(docs) + len(other) + len(tests) + len(versions) != len(files) or \
            (versions and not version_only(diff, versions)):
        return None
    parts = [f"{len(docs)} .md"] if docs else []
    parts += [f"{len(other)} agent-config/.gitignore"] if other else []
    parts += [f"{len(tests)} unit test"] if tests else []
    parts += [f"version lines in {len(versions)}"] if versions else []
    return ", ".join(parts) + " file(s)"


TRIAGE_RETRY_S = 600
_triage = {}                # sha -> when no_lane_of could not tell (GitHub's merge not current yet): retried later


def no_lane_of(pr, sha):
    """no_lane_reason for a queued head, from GitHub's merge into main (the PR's own changes). None when the lane
    must run it or this cannot tell (a moved head, no current merge, a conflict): the lane decides, as before."""
    if fetch(pr, sha) != sha:
        return None
    tested = merge_of(pr, sha)
    if not tested:
        raise Infra("GitHub's merge of this head is not current")
    files = changed_files(tested, sha)
    if files is None:
        raise Infra("could not list the merge's files")
    versions = [f for f in files if VERSION_FILE.match(f)]
    diff = ""
    if versions:
        r = git("diff", "-U0", merge_main_parent(tested), tested, "--", *versions, timeout=120)
        if r.returncode != 0:
            raise Infra("could not diff the version files")
        diff = r.stdout
    return no_lane_reason(files, diff)


def settled_without_lane(pr, sha, path, now=None):
    """Settle a queued non-feature head that needs no lane run (no_lane_reason) as a success now, without rolling.
    True when it did. Each head is looked at once; one that could not be told is looked at again after
    TRIAGE_RETRY_S. A feature always runs: it must run the dynamic tests its evidence names."""
    now = time.time() if now is None else now
    if mode_of(path) != "regress" or result_state(sha) is not None:
        return False
    at = _triage.get(sha)
    if at is not None and (at == 0 or now - at < TRIAGE_RETRY_S):
        return False
    try:
        reason = no_lane_of(pr, sha)
    except Exception as e:      # never block the queue on a look-ahead: the lane decides
        _triage[sha] = now
        log(f"#{pr} {sha[:9]}: could not tell whether it needs the lane ({e}); it waits its turn")
        return False
    if not reason:
        _triage[sha] = 0        # needs the lane: final for this head
        return False
    write_result(pr, sha, "success", f"✅ no lane run: only {reason}, none read by the lane"
                                     f" (release gate: whole suite)", no_lane=reason)
    log(f"#{pr} {sha[:9]}: settled without a lane run: only {reason}")
    _unlink(path)
    return True


def midrun_superseded(text):
    """The newer head a run's steps stopped for (SUPERSEDED-MIDRUN by <sha>), else None."""
    m = re.search(r"SUPERSEDED-MIDRUN by ([0-9a-f]{40})", text or "")
    return m.group(1) if m else None


def pr_diff(tested, head, files):
    """The PR's own changes as a unified diff (the merge's first parent to the merge; for a bare head, main's
    tip to the head), runtime files only: tests name every category and say nothing about what ships, and
    neither do LIGHT_ONLY paths (#3282, 2026-11-12: a PR report change was 'tested' as volume/startkind/exec
    because evidence/pr_report.py prints those words). Nor does the website: its checks are web.*, which run when
    the PR names or edits them, and its words are not API code (2026-11-13 #3246 and #3329: CSS
    'grid-template-columns' scored template, the mailed-card copy in apps/web/lib/cm-links.ts scored compat and
    network for 'Daytona', 'E2B' and 'preview', and each web-only PR repeated 36 API checks, 9.5 min on #3329)."""
    base = None
    if tested != head:
        parents = re.findall(r"^parent ([0-9a-f]{40})$", git("cat-file", "commit", tested).stdout, re.M)
        base = parents[0] if len(parents) == 2 else None
    base = base or "refs/heads/main"
    shipped = [f for f in (files or []) if not LIGHT_ONLY.match(f) and not f.startswith("apps/web/")
               and not re.search(r"(\.test\.[jt]sx?|_test\.go|(^|/)test_[^/]*\.py|\.int\.test\.ts)$", f)]
    if not shipped:
        return ""
    r = git("diff", "-U0", base, tested, "--", *shipped[:200], timeout=120)
    return r.stdout if r.returncode == 0 else ""


def pr_changed_checks(tested, head, files):
    """The giga correctness checks this PR edits (prd.changed_checks), read from the tested commit: they run from
    its own giga as named checks and must pass. [] when it edits none or the diff cannot be read."""
    giga = [f for f in (files or []) if f.startswith("verify/giga/") and f.endswith(".py")
            and not re.search(r"(^|/)test_[^/]*\.py$", f)]
    if not giga:
        return []
    base = None
    if tested != head:
        parents = re.findall(r"^parent ([0-9a-f]{40})$", git("cat-file", "commit", tested).stdout, re.M)
        base = parents[0] if len(parents) == 2 else None
    r = git("diff", "-U0", base or "refs/heads/main", tested, "--", *giga[:50], timeout=120)
    if r.returncode != 0:
        return []
    sources = {}
    for f in giga[:50]:
        t = git("show", f"{tested}:{f}")
        if t.returncode == 0:
            sources[f] = t.stdout
    return prd.changed_checks(r.stdout, sources)


def with_your_change(desc, rel):
    """The status line with '· your change: <first category>[+k] p/n' before '· lane', shortest form that fits
    GitHub's 139 characters (#3300, 2026-11-12: 'files+volume+exec 36/36' made it 140 and the part was dropped)."""
    cats = rel.get("categories") or []
    count = f"{rel.get('pass', 0)}/{rel.get('runs', 0)}"
    for tag in (f" · your change: {cats[0]}{'+' + str(len(cats) - 1) if len(cats) > 1 else ''} {count}" if cats else None,
                f" · your change {count}"):
        if tag and len(desc) + len(tag) <= 139:
            return desc.replace(" · lane ", tag + " · lane ", 1) if " · lane " in desc else desc + tag
    return desc


def relevant_summary(outdir, relevant):
    """{categories, matched, checks: {check: [pass, runs]}, pass, runs} from relevant.jsonl. No category matched
    -> {"categories": []}, so the comment can say so (an older runner records nothing at all)."""
    if not relevant:
        return {"categories": [], "matched": {}, "checks": {}, "pass": 0, "runs": 0}
    runs = {}
    try:
        for line in open(f"{outdir}/relevant.jsonl"):
            try:
                r = json.loads(line)
            except ValueError:
                continue
            c, st = r.get("check"), r.get("status")
            if not c or st not in ("pass", "fail", "error"):
                continue
            p, n = runs.get(c, (0, 0))
            runs[c] = (p + (st == "pass"), n + 1)
    except OSError:
        pass
    return {"categories": [c for c, _ in relevant], "matched": {c: w for c, w in relevant},
            "checks": {c: list(v) for c, v in sorted(runs.items())},
            "pass": sum(p for p, _ in runs.values()), "runs": sum(n for _, n in runs.values())}


def full_summary(outdir, ref_dir, known_path=None):
    """The heavy and destructive tiers of a PR run, judged as the release gate judges them: a check fails the PR
    only when it is not a known failure and did not fail on the reference run. None when the tiers left no rows."""
    def statuses(path):
        out = {}
        try:
            for line in open(path):
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict) and r.get("check") and not r.get("header"):
                    out[r["check"]] = r.get("status")
        except OSError:
            pass
        return out
    got = statuses(f"{outdir}/giga-full.jsonl")
    if not got:
        return None
    ref = statuses(f"{ref_dir}/giga-full.jsonl") if ref_dir else {}
    known = set()
    try:
        for line in open(known_path or os.path.join(HERE, "known-failures.txt")):
            line = line.strip()
            if line and not line.startswith("#"):
                known.add(line.split()[0])
    except OSError:
        pass
    fails = sorted(c for c, st in got.items() if st in ("fail", "error"))
    new = [c for c in fails if c not in known and ref.get(c) not in ("fail", "error")]
    return {"pass": sum(1 for st in got.values() if st == "pass"), "fail": len(fails),
            "skip": sum(1 for st in got.values() if st == "skip"), "total": len(got), "new": new,
            "known": [c for c in fails if c not in new]}


def named_checks(pr, sha):
    """The giga ids evidence/<pr>-*.json names at the head (read as data), and the first such file."""
    files = [f for f in git("ls-tree", "--name-only", f"{sha}:evidence").stdout.split()
             if re.fullmatch(rf"{pr}-[\w.-]+\.json", f)]
    ids = []
    for f in files:
        try:
            doc = json.loads(git("show", f"{sha}:evidence/{f}").stdout)
        except ValueError:
            continue
        for t in doc.get("tests") or []:
            m = prd.GIGA_ID.search(str(t.get("id", ""))) if isinstance(t, dict) and t.get("kind") == "giga" else None
            if m and m.group(1) not in ids:
                ids.append(m.group(1))
    return ids, (f"evidence/{files[0]}" if files else None)


def prefetch_blobs(sha, paths):
    """The mirror is blob:none: git archive would fetch each missing blob in its own round trip (hundreds for
    apps/web). Fetch them in one batch first; on any failure archive still fetches them lazily."""
    r = git("rev-list", "--objects", "--missing=print", sha, "--", *paths)
    missing = [ln[1:].strip() for ln in r.stdout.splitlines() if ln.startswith("?")] if r.returncode == 0 else []
    for i in range(0, len(missing), 1000):
        try:
            git("-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head",
                "--recurse-submodules=no", "--filter=blob:none", "origin", *missing[i:i + 1000], timeout=300)
        except subprocess.TimeoutExpired:
            return


def stage(sha, base):
    """A commit's verify/giga (+ verify/compat, packages/sdk-py) under base/<rev>, giga-pr's, with its
    lane-only targets.json. Returns the giga dir."""
    rev = sha[:12]
    root = f"{base}/{rev}"
    paths = ["verify/giga", "verify/compat"]
    if git("cat-file", "-e", f"{sha}:packages/sdk-py").returncode == 0:
        paths.append("packages/sdk-py")
    # A web check (web.cm_qr_link, #3246) builds and serves the commit's own web app on the lane, which has no
    # public web: it needs apps/web and what `bun run build` reads from the repo root (prd.WEB_INPUTS, ~7 MB).
    # 2026-11-13: only pr-dynamic.py's stage_giga staged them, so every lane run of #3246 skipped the check.
    paths += [w for w in prd.WEB_INPUTS + prd.CHECK_SOURCES if git("cat-file", "-e", f"{sha}:{w}").returncode == 0]
    prefetch_blobs(sha, paths)
    st = f"{root}.stage"
    shutil.rmtree(st, ignore_errors=True)
    os.makedirs(st)
    a = subprocess.Popen(["git", "-C", G, "archive", "--format=tar", sha, *paths], stdout=subprocess.PIPE)
    t = subprocess.run(["tar", "-x", "--no-same-owner", "-C", st], stdin=a.stdout)
    if a.wait() != 0 or t.returncode != 0:
        raise Infra(f"staging giga at {rev} failed")
    os.makedirs(f"{root}/verify", exist_ok=True)
    shutil.move(f"{st}/verify/giga", f"{root}/verify/giga")
    if os.path.isdir(f"{st}/verify/compat"):
        shutil.move(f"{st}/verify/compat", f"{root}/verify/giga/compat")
    if os.path.isdir(f"{st}/packages"):
        shutil.move(f"{st}/packages", f"{root}/packages")
    for d in sorted({w.split("/")[0] for w in prd.WEB_INPUTS + prd.CHECK_SOURCES}):
        if os.path.exists(f"{st}/{d}"):
            shutil.move(f"{st}/{d}", f"{root}/{d}")
    shutil.rmtree(st, ignore_errors=True)
    shutil.copy(f"/etc/{USER}/targets.json", f"{root}/verify/giga/targets.json")
    sh(["chown", "-R", f"{USER}:{USER}", root])
    sh(["chmod", "-R", "go-rwx", root])
    return f"{root}/verify/giga"


def prepare(sha):
    """lane-roll.sh <sha> --prepare on this machine; returns (bundle dir, its stdout)."""
    os.makedirs(BUILD, exist_ok=True)
    # A systemd unit has no HOME, and lane-roll.sh (set -u) reads it for its default key paths.
    env = dict(os.environ, HOME=os.environ.get("HOME") or "/root", LANE_REPO=G, BUILD_NATIVE_AS=USER,
               PROD_SNAPSHOT=SNAP, PROD_REMOTE="origin", TMPDIR=BUILD, GIT_TERMINAL_PROMPT="0")
    r = sh([os.path.join(AUTO, "lane-roll.sh"), sha, "--prepare"], env=env, timeout=2400)
    out = re.sub(r"\x1b\[[0-9;]*m", "", r.stdout + r.stderr)   # lane-roll's log() colours its lines
    m = re.search(r"prepared \(lane untouched\): (\S+)", out)
    if r.returncode != 0 or not m:
        raise Infra(f"bundle not prepared: {out.strip().splitlines()[-1][:110] if out.strip() else 'no output'}")
    return m.group(1), out


SUPERSEDED_RC = 75
# Run when lane-run hands over the lane, as root, before anything of the head: a head whose PR has a newer
# head queued since gives the lane back at once. 11-09: #3124's 60e06d9c7 waited ~40 min behind a gate,
# then would have rolled for 15 more, two pushes after it stopped being the PR's head.
_SUPERSEDED_SH = (
    'own=$1; pr=$2; shift 2; for f in "${own%/*}/$pr"-*; do '
    '[ -e "$f" ] && [ "$f" != "$own" ] && [ "$f" -nt "$own" ] && { echo "SUPERSEDED by ${f##*-}"; exit ' + str(SUPERSEDED_RC) + '; }; '
    'done; exec "$@"')


def superseded(pr, sha, q=None):
    """The newest head queued for `pr` after this one, or None."""
    q = Q if q is None else q
    own = f"{q}/{pr}-{sha}"
    try:
        mine = os.stat(own).st_mtime
    except OSError:
        return None
    newer = [(m, s2) for m, p2, s2, _ in queued_in(q) if p2 == pr and s2 != sha and m > mine]
    return max(newer)[1] if newer else None


# What a roll tree carries only for the roll itself (~135 MB a commit); its logs and status stay. 2026-11-09:
# 30 trees in a busy afternoon put /var/lib/giga-pr-roll at 4.1 GB and the 36 GB root at 92%.
ROLL_ARTIFACTS = ("dist", "vmlinux", "tree.tar.zst", "cloud-hypervisor")


def drop_roll_artifacts(tree):
    for name in ROLL_ARTIFACTS:
        p = os.path.join(tree, name)
        if os.path.islink(p):
            continue
        if os.path.isdir(p):
            shutil.rmtree(p, ignore_errors=True)
        elif os.path.exists(p):
            try:
                os.unlink(p)
            except OSError:
                pass


SDK_SRC = "/opt/giga-sdk"


def sdk_dir():
    return f"/var/lib/{USER}/sdk"


def sync_sdk():
    """giga-pr's own copy of the compat SDKs, reset from root's before each run. The compat checks write their
    scripts into GIGA_SDK_DIR, and /opt/giga-sdk is root's: the release gate loads it, and giga-pr runs PR code,
    so it must never write there. 2026-11-09: #3171's first full run failed compat.daytona_ts_sdk and
    compat.own_clients_core_flow on 'Permission denied: /opt/giga-sdk/…mjs'."""
    r = sh(["rsync", "-a", "--delete", f"{SDK_SRC}/", f"{sdk_dir()}/"], timeout=900)
    if r.returncode != 0:
        raise Infra(f"compat SDK copy failed: {(r.stderr or '').strip()[-100:]}")
    sh(["chown", "-R", f"{USER}:{USER}", sdk_dir()])


PROOF_EXCLUDE_ID = re.compile(r"[a-z0-9_]+(?:\.[a-z0-9_]+)+")


def proof_exclude_env(edited):
    """The PT_PROOF_EXCLUDE= entry for the roll's env: the checks this PR edits, which run from its own giga as
    named checks and so leave main's light proof (lane-roll.sh). [] when it edits none. Only well-formed check
    ids pass: the value reaches a shell on the bench. 2026-11-21: #3670 fixed main's web.cm_qr_link and
    web.contact_booking, and main's broken copies failed its own light proof."""
    ids = [c for c in (edited or ()) if PROOF_EXCLUDE_ID.fullmatch(c)]
    return [f"PT_PROOF_EXCLUDE={','.join(ids)}"] if ids else []


def roll(sha, bundle, proof, steps, label, pr=None, head=None, exclude=()):
    """remote.sh as giga-pr in its own dir under lane-run; returns (exit code, roll log + status). sha is what
    rolls (a PR's merge into main, or its head); head names the PR's queue entry for the superseded guard.
    exclude: the PR's edited checks, left out of main's light proof (proof_exclude_env)."""
    rev = sha[:12]
    R = f"{ROLL}/{rev}"
    sh(["install", "-d", "-m", "750", "-o", "root", "-g", USER, ROLL])
    shutil.rmtree(R, ignore_errors=True)
    os.makedirs(f"{R}/dist")
    for f in BUNDLE:
        shutil.copy(f"{bundle}/{f}", f"{R}/{f}")
    for f in os.listdir(f"{bundle}/dist"):
        shutil.copy(f"{bundle}/dist/{f}", f"{R}/dist/{f}")
    sh(["chown", "-R", f"{USER}:{USER}", R])
    guard = ["/bin/bash", "-c", _SUPERSEDED_SH, "superseded", f"{Q}/{pr}-{head or sha}", str(pr)] if pr else []
    cmd = ["/usr/local/bin/lane-run", label, "--wait", "3600", "--", *guard,
           "/usr/sbin/runuser", "-u", USER, "--", "/usr/bin/env", "HOME=/var/lib/giga-pr",
           f"PT_LANE_KEYS=/etc/{USER}", f"PT_GIGA_OUT={R}", "PT_PROOF_PARALLEL=4", f"GIGA_SDK_DIR={sdk_dir()}",
           *proof_exclude_env(exclude), "/bin/bash", f"{R}/remote.sh", sha, "1", proof, steps]
    with open(f"{R}/roll.log", "w") as out:
        rc = subprocess.run(cmd, stdout=out, stderr=subprocess.STDOUT, timeout=3 * 3600).returncode
    drop_roll_artifacts(R)
    text = open(f"{R}/roll.log", errors="replace").read()
    try:
        text += "\n" + open(f"{R}/status").read()
    except OSError:
        pass
    return rc, text


FAILED_CHECK = re.compile(r"^\s+FAIL\s+([a-z0-9_]+(?:\.[a-z0-9_]+)+)\s", re.M)


def behind_main_note(sha, text, git_=None):
    """When the light proof failed only on checks the head does not have (main's harness runs on every head,
    and a head behind main lacks the features main's newer checks test): what to say instead of 'light suite
    failed'. None otherwise. #3141 049b189d3 (11-09): automation_policy, retention_reads_only_what_changed
    and stored_budget_alert_levels were added on main after its base; all three failed on it."""
    failed = sorted(set(FAILED_CHECK.findall(text)))
    if not failed or len(absent_on(sha, failed, git_)) != len(failed):
        return None
    names = ", ".join(c.rsplit(".", 1)[-1] for c in failed)[:80]
    return (f"❌ behind main: {len(failed)} light check(s) added on main since fail on this head ({names}); "
            f"update the branch · lane {sha[:9]}")


def defines(ref, check, git_=None):
    """`ref`'s verify/giga names `check` by its full id as a quoted string, the way @check declares it."""
    git_ = git_ or git
    return git_("grep", "-q", "-F", "-e", f'"{check}"', "-e", f"'{check}'", ref, "--", "verify/giga").returncode == 0


def absent_on(sha, checks, git_=None):
    """The checks main's verify/giga defines and `sha`'s does not: [] when sha has main (its failures are its
    own). By full id: grepping the id's last word matched anything. 2026-11-22: main's new runners.switch failed
    on #3695 0d4019d50 (based before it, no runners.enabled key), but "switch" occurs elsewhere in that head's
    giga, so the status said "light suite failed (switch)" instead of "behind main: update the branch".
    A check main does not name literally (an id built at run time) is never called absent."""
    git_ = git_ or git
    if git_("merge-base", "--is-ancestor", "refs/heads/main", sha).returncode == 0:
        return []
    return [c for c in checks if defines("refs/heads/main", c, git_) and not defines(sha, c, git_)]


def behind_main_full_note(tested, new, git_=None):
    """behind_main_note for the heavy and destructive tiers: every new failure is a check the rolled build does
    not define, so the build lacks the feature it tests. The full suite is main's at run time, the build the
    merge GitHub computed at the PR's last read. #3198 8157202a0 (2026-11-10): its merge 4293ea0b0 sat on
    99247143b, before #3193; main f46e75ff8's catalog_cache_same_bytes_two_volumes ran on a host agent without
    the cache and read as '1 failing that pass on the reference'. None otherwise."""
    if not new or len(absent_on(tested, new, git_)) != len(new):
        return None
    names = ", ".join(c.rsplit(".", 1)[-1] for c in new[:4])
    return (f"❌ behind main: {len(new)} heavy/destructive check(s) added on main since are not in this build "
            f"({names}); update the branch")


MIGRATE_SKIPPED = re.compile(r"\[migrate\] (\S+) WAS SILENTLY SKIPPED")
MIGRATE_FAILED = re.compile(r"\[migrate\] FAILED: ([^\n]+)")


def migrate_note(verdict_line, tested, text):
    """A lane roll the CP's migrate step refused, named in the status (the author sees only that line).
    #3585 efe1382ee (2026-11-21 01:16): its 0196_sharedfs_volumes had a journal "when" below main's ledger
    watermark, migrate refused the swap, and the status said only "lane roll failed (exit 1)"; the cause sat
    in /var/lib/giga-pr-roll/<rev>/roll.log, which no author can read."""
    if "PASS roll" in verdict_line:
        return None
    m = MIGRATE_SKIPPED.search(text)
    if m:
        return (f'❌ migration {m.group(1)[:40]} skipped: its journal "when" is below main\'s newest, '
                f"raise it · lane {tested[:9]}")
    m = MIGRATE_FAILED.search(text)
    if m:
        return f"❌ lane roll: migrate refused ({m.group(1).strip()[:70]}) · lane {tested[:9]}"
    return None


def failure_note(state, verdict_line, tested, text, git_=None):
    """What a failure says instead of its generic line: a migration the lane's migrate step refused, or the
    behind-main note for a failed light proof, on what the lane actually rolled: the head, or the
    merge into main GitHub computed for it. A merge GitHub has not recomputed sits on the main of the PR's
    last read: #3162's d53cb8fa7 (2026-11-09) was on 9361b6129, without #3164, and failed main's newer
    events_timeline check; checked only when the head itself rolled, it read as 'light suite failed' and
    nothing updated the branch."""
    if state != "failure":
        return None
    note = migrate_note(verdict_line, tested, text)
    if note:
        return note
    if "FAIL proof" not in verdict_line:
        return None
    return behind_main_note(tested, text, git_)


PREPROD = "/var/lib/giga/preprod"


def baseline_rows(checks, root=PREPROD):
    """The 'before' of each named check, cached: its row in the release gate's reference run (the last full run
    on the lane, every correctness tier, a commit that is on prod or going there). No lane time is spent on it.
    A check the reference did not run (new in this PR) has no before. Returns ({check: row}, ref run id)."""
    try:
        ref = open(f"{root}/REFERENCE").read().strip()
    except OSError:
        return {}, None
    rows = {}
    for f in ("giga.jsonl", "giga-full.jsonl"):
        try:
            lines = open(f"{root}/{ref}/{f}").read().splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and r.get("check") in checks:
                rows[r["check"]] = {"status": r.get("status"), "timings": r.get("timings") or {},
                                    "metrics": r.get("metrics") or {},
                                    "wall_ms": r.get("wall_ms") if isinstance(r.get("wall_ms"), (int, float)) else None}
    return rows, ref


def ref_full_jsonl(root=PREPROD):
    """The reference run's heavy and destructive results, whose wall times order a full run longest first."""
    try:
        ref = open(f"{root}/REFERENCE").read().strip()
    except OSError:
        return None
    p = f"{root}/{ref}/giga-full.jsonl"
    return p if ref and os.path.isfile(p) and os.path.getsize(p) > 0 else None


PERF_CYCLES = 10


def perf_of(path):
    """A lane-perf.py result as the PR report's lifecycle rows: the client's p50 / p90 / n of create, first
    exec, stop, resume (start) and exec after resume, plus the CP's own create / start totals and the
    host's exec time per op. None when the probe did not run or recorded nothing."""
    try:
        d = json.load(open(path))
    except (OSError, ValueError):
        return None
    if not isinstance(d, dict):
        return None
    out = {}
    for k, v in (d.get("client") or {}).items():
        if isinstance(v, dict) and isinstance(v.get("p50"), (int, float)):
            out[k] = {"p50": v["p50"], "p90": v.get("p90"), "n": v.get("n")}
    for tag, key in (("create-timing", "cp_create"), ("start-timing", "cp_start")):
        t = (d.get("cp") or {}).get(tag) or {}
        if isinstance(t.get("total"), (int, float)):
            out[key] = {"p50": t["total"], "n": t.get("_n")}
    for op, v in (d.get("host_commands") or {}).items():
        if isinstance(v, dict) and isinstance(v.get("exec_p50"), (int, float)):
            out["host_" + op.split(".")[-1]] = {"p50": v["exec_p50"], "n": v.get("n")}
    if not out:
        return None
    if d.get("errors"):
        out["_errors"] = len(d["errors"])
    return out


def rows_of(outdir, checks):
    rows = {}
    try:
        lines = open(f"{outdir}/named.jsonl").read().splitlines()
    except OSError:
        return rows
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get("check") in checks:
            # wall_ms: the PR report's panel draws a check's wall time when it records no timing or metric.
            rows[r["check"]] = {"status": r.get("status"), "detail": str(r.get("detail") or "")[:240],
                                "timings": r.get("timings") or {}, "metrics": r.get("metrics") or {},
                                "wall_ms": r.get("wall_ms") if isinstance(r.get("wall_ms"), (int, float)) else None}
    return rows


def prune_old(root, keep=KEEP_RUNS, age=OLD_RUN_S, now=None):
    """Remove root's subdirectories older than `age`, never the `keep` newest. Returns what went."""
    now = time.time() if now is None else now
    try:
        ds = [e for e in os.scandir(root) if e.is_dir(follow_symlinks=False)]
    except FileNotFoundError:
        return []
    ds.sort(key=lambda e: e.stat(follow_symlinks=False).st_mtime, reverse=True)
    gone = []
    for e in ds[keep:]:
        if now - e.stat(follow_symlinks=False).st_mtime > age:
            shutil.rmtree(e.path, ignore_errors=True)
            gone.append(e.name)
    return gone


def prune_files(root, age, now=None):
    """Delete regular files under root older than `age` (a cache: whatever is still used is rewritten)."""
    now = time.time() if now is None else now
    n = 0
    for d, _, fs in os.walk(root):
        for f in fs:
            p = os.path.join(d, f)
            try:
                st = os.lstat(p)
                if os.path.isfile(p) and not os.path.islink(p) and now - st.st_mtime > age:
                    os.unlink(p)
                    n += 1
            except OSError:
                pass
    return n


def tidy(outdir, bundle):
    """Disk is the bench's scarce thing (36 GB, the twin on it): every tree and bundle goes after a run."""
    for d in (f"{outdir}/main", f"{outdir}/head"):
        shutil.rmtree(d, ignore_errors=True)
    if bundle:
        shutil.rmtree(os.path.dirname(bundle), ignore_errors=True)
    sh(["pkill", "-KILL", "-u", USER])
    du = sh(["du", "-sb", "/var/lib/giga-pr/.cache/go-build"]).stdout.split()
    if du and int(du[0]) > GO_CACHE_MAX:
        sh(["runuser", "-u", USER, "--", "env", "HOME=/var/lib/giga-pr", "PATH=/usr/bin:/bin", "go", "clean", "-cache"])
    git("gc", "--prune=now", "--quiet", timeout=600)
    prune_old(ROLL)
    prune_old(RUNS)
    prune_files(BUN_CACHE, BUN_CACHE_S)


def mode_of(path):
    """'regress' when the controller queued a PR that is not a feature (the light suite + lifecycle, no named
    check required), else '' (a feature: it must name its dynamic test)."""
    try:
        return "regress" if "regress" in open(path).read(64).split() else ""
    except OSError:
        return ""


# Break glass (owner 2026-11-14, for Allen's PRs that sat 12 h): a PR labelled `bench-priority` is queued with the
# word `prio` (the controller passes it, the bridge writes it). Such heads run before every other PR head, oldest
# first. Release gates still take their turn (one_pass), so a release never waits behind them. Runs are serial, so
# the bound on starving others is the label itself: write access, and visible on the PR.


def prio_of(path):
    """True when the head was queued as `bench-priority` (the word `prio` in its queue file)."""
    try:
        return "prio" in open(path).read(64).split()
    except OSError:
        return False


def wants_rerun(path):
    """A hand re-run of a head that already has a result: the queue file carries the word `rerun`
    (`printf 'regress rerun'`, or `rerun` for a feature). Only root writes it; the bridge still refuses any word
    but regress."""
    try:
        return "rerun" in open(path).read(64).split()
    except OSError:
        return False


def run_one(pr, sha, mode=""):
    newer = superseded(pr, sha)
    if newer:
        write_result(pr, sha, "error", f"superseded by {newer[:9]} (queued after it): not run")
        log(f"#{pr} {sha[:9]}: superseded by {newer[:9]}; not run")
        return
    write_result(pr, sha, "running", f"rolling the lane to {sha[:9]} (bench worker)")
    head = fetch(pr, sha)
    if head != sha:
        write_result(pr, sha, "error", f"#{pr} moved to {head[:9]}: this head is no longer the PR's")
        return
    tested = merge_of(pr, sha) or sha
    fresh = None
    if tested != sha:
        main_now = git("rev-parse", "refs/heads/main").stdout.strip()
        base = merge_main_parent(tested)
        if base and re.fullmatch(r"[0-9a-f]{40}", main_now or "") and base != main_now:
            fresh, why = merge_onto_main(pr, sha, main_now)
            if why == "conflict":
                write_result(pr, sha, "failure", f"❌ conflicts with main {main_now[:9]}: update the branch (merge or rebase main), then it runs")
                log(f"#{pr} {sha[:9]}: conflicts with main {main_now[:9]}; not run")
                return
            if fresh:
                log(f"#{pr} {sha[:9]}: GitHub's merge {tested[:9]} is on main {base[:9]}, main is {main_now[:9]}: rolling {fresh[:9]}, this head merged onto current main")
                tested = fresh
            else:
                log(f"#{pr} {sha[:9]}: could not merge onto current main ({why}); rolling GitHub's merge {tested[:9]}")
        if not fresh:
            log(f"#{pr} {sha[:9]}: rolling its merge into main, {tested[:9]} (the commit CI tests)")
    files = changed_files(tested, sha)
    run_full = needs_full(files)
    log(f"#{pr} {sha[:9]}: {'the whole suite' if run_full else 'light suite only (no runtime code changed)'}"
        f"{'' if files is None else f' ({len(files)} file(s) changed)'}")
    checks, ev = named_checks(pr, sha)
    if not checks and mode != "regress":
        write_result(pr, sha, "failure", f"no dynamic test: {ev or f'evidence/{pr}-*.json'} names no verify/giga check")
        return
    changed = pr_changed_checks(tested, sha, files)   # named or not, each runs from this PR's giga
    edited = [c for c in changed if c not in checks]
    if edited:
        log(f"#{pr} {sha[:9]}: edits giga check(s) {', '.join(edited)}: they run from this PR's giga and must pass")
        checks = checks + edited
    main_sha = git("rev-parse", "refs/heads/main").stdout.strip()
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    outdir = f"{RUNS}/pr-{pr}-{sha[:12]}-{stamp}"
    sh(["pkill", "-KILL", "-u", USER])
    sh(["install", "-d", "-m", "700", "-o", USER, "-g", USER, outdir])
    bundle = None
    try:
        proof = stage(main_sha, f"{outdir}/main")
        gdir = stage(tested, f"{outdir}/head")
        steps = f"{outdir}/steps.sh"
        src = ref_full_jsonl() if run_full else None
        if src:
            shutil.copy(src, f"{outdir}/ref-full.jsonl")
            sh(["chown", f"{USER}:{USER}", f"{outdir}/ref-full.jsonl"])
        relevant = prd.relevant_categories(pr_diff(tested, sha, files))
        if relevant:
            log(f"#{pr} {sha[:9]}: tested your change: " + ", ".join(f"{c} ({'/'.join(w)})" for c, w in relevant))
        with open(steps, "w") as f:
            f.write(prd.steps_script(gdir, checks, outdir, perf={"script": os.path.join(HERE, "lane-perf.py"),
                                                                 "giga": proof, "cycles": PERF_CYCLES},
                                     full=proof if run_full else None, guard=(Q, pr, sha),
                                     relevant=relevant or None,
                                     relevant_skip=(prd.long_checks(src) if src and relevant else None)))
        sh(["chown", f"{USER}:{USER}", steps])
        os.chmod(steps, 0o700)
        log(f"#{pr} {sha[:9]}: preparing the bundle, then {checks}")
        bundle, prep = prepare(tested)
        sync_sdk()
        log(f"#{pr} {sha[:9]}: rolling the lane")
        rc, text = roll(tested, bundle, proof, steps, f"cont-prdyn-{pr}-{sha[:12]}", pr=pr, head=sha, exclude=changed)
        if rc == SUPERSEDED_RC and "SUPERSEDED by" in text:
            newer = text.split("SUPERSEDED by", 1)[1].split()[0]
            write_result(pr, sha, "error", f"superseded by {newer[:9]} before the lane was free: not run")
            log(f"#{pr} {sha[:9]}: superseded by {newer[:9]} at the lane; not run")
            return
        newer = midrun_superseded(text)
        if newer:
            write_result(pr, sha, "error", f"superseded by {newer[:9]} mid-run: heavy and destructive not run")
            log(f"#{pr} {sha[:9]}: superseded by {newer[:9]} before the heavy tiers; left the lane")
            return
        rows = rows_of(outdir, checks)
        # Before/after, informational: a number that got worse never fails a head (only a check's status does).
        before, ref = baseline_rows(checks)
        for c, b in before.items():
            if c in rows:
                rows[c]["before"] = b
        ok, desc, verdict_line, proof_s = prd.summarize(prep + "\n" + text, rows, checks, tested, rc,
                                                        may_skip=edited)
        state, desc = prd.verdict_of(ok, desc, prep + "\n" + text, verdict_line, rc, sha)
        full = full_summary(outdir, f"{PREPROD}/{ref}" if ref else None) if run_full else None
        if run_full and state == "success":
            if not full:
                state, desc = "error", f"⚠️ heavy and destructive tiers left no results: the runner tries again · lane {tested[:9]}"
            elif full["new"]:
                names = ", ".join(c.rsplit(".", 1)[-1] for c in full["new"][:4])
                state = "failure"
                head = (behind_main_full_note(tested, full["new"])
                        or f"❌ heavy/destructive: {len(full['new'])} failing that pass on the reference ({names})")
                desc = head + " · " + desc.lstrip("✅ ")
            else:
                desc = desc.replace(" · lane ", f" · heavy+destructive {full['pass']}/{full['total'] - full['skip']} · lane ", 1)
        desc = failure_note(state, verdict_line, tested, text) or desc
        if (state == "failure" and tested != sha and not failed_only_on_skips(rows, checks, verdict_line, full)
                and not resent_for_stale_merge(sha)):
            # The merge GitHub computed may sit on an older main than main is now: a failure there can be one
            # main has since fixed. Main as it is at the end of the run, not as the run began.
            git("fetch", "-q", "--depth=1", "--filter=blob:none", "origin", "+refs/heads/main:refs/heads/main",
                timeout=120)
            note = stale_merge_note(state, tested, sha, merge_main_parent(tested),
                                    git("rev-parse", "refs/heads/main").stdout.strip())
            if note:
                state, desc = "error", note + desc.lstrip("❌ ")
        # Create / resume / stop / exec on the lane, this head vs the reference run's lane-perf. Informational.
        lifecycle = {"after": perf_of(f"{outdir}/perf.json"),
                     "before": perf_of(f"{PREPROD}/{ref}/perf.json") if ref else None}
        rel = relevant_summary(outdir, relevant)
        if rel and rel["runs"] and state in ("success", "failure"):
            desc = with_your_change(desc, rel)
        write_result(pr, sha, state, desc, checks=rows, named=checks, roll=verdict_line[:240], proof=proof_s,
                     runner="bench", rundir=outdir, baseline=(ref or "")[:40], lifecycle=lifecycle, mode=mode or "feature", tested=tested,
                     suite="full" if run_full else "light", full=full, relevant=rel,
                     edited=edited)
        log(f"#{pr} {sha[:9]}: {state}: {desc}")
    finally:
        tidy(outdir, bundle)


def gate_queued(now=None):
    """(mtime, sha, path) of the candidates due now, oldest first. A retry is a queue file whose mtime was
    set into the future: it waits until then."""
    now = time.time() if now is None else now
    out = []
    for f in os.listdir(GQ) if os.path.isdir(GQ) else []:
        if GATE_KEY.match(f):
            p = os.path.join(GQ, f)
            try:
                m = os.stat(p).st_mtime
            except OSError:
                continue
            if m <= now:
                out.append((m, f, p))
    return sorted(out)


def gate_result(sha):
    try:
        return json.load(open(f"{GRES}/{sha}.json"))
    except (OSError, ValueError):
        return {}


def gate_write(sha, state, description, **extra):
    os.makedirs(GRES, exist_ok=True)
    d = {"sha": sha[:40], "state": state, "description": description[:139], "at": utc(), **extra}
    if sha.endswith(".reference"):
        d["reference"] = True   # kept in <sha>.reference.json: never the commit's verdict
    tmp = f"{GRES}/{sha}.json.tmp"
    with open(tmp, "w") as f:
        json.dump(d, f)
    os.replace(tmp, f"{GRES}/{sha}.json")


def gate_classify(text):
    """(state, description) of a gate log, by the watcher's rules: a gate that never reached the lane says
    nothing about the release (no verdict; local docker down; 'no lane steps ran' without a proof that
    failed the release's own checks) and is an error, retried; a verdict is success (PASS) or failure."""
    v = VERDICT.findall(text) and [m.group(0) for m in VERDICT.finditer(text)][-1]
    if not v:
        return "error", "⚠️ the gate ended with no verdict (infrastructure): retried"
    if "failed to connect to the docker API" in text or ("no lane steps ran" in text and "FAIL proof git:" not in text):
        return "error", "⚠️ the gate never reached the lane (infrastructure): retried"
    return ("success" if v.startswith("PASS") else "failure"), " ".join(v.split())


def gate_repo():
    """The full clone the gate reads (created once with the worker mirror's read-only deploy key)."""
    if not os.path.isdir(GREPO):
        os.makedirs(os.path.dirname(GREPO), exist_ok=True)
        url = sh(["git", "-C", G, "config", "--get", "remote.origin.url"]).stdout.strip()
        ssh_cmd = sh(["git", "-C", G, "config", "--get", "core.sshCommand"]).stdout.strip()
        for cmd in (["git", "init", "-q", "--bare", GREPO],
                    ["git", "-C", GREPO, "remote", "add", "origin", url],
                    ["git", "-C", GREPO, "config", "core.sshCommand", ssh_cmd]):
            if sh(cmd).returncode != 0:
                raise Infra(f"gate repo: {' '.join(cmd[:4])} failed")
    r = sh(["git", "-C", GREPO, "fetch", "-q", "origin", "main", "staging", "prod"], timeout=900)
    if r.returncode != 0:
        raise Infra(f"gate repo fetch failed: {r.stderr.strip()[-120:]}")


def on_release_line(sha):
    """Only merged code is gated (it runs as root on the lane): the candidate must be on staging or main."""
    for ref in ("refs/remotes/origin/staging", "refs/remotes/origin/main"):
        if sh(["git", "-C", GREPO, "merge-base", "--is-ancestor", sha, ref]).returncode == 0:
            return True
    return False


def run_gate(sha, key=None):
    key = key or sha
    reference = key.endswith(".reference")
    gate_write(key, "running", "pre-prod gate running on the load lane (bench worker)" + (", setting the reference" if reference else ""),
               tries=gate_result(key).get("tries", 0))
    gate_repo()
    if sh(["git", "-C", GREPO, "cat-file", "-e", f"{sha}^{{commit}}"]).returncode != 0 or not on_release_line(sha):
        return "failure", f"{sha[:9]} is not a commit on staging or main: not gated", None
    os.makedirs(GLOGS, exist_ok=True)
    logp = f"{GLOGS}/{sha[:12]}-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}.log"
    env = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LANG": "C.UTF-8",
           "BENCH": "local", "GATE_REPO": GREPO, "REMOTE": "origin", "PROD_SNAPSHOT": SNAP,
           "BUILD_NATIVE_AS": USER, "GIGA_FROM": "candidate", "TMPDIR": BUILD}
    env.update(gate_knobs())
    sh(["install", "-d", "-m", "711", BUILD])
    log(f"gate {sha[:9]}: preprod-gate.sh (log {logp})")
    with open(logp, "w") as lf:
        try:
            subprocess.run(["bash", GATE_SH, sha] + (["--set-reference"] if reference else []),
                           stdout=lf, stderr=subprocess.STDOUT, env=env, timeout=GATE_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            lf.write(f"\ngate timed out after {GATE_TIMEOUT_S} s\n")
    text = open(logp, errors="replace").read()
    state, desc = gate_classify(text)
    m = re.search(r"report: (\S+)/report\.html", text)
    return state, desc, {"log": logp, "run_dir": m.group(1) if m else None}


# KEY=VALUE lines read before every gate, over the worker's environment: tune the next gate without a worker
# restart (a restart kills a gate in flight). Same names as gate_knobs takes.
GATE_KNOBS_FILE = "/var/lib/pr-dynamic/gate-knobs.env"


def gate_knobs(environ=None, path=None):
    """The gate's tuning: PT_GATE_* and PT_PROOF_* from the worker's own environment (systemd drop-ins), then
    GATE_KNOBS_FILE over them. The gate runs with a clean environment, so on 2026-12-06 PT_GATE_HEAVY_PARALLEL=8 and
    PT_PROOF_PARALLEL=6 set on the worker never reached gate b3a3f49cb (heavy 6, proof 4 wide). Names and values
    are plain tokens; anything else is ignored."""
    environ = os.environ if environ is None else environ
    items = list(environ.items())
    try:
        for line in open(GATE_KNOBS_FILE if path is None else path):
            k, sep, v = line.strip().partition("=")
            if sep and not k.startswith("#"):
                items.append((k.strip(), v.strip()))
    except OSError:
        pass
    return {k: v for k, v in items
            if re.fullmatch(r"PT_(GATE|PROOF)_[A-Z0-9_]+", k) and re.fullmatch(r"[0-9A-Za-z_.:-]{1,64}", v)}


# While this file exists an idle lane gates main's newest commit (once per commit), so the next release usually
# finds its commit already gated instead of starting a ~40 min gate after staging moves. A release gate queued
# for staging still goes first whenever it is due before this starts.
GATE_MAIN_HEAD = "/var/lib/pr-dynamic/gate-main-head"


def main_head():
    """origin/main in the gate's clone, fetched now; None when it cannot be read."""
    try:
        gate_repo()
    except Infra as e:
        log(f"gate main head: {e}")
        return None
    r = sh(["git", "-C", GREPO, "rev-parse", "refs/remotes/origin/main"])
    sha = r.stdout.strip() if r.returncode == 0 else ""
    return sha if re.fullmatch(r"[0-9a-f]{40}", sha) else None


def queue_main_head():
    """Queue main's head for a gate when the switch is on, nothing is queued and it has no result yet. True if queued."""
    if not os.path.exists(GATE_MAIN_HEAD) or gate_queued(now=float("inf")):
        return False
    sha = main_head()
    if not sha or gate_result(sha).get("state") in ("success", "failure", "running", "error"):
        return False
    os.makedirs(GQ, exist_ok=True)
    open(os.path.join(GQ, sha), "w").close()
    log(f"gate {sha[:9]}: main's head queued on an idle lane ({GATE_MAIN_HEAD})")
    return True


def gate_pass(before=None):
    """Gate the oldest due candidate, if any; with `before`, only one queued no later than that mtime (the
    oldest PR head waiting). True when one ran."""
    for m, key, path in gate_queued():
        if before is not None and m > before:
            return False
        sha = key[:40]
        prev = gate_result(key)
        if prev.get("state") in ("success", "failure"):
            os.unlink(path)
            continue
        tries = prev.get("tries", 0) + 1
        extra = None
        try:
            state, desc, extra = run_gate(sha, key)
        except Infra as e:
            state, desc = "error", f"⚠️ gate did not run ({e})"
        except Exception as e:
            state, desc = "error", f"⚠️ gate worker error: {str(e)[:100]}"
        if state == "error" and tries < GATE_TRIES:
            desc += f": try {tries + 1}/{GATE_TRIES} in {GATE_RETRY_S // 60} min"
            later = time.time() + GATE_RETRY_S
            os.utime(path, (later, later))
        else:
            try:
                os.unlink(path)
            except OSError:
                pass
        gate_write(key, state, desc, tries=tries, **(extra or {}))
        log(f"gate {key[:9]}{' (reference)' if key.endswith('.reference') else ''}: {state}: {desc}")
        sh(["pkill", "-KILL", "-u", USER])
        prune_files(BUN_CACHE, BUN_CACHE_S)
        prune_old(ROLL)
        prune_old(RUNS)
        return True
    return False


def pr_heads():
    """The PR heads that will run, as (place, pr, sha, path) in their PRs' places in line. A settled head leaves
    the queue, and so does an older head of a PR queued again: its "superseded" result is written now, not when
    it reaches the front.
    2026-11-09: #3145's 0e506f1d (10:18) sat queued behind a 3 h release gate beside its own newer head."""
    live = []
    since, scanned = last_scan(), time.time()
    for m, pr, sha, path in queued():
        st = result_state(sha)
        if st in ("success", "failure"):
            # 2026-11-12: #3278's head was queued again by hand after a heavy failure and vanished here without
            # a word, so nobody knew the re-run never happened. A `rerun` queue file moves the old verdict aside
            # and runs; anything else is still dropped, but says so.
            if wants_rerun(path):
                prev = f"{RES}/{sha}.json.prev-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}"
                try:
                    os.replace(f"{RES}/{sha}.json", prev)
                except OSError:
                    pass
                log(f"#{pr} {sha[:9]}: re-run asked ('rerun' in the queue file); the {st} verdict moved to {os.path.basename(prev)}."
                    f" GitHub keeps showing it until someone posts Benchmaxxer / dynamic = pending on the head")
            else:
                log(f"#{pr} {sha[:9]}: queued again but already settled ({st}); dropped. To run it again, write 'rerun' into the queue file")
                _unlink(path)        # settled: the controller has (or will post) it
                continue
        newer = superseded(pr, sha)
        if newer:
            write_result(pr, sha, "error", f"superseded by {newer[:9]} (queued after it): not run")
            log(f"#{pr} {sha[:9]}: superseded by {newer[:9]}; dropped from the queue")
            _unlink(path)
            continue
        quiet = abandoned(sha)
        if quiet is not None:
            write_result(pr, sha, "error", f"the controller stopped asking for this head {int(quiet // 60)} min ago"
                                           f" (PR closed, merged or no longer eligible): not run")
            log(f"#{pr} {sha[:9]}: the controller has not asked for it in {int(quiet // 60)} min while it asks for"
                f" others (closed or no longer eligible); dropped from the queue")
            _unlink(path)
            continue
        live.append((place_of(pr, m, since=since), pr, sha, path))
    forget_places({pr for _, pr, _, _ in live})
    mark_scan(scanned)
    return sorted(live)


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


LAST_KIND = "/var/lib/release-gate/last_kind"


def last_kind():
    try:
        return open(LAST_KIND).read().strip()
    except OSError:
        return ""


def set_last_kind(kind):
    try:
        tmp = LAST_KIND + ".tmp"
        with open(tmp, "w") as f:
            f.write(kind)
        os.replace(tmp, LAST_KIND)
    except OSError:
        pass


# A regress head waits behind newer features at most this long (one_pass).
REGRESS_MAX_WAIT_S = 2 * 3600

# A waiting release gate goes before every PR head (2026-12-06, owner: "benchmaxx is only to prod merge"). Since
# kortix-ai/platinum #4170 a PR merges on CI and its rules, and its lane run is information only, so a gate that
# took turns with PR heads (up to ~45 min behind each) held prod back for nothing: 27 PR heads were queued at
# 17:30 that day, #4117 and #4126 among them already merged. PT_LANE_TAKE_TURNS=1 restores the turns.
TAKE_TURNS = os.environ.get("PT_LANE_TAKE_TURNS") == "1"

# While this file exists the lane runs release gates only: queued PR heads stay queued, untouched, and run once it
# is removed. A PR's lane run gates nothing since #4170, and each one held the lane ~45 min that a gate arriving
# mid-run waited out. Read every pass, so it turns on and off without a restart.
GATES_ONLY = "/var/lib/pr-dynamic/gates-only"


def one_pass():
    # When release gates and PR heads both wait, they take turns: a gate never waits behind more than one PR
    # run, nor a PR behind more than one gate. With every runtime PR running the whole suite (~27 min, owner
    # 2026-11-09), first come, first served put a gate behind every PR queued before it (4 runs = ~2 h before
    # prod could move). With no history, or only one kind waiting, the oldest goes first, as before.
    # Among PR heads a feature goes first, oldest first within each kind. A feature PR names its dynamic test
    # and waits on nothing else; a regress head is a non-feature PR's whole-suite check. 2026-11-09 climber
    # #3168 (perf, evidence in, CI green but the lane) sat 6th behind five regress heads, ~3 h at ~27 min a run.
    # Regress heads still take turns with gates, and the controller keeps at most 3 of them in flight.
    # A regress head that has waited REGRESS_MAX_WAIT_S goes with the features, oldest first: features kept
    # arriving all evening 2026-11-09 and #3162/#3171/#3173 sat queued from 13:10-14:10 for 7 h.
    now = time.time()
    if os.path.exists(GATES_ONLY):
        heads = []      # nor triaged: asking GitHub about 27 queued heads held a gate ~3 min (2026-12-06 17:52)
    else:
        heads = sorted(pr_heads(), key=lambda h: (not prio_of(h[3]),
                                                  mode_of(h[3]) == "regress" and now - h[0] < REGRESS_MAX_WAIT_S, h[0]))
        heads = [h for h in heads if not settled_without_lane(h[1], h[2], h[3], now=now)]
    gates = gate_queued()
    if heads and gates and TAKE_TURNS:
        last = last_kind()
        gate_first = (last == "pr") if last in ("pr", "gate") else gates[0][0] <= heads[0][0]
    else:
        gate_first = bool(gates)
    if gate_first and gate_pass():
        set_last_kind("gate")
        return True
    for _, pr, sha, path in heads:
        try:
            run_one(pr, sha, mode_of(path))
        except Infra as e:
            log(f"#{pr} {sha[:9]}: infrastructure: {e}")
            write_result(pr, sha, "error", f"⚠️ lane run did not happen ({e}): resubmitted in 20 min")
        except Exception as e:      # never leave a head at running
            log(f"#{pr} {sha[:9]}: worker error: {e!r}")
            write_result(pr, sha, "error", f"⚠️ worker error: {str(e)[:100]}")
        if result_state(sha) == "error":
            hold_place(pr)          # re-submitted by the controller: it keeps its place
        _unlink(path)
        set_last_kind("pr")
        return True                 # one head per pass
    if gate_pass():
        set_last_kind("gate")
        return True
    if queue_main_head() and gate_pass():
        set_last_kind("gate")
        return True
    return False


# What a release must hold for this worker to run a head: the files it, the gate and lane-roll.sh start by path.
# 2026-11-17 04:13 a release cut from this folder alone (17 of 220 files) went live, and every head of the next six
# minutes died "worker error: FileNotFoundError" at ../lane-roll.sh: 19 PRs, the whole queue. A release missing
# any of these is refused and this process keeps running the one it started from.
RELEASE_FILES = (
    "research_notes/autoeng-loop/lane-roll.sh",
    "research_notes/autoeng-loop/ch_round.py",
    "research_notes/autoeng-loop/preprod/pr-dynamic-worker.py",
    "research_notes/autoeng-loop/preprod/pr-dynamic.py",
    "research_notes/autoeng-loop/preprod/preprod-gate.sh",
    "research_notes/autoeng-loop/preprod/report.py",
    "research_notes/autoeng-loop/preprod/lane-perf.py",
    "research_notes/autoeng-loop/preprod/known-failures.txt",
)


def release_missing(link=LINK):
    """The RELEASE_FILES the release `link` names does not have."""
    root = os.path.realpath(link)
    return [f for f in RELEASE_FILES if not os.path.isfile(os.path.join(root, f))]


def moved(started_from, link=LINK):
    """True when the deploy link (/opt/pr-dynamic-worker/current) now names another release than this process
    runs from. Checked only between passes, so a deploy never cuts a lane run short. A checkout that is not a
    link (a dev tree) never moves."""
    return os.path.islink(link) and os.path.realpath(link) != started_from


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true")
    a = ap.parse_args()
    if os.geteuid() != 0:
        sys.exit("pr-dynamic-worker runs as root (it drops to giga-pr for everything of a head)")
    started_from = os.path.realpath(LINK)
    refused = None
    while True:
        try:
            worked = one_pass()
        except Exception as e:
            log(f"pass failed: {e!r}")
            worked = False
        if a.once:
            return
        if moved(started_from) and (missing := release_missing()):
            if refused != os.path.realpath(LINK):
                refused = os.path.realpath(LINK)
                log(f"new release at {refused} refused, it lacks {', '.join(missing)}: still running {started_from}")
        elif moved(started_from):
            log(f"new release at {os.path.realpath(LINK)}: re-exec between passes")
            os.execv(sys.executable, [sys.executable, "-I", os.path.join(LINK, "research_notes/autoeng-loop/preprod/pr-dynamic-worker.py")])
        time.sleep(5 if worked else 30)


if __name__ == "__main__":
    main()
