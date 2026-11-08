"""The PR runner's decisions (pr-dynamic.py): which PRs it tests, when a head runs again, and what the
`Benchmaxxer / dynamic` status says. Its success is what lets a feature PR merge (test_lanes.py
pr_verdict), so every branch here is a merge decision. Run: python3 -m unittest test_pr_dynamic"""
import calendar
import importlib.util
import os
import time
import unittest

spec = importlib.util.spec_from_file_location("pr_dynamic", os.path.join(os.path.dirname(os.path.abspath(__file__)), "pr-dynamic.py"))
prd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prd)

SHA = "3f2b0c8be5981b2cc8eac9cbd42e9a7a1f7c7d24"
PASS_ROLL = "[11:42:58] PASS roll git:3f2b0c8be598; giga: 154 pass, 0 fail, 0 error, 6 skip; ch_round: PASS"
CHECK = "volume.deep.keyed_create_named_mounted_by_name"
ROW_OK = {"status": "pass", "timings": {"keyed_create": [1688.0]}, "metrics": {}}


def pr(**kw):
    p = {"number": 3084, "isDraft": False, "headRepositoryOwner": {"login": "kortix-ai"},
         "labels": [{"name": "feature"}, {"name": "ready-for-test"}]}
    p.update(kw)
    return p


class Eligible(unittest.TestCase):
    def test_a_ready_same_repo_feature_pr_runs(self):
        self.assertTrue(prd.eligible(pr()))

    def test_drafts_forks_and_unadmitted_or_non_feature_prs_do_not(self):
        self.assertFalse(prd.eligible(pr(isDraft=True)))
        self.assertFalse(prd.eligible(pr(headRepositoryOwner={"login": "someone"})))   # a fork's code never runs
        self.assertFalse(prd.eligible(pr(labels=[{"name": "feature"}])))                 # not admitted to CI
        self.assertFalse(prd.eligible(pr(labels=[{"name": "ready-for-test"}])))          # not a feature


class ShouldRun(unittest.TestCase):
    now = calendar.timegm(time.strptime("2026-11-08T12:00:00Z", "%Y-%m-%dT%H:%M:%SZ"))

    def test_no_status_runs_and_a_settled_one_does_not(self):
        self.assertTrue(prd.should_run(None, self.now))
        for st in ("success", "failure", "error"):
            self.assertFalse(prd.should_run((st, "", "2026-11-08T11:00:00Z"), self.now), st)

    def test_a_pending_status_reruns_only_once_it_is_stale(self):
        self.assertFalse(prd.should_run(("pending", "", "2026-11-08T11:30:00Z"), self.now))   # 30 min: running
        self.assertTrue(prd.should_run(("pending", "", "2026-11-08T08:00:00Z"), self.now))    # 4 h: died
        self.assertTrue(prd.should_run(("pending", "", "garbage"), self.now))                 # unreadable: rerun


class Summarize(unittest.TestCase):
    def test_roll_proof_and_named_check_all_pass(self):
        ok, desc, roll, proof = prd.summarize(PASS_ROLL, {CHECK: ROW_OK}, [CHECK], SHA, 0)
        self.assertTrue(ok)
        self.assertEqual(proof, "light 154/154")
        self.assertEqual(desc, "✅ keyed_create_named_mounted_by_name PASS (keyed_create 1688) · light 154/154 · lane 3f2b0c8be")

    def test_a_named_check_that_failed_or_never_ran_fails_the_head(self):
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {CHECK: {"status": "fail"}}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertIn("❌", desc)
        self.assertIn("by_name FAIL", desc)
        ok, desc, _, _ = prd.summarize(PASS_ROLL, {}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertIn("NOT RUN", desc)

    def test_a_light_suite_failure_fails_and_says_the_dynamic_tests_never_ran(self):
        # lane-roll runs the steps only after a PASS: on "FAIL proof" the named checks never ran.
        text = "[12:00:00] FAIL proof git:3f2b0c8be598; giga exit 1; ch_round exit 0"
        ok, desc, _, _ = prd.summarize(text, {}, [CHECK], SHA, 1)
        self.assertFalse(ok)
        self.assertIn("light suite failed, dynamic tests not run", desc)

    def test_a_proof_with_failures_is_not_a_pass_even_if_the_roll_line_says_pass(self):
        text = "PASS roll git:3f2b0c8be598; giga: 150 pass, 2 fail, 0 error, 6 skip; ch_round: PASS"
        ok, desc, _, proof = prd.summarize(text, {CHECK: ROW_OK}, [CHECK], SHA, 0)
        self.assertFalse(ok)
        self.assertEqual(proof, "light 150/152")
        self.assertIn("light suite failed", desc)

    def test_a_roll_that_never_got_to_a_verdict_fails(self):
        ok, desc, _, _ = prd.summarize("building host binaries\nFAIL: docker daemon not reachable", {}, [CHECK], SHA, 1)
        self.assertFalse(ok)
        self.assertIn("lane roll failed", desc)
        ok, desc, _, _ = prd.summarize("", {CHECK: ROW_OK}, [CHECK], SHA, 0)   # no verdict line at all
        self.assertFalse(ok)

    def test_the_description_fits_a_github_status(self):
        many = [f"volume.deep.check_number_{i}" for i in range(6)]
        _, desc, _, _ = prd.summarize(PASS_ROLL, {c: ROW_OK for c in many}, many, SHA, 0)
        self.assertGreater(len(desc), 0)   # post_status cuts at 139; the head of the line carries the verdict
        self.assertTrue(desc.startswith("✅"))


class ResultFile(unittest.TestCase):
    def test_a_head_with_no_named_check_still_gets_a_result_file(self):
        # #3084's force-pushed head had no evidence: the status was posted, then the report refresh read a
        # result file nobody wrote (FileNotFoundError).
        import tempfile, json as _json
        old = prd.STATE
        prd.STATE = tempfile.mkdtemp()
        try:
            r = {"pr": 3084, "sha": "ed947da0279350b041c97b3746a0b5280733127c", "verdict": "failure",
                 "reason": "no dynamic test", "checks": {}}
            p = prd.result_path(3084, r)
            self.assertTrue(p.endswith("3084-ed947da02793.json"))
            self.assertEqual(_json.load(open(p))["verdict"], "failure")
        finally:
            prd.STATE = old


if __name__ == "__main__":
    unittest.main()
