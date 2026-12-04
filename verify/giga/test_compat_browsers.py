"""Local tests for checks_compat_browsers; they do not replace the live check."""
import os
import tempfile
import unittest
from unittest.mock import Mock, patch

import checks_compat_browsers as c
from core import REGISTRY, Fail, Skip

FLOW_OUT = """CREATED brw_A
TIME bb_create_ms 812
PASS  bb.sessions.create  — brw_A in 812 ms
PROFILE bpf_P
FAIL  bb context carried the cookie into the next session
PASS  steel.sessions.release
TIME bad not-a-number
done: 1 failed
"""


def fake_ctx(on: dict, admin=True):
    """A target whose compat flags start as `on`; PUTs flip them, as the admin config route does."""
    state = dict(on)
    puts = []

    def req(method, path, body=None, **kw):
        if method == "PUT":
            flag = path.rsplit("/", 1)[1]
            puts.append((flag, body["value"]))
            old, state[flag] = state.get(flag, False), body["value"]
            return 200, {"ok": True, "old": old}, 1
        for flag, probe in c.PROBES.items():
            if path == probe:
                return (200, [], 1) if state.get(flag) else (404, {"code": "not_found"}, 1)
        raise AssertionError(path)
    ctx = Mock()
    ctx.req.side_effect = req
    ctx.t.key = "pt_live_k"
    ctx.t.meta = {"admin_key_file": "/nonexistent"} if admin else {}
    return ctx, puts, state


class ParseFlow(unittest.TestCase):
    def test_rows_ids_and_times(self):
        r = c.parse_flow(FLOW_OUT)
        self.assertEqual(r["created"], ["brw_A"])
        self.assertEqual(r["profiles"], ["bpf_P"])
        self.assertEqual(r["times"], {"bb_create_ms": 812})
        self.assertEqual(len(r["passed"]), 2)
        self.assertEqual(r["failed"], ["bb context carried the cookie into the next session"])


class CompatOn(unittest.TestCase):
    def test_already_on_changes_nothing(self):
        ctx, puts, _ = fake_ctx({f: True for f in c.FLAGS})
        with c.compat_on(ctx):
            pass
        self.assertEqual(puts, [])

    def test_off_is_switched_on_then_back_off(self):
        ctx, puts, state = fake_ctx({"flags.compat_browserbase_enabled": True})
        with patch.object(c, "_operator_key", return_value="op"):
            with c.compat_on(ctx):
                self.assertTrue(state["flags.compat_steel_enabled"])
        self.assertEqual(puts, [("flags.compat_steel_enabled", True), ("flags.compat_steel_enabled", False)])

    def test_put_back_even_when_the_check_fails(self):
        ctx, puts, state = fake_ctx({})
        with patch.object(c, "_operator_key", return_value="op"):
            with self.assertRaises(Fail):
                with c.compat_on(ctx):
                    raise Fail("flow failed")
        self.assertFalse(state["flags.compat_browserbase_enabled"])
        self.assertFalse(state["flags.compat_steel_enabled"])

    def test_off_without_an_operator_credential_skips(self):
        ctx, puts, _ = fake_ctx({}, admin=False)
        with patch.object(c, "_operator_key", return_value=None):
            with self.assertRaises(Skip):
                with c.compat_on(ctx):
                    pass
        self.assertEqual(puts, [])


class SdkDir(unittest.TestCase):
    def test_a_named_directory_without_the_packages_skips(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"GIGA_COMPAT_BROWSERS_DIR": d}):
            with self.assertRaises(Skip):
                c.sdk_dir()

    def test_a_named_directory_with_the_packages_is_used(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"GIGA_COMPAT_BROWSERS_DIR": d}):
            for p in c.PACKAGES:
                os.makedirs(os.path.join(d, "node_modules", p.rsplit("@", 1)[0]))
            self.assertEqual(c.sdk_dir(), d)


class Registered(unittest.TestCase):
    def test_the_check_is_registered_as_a_serial_heavy_correctness_check(self):
        chk = REGISTRY["compat.browserbase_steel_sdk"]
        self.assertEqual(chk.kind, "correctness")
        self.assertTrue(chk.serial)


if __name__ == "__main__":
    unittest.main()
