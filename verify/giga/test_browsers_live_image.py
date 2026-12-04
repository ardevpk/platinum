"""Local tests for checks_browsers_live_image's pure parts; they do not replace the live checks."""
import unittest

import checks_browsers_live_image as c
from core import REGISTRY


class LiveImageChecks(unittest.TestCase):
    def test_are_serial_heavy_correctness_checks(self):
        for name in ("browsers.live_image_randomness", "browsers.live_image"):
            spec = REGISTRY[name]
            self.assertTrue(spec.serial, name)
            self.assertEqual((spec.kind, spec.cost), ("correctness", "heavy"), name)

    def test_env_sum_is_the_browser_services(self):
        # withEnvSum (apps/api/src/browsers/service.ts) on the same env, 2026-12-04.
        got = c.env_sum({"PT_BROWSER_START": "1", "PT_BROWSER_UA": "Mozilla/5.0 (X11; Linux x86_64)", "PT_BROWSER_TZ": "America/Chicago",
                         "PT_BROWSER_LIVE": "1", "PT_BROWSER_Z": "é", "OTHER": "x"})
        self.assertEqual(got["PT_BROWSER_START"], "2")
        self.assertEqual(got["PT_BROWSER_SUM"], "d9cf46ef811dfaa6fbcc5370a2ddf789f741c20c55f08d5711ec8353ef3b8939")
        self.assertEqual(got["OTHER"], "x")

    def test_clone_env_is_the_browsers_with_the_self_test_and_the_class(self):
        base = {"PT_BROWSER_START": "2", "PT_BROWSER_SUM": "old", "PT_BROWSER_FP": "e30=", "PT_BROWSER_UA": "UA",
                "PT_BROWSER_LAUNCH_FLAGS": "--disable-quic"}
        bare = c.clone_env(base, "us-en-bare")
        self.assertNotIn("PT_BROWSER_LAUNCH_FLAGS", bare)
        self.assertEqual((bare["PT_BROWSER_LIVE"], bare["PT_BROWSER_LIVE_SELFTEST"], bare["PT_BROWSER_FP"]), ("1", "1", "e30="))
        self.assertEqual(bare, c.env_sum(bare))
        managed = c.clone_env(base, "us-en-managed")
        self.assertEqual(managed["PT_BROWSER_LAUNCH_FLAGS"], c.MANAGED_FLAGS)
        self.assertNotEqual(managed["PT_BROWSER_SUM"], bare["PT_BROWSER_SUM"])

    def _clone(self, i, **over):
        v = {"newTarget": f"T{i}", "rand": f"r{i}", "math": f"m{i}", "uuid": f"u{i}", "firstTab": f"f{i}",
             "hellos": [{"random": f"h{i}a", "share": f"s{i}a"}, {"random": f"h{i}b", "share": f"s{i}b"}]}
        v.update(over)
        return v

    def test_no_repeat_across_distinct_clones(self):
        self.assertEqual(c.repeats([self._clone(i) for i in range(3)]), {})
        self.assertEqual(c.missing([self._clone(i) for i in range(3)]), [])

    def test_a_value_two_clones_share_is_named_by_what_it_is(self):
        clones = [self._clone(0), self._clone(1, rand="r0"), self._clone(2, hellos=[{"random": "h0b", "share": "s2a"}, {"random": "h2b", "share": "s2b"}])]
        self.assertEqual(c.repeats(clones), {"getRandomValues": ["r0"], "TLS ClientHello random": ["h0b"]})
        # The same value twice inside one clone (two hellos) is not a repeat between clones.
        one = self._clone(0, hellos=[{"random": "same", "share": "x"}, {"random": "same", "share": "y"}])
        self.assertEqual(c.repeats([one, self._clone(1)]), {})

    def test_a_value_not_drawn_is_named(self):
        self.assertEqual(c.missing([self._clone(0, rand=None), self._clone(1, hellos=[{"random": "a", "share": "b"}])]),
                         ["clone 0: rand", "clone 1: 1 TLS ClientHellos"])

    def test_guest_lines(self):
        self.assertEqual(c._kv("mode=live\nvendor=AuthenticAMD\nboot=abc\nlog=one\nlog=two\n"),
                         {"mode": "live", "vendor": "AuthenticAMD", "boot": "abc", "log": ["one", "two"]})


if __name__ == "__main__":
    unittest.main()
