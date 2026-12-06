"""The bench worker's disk hygiene: run outputs and bun's cache must not fill the 36 GB root."""
import importlib.util
import json
import os
import subprocess
import tempfile
import time
import unittest

spec = importlib.util.spec_from_file_location(
    "pr_dynamic_worker", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-worker.py"))
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)

DAY = 86400


class Prune(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.root = self.t.name
        self.now = time.time()

    def tearDown(self):
        self.t.cleanup()

    def mk(self, name, age_s, file=False):
        p = os.path.join(self.root, name)
        if file:
            open(p, "w").write("x")
        else:
            os.makedirs(p)
            open(os.path.join(p, "out.json"), "w").write("{}")
        os.utime(p, (self.now - age_s, self.now - age_s))
        return p

    def test_old_runs_go_but_the_newest_stay_even_when_old(self):
        for i in range(6):
            self.mk(f"r{i}", (i + 3) * DAY)  # all older than two days
        gone = w.prune_old(self.root, keep=4, age=2 * DAY, now=self.now)
        self.assertEqual(sorted(gone), ["r4", "r5"])
        self.assertEqual(sorted(os.listdir(self.root)), ["r0", "r1", "r2", "r3"])

    def test_fresh_runs_are_never_pruned(self):
        for i in range(8):
            self.mk(f"r{i}", i * 3600)
        self.assertEqual(w.prune_old(self.root, keep=2, age=2 * DAY, now=self.now), [])
        self.assertEqual(len(os.listdir(self.root)), 8)

    def test_a_missing_root_is_not_an_error(self):
        self.assertEqual(w.prune_old(os.path.join(self.root, "nope")), [])

    def test_symlinks_are_left_alone(self):
        target = self.mk("keepme", 9 * DAY)
        os.symlink(target, os.path.join(self.root, "link"))
        os.utime(os.path.join(self.root, "link"), (self.now - 9 * DAY,) * 2, follow_symlinks=False)
        w.prune_old(self.root, keep=0, age=DAY, now=self.now)
        self.assertTrue(os.path.islink(os.path.join(self.root, "link")))

    def test_cache_files_older_than_the_window_go(self):
        os.makedirs(os.path.join(self.root, "v1"))
        old = self.mk("v1/old", 13 * 3600, file=True)
        new = self.mk("v1/new", 3600, file=True)
        self.assertEqual(w.prune_files(self.root, 12 * 3600, now=self.now), 1)
        self.assertFalse(os.path.exists(old))
        self.assertTrue(os.path.exists(new))


class Redeploy(unittest.TestCase):
    def test_a_flipped_current_link_is_seen_and_a_plain_tree_never_moves(self):
        with tempfile.TemporaryDirectory() as t:
            a, b, link = (os.path.join(t, n) for n in ("rel-a", "rel-b", "current"))
            os.makedirs(a); os.makedirs(b)
            os.symlink(a, link)
            start = os.path.realpath(link)
            self.assertFalse(w.moved(start, link))
            os.unlink(link); os.symlink(b, link)
            self.assertTrue(w.moved(start, link))
            self.assertFalse(w.moved(start, a))


class ReleaseGate(unittest.TestCase):
    def test_a_verdict_is_success_or_failure_and_a_gate_that_never_reached_the_lane_is_an_error(self):
        ok = "[01:00:00] roll: PASS\nPASS  Release=pass  Tests=pass  Latency=pass  Features=pass\n"
        self.assertEqual(w.gate_classify(ok), ("success", "PASS Release=pass Tests=pass Latency=pass Features=pass"))
        bad = "FAIL proof git:30ef60b36\nroll did not pass: no lane steps ran\nFAIL  Release=FAIL  Tests=FAIL\n"
        self.assertEqual(w.gate_classify(bad)[0], "failure")   # the release's own checks failed in the proof
        infra = "lane-roll exit 1\nroll did not pass: no lane steps ran\nFAIL  Release=FAIL  Tests=FAIL\n"
        self.assertEqual(w.gate_classify(infra)[0], "error")
        self.assertEqual(w.gate_classify("failed to connect to the docker API\nFAIL  Release=FAIL\n")[0], "error")
        self.assertEqual(w.gate_classify("ENVIRONMENT: cannot read\n")[0], "error")
        self.assertEqual(w.gate_classify("REVIEW  Release=pass  (no reference)\n")[0], "failure")

    def test_the_last_verdict_counts(self):
        text = "FAIL  Release=FAIL\n...\nPASS  Release=pass  Tests=pass\n"
        self.assertEqual(w.gate_classify(text)[0], "success")

    def test_a_retry_waits_for_its_time_and_only_full_shas_are_queued(self):
        with tempfile.TemporaryDirectory() as t:
            old_gq, w.GQ = w.GQ, t
            try:
                now = time.time()
                a, b = "a" * 40, "b" * 40
                for n in (a, b, "c" * 39, "not-a-sha"):
                    open(os.path.join(t, n), "w").close()
                os.utime(os.path.join(t, a), (now - 60, now - 60))
                os.utime(os.path.join(t, b), (now + 1200, now + 1200))   # a retry, 20 min out
                self.assertEqual([x[1] for x in w.gate_queued(now)], [a])
                self.assertEqual([x[1] for x in w.gate_queued(now + 1300)], [a, b])
            finally:
                w.GQ = old_gq


class Superseded(unittest.TestCase):
    def test_a_newer_head_of_the_same_pr_supersedes_and_another_pr_does_not(self):
        with tempfile.TemporaryDirectory() as q:
            now = time.time()
            a, b, c = "a" * 40, "b" * 40, "c" * 40
            for name, age in ((f"3124-{a}", 300), (f"3124-{b}", 60), (f"3108-{c}", 10)):
                open(os.path.join(q, name), "w").close()
                os.utime(os.path.join(q, name), (now - age, now - age))
            self.assertEqual(w.superseded(3124, a, q), b)
            self.assertIsNone(w.superseded(3124, b, q))
            self.assertIsNone(w.superseded(3108, c, q))
            self.assertIsNone(w.superseded(3124, "d" * 40, q))   # not queued at all

    def test_the_lane_guard_exits_for_a_superseded_head_and_runs_the_command_otherwise(self):
        import subprocess
        with tempfile.TemporaryDirectory() as q:
            now = time.time()
            own, new = os.path.join(q, "3124-" + "a" * 40), os.path.join(q, "3124-" + "b" * 40)
            open(own, "w").close(); os.utime(own, (now - 300, now - 300))
            run = lambda: subprocess.run(["/bin/bash", "-c", w._SUPERSEDED_SH, "x", own, "3124", "echo", "RAN"],
                                         capture_output=True, text=True)
            r = run()
            self.assertEqual((r.returncode, r.stdout.strip()), (0, "RAN"))
            open(new, "w").close()
            r = run()
            self.assertEqual(r.returncode, w.SUPERSEDED_RC)
            self.assertIn("SUPERSEDED by " + "b" * 40, r.stdout)


class Rows(unittest.TestCase):
    def test_a_check_row_keeps_its_wall_time_for_the_panel(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "named.jsonl"), "w") as f:
                f.write('{"header": true, "checks": ["a.b"]}\n')
                f.write('{"check": "a.b", "status": "pass", "wall_ms": 3372, "timings": {}, "metrics": {}}\n')
                f.write('{"check": "other", "status": "pass", "wall_ms": 1}\n')
            rows = w.rows_of(d, ["a.b"])
        self.assertEqual(list(rows), ["a.b"])
        self.assertEqual(rows["a.b"]["wall_ms"], 3372)


class LaneRollScripts(unittest.TestCase):
    def test_the_remote_script_inside_lane_roll_parses(self):
        # bash -n lane-roll.sh does not parse the quoted REMOTE heredoc (remote.sh, run on the bench): a broken
        # quote in it (11-09, the boot-env reader) passed every syntax check and would have failed the next roll.
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lane-roll.sh")).read()
        start = src.index("<<'REMOTE'\n") + len("<<'REMOTE'\n")
        body = src[start:src.index("\nREMOTE\n", start)]
        r = subprocess.run(["bash", "-n"], input=body, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_every_quoted_heredoc_inside_lane_roll_parses(self):
        # The CP block (install, ledger park/unpark, migrate) is a quoted heredoc too: bash -n never reads it.
        import re, subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lane-roll.sh")).read()
        for tag in ("CP",):
            start = src.index(f"<<'{tag}'\n") + len(f"<<'{tag}'\n")
            body = src[start:src.index(f"\n{tag}\n", start)]
            r = subprocess.run(["bash", "-n"], input=body, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f"{tag}: {r.stderr}")
            self.assertIn("drizzle.__lane_parked", body)

    def test_the_ledger_hashes_are_the_migrators(self):
        # drizzle records sha256 of each journal entry's .sql text; the park step must compute the same key.
        import hashlib, subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lane-roll.sh")).read()
        start = src.index("python3 - drizzle/migrations > \"$STAGE.hashes\" <<'PY'\n") 
        start = src.index("\n", start) + 1
        prog = src[start:src.index("\nPY\n", start)]
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, "meta"))
            sqls = {"0000_a": "CREATE TABLE a (x int);\n", "0001_b": "ALTER TABLE a ADD y int;--> statement-breakpoint\nSELECT 1;\n"}
            for tag, body in sqls.items():
                open(os.path.join(d, tag + ".sql"), "w").write(body)
            json.dump({"entries": [{"tag": t, "when": i} for i, t in enumerate(sqls)]}, open(os.path.join(d, "meta", "_journal.json"), "w"))
            r = subprocess.run(["python3", "-", d], input=prog, capture_output=True, text=True)
        self.assertEqual(r.stdout.split(), [hashlib.sha256(b.encode()).hexdigest() for b in sqls.values()])

    def test_the_boot_env_reader_strips_quotes(self):
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lane-roll.sh")).read()
        line = next(l for l in src.splitlines() if l.strip().startswith("bv() {"))
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "boot.env"), "w").write('PT_LIVE_RESIZE=root\nPT_LIVE_RESIZE_MAX_RAM_MB="131072"\n')
            r = subprocess.run(["bash", "-c", f'D={d}\n{line}\necho "$(bv PT_LIVE_RESIZE)|$(bv PT_LIVE_RESIZE_MAX_RAM_MB)|$(bv NOPE)"'],
                               capture_output=True, text=True)
        self.assertEqual(r.stdout.strip(), "root|131072|")


class BehindMain(unittest.TestCase):
    TEXT = ("    FAIL meta.automation_policy                        0.0s   GET / does not advertise\n"
            "    FAIL volume.deep.retention_reads_only_what_changed    0.1s   gc/run ...\n")

    def fake_git(self, behind=True, present=()):
        class R:
            def __init__(self, rc): self.returncode = rc
        def g(*a, **kw):
            if a[0] == "merge-base":
                return R(1 if behind else 0)
            if a[0] == "grep":
                return R(0 if a[7] == "refs/heads/main" or a[4].strip('"') in present else 1)
            return R(0)
        return g

    def test_a_head_behind_main_failing_only_checks_it_lacks_is_told_to_update(self):
        note = w.behind_main_note("049b189d385b" + "0" * 28, self.TEXT, self.fake_git())
        self.assertIn("behind main: 2 light check(s)", note)
        self.assertIn("automation_policy, retention_reads_only_what_changed", note)
        self.assertIn("update the branch", note)

    def test_a_failure_on_a_check_the_head_has_stays_the_heads(self):
        self.assertIsNone(w.behind_main_note("a" * 40, self.TEXT, self.fake_git(present=("meta.automation_policy",))))

    def test_a_head_that_contains_main_owns_its_failures(self):
        self.assertIsNone(w.behind_main_note("a" * 40, self.TEXT, self.fake_git(behind=False)))
        self.assertIsNone(w.behind_main_note("a" * 40, "no failures here", self.fake_git()))


class ReferenceRun(unittest.TestCase):
    def test_a_reference_entry_is_queued_and_its_result_never_lands_where_gate_status_reads(self):
        with tempfile.TemporaryDirectory() as q, tempfile.TemporaryDirectory() as r:
            old_gq, old_gres, w.GQ, w.GRES = w.GQ, w.GRES, q, r
            try:
                a = "a" * 40
                for n in (a + ".reference", a + ".bogus", "x" * 40 + ".reference"):
                    open(os.path.join(q, n), "w").close()
                self.assertEqual([k for _, k, _ in w.gate_queued(time.time() + 1)], [a + ".reference"])
                w.gate_write(a + ".reference", "success", "PASS (reference)")
                self.assertFalse(os.path.exists(os.path.join(r, a + ".json")))   # the bridge's gate-status file
                d = __import__("json").load(open(os.path.join(r, a + ".reference.json")))
                self.assertEqual((d["sha"], d["reference"]), (a, True))
            finally:
                w.GQ, w.GRES = old_gq, old_gres


