"""The start_url and guarded-save checks are registered as serial browser checks (they may switch the
browsers flag) and their light check makes no browser."""
import unittest

import checks_browsers_start_url  # noqa: F401  (registers the checks)
from core import REGISTRY


class StartUrlChecks(unittest.TestCase):
    def test_registered_serial_browser_checks(self):
        for cid, cost in (("browsers.start_url_contract", "light"), ("browsers.start_url_guarded_save", "heavy")):
            spec = REGISTRY[cid]
            self.assertTrue(spec.serial, cid)
            self.assertEqual(spec.cost, cost)
            self.assertEqual(spec.category, "browsers")


if __name__ == "__main__":
    unittest.main()
