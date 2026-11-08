"""The release gate's feature rule (report.features_gate): every feature in a release passes its
dynamic test on the lane, or the release fails. Run: python3 -m unittest test_report_features"""
import unittest
import report as r


class FeaturesGate(unittest.TestCase):
    def test_a_passing_dynamic_test_passes(self):
        rows, bad = r.features_gate({3072: {"file": "evidence/3072-x.json", "feature": "x", "checks": ["a.b"]}},
                                    {"a.b": {"status": "pass"}})
        self.assertEqual(bad, [])
        self.assertEqual(rows[0]["status"], "pass")

    def test_fail_skip_error_or_not_run_fail_the_release(self):
        for st in ("fail", "skip", "error", None):
            giga = {"a.b": {"status": st}} if st else {}
            _, bad = r.features_gate({3072: {"file": "f", "feature": "x", "checks": ["a.b"]}}, giga)
            self.assertEqual(bad, [f"#3072 a.b: {st or 'not run'}"], st)

    def test_no_grandfathering_by_pr_number(self):
        # #3047 (opened before the rule, merged after it, with a waiver) shipped with no dynamic test.
        _, bad = r.features_gate({3047: {"file": "evidence/3047-x.json", "feature": "x", "checks": []}}, {})
        self.assertEqual(bad, ["#3047 no dynamic test"])

    def test_a_feature_with_no_evidence_is_not_skipped(self):
        _, bad = r.features_gate({3099: {"file": None, "feature": "perf(api): y", "checks": []}}, {})
        self.assertEqual(bad, ["#3099 no evidence"])

    def test_feature_titles(self):
        for t, want in (("perf(api): x (#1)", True), ("feat: x (#1)", True), ("feat!: x (#1)", True),
                        ("fix(api): x (#1)", False), ("exp: x (#1)", False), ("evidence(report): x (#1)", False)):
            self.assertEqual(bool(r.FEATURE_TITLE.match(t)), want, t)


if __name__ == "__main__":
    unittest.main()
