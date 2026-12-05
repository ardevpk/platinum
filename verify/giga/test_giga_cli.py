"""The CLI must not signal success for a broken or unexecuted load check."""
import contextlib
import io
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import core
import giga


class RunVerdictTests(unittest.TestCase):
    def run_check(self, fn, *, kind="perf", selected="load.probe", cost="heavy"):
        check = core.Check("load.probe", fn, "load", kind, cost)
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light", "heavy"))
        args = SimpleNamespace(target="fixture", max_sandboxes=None, only=None, category=None,
                               check=selected, cost=None, label=None, out=None, sha="fixture",
                               rerun_of=None, parallel=1, series=None)
        with patch.object(giga, "load_checks", return_value={check.id: check}), \
             patch.object(core.Target, "load", return_value=target), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return giga.cmd_run(args)

    def test_load_correctness_failure_is_nonzero_even_when_kind_is_perf(self):
        def corrupt(_ctx):
            raise core.Fail("file bytes changed under load")
        self.assertEqual(self.run_check(corrupt), 1)

    def test_load_runtime_error_is_nonzero(self):
        def broken(_ctx):
            raise RuntimeError("sampler stopped")
        self.assertEqual(self.run_check(broken), 1)

    def test_explicit_skipped_check_is_not_success(self):
        def unavailable(_ctx):
            raise core.Skip("no isolated load lane")
        self.assertEqual(self.run_check(unavailable), 2)

    def test_unknown_selection_cannot_succeed_without_running(self):
        self.assertEqual(self.run_check(lambda _ctx: None, selected="load.typo"), 2)

    def test_explicit_cost_exclusion_cannot_silently_drop_work(self):
        self.assertEqual(self.run_check(lambda _ctx: None, cost="destructive"), 2)

    def test_executed_success_is_success(self):
        def correct(ctx):
            ctx.metric("verified_bytes", 4096)
        self.assertEqual(self.run_check(correct), 0)


class BesidePoolTests(unittest.TestCase):
    """Browser checks (serial only among themselves) run one at a time beside the parallel pass; every other serial
    check still runs alone after it."""

    def run_all(self, checks, parallel=3):
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=("light", "heavy"))
        args = SimpleNamespace(target="fixture", max_sandboxes=None, only=None, category=None,
                               check=",".join(c.id for c in checks), cost=None, label=None, out=None, sha="fixture",
                               rerun_of=None, parallel=parallel, series=None)
        with patch.object(giga, "load_checks", return_value={c.id: c for c in checks}), \
             patch.object(core.Target, "load", return_value=target), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return giga.cmd_run(args)

    def test_a_heavy_browser_check_runs_while_the_parallel_pass_does(self):
        browser_ran = threading.Event()

        def pool(_ctx):
            if not browser_ran.wait(5):     # after the pass, as before: it would never have started yet
                raise core.Fail("the browser check did not run beside the pass")

        checks = [core.Check("sandbox.p", pool, "sandbox", "correctness", "heavy"),
                  core.Check("browsers.b", lambda _c: browser_ran.set(), "browsers", "correctness", "heavy",
                             serial=True)]
        self.assertEqual(self.run_all(checks), 0)

    def test_browser_checks_still_never_overlap_each_other(self):
        live, peak, lk = [0], [0], threading.Lock()

        def browser(_ctx):
            with lk:
                live[0] += 1
                peak[0] = max(peak[0], live[0])
            time.sleep(0.05)
            with lk:
                live[0] -= 1

        checks = [core.Check(f"browsers.b{i}", browser, "browsers", "correctness", "heavy", serial=True)
                  for i in range(4)] + [core.Check("sandbox.p", lambda _c: time.sleep(0.1), "sandbox", "correctness",
                                                   "heavy")]
        self.assertEqual(self.run_all(checks, parallel=4), 0)
        self.assertEqual(peak[0], 1)

    def test_every_other_serial_check_and_a_light_browser_check_wait_for_the_pass(self):
        pass_done = threading.Event()
        order = []

        def pool(_ctx):
            time.sleep(0.2)
            order.append("pool")
            pass_done.set()

        def after(name):
            def fn(_ctx):
                if not pass_done.is_set():
                    raise core.Fail(f"{name} ran during the parallel pass")
                order.append(name)
            return fn

        checks = [core.Check("sandbox.p", pool, "sandbox", "correctness", "heavy"),
                  core.Check("workers.lifecycle_under_load", after("limiter"), "workers", "correctness", "heavy",
                             serial=True),
                  core.Check("browsers.cost_contract", after("light-browser"), "browsers", "correctness", "light",
                             serial=True),
                  core.Check("lifecycle.destroy", after("destructive"), "lifecycle", "correctness", "destructive")]
        target_allow = ("light", "heavy", "destructive")
        target = core.Target("fixture", "http://127.0.0.1:1", "fixture", allow=target_allow)
        args = SimpleNamespace(target="fixture", max_sandboxes=None, only=None, category=None,
                               check=",".join(c.id for c in checks), cost=None, label=None, out=None, sha="fixture",
                               rerun_of=None, parallel=3, series=None)
        with patch.object(giga, "load_checks", return_value={c.id: c for c in checks}), \
             patch.object(core.Target, "load", return_value=target), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(giga.cmd_run(args), 0)
        self.assertEqual(order[0], "pool")
        self.assertCountEqual(order[1:], ["limiter", "light-browser", "destructive"])

    def test_only_heavy_browser_correctness_checks_go_beside(self):
        mk = lambda cat, cost, kind="correctness": core.Check(f"{cat}.x", None, cat, kind, cost, serial=True)
        self.assertTrue(giga.beside_pool(mk("browsers", "heavy")))
        for c in (mk("browsers", "light"), mk("browsers", "destructive"), mk("browsers", "heavy", "perf"),
                  mk("volume", "heavy"), mk("snapshot", "heavy"), mk("workers", "heavy")):
            self.assertFalse(giga.beside_pool(c), (c.category, c.cost, c.kind))


if __name__ == "__main__":
    unittest.main()
