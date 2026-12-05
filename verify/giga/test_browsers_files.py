"""Local tests for checks_browsers.browsers_files_contract; they do not replace the live checks."""
import unittest
from unittest.mock import Mock, patch

import checks_browsers as c
from core import REGISTRY, Fail

NOBODY = f"/v1/browsers/{c.FILES_NOBODY}"
# What the branch's routes answer (apps/api/src/api/browserFiles.ts): the name first, then the browser.
ROUTES = {
    ("GET", f"{NOBODY}/downloads/..%2F..%2Fetc%2Fpasswd"): (400, "bad_name"),
    ("GET", f"{NOBODY}/downloads/.bashrc"): (400, "bad_name"),
    ("DELETE", f"{NOBODY}/downloads/report.crdownload"): (400, "bad_name"),
    ("DELETE", f"{NOBODY}/uploads/.env"): (400, "bad_name"),
    ("POST", f"{NOBODY}/uploads?name=..%2Fprofile%2Fx"): (400, "bad_name"),
    ("POST", f"{NOBODY}/uploads"): (400, "bad_request"),
    ("GET", f"{NOBODY}/downloads"): (404, "not_found"),
    ("GET", f"{NOBODY}/uploads"): (404, "not_found"),
    ("POST", f"{NOBODY}/uploads?name=giga.txt"): (404, "not_found"),
}
ROUTER_404 = (404, {"error": "no such route", "code": "not_found"}, 1)


def fake_ctx(routes):
    calls = []

    def req(method, path, body=None, data=None, headers=None, **kw):
        calls.append((method, path, data, headers))
        if (method, path) not in routes:
            return ROUTER_404
        status, code = routes[(method, path)]
        return status, {"error": "the route's own", "code": code}, 1
    ctx = Mock()
    ctx.req.side_effect = req
    return ctx, calls


def run(routes):
    ctx, calls = fake_ctx(routes)
    with patch.object(c, "browsers_on") as on:
        on.return_value.__enter__ = lambda s: None
        on.return_value.__exit__ = lambda s, *a: False
        c.browsers_files_contract(ctx)
        on.assert_called_once_with(ctx, template=False)
    return ctx, calls


class FilesContract(unittest.TestCase):
    def test_a_light_serial_correctness_check_beside_the_heavy_one(self):
        spec = REGISTRY["browsers.files_contract"]
        self.assertEqual((spec.kind, spec.cost, spec.serial), ("correctness", "light", True))
        self.assertEqual(REGISTRY["browsers.files"].cost, "heavy")

    def test_every_answer_as_the_routes_give_it_passes(self):
        ctx, calls = run(ROUTES)
        name, got = ctx.metric.call_args[0]
        self.assertEqual(name, "contract")
        self.assertEqual(len(got), 9)
        self.assertEqual(got["upload with no name"], 400)
        # Uploads send bytes as the API takes them; reads send no body.
        posts = [(d, h) for m, _, d, h in calls if m == "POST"]
        self.assertTrue(posts and all(d == b"x" and h == {"Content-Type": "application/octet-stream"} for d, h in posts))
        self.assertTrue(all(d is None and h is None for m, _, d, h in calls if m != "POST"))

    def test_main_without_the_routes_fails(self):
        with self.assertRaises(Fail) as e:
            run({})
        self.assertIn("want 400 bad_name", str(e.exception))

    def test_a_name_checked_only_after_the_browser_lookup_fails(self):
        routes = {**ROUTES, ("GET", f"{NOBODY}/downloads/.bashrc"): (404, "not_found")}
        with self.assertRaises(Fail):
            run(routes)

    def test_the_routers_404_for_an_unknown_browser_fails(self):
        routes = {k: v for k, v in ROUTES.items() if k != ("GET", f"{NOBODY}/uploads")}
        with self.assertRaises(Fail) as e:
            run(routes)
        self.assertIn("uploads of an unknown browser", str(e.exception))


if __name__ == "__main__":
    unittest.main()
