"""Local tests for checks_browsers_web_cache; they do not replace the live check."""
import os
import re
import unittest

import checks_browsers_web_cache as c
from core import REGISTRY

IMAGE_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "browsers", "image.ts")
CONFIG_TS = os.path.join(os.path.dirname(__file__), "..", "..", "apps", "api", "src", "config.ts")

INSTALLED_LOG = f"{c.SEEDED}: {{}}\n{c.INSTALLED}\n[pt-browser] restored from the template image; starting a fresh Chromium\n"
PLAIN_LOG = f"{c.SEEDED}: {{}}\n[pt-browser] restored from the template image; starting a fresh Chromium\n"


def visit(disk, total=6, cookies=()):
    return {"cookies_before": list(cookies), "assets": [{"type": "Script", "disk": i < disk, "status": 200} for i in range(total)]}


class WebCacheCheck(unittest.TestCase):
    def test_registered(self):
        self.assertIn("browsers.web_cache", REGISTRY)
        self.assertTrue(REGISTRY["browsers.web_cache"].serial)

    def test_lines_page_and_override_are_the_apis(self):
        """The log lines and the page the check reads are image.ts's, and the override is one the admin PATCH takes."""
        image = open(IMAGE_TS).read()
        for line in (c.INSTALLED, c.SEEDED, c.NO_SEED):
            self.assertIn(line, image)
        self.assertEqual(c.PAGE, re.search(r"export const WEB_CACHE_SEED_URLS = \[\s*'([^']+)'", image).group(1))
        patch = re.search(r"export const ORG_OVERRIDE_PATCH_FIELDS = new Set\(\[(.*?)\]\);", open(CONFIG_TS).read(), re.S).group(1)
        self.assertIn("'browserWebCache'", patch)

    def test_on(self):
        self.assertIsNone(c.verdict(True, INSTALLED_LOG, visit(4)))
        self.assertIn("none of the 6 static assets", c.verdict(True, INSTALLED_LOG, visit(0)))
        self.assertIn("never moved the seed", c.verdict(True, PLAIN_LOG, visit(4)))
        self.assertIn("WARNING: no web cache seed", c.verdict(True, f"{c.NO_SEED}: x\n", visit(0)))
        self.assertIn("a cold boot", c.verdict(True, "", visit(0)))

    def test_off(self):
        self.assertIsNone(c.verdict(False, PLAIN_LOG, visit(0)))
        self.assertIn("started with it", c.verdict(False, INSTALLED_LOG, visit(0)))
        self.assertIn("2 static assets", c.verdict(False, PLAIN_LOG, visit(2)))

    def test_no_cookie_before_the_first_navigation_either_way(self):
        for on, log in ((True, INSTALLED_LOG), (False, PLAIN_LOG)):
            self.assertIn("held 1 cookies", c.verdict(on, log, visit(4 if on else 0, cookies=[{"name": "x"}])))
            self.assertIn("no answer", c.verdict(on, log, {"cookies_before": None, "assets": []}))

    def test_a_visit_that_loaded_no_asset_proves_nothing(self):
        self.assertIn("no static asset", c.verdict(True, INSTALLED_LOG, visit(0, total=0)))
        self.assertIn("no static asset", c.verdict(False, PLAIN_LOG, visit(0, total=0)))


if __name__ == "__main__":
    unittest.main()
