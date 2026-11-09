"""The bench worker's disk hygiene: run outputs and bun's cache must not fill the 36 GB root."""
import importlib.util
import os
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


if __name__ == "__main__":
    unittest.main()