class Baseline(unittest.TestCase):
    def test_the_before_is_the_checks_row_in_the_reference_run_and_a_new_check_has_none(self):
        import json
        with tempfile.TemporaryDirectory() as root:
            os.makedirs(os.path.join(root, "ref-1"))
            open(os.path.join(root, "REFERENCE"), "w").write("ref-1\n")
            with open(os.path.join(root, "ref-1", "giga.jsonl"), "w") as f:
                f.write(json.dumps({"header": True, "checks": ["a.b"]}) + "\n")
                f.write(json.dumps({"check": "a.b", "status": "pass", "timings": {"t": [10.0]}, "metrics": {}, "wall_ms": 5}) + "\n")
            with open(os.path.join(root, "ref-1", "giga-full.jsonl"), "w") as f:
                f.write(json.dumps({"check": "c.d", "status": "pass", "timings": {}, "metrics": {"m": 3}}) + "\n")
            rows, ref = w.baseline_rows(["a.b", "c.d", "new.check"], root)
        self.assertEqual(ref, "ref-1")
        self.assertEqual(rows["a.b"]["timings"], {"t": [10.0]})
        self.assertEqual(rows["c.d"]["metrics"], {"m": 3})
        self.assertNotIn("new.check", rows)

    def test_no_reference_means_no_before(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertEqual(w.baseline_rows(["a.b"], root), ({}, None))




# #4048 as GitHub merged it: three CHANGELOGs, two package.json and a pyproject version, the sdk-py lock's own entry.
SDK_RELEASE_FILES = ["packages/cli/CHANGELOG.md", "packages/cli/package.json", "packages/sdk-py/CHANGELOG.md",
                     "packages/sdk-py/pyproject.toml", "packages/sdk-py/uv.lock", "packages/sdk-ts/CHANGELOG.md",
                     "packages/sdk-ts/package.json"]
SDK_RELEASE_DIFF = """diff --git a/packages/cli/package.json b/packages/cli/package.json
index 1..2 100644
--- a/packages/cli/package.json
+++ b/packages/cli/package.json
@@ -3 +3 @@
-  "version": "0.8.2",
+  "version": "0.9.0",
diff --git a/packages/sdk-py/pyproject.toml b/packages/sdk-py/pyproject.toml
--- a/packages/sdk-py/pyproject.toml
+++ b/packages/sdk-py/pyproject.toml
@@ -3 +3 @@
-version = "0.8.0"
+version = "0.9.0"
diff --git a/packages/sdk-py/uv.lock b/packages/sdk-py/uv.lock
--- a/packages/sdk-py/uv.lock
+++ b/packages/sdk-py/uv.lock
@@ -900 +900 @@
-version = "0.8.0"
+version = "0.9.0"
diff --git a/packages/sdk-ts/package.json b/packages/sdk-ts/package.json
--- a/packages/sdk-ts/package.json
+++ b/packages/sdk-ts/package.json
@@ -3 +3 @@
-  "version": "0.10.1",
+  "version": "0.11.0",
"""


class NoLane(unittest.TestCase):
    """Which non-feature PRs need no lane run: only Markdown off the website, and version strings."""

    def test_an_agent_skill_file_alone_needs_no_lane(self):          # #4058
        self.assertEqual(w.no_lane_reason([".opencode/skills/platinum-flow-testing/SKILL.md"]), "1 .md file(s)")

    def test_an_sdk_release_needs_no_lane(self):                       # #4048
        self.assertEqual(w.no_lane_reason(SDK_RELEASE_FILES, SDK_RELEASE_DIFF),
                         "3 .md, version lines in 4 file(s)")

    def test_agent_skills_with_their_symlinks_a_gitignore_and_the_pr_template_need_no_lane(self):   # #4004
        files = [".agents/skills/create-pr/SKILL.md", ".agents/skills/testing/SKILL.md", ".claude/skills/create-pr",
                 ".claude/skills/testing", ".github/pull_request_template.md", ".gitignore", ".opencode/skills/create-pr",
                 ".opencode/skills/testing", "AGENTS.md", "CLAUDE.md"]
        self.assertEqual(w.no_lane_reason(files), "5 .md, 5 agent-config/.gitignore file(s)")
        r = f"✅ no lane run: only {w.no_lane_reason(files + SDK_RELEASE_FILES, SDK_RELEASE_DIFF)}, none read by the lane (release gate: whole suite)"
        self.assertLessEqual(len(r), 139, r)

    def test_a_dot_folder_that_only_looks_like_an_agent_folder_runs_the_lane(self):
        for f in (".github/workflows/tests.yml", "apps/api/.claude.ts", "x/.agents/run.sh", ".gitignore.sh", ".gitattributes"):
            self.assertIsNone(w.no_lane_reason([f]), f)

    def test_a_unit_test_fix_needs_no_lane(self):
        self.assertEqual(w.no_lane_reason(["apps/api/src/browsers/guest/cdp-proxy.test.ts"]), "1 unit test file(s)")
        files = ["apps/api/src/vol/x.int.test.ts", "hosts/host-agent/internal/volgw/redact_test.go",
                 "packages/sdk-py/tests/test_volumes.py", "verify/giga/test_giga_cli.py", "apps/web/test/a.test.mjs",
                 "docs/x.md"]
        self.assertIsNone(w.no_lane_reason(files))                     # docs/ still runs the light suite
        self.assertEqual(w.no_lane_reason(files[:5] + ["README.md"]), "1 .md, 5 unit test file(s)")

    def test_a_giga_check_or_a_test_helper_runs_the_lane(self):
        for f in ("verify/giga/checks_browsers.py", "verify/giga/checks_test_x.py", "apps/api/src/test/fixtures.ts",
                  "apps/api/src/testing.ts", "apps/api/src/x.test.ts.snap", "hosts/x/testdata/a.json"):
            self.assertIsNone(w.no_lane_reason([f]), f)

    def test_the_websites_markdown_still_runs_the_light_suite(self):
        for f in ("docs/codex.md", "apps/web/blog/claude-code-remote.md", "apps/web/content/x.mdx"):
            self.assertIsNone(w.no_lane_reason([f]), f)

    def test_any_other_file_runs_the_lane(self):
        for files in (["README.md", "apps/api/src/x.ts"], ["evidence/4048-x.json"], ["packages/sdk-py/uv.lock.md", "x.py"],
                      ["research_notes/autoeng-loop/lane-roll.sh"], []):
            self.assertIsNone(w.no_lane_reason(files, ""), files)

    def test_a_version_file_with_any_other_line_changed_runs_the_lane(self):
        dep = SDK_RELEASE_DIFF.replace('+  "version": "0.11.0",', '+  "version": "0.11.0",\n+    "zod": "^4.0.0",')
        self.assertIsNone(w.no_lane_reason(SDK_RELEASE_FILES, dep))
        # a dependency bump in a uv.lock changes its URL and hash lines too
        lock = """diff --git a/packages/sdk-py/uv.lock b/packages/sdk-py/uv.lock
--- a/packages/sdk-py/uv.lock
+++ b/packages/sdk-py/uv.lock
@@ -10,2 +10,2 @@
-version = "12.3.0"
+version = "13.0.0"
-sdist = { url = "https://files.pythonhosted.org/pillow-12.3.0.tar.gz", hash = "sha256:aa" }
+sdist = { url = "https://files.pythonhosted.org/pillow-13.0.0.tar.gz", hash = "sha256:bb" }
"""
        self.assertIsNone(w.no_lane_reason(["packages/sdk-py/uv.lock"], lock))

    def test_a_version_file_the_diff_does_not_show_runs_the_lane(self):
        # a mode change or a missing diff: nothing proves the file changed only its version
        self.assertIsNone(w.no_lane_reason(["packages/cli/package.json"], ""))
        self.assertIsNone(w.no_lane_reason(["packages/cli/package.json", "packages/sdk-ts/package.json"],
                                           SDK_RELEASE_DIFF.split("diff --git a/packages/sdk-py")[0]))


class QueueOrder(unittest.TestCase):
    """One lane, two queues: first come, first served, and a head that will never run leaves at once."""

    def setUp(self):
        self.t = [tempfile.TemporaryDirectory() for _ in range(5)]
        self.q, self.gq, self.res, self.gres, self.first = (t.name for t in self.t)
        self.ran = []
        self.saved = {k: getattr(w, k) for k in ("Q", "GQ", "RES", "GRES", "FIRST", "POLL", "run_one", "run_gate", "log",
                                                 "sh", "prune_files", "prune_old", "LAST_KIND", "no_lane_of")}
        w.Q, w.GQ, w.RES, w.GRES, w.FIRST = self.q, self.gq, self.res, self.gres, self.first
        w.no_lane_of = lambda pr, sha: None    # every head needs the lane unless a test says otherwise
        w._triage.clear()
        self.tpoll = tempfile.TemporaryDirectory(); self.poll = w.POLL = self.tpoll.name
        w.LAST_KIND = os.path.join(self.gres, "last_kind")
        w.run_one = lambda pr, sha, mode="": self.ran.append(("pr", pr, sha))
        w.run_gate = lambda sha, key=None: (self.ran.append(("gate", sha)) or ("success", "PASS", {}))
        w.log = lambda *_: None
        w.sh = lambda *_a, **_k: None          # never pkill anything from a test
        w.prune_files = w.prune_old = lambda *_a, **_k: None
        self.now = time.time()

    def tearDown(self):
        for k, v in self.saved.items():
            setattr(w, k, v)
        for t in self.t:
            t.cleanup()
        self.tpoll.cleanup()

    def put(self, d, name, age):
        p = os.path.join(d, name)
        open(p, "w").close()
        os.utime(p, (self.now - age, self.now - age))
        return p

    def drain(self):
        while w.one_pass():
            pass
        return self.ran

    def test_a_waiting_gate_goes_before_every_pr_head(self):
        # Since #4170 a PR's lane run gates nothing: a gate goes ahead even of heads queued before it.
        a, b, g = "a" * 40, "b" * 40, "9" * 40
        self.put(self.q, f"3145-{a}", 2220)        # 10:20
        self.put(self.gq, g, 1440)                 # 10:33
        self.put(self.q, f"3150-{b}", 600)         # 10:47
        self.assertEqual(self.drain(), [("gate", g), ("pr", 3145, a), ("pr", 3150, b)])

    def test_every_waiting_gate_runs_before_any_pr_head(self):
        h = ["1" * 40, "2" * 40]
        g = ["8" * 40, "9" * 40]
        for i, sha in enumerate(h):
            self.put(self.q, f"{3200 + i}-{sha}", 600 - i)
        for i, sha in enumerate(g):
            self.put(self.gq, sha, 300 - i)
        self.assertEqual(self.drain(), [("gate", g[0]), ("gate", g[1]), ("pr", 3200, h[0]), ("pr", 3201, h[1])])

    def test_gates_only_runs_the_gates_and_leaves_the_heads_queued(self):
        a, g = "a" * 40, "9" * 40
        self.put(self.q, f"3145-{a}", 2220)
        self.put(self.gq, g, 1440)
        saved, w.GATES_ONLY = w.GATES_ONLY, os.path.join(self.gres, "gates-only")
        try:
            open(w.GATES_ONLY, "w").close()
            asked = []
            saved_settled, w.settled_without_lane = w.settled_without_lane, lambda *a, **k: asked.append(a) or False
            try:
                self.assertEqual(self.drain(), [("gate", g)])
            finally:
                w.settled_without_lane = saved_settled
            self.assertEqual(asked, [])                                          # no head was even triaged
            self.assertTrue(os.path.exists(os.path.join(self.q, f"3145-{a}")))   # still queued, untouched
            os.unlink(w.GATES_ONLY)
            self.assertEqual(self.drain(), [("gate", g), ("pr", 3145, a)])
        finally:
            w.GATES_ONLY = saved

    def test_an_idle_lane_gates_mains_head_once_when_switched_on(self):
        head = "e" * 40
        saved = (w.GATE_MAIN_HEAD, w.main_head)
        w.GATE_MAIN_HEAD = os.path.join(self.gres, "gate-main-head")
        w.main_head = lambda: head
        try:
            self.assertEqual(self.drain(), [])                     # switch off: nothing
            open(w.GATE_MAIN_HEAD, "w").close()
            self.assertEqual(self.drain(), [("gate", head)])       # on: main's head, once
            self.assertEqual(self.drain(), [("gate", head)])       # gated: not again
        finally:
            w.GATE_MAIN_HEAD, w.main_head = saved

    def test_a_queued_release_gate_goes_before_mains_head(self):
        head, g = "e" * 40, "9" * 40
        self.put(self.gq, g, 60)
        saved = (w.GATE_MAIN_HEAD, w.main_head)
        w.GATE_MAIN_HEAD = os.path.join(self.gres, "gate-main-head")
        open(w.GATE_MAIN_HEAD, "w").close()
        w.main_head = lambda: head
        try:
            self.assertEqual(self.drain(), [("gate", g), ("gate", head)])
        finally:
            w.GATE_MAIN_HEAD, w.main_head = saved

    def test_gate_knobs_pass_only_the_gates_own_settings(self):
        env = {"PT_GATE_HEAVY_PARALLEL": "8", "PT_PROOF_PARALLEL": "6", "PT_GATE_SERIAL_POOL": "3",
               "PATH": "/x", "PT_GATE_BAD": "a b; rm", "AWS_SECRET_ACCESS_KEY": "s"}
        self.assertEqual(w.gate_knobs(env, path="/nonexistent"), {"PT_GATE_HEAVY_PARALLEL": "8", "PT_PROOF_PARALLEL": "6",
                                                                  "PT_GATE_SERIAL_POOL": "3"})

    def test_the_knobs_file_overrides_the_environment_without_a_restart(self):
        f = os.path.join(self.gres, "gate-knobs.env")
        with open(f, "w") as fh:
            fh.write("# tuning\nPT_GATE_SERIAL_POOL=3\nPT_GATE_HEAVY_PARALLEL=10\nPATH=/evil\nPT_GATE_X=a b\n")
        self.assertEqual(w.gate_knobs({"PT_GATE_HEAVY_PARALLEL": "8"}, path=f),
                         {"PT_GATE_HEAVY_PARALLEL": "10", "PT_GATE_SERIAL_POOL": "3"})

    def test_take_turns_restores_the_old_order(self):
        w.TAKE_TURNS = True
        try:
            a, b, g = "a" * 40, "b" * 40, "9" * 40
            self.put(self.q, f"3145-{a}", 2220)
            self.put(self.gq, g, 1440)
            self.put(self.q, f"3150-{b}", 600)
            self.assertEqual(self.drain(), [("pr", 3145, a), ("gate", g), ("pr", 3150, b)])
        finally:
            w.TAKE_TURNS = False

    def test_gates_and_heads_take_turns_when_both_wait(self):
        w.TAKE_TURNS = True
        self.addCleanup(setattr, w, "TAKE_TURNS", False)
        # Three PR heads queued before two gates: first come, first served ran all three PRs (~27 min each with
        # the whole suite) before either gate. Taking turns: PR, gate, PR, gate, PR.
        h = ["1" * 40, "2" * 40, "3" * 40]
        g = ["8" * 40, "9" * 40]
        for i, sha in enumerate(h):
            self.put(self.q, f"{3200 + i}-{sha}", 600 - i)
        for i, sha in enumerate(g):
            self.put(self.gq, sha, 300 - i)
        self.assertEqual(self.drain(), [("pr", 3200, h[0]), ("gate", g[0]), ("pr", 3201, h[1]), ("gate", g[1]),
                                        ("pr", 3202, h[2])])

    def test_a_feature_head_goes_ahead_of_older_regress_heads(self):
        r1, r2, f = "1" * 40, "2" * 40, "f" * 40
        for pr, sha, age in ((3161, r1, 900), (3162, r2, 800)):
            with open(self.put(self.q, f"{pr}-{sha}", age), "w") as fh:
                fh.write("regress")
            os.utime(os.path.join(self.q, f"{pr}-{sha}"), (self.now - age, self.now - age))
        self.put(self.q, f"3168-{f}", 100)          # a feature, queued last
        self.assertEqual(self.drain(), [("pr", 3168, f), ("pr", 3161, r1), ("pr", 3162, r2)])

    def test_a_regress_head_waiting_past_the_bound_goes_with_the_features_oldest_first(self):
        old, young, f = "1" * 40, "2" * 40, "f" * 40
        for pr, sha, age in ((3162, old, w.REGRESS_MAX_WAIT_S + 3600), (3189, young, 3600)):
            p = self.put(self.q, f"{pr}-{sha}", age)
            with open(p, "w") as fh:
                fh.write("regress")
            os.utime(p, (self.now - age, self.now - age))
        self.put(self.q, f"3196-{f}", 100)          # a feature, queued last
        # 3162 has waited past the bound: it runs first; 3189 (1 h) still waits behind the feature.
        self.assertEqual(self.drain(), [("pr", 3162, old), ("pr", 3196, f), ("pr", 3189, young)])

    def queued_as(self, name, age, words):
        p = self.put(self.q, name, age)
        with open(p, "w") as fh:
            fh.write(words)
        os.utime(p, (self.now - age, self.now - age))

    def test_a_regress_head_that_needs_no_lane_is_settled_at_once_ahead_of_older_heads(self):
        old, doc = "1" * 40, "2" * 40
        self.queued_as(f"3161-{old}", 9 * 3600, "regress")
        self.queued_as(f"4048-{doc}", 60, "regress")
        w.no_lane_of = lambda pr, sha: "3 .md file(s)" if pr == 4048 else None
        self.assertEqual(self.drain(), [("pr", 3161, old)])          # 4048 never took the lane
        r = json.load(open(os.path.join(self.res, f"{doc}.json")))
        self.assertEqual(r["state"], "success")
        self.assertIn("no lane run: only 3 .md file(s)", r["description"])
        self.assertLessEqual(len(r["description"]), 139)
        self.assertFalse(os.path.exists(os.path.join(self.q, f"4048-{doc}")))

    def test_a_feature_with_only_markdown_still_runs_its_named_tests(self):
        f = "f" * 40
        self.queued_as(f"4100-{f}", 60, "")
        asked = []
        w.no_lane_of = lambda pr, sha: asked.append(pr) or "1 .md file(s)"
        self.assertEqual(self.drain(), [("pr", 4100, f)])
        self.assertEqual(asked, [])

    def test_a_head_the_look_ahead_cannot_read_waits_its_turn_and_is_asked_again_later(self):
        r = "1" * 40
        self.queued_as(f"4200-{r}", 60, "regress")
        calls = []

        def boom(pr, sha):
            calls.append(pr)
            raise w.Infra("GitHub's merge of this head is not current")
        w.no_lane_of = boom
        self.assertFalse(w.settled_without_lane(4200, r, os.path.join(self.q, f"4200-{r}"), now=1000))
        self.assertFalse(w.settled_without_lane(4200, r, os.path.join(self.q, f"4200-{r}"), now=1000 + 60))
        self.assertEqual(calls, [4200])                                # not again within the retry window
        w.no_lane_of = lambda pr, sha: "1 .md file(s)"
        self.assertTrue(w.settled_without_lane(4200, r, os.path.join(self.q, f"4200-{r}"),
                                               now=1000 + w.TRIAGE_RETRY_S))

    def test_a_head_that_needs_the_lane_is_looked_at_once(self):
        r = "1" * 40
        self.queued_as(f"4300-{r}", 60, "regress")
        calls = []
        w.no_lane_of = lambda pr, sha: calls.append(pr)
        for t in (0, 10_000, 100_000):
            self.assertFalse(w.settled_without_lane(4300, r, os.path.join(self.q, f"4300-{r}"), now=t))
        self.assertEqual(calls, [4300])

    def test_a_bench_priority_head_runs_before_older_features_and_regress_heads(self):
        f, r, p = "f" * 40, "1" * 40, "2" * 40
        self.queued_as(f"3264-{f}", 12 * 3600, "")                         # a feature, waiting 12 h
        self.queued_as(f"3161-{r}", w.REGRESS_MAX_WAIT_S + 60, "regress")  # an old regress head
        self.queued_as(f"3317-{p}", 60, "prio")                            # labelled a minute ago
        self.assertEqual(self.drain(), [("pr", 3317, p), ("pr", 3264, f), ("pr", 3161, r)])

    def test_a_priority_regress_head_jumps_too(self):
        f, p = "f" * 40, "2" * 40
        self.queued_as(f"3264-{f}", 3600, "")
        self.queued_as(f"3380-{p}", 60, "regress prio")
        self.assertEqual(self.drain(), [("pr", 3380, p), ("pr", 3264, f)])

    def test_priority_heads_run_oldest_label_first(self):
        p1, p2, f = "1" * 40, "2" * 40, "f" * 40
        self.queued_as(f"3200-{f}", 5000, "")
        self.queued_as(f"3302-{p2}", 300, "prio")
        self.queued_as(f"3301-{p1}", 600, "prio")
        self.assertEqual(self.drain(), [("pr", 3301, p1), ("pr", 3302, p2), ("pr", 3200, f)])

    def test_a_waiting_release_gate_goes_before_priority_heads_too(self):
        # bench-priority orders PR heads among themselves; a release gate waits on none of them (#4170).
        p1, p2, g = "1" * 40, "2" * 40, "9" * 40
        self.queued_as(f"3301-{p1}", 600, "prio")
        self.queued_as(f"3302-{p2}", 500, "prio")
        self.put(self.gq, g, 550)
        self.assertEqual(self.drain(), [("gate", g), ("pr", 3301, p1), ("pr", 3302, p2)])

    # ── a head the controller stopped asking about is dropped (2026-11-18) ──

    def test_a_head_the_controller_stopped_asking_about_is_dropped_while_it_asks_about_others(self):
        closed, live = "c" * 40, "d" * 40
        self.put(self.q, f"3542-{closed}", 9000)
        self.put(self.q, f"3574-{live}", 600)
        self.put(self.poll, closed, 2 * 3600)          # last asked 2 h ago: the PR closed
        self.put(self.poll, live, 60)                  # asked a minute ago: the controller is alive
        self.assertEqual(self.drain(), [("pr", 3574, live)])
        r = json.load(open(os.path.join(self.res, closed + ".json")))
        self.assertEqual(r["state"], "error")
        self.assertIn("stopped asking", r["description"])

    def test_everything_runs_while_the_controller_is_quiet_and_unstamped_heads_are_kept(self):
        a, b, c = "a" * 40, "b" * 40, "e" * 40
        self.put(self.q, f"3300-{a}", 9000)
        self.put(self.q, f"3301-{b}", 600)
        self.put(self.poll, a, 2 * 3600)
        self.put(self.poll, b, 2 * 3600)               # nothing asked for 2 h: a GitHub outage, not two closed PRs
        self.assertEqual(self.drain(), [("pr", 3300, a), ("pr", 3301, b)])
        self.ran.clear()
        self.put(self.q, f"3302-{c}", 30)              # submitted in this pass: no stamp yet
        self.put(self.poll, "f" * 40, 10)              # the controller is alive
        self.assertEqual(self.drain(), [("pr", 3302, c)])

    def test_abandoned_reads_age_only_past_the_limit(self):
        now = time.time()
        self.put(self.poll, "1" * 40, 30 * 60)
        self.put(self.poll, "2" * 40, 61 * 60)
        self.put(self.poll, "3" * 40, 5)
        self.assertIsNone(w.abandoned("1" * 40, now=now))          # 30 min: a slow controller, not gone
        self.assertGreater(w.abandoned("2" * 40, now=now), 3600)
        self.assertIsNone(w.abandoned("9" * 40, now=now))          # never stamped

    # ── the place in line is the worker's, not the file's (2026-11-16) ──

    def test_touching_a_queue_file_after_the_worker_saw_it_does_not_move_it(self):
        a, b = "a" * 40, "b" * 40
        self.put(self.q, f"3300-{a}", 600)
        pb = self.put(self.q, f"3301-{b}", 300)
        w.pr_heads()                                     # the worker sees both: places taken
        os.utime(pb, (self.now - 9000, self.now - 9000))  # an agent backdates 3301 to jump the line
        self.assertEqual(self.drain(), [("pr", 3300, a), ("pr", 3301, b)])

    def test_a_new_head_of_a_queued_pr_keeps_the_prs_place_and_supersedes_the_old_one(self):
        a1, a2, b = "1" * 40, "2" * 40, "b" * 40
        self.put(self.q, f"3300-{a1}", 600)
        self.put(self.q, f"3301-{b}", 300)
        w.pr_heads()
        self.put(self.q, f"3300-{a2}", 0)                # pushed now: stamped now by the bridge
        self.assertEqual(self.drain(), [("pr", 3300, a2), ("pr", 3301, b)])
        self.assertEqual(json.load(open(os.path.join(self.res, a1 + ".json")))["state"], "error")  # superseded, not run

    def test_a_pr_with_nothing_queued_starts_again_at_the_back(self):
        a, a2, b = "a" * 40, "c" * 40, "b" * 40
        self.put(self.q, f"3300-{a}", 600)
        self.assertEqual(self.drain(), [("pr", 3300, a)])  # ran and left the queue
        w.mark_scan(self.now - 400, self.first)          # time passes: the last scan was 400 s ago
        self.put(self.q, f"3301-{b}", 300)
        self.put(self.q, f"3300-{a2}", 0)                # its next head, after it had its turn
        self.ran.clear()
        self.assertEqual(self.drain(), [("pr", 3301, b), ("pr", 3300, a2)])
        self.assertEqual([f for f in os.listdir(self.first) if not f.startswith(".")], [])  # no place kept

    def requeue_after(self, state):
        a, a2, b = "a" * 40, "c" * 40, "b" * 40
        self.put(self.q, f"3300-{a}", 600)
        self.put(self.q, f"3301-{b}", 300)
        def run_one(pr, sha, mode=""):
            self.ran.append(("pr", pr, sha))
            if pr == 3300 and sha == a:
                w.write_result(pr, sha, state, f"{state} for the test")
        w.run_one = run_one
        self.assertTrue(w.one_pass())                   # 3300 runs first and ends in `state`
        self.assertEqual(self.ran, [("pr", 3300, a)])
        w.pr_heads()                                    # a pass sees 3300 with nothing queued
        self.put(self.q, f"3300-{a2}", 0)               # the controller re-submits it (a new head here)
        self.ran.clear()
        return a2, b

    def test_an_infrastructure_error_keeps_the_prs_place_for_its_resubmit(self):
        a2, b = self.requeue_after("error")
        self.assertEqual(self.drain(), [("pr", 3300, a2), ("pr", 3301, b)])

    def test_a_failure_sends_the_prs_next_head_to_the_back(self):
        a2, b = self.requeue_after("failure")
        self.assertEqual(self.drain(), [("pr", 3301, b), ("pr", 3300, a2)])

    def test_a_hand_dated_new_head_cannot_take_a_place_before_the_previous_scan(self):
        a, b = "a" * 40, "b" * 40
        self.put(self.q, f"3300-{a}", 600)
        self.assertEqual([pr for _, pr, _, _ in w.pr_heads()], [3300])     # the scan that did not see 3301
        self.put(self.q, f"3301-{b}", 86400 * 3)                           # appears after it, dated 3 days back
        self.assertEqual([pr for _, pr, _, _ in w.pr_heads()], [3300, 3301])
        self.assertGreater(float(open(os.path.join(self.first, "3301")).read()), time.time() - 60)

    def test_the_first_scan_takes_mtimes_as_they_are(self):
        a = "a" * 40
        self.put(self.q, f"3300-{a}", 9000)
        w.pr_heads()
        self.assertLess(float(open(os.path.join(self.first, "3300")).read()), time.time() - 8000)

    def test_a_hold_runs_out(self):
        w.hold_place(3300, self.first, now=self.now - w.PLACE_HOLD_S - 1)
        open(os.path.join(self.first, "3300"), "w").write(f"{self.now - 9000:.3f}\n")
        w.forget_places(set(), self.first, now=self.now)
        self.assertEqual(sorted(os.listdir(self.first)), [])

    def test_with_no_head_waiting_the_gate_runs_and_with_no_gate_the_head_runs(self):
        g = "9" * 40
        self.put(self.gq, g, 60)
        self.assertEqual(self.drain(), [("gate", g)])
        self.ran.clear()
        self.put(self.q, "3145-" + "a" * 40, 60)
        self.assertEqual(self.drain(), [("pr", 3145, "a" * 40)])

    def test_an_older_head_of_a_pr_queued_again_leaves_the_queue_with_its_result_before_anything_runs(self):
        old, new, g = "0" * 40, "3" * 40, "9" * 40
        p_old = self.put(self.q, f"3145-{old}", 2340)   # 10:18
        self.put(self.gq, g, 2280)                      # older than the new head, younger than the old one
        self.put(self.q, f"3145-{new}", 2220)           # 10:20
        heads = w.pr_heads()
        self.assertEqual([s for _, _, s, _ in heads], [new])
        self.assertFalse(os.path.exists(p_old))
        self.assertEqual(w.result_state(old), "error")
        self.assertIn("superseded by 333333333", __import__("json").load(open(f"{self.res}/{old}.json"))["description"])
        # The dropped head no longer holds the gate back: the gate was queued before the head that runs.
        self.assertEqual(self.drain(), [("gate", g), ("pr", 3145, new)])

    def test_a_settled_head_leaves_and_a_retry_not_yet_due_holds_no_place(self):
        a, g = "a" * 40, "9" * 40
        p = self.put(self.q, f"3145-{a}", 600)
        w.write_result(3145, a, "success", "done")
        later = self.put(self.gq, g, 0)
        os.utime(later, (self.now + 1200, self.now + 1200))
        self.assertEqual(self.drain(), [])
        self.assertFalse(os.path.exists(p))


    def test_a_settled_head_queued_with_rerun_runs_again_and_its_old_verdict_is_kept_aside(self):
        a = "a" * 40
        p = self.put(self.q, f"3278-{a}", 600)
        open(p, "w").write("regress rerun")
        w.write_result(3278, a, "failure", "heavy/destructive: 1 failing")
        heads = w.pr_heads()
        self.assertEqual([s for _, _, s, _ in heads], [a])
        self.assertTrue(os.path.exists(p))
        self.assertIsNone(w.result_state(a))
        kept = [f for f in os.listdir(self.res) if f.startswith(f"{a}.json.prev-")]
        self.assertEqual(len(kept), 1)
        self.assertEqual(w.mode_of(p), "regress")

    def test_a_settled_head_queued_again_without_rerun_is_dropped_and_says_so(self):
        a = "b" * 40
        p = self.put(self.q, f"3278-{a}", 600)
        w.write_result(3278, a, "success", "done")
        said = []
        w.log = lambda *a: said.append(" ".join(map(str, a)))
        self.assertEqual(w.pr_heads(), [])
        self.assertFalse(os.path.exists(p))
        self.assertEqual(w.result_state(a), "success")
        self.assertTrue(any("queued again but already settled (success); dropped" in x for x in said), said)


class ProofExclude(unittest.TestCase):
    """A PR's edited checks leave main's light proof: they run from its own giga as named checks (#3670, 2026-11-21:
    the fix to main's web.cm_qr_link / web.contact_booking failed main's broken copies in its own light proof)."""

    def test_edited_checks_become_the_env_entry(self):
        self.assertEqual(w.proof_exclude_env(["web.cm_qr_link", "web.contact_booking"]),
                         ["PT_PROOF_EXCLUDE=web.cm_qr_link,web.contact_booking"])

    def test_no_edited_check_no_entry(self):
        self.assertEqual(w.proof_exclude_env([]), [])
        self.assertEqual(w.proof_exclude_env(None), [])

    def test_only_well_formed_ids_reach_the_bench_shell(self):
        self.assertEqual(w.proof_exclude_env(["web.cm_qr_link", "x;rm -rf /", "Web.Bad", "nodot", "a.b,c.d"]),
                         ["PT_PROOF_EXCLUDE=web.cm_qr_link"])
        self.assertEqual(w.proof_exclude_env(["$(id)", "a b.c"]), [])

    def test_the_pr_roll_passes_every_changed_check(self):
        src = open(os.path.join(os.path.dirname(__file__), "pr-dynamic-worker.py")).read()
        self.assertIn("*proof_exclude_env(exclude)", src)
        self.assertIn("exclude=changed)", src)

    def proof_exc(self, env, help_text="usage: --match M --exclude E"):
        """lane-roll.sh's own exclude block, run in bash against a giga.py whose --help prints help_text."""
        src = open(os.path.join(os.path.dirname(__file__), "..", "lane-roll.sh")).read()
        start = src.index('  ORGB="${PT_ORGB_CHECKS-')
        end = src.index("  fi\n", src.index('if [ -n "${PT_PROOF_EXCLUDE:-}" ]')) + len("  fi\n")
        with tempfile.TemporaryDirectory() as giga:
            with open(os.path.join(giga, "giga.py"), "w") as f:
                f.write(f"print({help_text!r})\n")
            script = f'GIGA={giga}\n' + src[start:end] + 'printf "<%s>" "${EXC[@]}"\n'
            r = subprocess.run(["bash", "-c", script], env={"PATH": os.environ["PATH"], **env},
                               capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ""

    def test_lane_roll_adds_the_prs_checks_to_the_org_b_exclusions(self):
        out = self.proof_exc({"PT_PROOF_EXCLUDE": "web.cm_qr_link,web.contact_booking"})
        self.assertTrue(out.startswith("<--exclude><node_share,"), out)
        self.assertTrue(out.endswith(",web.cm_qr_link,web.contact_booking>"), out)

    def test_lane_roll_unchanged_without_it(self):
        # The release gate never sets it: the proof keeps excluding only the org-B checks.
        self.assertEqual(self.proof_exc({}), "<--exclude><node_share,errors.capacity_refusal_names_resource,"
                                             "account.capacity_refusal_hides_hosts>")

    def test_lane_roll_with_no_org_b_list(self):
        self.assertEqual(self.proof_exc({"PT_ORGB_CHECKS": "", "PT_PROOF_EXCLUDE": "web.cm_qr_link"}),
                         "<--exclude><web.cm_qr_link>")

    def test_an_old_giga_without_exclude_runs_the_whole_proof(self):
        self.assertEqual(self.proof_exc({"PT_PROOF_EXCLUDE": "web.cm_qr_link"}, help_text="usage: run"), "<>")   # no --exclude at all


class FailureNote(unittest.TestCase):
    """The behind-main note is judged on what the lane rolled, the merge included (#3162, 2026-11-09)."""

    def fake_git(self, has_main, has_check):
        def g(*a, **_k):
            if a[0] == "merge-base":
                return subprocess.CompletedProcess(a, 0 if has_main else 1)
            if a[0] == "grep":   # main defines every check main's harness ran
                return subprocess.CompletedProcess(a, 0 if has_check or a[7] == "refs/heads/main" else 1)
            raise AssertionError(a)
        return g

    TEXT = "    FAIL lifecycle.events_timeline                    0.6s   GET /:id/events -> 404\n"

    def test_a_stale_merge_that_lacks_mains_new_check_says_behind_main(self):
        note = w.failure_note("failure", "FAIL proof git:d53cb8fa746f", "d53cb8fa746f", self.TEXT, self.fake_git(False, False))
        self.assertIn("behind main: 1 light check(s)", note)
        self.assertIn("events_timeline", note)
        self.assertIn("lane d53cb8fa7", note)

    def test_a_merge_that_has_main_keeps_its_failure(self):
        self.assertIsNone(w.failure_note("failure", "FAIL proof git:x", "abc123def456", self.TEXT, self.fake_git(True, False)))

    def test_no_note_unless_the_light_proof_failed(self):
        self.assertIsNone(w.failure_note("success", "PASS roll git:x", "abc", self.TEXT, self.fake_git(False, False)))
        self.assertIsNone(w.failure_note("failure", "PASS roll git:x", "abc", self.TEXT, self.fake_git(False, False)))

    # #3585 efe1382ee (2026-11-21): the roll log's tail, verbatim.
    MIGRATE = ("[migrate] 0197_vol_sources was renumbered after this database applied it (1794432453603 -> "
               "1795168207978); recorded at its new position instead of re-running it\n"
               '[migrate] 0196_sharedfs_volumes WAS SILENTLY SKIPPED: its "when" (1795168206978) is not above the '
               "ledger watermark (1795168208978), so drizzle never applied it (pg-core/dialect.cjs:64).\n"
               "[migrate] 1 of 190 migration(s) did not reach the ledger — the schema is NOT what this tree describes.\n"
               "[migrate] FAILED: 1 migration(s) did not reach the ledger; refusing to let the deploy swap onto a "
               "schema this tree does not describe. Fix the journal, or set PT_MIGRATE_ALLOW_SKIPPED=1 to override.\n")

    def no_git(self, *a, **_k):
        raise AssertionError(f"a migrate note needs no git: {a}")

    def test_a_skipped_migration_names_itself_and_the_fix(self):
        note = w.failure_note("failure", "FAIL exit 1", "dd86e219c71a", self.MIGRATE, self.no_git)
        self.assertIn("migration 0196_sharedfs_volumes skipped", note)
        self.assertIn('"when"', note)
        self.assertIn("lane dd86e219c", note)
        self.assertLessEqual(len(note), 139)   # a GitHub status description holds 140

    def test_any_other_migrate_refusal_quotes_its_reason(self):
        text = "[migrate] FAILED: relation \"sandboxes_x\" already exists\n"
        note = w.failure_note("failure", "FAIL exit 1", "abc123def456", text, self.no_git)
        self.assertIn('migrate refused (relation "sandboxes_x" already exists)', note)
        self.assertLessEqual(len(note), 139)

    def test_a_migrate_line_never_overrides_a_roll_that_passed(self):
        self.assertIsNone(w.migrate_note("PASS roll git:abc", "abc", self.MIGRATE))
        self.assertIsNone(w.failure_note("success", "FAIL exit 1", "abc", self.MIGRATE, self.no_git))


class BehindMainByFullId(unittest.TestCase):
    """2026-11-22 #3695 0d4019d50: main's new runners.switch failed on a head based before it, and "switch"
    elsewhere in that head's giga made the last-word grep call it present. Real git, full ids."""

    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.g = lambda *a: subprocess.run(["git", "-C", self.t.name, *a], capture_output=True, text=True, check=True).stdout.strip()
        self.g("init", "-q", "-b", "main")
        self.g("config", "user.email", "t@t"); self.g("config", "user.name", "t")
        os.makedirs(os.path.join(self.t.name, "verify/giga"))
        self.write("verify/giga/checks_volume.py", "@check('volume.switch_tier', 'volume')\n# switch the tier\n")
        self.g("add", "."); self.g("commit", "-qm", "base")
        self.head = self.g("rev-parse", "HEAD")
        self.write("verify/giga/checks_runners.py", '@check("runners.switch", "runners")\n')
        self.g("add", "."); self.g("commit", "-qm", "main adds runners.switch")
        self.saved = w.G
        w.G = self.t.name

    def tearDown(self):
        w.G = self.saved
        self.t.cleanup()

    def write(self, path, text):
        with open(os.path.join(self.t.name, path), "w") as f:
            f.write(text)

    def test_a_check_main_added_is_absent_on_an_older_head_even_when_its_last_word_appears(self):
        self.assertEqual(w.absent_on(self.head, ["runners.switch"]), ["runners.switch"])
        note = w.behind_main_note(self.head, "    FAIL runners.switch    0.0s   PUT ... -> 400\n")
        self.assertIn("behind main: 1 light check(s)", note)

    def test_a_check_the_head_declares_in_single_quotes_is_present(self):
        self.assertEqual(w.absent_on(self.head, ["volume.switch_tier"]), [])

    def test_an_id_main_does_not_name_literally_is_never_called_absent(self):
        self.assertEqual(w.absent_on(self.head, ["dynamic.case_17"]), [])


class BehindMainFull(unittest.TestCase):
    """A heavy/destructive failure on a check the rolled build does not define says behind main (#3198
    8157202a0, 2026-11-10: merge 4293ea0b0 on 99247143b ran main f46e75ff8's #3193 cache check without #3193)."""

    def fake_git(self, has_main, present=()):
        def g(*a, **_k):
            if a[0] == "merge-base":
                return subprocess.CompletedProcess(a, 0 if has_main else 1)
            if a[0] == "grep":
                return subprocess.CompletedProcess(a, 0 if a[7] == "refs/heads/main" or a[4].strip('"') in present else 1)
            raise AssertionError(a)
        return g

    NEW = ["volume.deep.catalog_cache_same_bytes_two_volumes"]

    def test_a_build_without_the_feature_its_failing_check_tests_is_told_to_update(self):
        note = w.behind_main_full_note("4293ea0b09ec", self.NEW, self.fake_git(False))
        self.assertIn("behind main: 1 heavy/destructive check(s)", note)
        self.assertIn("catalog_cache_same_bytes_two_volumes", note)
        self.assertIn("update the branch", note)
        self.assertNotIn("pass on the reference", note)

    def test_a_failure_on_a_check_the_build_defines_stays_the_prs(self):
        self.assertIsNone(w.behind_main_full_note("4293ea0b09ec", self.NEW + ["concurrency.burst_20_admitted_or_refused_cleanly"],
                                                  self.fake_git(False, present=("concurrency.burst_20_admitted_or_refused_cleanly",))))
        self.assertIsNone(w.behind_main_full_note("4293ea0b09ec", self.NEW,
                                                  self.fake_git(False, present=("volume.deep.catalog_cache_same_bytes_two_volumes",))))

    def test_a_build_that_has_main_owns_its_heavy_failures(self):
        self.assertIsNone(w.behind_main_full_note("21fe0c6bc198", self.NEW, self.fake_git(True)))
        self.assertIsNone(w.behind_main_full_note("21fe0c6bc198", [], self.fake_git(False)))


class StaleMerge(unittest.TestCase):
    """A failure on a merge into an older main is re-submitted, not blamed on the head (#3206, 2026-11-10)."""
    HEAD, MERGE = "f87f711cb" + "0" * 31, "57e529191" + "0" * 31
    OLD, NOW = "4c8ca9086" + "0" * 31, "3f87ba13b" + "0" * 31

    def test_a_failure_on_an_older_main_becomes_an_error_that_names_both_mains(self):
        note = w.stale_merge_note("failure", self.MERGE, self.HEAD, self.OLD, self.NOW)
        self.assertIn("ran on a merge with main 4c8ca9086, main is now 3f87ba13b", note)
        self.assertIn("re-submitted", note)

    def test_a_pass_a_current_main_or_the_bare_head_is_left_alone(self):
        self.assertIsNone(w.stale_merge_note("success", self.MERGE, self.HEAD, self.OLD, self.NOW))
        self.assertIsNone(w.stale_merge_note("failure", self.MERGE, self.HEAD, self.NOW, self.NOW))
        self.assertIsNone(w.stale_merge_note("failure", self.HEAD, self.HEAD, None, self.NOW))
        self.assertIsNone(w.stale_merge_note("failure", self.MERGE, self.HEAD, None, self.NOW))
        self.assertIsNone(w.stale_merge_note("failure", self.MERGE, self.HEAD, self.OLD, ""))

    def test_a_head_is_sent_back_for_a_fresh_merge_once_then_its_failure_stands(self):
        # #3578 (2026-11-19): four runs, the same failure each time, each discarded because main had moved.
        import tempfile
        saved = w.RES
        with tempfile.TemporaryDirectory() as r:
            w.RES = r
            try:
                self.assertFalse(w.resent_for_stale_merge(self.HEAD))           # first failure: sent back
                note = w.stale_merge_note("failure", self.MERGE, self.HEAD, self.OLD, self.NOW)
                with open(f"{r}/{self.HEAD}.json.prev-error", "w") as f:        # the bridge re-queues it
                    json.dump({"state": "error", "description": note + "x FAIL"}, f)
                self.assertTrue(w.resent_for_stale_merge(self.HEAD))            # second: the failure stands
                with open(f"{r}/{self.HEAD}.json.prev-error", "w") as f:        # an infra error is not one
                    json.dump({"state": "error", "description": "⚠️ lane busy: retried"}, f)
                self.assertFalse(w.resent_for_stale_merge(self.HEAD))
                with open(f"{r}/{self.HEAD}.json.prev-error", "w") as f:
                    f.write("{not json")
                self.assertFalse(w.resent_for_stale_merge(self.HEAD))
            finally:
                w.RES = saved

    def test_the_main_parent_is_the_first_of_two(self):
        class R:
            def __init__(self, out): self.stdout = out
        old = w.git
        try:
            w.git = lambda *a, **k: R(f"tree {'a' * 40}\nparent {self.OLD}\nparent {self.HEAD}\nauthor x\n")
            self.assertEqual(w.merge_main_parent(self.MERGE), self.OLD)
            w.git = lambda *a, **k: R(f"tree {'a' * 40}\nparent {self.OLD}\nauthor x\n")
            self.assertIsNone(w.merge_main_parent(self.MERGE))
        finally:
            w.git = old


class BridgeKeepsPlace(unittest.TestCase):
    def test_a_resubmit_keeps_a_queued_entrys_mtime_and_a_new_one_is_queued(self):
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-bridge.sh")).read()
        with tempfile.TemporaryDirectory() as t:
            q, gq = os.path.join(t, "q"), os.path.join(t, "gq")
            body = (src.replace("/var/lib/pr-dynamic/queue", q).replace("/var/lib/release-gate/queue", gq)
                    .replace("/var/lib/pr-dynamic/results", t + "/r").replace("/var/lib/release-gate/results", t + "/gr"))
            self.assertNotEqual(body, src)
            script = os.path.join(t, "bridge.sh")
            open(script, "w").write(body)
            sha = "a" * 40
            run = lambda *a: subprocess.run(["/bin/bash", script, *a], capture_output=True, text=True,
                                            env={**os.environ, "SSH_ORIGINAL_COMMAND": " ".join(a)})
            for verb, path in ((["submit", "3145", sha], os.path.join(q, f"3145-{sha}")),
                               (["gate-submit", sha], os.path.join(gq, sha))):
                r = run(*verb)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
                os.utime(path, (1_000_000, 1_000_000))
                run(*verb)
                self.assertEqual(os.stat(path).st_mtime, 1_000_000)
            later = time.time() + 1200                       # a retry the worker scheduled 20 min out
            os.utime(os.path.join(gq, sha), (later, later))
            run("gate-submit", sha)
            self.assertLess(os.stat(os.path.join(gq, sha)).st_mtime, time.time() + 5)


    def test_a_new_head_is_stamped_now_newer_than_every_queued_head_of_its_pr(self):
        # 2026-11-15 the bridge stamped a new head with the PR's oldest queued time + 1 s, so a third head tied
        # with the second (#3469 889227bff / f5353706b at 22:56:17) and neither superseded the other.
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-bridge.sh")).read()
        with tempfile.TemporaryDirectory() as t:
            q = os.path.join(t, "q")
            body = (src.replace("/var/lib/pr-dynamic/queue", q).replace("/var/lib/release-gate/queue", t + "/gq")
                    .replace("/var/lib/pr-dynamic/results", t + "/r").replace("/var/lib/release-gate/results", t + "/gr"))
            script = os.path.join(t, "bridge.sh")
            open(script, "w").write(body)
            run = lambda *a: subprocess.run(["/bin/bash", script, *a], capture_output=True, text=True,
                                            env={**os.environ, "SSH_ORIGINAL_COMMAND": " ".join(a)})
            h1, h2, h3 = "1" * 40, "2" * 40, "3" * 40
            run("submit", "3469", h1)
            os.utime(os.path.join(q, f"3469-{h1}"), (1_000_000, 1_000_000))   # queued long ago
            run("submit", "3469", h2)
            os.utime(os.path.join(q, f"3469-{h2}"), (1_000_001, 1_000_001))   # the old rule's oldest + 1
            before = time.time() - 1
            run("submit", "3469", h3)
            m3 = os.stat(os.path.join(q, f"3469-{h3}")).st_mtime
            self.assertGreater(m3, before)                                   # now, not oldest + 1
            self.assertEqual(w.superseded(3469, h2, q), h3)
            self.assertEqual(w.superseded(3469, h1, q), h3)
            self.assertIsNone(w.superseded(3469, h3, q))


class BridgeKeepsSupersededHeadsSettled(unittest.TestCase):
    def test_a_superseded_head_is_not_queued_again_but_an_infra_error_is(self):
        # 2026-11-16 #3490: the worker dropped 1c77720e6 as superseded; a controller pass that had read the PR before
        # the push re-submitted it, the bridge queued it as new (newest file), and the real head 0c8adedbf was
        # cancelled at roll time as "superseded by 1c77720e6".
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-bridge.sh")).read()
        with tempfile.TemporaryDirectory() as t:
            q, r = os.path.join(t, "q"), os.path.join(t, "r")
            body = (src.replace("/var/lib/pr-dynamic/queue", q).replace("/var/lib/release-gate/queue", t + "/gq")
                    .replace("/var/lib/pr-dynamic/results", r).replace("/var/lib/release-gate/results", t + "/gr"))
            script = os.path.join(t, "bridge.sh")
            open(script, "w").write(body)
            run = lambda *a: subprocess.run(["/bin/bash", script, *a], capture_output=True, text=True,
                                            env={**os.environ, "SSH_ORIGINAL_COMMAND": " ".join(a)})
            old, real, infra = "1" * 40, "2" * 40, "3" * 40
            os.makedirs(r)
            saved = w.RES
            try:
                w.RES = r
                w.write_result(3490, old, "error", f"superseded by {real[:9]} (queued after it): not run")
                w.write_result(3491, real, "error", f"#3491 moved to {infra[:9]}: this head is no longer the PR's")
                w.write_result(3492, infra, "error", "⚠️ lane run did not happen (lane busy): resubmitted in 20 min")
            finally:
                w.RES = saved
            out = run("submit", "3490", old)
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertIn('"submitted":false', out.stdout)
            self.assertFalse(os.path.exists(os.path.join(q, f"3490-{old}")))
            self.assertTrue(os.path.exists(os.path.join(r, f"{old}.json")))          # still settled
            self.assertIn('"submitted":false', run("submit", "3491", real).stdout)
            out = run("submit", "3492", infra)                                       # an infra error re-queues
            self.assertIn('"submitted":true', out.stdout)
            self.assertTrue(os.path.exists(os.path.join(q, f"3492-{infra}")))
            self.assertFalse(os.path.exists(os.path.join(r, f"{infra}.json")))


class Lifecycle(unittest.TestCase):
    PERF = {"client": {"create": {"n": 10, "p50": 704, "p90": 762}, "exec1": {"n": 10, "p50": 58, "p90": 65},
                       "stop": {"n": 10, "p50": 513, "p90": 592}, "start": {"n": 10, "p50": 285, "p90": 338},
                       "exec2": {"n": 0, "p50": None}},
            "cp": {"create-timing": {"total": 67, "_n": 10}, "start-timing": {"total": 263, "_n": 10}},
            "host_commands": {"sandbox.create": {"exec_p50": 599, "n": 10}}, "errors": []}

    def test_a_lane_perf_result_becomes_the_reports_lifecycle_rows(self):
        with tempfile.TemporaryDirectory() as t:
            p = os.path.join(t, "perf.json")
            open(p, "w").write(__import__("json").dumps(self.PERF))
            r = w.perf_of(p)
            self.assertEqual(r["create"], {"p50": 704, "p90": 762, "n": 10})
            self.assertEqual(r["start"]["p50"], 285)
            self.assertNotIn("exec2", r)                     # nothing measured: no row, never a zero
            self.assertEqual((r["cp_create"]["p50"], r["cp_start"]["p50"], r["host_create"]["p50"]), (67, 263, 599))
            self.assertNotIn("_errors", r)

    def test_a_probe_that_did_not_run_gives_none(self):
        with tempfile.TemporaryDirectory() as t:
            self.assertIsNone(w.perf_of(os.path.join(t, "perf.json")))
            p = os.path.join(t, "bad.json")
            open(p, "w").write("lane-perf failed")
            self.assertIsNone(w.perf_of(p))

    def test_pr_steps_run_lane_perf_first_with_giga_prs_own_keys(self):
        s = w.prd.steps_script("/x/head/verify/giga", ["lifecycle.delete_twice_then_404"], "/x/out",
                               perf={"script": "/opt/w/lane-perf.py", "giga": "/x/main/verify/giga", "cycles": 10})
        self.assertLess(s.index("lane-perf.py"), s.index("--check lifecycle.delete_twice_then_404"))
        self.assertLess(s.index("netem delay"), s.index("lane-perf.py"))     # at prod's DB round trip
        self.assertIn("LANE_CP_KEY=/etc/giga-pr/lane_cp_ed25519", s)
        self.assertNotIn("/root/", s)
        self.assertIn("> /x/out/perf.json", s)
        self.assertNotIn("lane-perf", w.prd.steps_script("/g", ["a.b"], "/o"))


class RegressMode(unittest.TestCase):
    def test_the_queue_file_says_regress_and_anything_else_is_a_feature(self):
        with tempfile.TemporaryDirectory() as t:
            for body, want in (("regress", "regress"), ("", ""), ("regress\n", "regress"), ("other", ""),
                               ("regress rerun", "regress"), ("rerun", "")):
                p = os.path.join(t, "3154-" + "a" * 40)
                open(p, "w").write(body)
                self.assertEqual(w.mode_of(p), want)
            self.assertEqual(w.mode_of(os.path.join(t, "missing")), "")

    def test_a_head_with_no_named_check_runs_only_in_regress_mode(self):
        calls = []
        saved = {k: getattr(w, k) for k in ("superseded", "write_result", "fetch", "named_checks", "git", "sh", "stage", "merge_of", "changed_files")}
        try:
            w.superseded = lambda pr, sha: None
            w.merge_of = lambda pr, sha: None
            w.changed_files = lambda tested, head: ["apps/api/src/x.ts"]
            w.write_result = lambda pr, sha, state, desc, **k: calls.append((state, desc))
            w.fetch = lambda pr, sha: sha
            w.named_checks = lambda pr, sha: ([], "evidence/3154-x.json")
            class Stop(Exception):
                pass
            def stop(*a, **k):
                raise Stop()
            w.git = stop                    # the first step after the named-check rule
            w.run_one(3154, "a" * 40)
            self.assertEqual(calls[-1][0], "failure")      # a feature must name its dynamic test
            calls.clear()
            with self.assertRaises(Stop):
                w.run_one(3154, "a" * 40, "regress")       # regress goes on to the lane run
            self.assertNotIn("failure", [c[0] for c in calls])
        finally:
            for k, v in saved.items():
                setattr(w, k, v)

    def test_a_regress_run_says_what_it_ran(self):
        ok, desc, _, proof = w.prd.summarize("PASS roll git:aaaaaaaaaaaa; giga: 158 pass, 0 fail, 0 error, 6 skip; ch_round: PASS",
                                             {}, [], "a" * 40, 0)
        self.assertTrue(ok)
        self.assertIn("light suite + lifecycle (no named check)", desc)
        self.assertEqual(proof, "light 158/158")

    def test_the_bridge_writes_regress_into_the_queue_file_and_refuses_another_word(self):
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-bridge.sh")).read()
        with tempfile.TemporaryDirectory() as t:
            body = (src.replace("/var/lib/pr-dynamic/queue", t + "/q").replace("/var/lib/release-gate/queue", t + "/gq")
                    .replace("/var/lib/pr-dynamic/results", t + "/r").replace("/var/lib/release-gate/results", t + "/gr"))
            script = os.path.join(t, "bridge.sh")
            open(script, "w").write(body)
            run = lambda c: subprocess.run(["/bin/bash", script], capture_output=True, text=True,
                                           env={**os.environ, "SSH_ORIGINAL_COMMAND": c})
            a, b = "a" * 40, "b" * 40
            self.assertEqual(run(f"submit 3154 {a} regress").returncode, 0)
            self.assertEqual(open(f"{t}/q/3154-{a}").read(), "regress")
            self.assertEqual(run(f"submit 3141 {b}").returncode, 0)
            self.assertEqual(open(f"{t}/q/3141-{b}").read(), "")
            self.assertEqual(run(f"submit 3154 {b} rm").returncode, 2)
            self.assertEqual(run(f"submit 3154 {b} regress extra").returncode, 2)
            self.assertEqual(sorted(os.listdir(f"{t}/q")), [f"3141-{b}", f"3154-{a}"])   # no temp file left

    def test_the_bridge_writes_prio_and_adds_it_to_a_queued_head_in_place(self):
        import subprocess
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic-bridge.sh")).read()
        with tempfile.TemporaryDirectory() as t:
            body = (src.replace("/var/lib/pr-dynamic/queue", t + "/q").replace("/var/lib/release-gate/queue", t + "/gq")
                    .replace("/var/lib/pr-dynamic/results", t + "/r").replace("/var/lib/release-gate/results", t + "/gr"))
            script = os.path.join(t, "bridge.sh")
            open(script, "w").write(body)
            run = lambda c: subprocess.run(["/bin/bash", script], capture_output=True, text=True,
                                           env={**os.environ, "SSH_ORIGINAL_COMMAND": c})
            a, b, c = "a" * 40, "b" * 40, "c" * 40
            self.assertEqual(run(f"submit 3264 {a} prio").returncode, 0)
            self.assertEqual(open(f"{t}/q/3264-{a}").read(), "prio")
            self.assertEqual(run(f"submit 3380 {b} prio regress").returncode, 0)
            self.assertEqual(open(f"{t}/q/3380-{b}").read(), "regress prio")
            # Queued earlier without the label, with a hand-written rerun: the label adds prio, keeps the rest and
            # the place in the queue.
            self.assertEqual(run(f"submit 3241 {c} regress").returncode, 0)
            with open(f"{t}/q/3241-{c}", "w") as fh:
                fh.write("regress rerun")
            os.utime(f"{t}/q/3241-{c}", (1_700_000_000, 1_700_000_000))
            self.assertEqual(run(f"submit 3241 {c} regress prio").returncode, 0)
            self.assertEqual(open(f"{t}/q/3241-{c}").read(), "regress rerun prio")
            self.assertEqual(os.stat(f"{t}/q/3241-{c}").st_mtime, 1_700_000_000)
            # Asking again changes nothing; repeated or unknown words are refused.
            self.assertEqual(run(f"submit 3241 {c} regress prio").returncode, 0)
            self.assertEqual(open(f"{t}/q/3241-{c}").read(), "regress rerun prio")
            self.assertEqual(run(f"submit 3264 {a} prio prio").returncode, 2)
            self.assertEqual(run(f"submit 3264 {a} prio rerun").returncode, 2)
            self.assertEqual(run(f"submit 3264 {a} regress regress").returncode, 2)
            self.assertEqual(sorted(os.listdir(f"{t}/q")), [f"3241-{c}", f"3264-{a}", f"3380-{b}"])
            # The worker reads both words.
            self.assertTrue(w.prio_of(f"{t}/q/3380-{b}"))
            self.assertEqual(w.mode_of(f"{t}/q/3380-{b}"), "regress")
            self.assertTrue(w.prio_of(f"{t}/q/3264-{a}"))
            self.assertEqual(w.mode_of(f"{t}/q/3264-{a}"), "")


class MergeOf(unittest.TestCase):
    """The lane rolls what CI tests: the PR's merge into main, when GitHub's merge ref is this head's."""
    HEAD, BASE, M = "a" * 40, "b" * 40, "c" * 40

    def fake(self, fetch_rc=0, merge=None, parents=None):
        merge = self.M if merge is None else merge
        parents = [self.BASE, self.HEAD] if parents is None else parents
        calls = []
        class R:
            def __init__(self, rc=0, out=""):
                self.returncode, self.stdout, self.stderr = rc, out, ""
        def git(*a, **k):
            calls.append(a)
            if a[0] == "fetch":
                return R(fetch_rc)
            if a[0] == "rev-parse":
                return R(0, merge + "\n")
            if a[0] == "cat-file":
                return R(0, "tree " + "d" * 40 + "\n" + "".join(f"parent {p}\n" for p in parents) + "author x\n\nmsg\n")
            return R(1)
        return git, calls

    def run_with(self, git):
        saved = w.git
        w.git = git
        try:
            return w.merge_of(3167, self.HEAD)
        finally:
            w.git = saved

    def test_a_current_merge_is_rolled(self):
        git, calls = self.fake()
        self.assertEqual(self.run_with(git), self.M)
        self.assertIn("+refs/pull/3167/merge:refs/prmerge/3167", calls[0])

    def test_a_merge_of_an_older_head_or_a_conflict_falls_back_to_the_head(self):
        self.assertIsNone(self.run_with(self.fake(parents=[self.BASE, "e" * 40])[0]))   # GitHub not caught up
        self.assertIsNone(self.run_with(self.fake(parents=[self.BASE])[0]))             # not a merge
        self.assertIsNone(self.run_with(self.fake(fetch_rc=128)[0]))                    # no merge ref (conflict)
        self.assertIsNone(self.run_with(self.fake(merge="not-a-sha")[0]))

    def test_the_superseded_guard_names_the_heads_queue_entry_when_a_merge_rolls(self):
        import inspect
        src = inspect.getsource(w.roll)
        self.assertIn('f"{Q}/{pr}-{head or sha}"', src)
        run = inspect.getsource(w.run_one)
        self.assertIn("roll(tested, bundle, proof, steps, f\"cont-prdyn-{pr}-{sha[:12]}\", pr=pr, head=sha, exclude=changed)", run)


class FetchWithoutPullHead(unittest.TestCase):
    """GitHub lost refs/pull/3627/head (2026-11-19..22): the worker fetches the head by its sha, on real git."""

    def setUp(self):
        import subprocess
        self.t = tempfile.TemporaryDirectory()
        self.origin, self.mirror = os.path.join(self.t.name, "origin"), os.path.join(self.t.name, "mirror")
        self.g = lambda d, *a: subprocess.run(["git", "-C", d, *a], capture_output=True, text=True, check=True).stdout.strip()
        os.makedirs(self.origin)
        self.g(self.origin, "init", "-q", "-b", "main")
        self.g(self.origin, "config", "user.email", "t@t"); self.g(self.origin, "config", "user.name", "t")
        self.g(self.origin, "config", "uploadpack.allowFilter", "true")             # as GitHub
        self.g(self.origin, "config", "uploadpack.allowReachableSHA1InWant", "true")  # as GitHub
        open(os.path.join(self.origin, "a.txt"), "w").write("one\n")
        self.g(self.origin, "add", "."); self.g(self.origin, "commit", "-qm", "base")
        self.g(self.origin, "branch", "prod")
        self.g(self.origin, "checkout", "-qb", "fix/x")
        open(os.path.join(self.origin, "pr.txt"), "w").write("pr\n")
        self.g(self.origin, "add", "."); self.g(self.origin, "commit", "-qm", "pr")
        self.head = self.g(self.origin, "rev-parse", "HEAD")
        self.g(self.origin, "checkout", "-q", "main")
        os.makedirs(self.mirror)
        self.g(self.mirror, "init", "-q")
        self.g(self.mirror, "remote", "add", "origin", "file://" + self.origin)
        self.saved = (w.G, w.log)
        w.G, self.logged = self.mirror, []
        w.log = self.logged.append

    def tearDown(self):
        w.G, w.log = self.saved
        self.t.cleanup()

    def test_no_pull_head_fetches_the_head_by_its_sha(self):
        self.assertEqual(w.fetch(3627, self.head), self.head)
        self.assertTrue(any("no refs/pull/3627/head" in m for m in self.logged))
        self.assertEqual(self.g(self.mirror, "rev-parse", "refs/heads/main"), self.g(self.origin, "rev-parse", "main"))

    def test_the_pull_head_still_wins_so_a_moved_pr_reads_as_moved(self):
        self.g(self.origin, "update-ref", "refs/pull/3627/head", self.head)
        older = self.g(self.origin, "rev-parse", "main")
        self.assertEqual(w.fetch(3627, older), self.head)
        self.assertEqual(self.logged, [])

    def test_any_other_fetch_failure_is_still_infrastructure(self):
        self.g(self.mirror, "remote", "set-url", "origin", "file://" + self.t.name + "/nowhere")
        with self.assertRaises(w.Infra):
            w.fetch(3627, self.head)

    def test_a_missing_pull_head_with_no_sha_is_infrastructure(self):
        with self.assertRaises(w.Infra):
            w.fetch(3627, "not-a-sha")


class MergeOntoMain(unittest.TestCase):
    """GitHub's merge ref on an older main: the worker merges the head onto current main itself (2026-11-12 loop)."""

    def setUp(self):
        import subprocess
        self.t = tempfile.TemporaryDirectory()
        self.saved = w.G
        w.G = self.t.name
        self.run = lambda *a: subprocess.run(["git", "-C", self.t.name, *a], capture_output=True, text=True, check=True).stdout.strip()
        self.run("init", "-q", "-b", "main")
        self.run("config", "user.email", "t@t"); self.run("config", "user.name", "t")
        open(os.path.join(self.t.name, "a.txt"), "w").write("one\ntwo\n")
        self.run("add", "."); self.run("commit", "-qm", "base")
        self.base = self.run("rev-parse", "HEAD")

    def tearDown(self):
        w.G = self.saved
        self.t.cleanup()

    def commit(self, name, text, parent):
        self.run("checkout", "-q", parent)
        open(os.path.join(self.t.name, name), "w").write(text)
        self.run("add", "."); self.run("commit", "-qm", name)
        return self.run("rev-parse", "HEAD")

    def test_a_head_merges_onto_a_main_that_moved(self):
        head = self.commit("pr.txt", "pr\n", self.base)
        main = self.commit("main.txt", "main\n", self.base)
        commit, why = w.merge_onto_main(3281, head, main)
        self.assertIsNone(why)
        parents = self.run("show", "-s", "--format=%P", commit).split()
        self.assertEqual(parents, [main, head])
        files = set(self.run("ls-tree", "--name-only", commit).split())
        self.assertEqual(files, {"a.txt", "pr.txt", "main.txt"})

    def test_a_conflict_is_reported_not_built(self):
        head = self.commit("a.txt", "one\nPR\n", self.base)
        main = self.commit("a.txt", "one\nMAIN\n", self.base)
        self.assertEqual(w.merge_onto_main(3281, head, main), (None, "conflict"))

    def test_not_a_sha_builds_nothing(self):
        self.assertEqual(w.merge_onto_main(3281, "HEAD", "main")[1], "not a sha")

    def test_run_one_builds_the_merge_only_when_githubs_is_on_an_older_main(self):
        import inspect
        src = inspect.getsource(w.run_one)
        self.assertIn("base != main_now", src)
        self.assertIn("merge_onto_main(pr, sha, main_now)", src)
        self.assertIn('write_result(pr, sha, "failure", f"❌ conflicts with main', src)


class TestedYourChange(unittest.TestCase):
    """2026-11-12: #3287's race fix passed one lane run; nothing said whether a check had exercised its change."""
    prd = w.prd

    def test_categories_come_from_code_and_paths_not_comments(self):
        diff = ("--- a/apps/api/src/api/hosts.ts\n+++ b/apps/api/src/api/hosts.ts\n"
                "+    if (snapRow) await tx.insert(snapshots).values(snapRow).onConflictDoNothing();\n"
                "+    const { snapshotMeterFields } = await import('../snapshotMetering');\n"
                "+// the status page's snapshot of the volumes section\n")
        self.assertEqual(self.prd.relevant_categories(diff), [("snapshot", ["snapshot", "snapshots"])])

    def test_a_path_alone_is_enough_and_a_single_stray_word_is_not(self):
        self.assertEqual(self.prd.relevant_categories("--- a/apps/api/src/vol/mounts.ts\n+++ b/apps/api/src/vol/mounts.ts\n+x = 1\n")[0][0], "volume")
        self.assertEqual(self.prd.relevant_categories("--- a/x.ts\n+++ b/x.ts\n+const egress = 1\n"), [])

    def test_ambiguous_words_match_nothing(self):
        # "terminal admission" (#3250) is not a pty; an HMAC "secret" is not the org secrets API.
        self.assertEqual(self.prd.relevant_categories("+++ b/a.ts\n+const terminal = secret;\n+const terminal2 = secret;\n"), [])

    def test_steps_repeat_the_category_checks_from_the_prs_own_giga(self):
        s = self.prd.steps_script("/g/head", [], "/out", full="/g/main", relevant=[("snapshot", ["snapshot"])])
        lines = s.splitlines()
        rel = next(i for i, l in enumerate(lines) if l.startswith("REL=$("))
        self.assertEqual(lines[rel - 1], "cd /g/head")   # the PR's own checks (#3291 fixed one); the full suite stays on main's
        self.assertIn("cats=',snapshot,'", s)
        self.assertIn("--out /out/relevant.jsonl", s)
        self.assertIn(f"seq {self.prd.RELEVANT_REPEATS}", s)
        self.assertNotIn("relevant.jsonl", self.prd.steps_script("/g/head", [], "/out", full="/g/main"))

    def test_the_summary_counts_passes_per_check(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "relevant.jsonl"), "w") as f:
                for st in ("pass", "pass", "fail"):
                    f.write(json.dumps({"check": "snapshot.list_and_delete", "status": st}) + "\n")
                f.write(json.dumps({"check": "snapshot.fork", "status": "skip"}) + "\n")
            r = w.relevant_summary(d, [("snapshot", ["snapshot"])])
        self.assertEqual(r["checks"], {"snapshot.list_and_delete": [2, 3]})
        self.assertEqual((r["pass"], r["runs"], r["categories"]), (2, 3, ["snapshot"]))
        self.assertEqual(w.relevant_summary("/nonexistent", [])["categories"], [])   # said, not left out

    def test_the_status_line_carries_the_shortest_your_change_that_fits(self):
        desc = "✅ light suite + lifecycle (no named check) · light 167/167 · heavy+destructive 98/99 · lane 1b69e3bfb"
        rel = {"categories": ["files", "volume", "exec"], "pass": 36, "runs": 36}
        out = w.with_your_change(desc, rel)
        self.assertIn("· your change: files+2 36/36 · lane 1b69e3bfb", out)    # #3300: the long form was 140
        self.assertLessEqual(len(out), 139)
        long = "x" * 100 + " · lane 1b69e3bfb"     # 117: the long tag (29) does not fit, the short one (20) does
        self.assertIn("· your change 36/36 · lane", w.with_your_change(long, rel))
        self.assertEqual(w.with_your_change("y" * 130 + " · lane 1b69e3bfb", rel), "y" * 130 + " · lane 1b69e3bfb")

    def test_the_diff_leaves_tests_out(self):
        calls = []
        class R:
            returncode, stdout = 0, "diff"
        saved = w.git
        w.git = lambda *a, **k: calls.append(a) or R()
        try:
            self.assertEqual(w.pr_diff("h" * 40, "h" * 40, ["a.int.test.ts", "b_test.go", "c.test.ts", "verify/giga/test_x.py"]), "")
            w.pr_diff("h" * 40, "h" * 40, ["apps/api/src/x.ts", "apps/api/src/x.test.ts"])
        finally:
            w.git = saved
        self.assertEqual(calls[-1][-1], "apps/api/src/x.ts")
        self.assertNotIn("apps/api/src/x.test.ts", calls[-1])

    def test_edited_checks_read_only_giga_check_files(self):
        calls = []
        class R:
            def __init__(self, out):
                self.returncode, self.stdout = 0, out
        src = '@check("files.deep.cap", "files")\ndef cap(ctx):\n    return 1\n'
        def fake(*a, **k):
            calls.append(a)
            if a[0] == "diff":
                return R("--- a/verify/giga/checks_x.py\n+++ b/verify/giga/checks_x.py\n@@ -3 +3 @@\n")
            return R(src)
        saved = w.git
        w.git = fake
        try:
            self.assertEqual(w.pr_changed_checks("h" * 40, "h" * 40, ["apps/api/src/x.ts", "verify/giga/test_x.py"]), [])
            self.assertEqual(calls, [], "no giga checks file: no git call")
            self.assertEqual(w.pr_changed_checks("h" * 40, "h" * 40, ["verify/giga/checks_x.py", "verify/giga/test_x.py"]),
                             ["files.deep.cap"])
        finally:
            w.git = saved
        self.assertNotIn("verify/giga/test_x.py", calls[0])

    def test_a_light_only_pr_has_no_relevant_change(self):
        # #3282: evidence/pr_report.py prints 'volume', 'resume', 'exec'; none of it ships in the product
        saved = w.git
        w.git = lambda *a, **k: (_ for _ in ()).throw(AssertionError("no diff for light-only files"))
        try:
            self.assertEqual(w.pr_diff("h" * 40, "h" * 40, ["evidence/pr_report.py", "docs/x.md", ".github/workflows/a.yml",
                                                           "infra/ci/pr_dynamic_controller.py", "research_notes/n.py"]), "")
        finally:
            w.git = saved


    def test_the_website_is_not_an_api_area(self):
        # #3329 (web-only): CSS grid-template-columns and the card copy's 'Daytona', 'E2B', 'preview' chose
        # template, compat and network; 36 API check runs tested nothing the PR changed
        web = ("--- a/apps/web/app/contact/contact.css\n+++ b/apps/web/app/contact/contact.css\n@@ -0,0 +1,2 @@\n"
               "+.cm-grid { display: grid; grid-template-columns: 1fr 1fr; }\n+.cm-cell { grid-template-rows: auto; }\n"
               "--- a/apps/web/lib/cm-links.ts\n+++ b/apps/web/lib/cm-links.ts\n@@ -1 +1,2 @@\n"
               "+  headline: 'Daytona and E2B boxes, with a preview URL per port',\n+  line: 'egress you can audit',\n")
        self.assertTrue(w.prd.relevant_categories(web), "the words alone must still score, or this test proves nothing")
        calls = []
        class R:
            returncode, stdout = 0, "diff"
        saved = w.git
        w.git = lambda *a, **k: calls.append(a) or R()
        try:
            self.assertEqual(w.pr_diff("h" * 40, "h" * 40, ["apps/web/app/contact/contact.css", "apps/web/lib/cm-links.ts",
                                                           "apps/web/test/cm-links.test.ts"]), "")
            self.assertEqual(calls, [], "a web-only PR reads no diff")
            w.pr_diff("h" * 40, "h" * 40, ["apps/web/lib/cm-links.ts", "apps/api/src/routes/templates.ts"])
        finally:
            w.git = saved
        self.assertEqual(calls[-1][-1], "apps/api/src/routes/templates.ts")
        self.assertNotIn("apps/web/lib/cm-links.ts", calls[-1])

class FailedOnlyOnSkips(unittest.TestCase):
    OK = "PASS roll git:aaaaaaaaaaaa; giga: 167 pass, 0 fail, 0 error, 6 skip; ch_round: PASS"

    def test_a_named_skip_alone_is_not_re_submitted(self):
        rows = {"web.cm_qr_link": {"status": "skip"}}
        self.assertTrue(w.failed_only_on_skips(rows, ["web.cm_qr_link"], self.OK, None))
        self.assertTrue(w.failed_only_on_skips({**rows, "a.b": {"status": "pass"}}, ["web.cm_qr_link", "a.b"], self.OK,
                                               {"new": [], "known": ["x"]}))

    def test_anything_else_still_gets_its_fresh_merge(self):
        skip = {"web.cm_qr_link": {"status": "skip"}}
        self.assertFalse(w.failed_only_on_skips({"a.b": {"status": "fail"}}, ["a.b"], self.OK, None))
        self.assertFalse(w.failed_only_on_skips({**skip, "a.b": {"status": "fail"}}, ["web.cm_qr_link", "a.b"], self.OK, None))
        self.assertFalse(w.failed_only_on_skips(skip, ["web.cm_qr_link"], self.OK.replace("0 fail", "1 fail"), None))
        self.assertFalse(w.failed_only_on_skips(skip, ["web.cm_qr_link"], "FAIL proof git:aaaaaaaaaaaa; giga exit 1", None))
        self.assertFalse(w.failed_only_on_skips(skip, ["web.cm_qr_link"], self.OK, {"new": ["volume.x"]}))
        self.assertFalse(w.failed_only_on_skips({}, [], self.OK, None))        # no named check: a regress head's failure


class FullSuite(unittest.TestCase):
    """Owner 2026-11-09: every PR runs the whole suite before merge; a PR with no runtime code stays light."""

    def test_only_a_pr_that_touches_nothing_shipped_stays_light(self):
        light = ["evidence/3171-x.json", "research_notes/a/b.md", "docs/x.md", ".github/workflows/q.yml",
                 "infra/ci/test_lanes.py", "README.md", "reports/r.md"]
        self.assertFalse(w.needs_full(light))
        for f in ("apps/api/src/adminRollups.ts", "hosts/host-agent/main.go", "verify/giga/checks.py",
                  "infra/deploy-hosts.sh", "packages/sdk-py/x.py", "bun.lock", "package.json"):
            self.assertTrue(w.needs_full(light + [f]), f)
        self.assertTrue(w.needs_full(None))       # cannot tell: the whole suite
        self.assertTrue(w.needs_full([]))

    def test_a_website_only_pr_stays_light(self):
        # The heavy and destructive tiers drive the lane's API, hosts and guests; the website's checks are web.*
        # (light), run on the PR's own build.
        web = ["apps/web/app/page.tsx", "apps/web/components/ui/code-block.tsx", "apps/web/package.json", "docs/x.mdx"]
        self.assertFalse(w.needs_full(web))
        for f in ("apps/api/src/index.ts", "apps/edge/src/x.ts", "packages/sdk-ts/src/x.ts", "bun.lock",
                  "apps/webhooks/x.ts", "verify/giga/checks_web_cm.py"):
            self.assertTrue(w.needs_full(web + [f]), f)

    def test_a_pr_that_touches_only_tests_stays_light(self):
        tests = ["apps/api/src/db/readOnlyRetry.test.ts", "apps/api/src/vol/bootImageOpening.int.test.ts",
                 "apps/web/x.test.tsx", "hosts/host-agent/cmd/host-agent/egress_absent_native_test.go",
                 "packages/sdk-py/tests/test_client.py"]
        self.assertFalse(w.needs_full(tests))
        for f in ("apps/api/src/test/helpers.ts", "apps/api/src/db/readOnlyRetry.ts", "hosts/host-agent/main.go",
                  "apps/api/src/x.test.ts.snap", "packages/sdk-py/testing.py"):
            self.assertTrue(w.needs_full(tests + [f]), f)

    def rows(self, d, name, statuses):
        p = os.path.join(d, name)
        os.makedirs(d, exist_ok=True)
        with open(p, "w") as f:
            f.write(__import__("json").dumps({"run": "x", "header": True, "checks": list(statuses)}) + "\n")
            for c, st in statuses.items():
                f.write(__import__("json").dumps({"check": c, "status": st}) + "\n")

    def test_a_heavy_failure_counts_only_when_the_reference_passed_it_and_it_is_not_known(self):
        with tempfile.TemporaryDirectory() as t:
            run, ref, known = os.path.join(t, "run"), os.path.join(t, "ref"), os.path.join(t, "known.txt")
            self.rows(run, "giga-full.jsonl", {"a.one": "pass", "a.two": "fail", "a.three": "error", "a.four": "fail", "a.skip": "skip"})
            self.rows(ref, "giga-full.jsonl", {"a.one": "pass", "a.two": "pass", "a.three": "fail", "a.four": "pass"})
            open(known, "w").write("# known\na.four flaky on the lane, tracked\n")
            s = w.full_summary(run, ref, known)
            self.assertEqual(s["new"], ["a.two"])                       # passed on the reference: the PR's
            self.assertEqual(sorted(s["known"]), ["a.four", "a.three"])  # failed on the reference / known
            self.assertEqual((s["pass"], s["fail"], s["skip"], s["total"]), (1, 3, 1, 5))
            self.assertIsNone(w.full_summary(os.path.join(t, "empty"), ref, known))   # no rows: not a pass

    def test_the_heavy_tiers_run_after_the_named_checks_from_mains_giga(self):
        s = w.prd.steps_script("/x/head/verify/giga", ["lifecycle.delete_twice_then_404"], "/x/out",
                               perf={"script": "/opt/w/lane-perf.py", "giga": "/x/main/verify/giga", "cycles": 10},
                               full="/x/main/verify/giga")
        self.assertLess(s.index("--check lifecycle.delete_twice_then_404"), s.index("--cost heavy"))
        self.assertLess(s.index("--cost heavy"), s.index("--cost destructive"))
        self.assertIn("cd /x/main/verify/giga\n", s[s.index("named.log | cut"):])
        self.assertIn("--out /x/out/giga-full.jsonl", s)
        self.assertNotIn("--cost heavy", w.prd.steps_script("/g", ["a.b"], "/o"))   # light-only run


class MidrunSuperseded(unittest.TestCase):
    def test_the_steps_leave_before_the_heavy_tiers_when_a_newer_head_is_queued(self):
        import subprocess
        with tempfile.TemporaryDirectory() as q, tempfile.TemporaryDirectory() as out:
            a, b = "a" * 40, "b" * 40
            own = os.path.join(q, f"3171-{a}")
            open(own, "w").close(); os.utime(own, (time.time() - 300, time.time() - 300))
            s = w.prd.steps_script("/nonexistent/head", [], out, full="/nonexistent/main", guard=(q, 3171, a))
            self.assertLess(s.index("SUPERSEDED-MIDRUN"), s.index("--cost heavy"))
            # Only the guard line, run for real: quiet with no newer head, the marker with one.
            guard = next(l for l in s.splitlines() if "SUPERSEDED-MIDRUN" in l)
            r = subprocess.run(["/bin/bash", "-c", guard + "\necho CONTINUED"], capture_output=True, text=True)
            self.assertEqual(r.stdout.strip(), "CONTINUED")
            open(os.path.join(q, f"3171-{b}"), "w").close()
            open(os.path.join(q, f"31710-{'c' * 40}"), "w").close()      # another PR whose number starts alike
            r = subprocess.run(["/bin/bash", "-c", guard + "\necho CONTINUED"], capture_output=True, text=True)
            self.assertEqual(r.stdout.strip(), f"SUPERSEDED-MIDRUN by {b}")
            self.assertEqual(w.midrun_superseded("...\n" + r.stdout), b)
            self.assertIsNone(w.midrun_superseded("PASS roll git:aaaaaaaaaaaa"))


class SdkCopy(unittest.TestCase):
    def test_pr_runs_use_giga_prs_own_sdk_copy_never_roots(self):
        # 2026-11-09: #3171's first full run failed two compat checks on 'Permission denied: /opt/giga-sdk/…'.
        import inspect
        self.assertEqual(w.sdk_dir(), f"/var/lib/{w.USER}/sdk")
        self.assertNotEqual(w.sdk_dir(), w.SDK_SRC)
        self.assertIn('f"GIGA_SDK_DIR={sdk_dir()}"', inspect.getsource(w.roll))
        run = inspect.getsource(w.run_one)
        self.assertLess(run.index("sync_sdk()"), run.index("rc, text = roll("))
        sync = inspect.getsource(w.sync_sdk)
        self.assertIn('"--delete"', sync)               # PR code's edits never outlive its run
        self.assertIn('f"{SDK_SRC}/", f"{sdk_dir()}/"', sync)


class RollArtifacts(unittest.TestCase):
    def test_a_finished_roll_keeps_its_logs_and_drops_its_build(self):
        with tempfile.TemporaryDirectory() as t:
            os.makedirs(os.path.join(t, "dist"))
            open(os.path.join(t, "dist", "host-agent"), "w").write("x")
            for f in ("vmlinux", "tree.tar.zst", "cloud-hypervisor", "roll.log", "status", "remote.sh"):
                open(os.path.join(t, f), "w").write("x")
            w.drop_roll_artifacts(t)
            self.assertEqual(sorted(os.listdir(t)), ["remote.sh", "roll.log", "status"])
            w.drop_roll_artifacts(t)                    # twice: nothing left to drop, no error


class StageWebInputs(unittest.TestCase):
    """2026-11-13: the worker's stage() copied only verify/giga, so web.cm_qr_link (#3246) found no apps/web on
    every lane run and skipped. A commit's web build inputs now sit beside verify/giga."""

    def test_stage_carries_the_web_app_and_its_build_inputs(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as d:
            repo = os.path.join(d, "repo")
            for rel, body in (("verify/giga/giga.py", "x"), ("verify/compat/c.py", "x"), ("apps/web/package.json", "{}"),
                              ("docs/a.md", "a"), ("skills/platinum/SKILL.md", "s"), ("ptxp/install.sh", "i"),
                              ("apps/api/src/server.ts", "never staged")):
                os.makedirs(os.path.dirname(os.path.join(repo, rel)), exist_ok=True)
                open(os.path.join(repo, rel), "w").write(body)
            for c in (["init", "-q"], ["add", "-A"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "t"]):
                subprocess.run(["git", "-C", repo, *c], check=True, capture_output=True)
            sha = subprocess.run(["git", "-C", repo, "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
            with mock.patch.object(w, "G", repo), mock.patch.object(w.shutil, "copy"):
                g = w.stage(sha, os.path.join(d, "head"))
            root = os.path.dirname(os.path.dirname(g))
            self.assertTrue(os.path.isfile(os.path.join(g, "giga.py")))
            for rel in ("apps/web/package.json", "docs/a.md", "skills/platinum/SKILL.md", "ptxp/install.sh"):
                self.assertTrue(os.path.isfile(os.path.join(root, rel)), rel)
            self.assertFalse(os.path.exists(os.path.join(root, "apps/api")))   # only the web inputs
            self.assertFalse(os.path.exists(f"{root}.stage"))


class ReleaseFilesTest(unittest.TestCase):
    """2026-11-17 04:13: a release of the preprod folder alone went live and 19 heads died at ../lane-roll.sh."""

    def test_a_release_cut_from_the_preprod_folder_alone_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            rel = os.path.join(d, "rel")
            for f in w.RELEASE_FILES:
                if "/preprod/" in f:
                    os.makedirs(os.path.dirname(os.path.join(rel, f)), exist_ok=True)
                    open(os.path.join(rel, f), "w").close()
            link = os.path.join(d, "current")
            os.symlink(rel, link)
            missing = w.release_missing(link)
            self.assertIn("research_notes/autoeng-loop/lane-roll.sh", missing)
            self.assertIn("research_notes/autoeng-loop/ch_round.py", missing)
            for f in w.RELEASE_FILES:
                os.makedirs(os.path.dirname(os.path.join(rel, f)), exist_ok=True)
                open(os.path.join(rel, f), "w").close()
            self.assertEqual(w.release_missing(link), [])

    def test_every_release_file_is_in_this_tree(self):
        # The list names real files: a rename that leaves it stale would refuse every release after it.
        root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(w.__file__)))))
        self.assertEqual(w.release_missing(root), [])


if __name__ == "__main__":
    unittest.main()
