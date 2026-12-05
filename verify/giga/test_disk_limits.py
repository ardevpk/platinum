"""limits.org_disk_allowance (checks_disk_limits.py): it reads the host's disk flag and the root disk's CH
limiter right, asserts only where the host limits disk, and always puts the org's override back."""
import json
import unittest
from types import SimpleNamespace
from unittest import mock

import checks_disk_limits as dl
from core import Fail

INFO = lambda size: json.dumps({"config": {"disks": [
    {"path": "/x/rootfs.ext4", "rate_limiter_config": ({"bandwidth": {"size": size, "refill_time": 1000}, "ops": None} if size else None)},
    {"path": "/x/kmod.sqfs", "serial": "pt-kmod", "rate_limiter_config": None},
]}})


class ParseHostView(unittest.TestCase):
    def test_flag_and_root_bucket(self):
        self.assertEqual(dl.parse_host_view("PT_VM_DISK_MBPS=200\n" + INFO(2_000_000_000)), (200, 2_000_000_000))

    def test_no_flag_no_limiter(self):
        self.assertEqual(dl.parse_host_view(INFO(None)), (None, None))

    def test_garbage(self):
        self.assertEqual(dl.parse_host_view("curl: (7) no socket\n{not json"), (None, None))


class FakeCtx:
    def __init__(self, exec_ns):
        self.exec_ns, self.metrics, self.notes, self.created = exec_ns, {}, [], 0
        self.t = SimpleNamespace(meta={"admin_key_file": __file__})

    def req(self, method, path, body=None, **kw):
        return 200, {"orgId": "org_g"}, 1.0

    def create(self):
        self.created += 1
        return "sbx_g", 1.0

    def exec(self, sid, cmd, timeout_ms=60000, check_rc=True):
        assert "oflag=direct" in cmd and "count=1024" in cmd
        return f"{self.exec_ns}\n", 0, 1.0

    def metric(self, name, value):
        self.metrics[name] = value

    def note(self, msg):
        self.notes.append(msg)


def run(ctx, host_out):
    patches = []

    def fake_patch(c, admin, org, body):
        patches.append(body)
        return {"old": {}}

    with mock.patch.object(dl, "_patch", fake_patch), mock.patch.object(dl, "request_pause", lambda *a, **k: None), \
            mock.patch.object(dl.g, "host_ssh", lambda *a, **k: host_out):
        dl.org_disk_allowance(ctx)
    return patches


class OrgDiskAllowance(unittest.TestCase):
    GIB = 1024 * 1048576

    def test_limited_host_fast_write_passes_and_restores(self):
        ctx = FakeCtx(int(self.GIB / 1e6 / 900 * 1e9))  # 900 MB/s
        patches = run(ctx, "PT_VM_DISK_MBPS=200\n" + INFO(2_000_000_000))
        self.assertEqual(patches, [{"set": {"vmDiskMBps": 2000}}, {"unset": ["vmDiskMBps"]}])
        self.assertAlmostEqual(ctx.metrics["disk_seq_write_mbps"], 900, delta=1)

    def test_limited_host_slow_write_fails(self):
        ctx = FakeCtx(int(self.GIB / 1e6 / 250 * 1e9))
        with mock.patch.object(dl, "_patch", lambda *a: {"old": {}}), mock.patch.object(dl, "request_pause", lambda *a, **k: None), \
                mock.patch.object(dl.g, "host_ssh", lambda *a, **k: "PT_VM_DISK_MBPS=200\n" + INFO(2_000_000_000)):
            with self.assertRaises(Fail):
                dl.org_disk_allowance(ctx)

    def test_override_missing_from_ch_fails(self):
        ctx = FakeCtx(int(self.GIB / 1e6 / 900 * 1e9))
        with mock.patch.object(dl, "_patch", lambda *a: {"old": {}}), mock.patch.object(dl, "request_pause", lambda *a, **k: None), \
                mock.patch.object(dl.g, "host_ssh", lambda *a, **k: "PT_VM_DISK_MBPS=200\n" + INFO(200_000_000)):
            with self.assertRaises(Fail):
                dl.org_disk_allowance(ctx)

    def test_unlimited_host_records_and_passes(self):
        ctx = FakeCtx(int(self.GIB / 1e6 / 150 * 1e9))
        patches = run(ctx, INFO(2_000_000_000))
        self.assertEqual(len(patches), 2)
        self.assertTrue(ctx.notes and "does not limit disk" in ctx.notes[0])

    def test_old_value_is_put_back(self):
        ctx = FakeCtx(int(self.GIB / 1e6 / 900 * 1e9))
        seen = []
        with mock.patch.object(dl, "_patch", lambda c, a, o, body: seen.append(body) or {"old": {"vmDiskMBps": 800}}), \
                mock.patch.object(dl, "request_pause", lambda *a, **k: None), \
                mock.patch.object(dl.g, "host_ssh", lambda *a, **k: "PT_VM_DISK_MBPS=200\n" + INFO(2_000_000_000)):
            dl.org_disk_allowance(ctx)
        self.assertEqual(seen[-1], {"set": {"vmDiskMBps": 800}})


if __name__ == "__main__":
    unittest.main()
