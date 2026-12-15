"""guest.tmp_no_flush's parser and verdict on what real guests print (a Dev node:22 guest 2026-12-15, before and
after the remount, and a guest whose /tmp fell back to a tmpfs on a 2 GB disk)."""
import subprocess
import unittest

import checks_guest_tmp_flush as s

BARRIER = ("mount=/dev/loop0 ext4 rw,nosuid,nodev,relatime\nbacking=/var/lib/pt-tmp.ext4\n"
           "us_tmp=13960\nus_var/tmp=9120\n")
NOBARRIER = ("mount=/dev/loop0 ext4 rw,nosuid,nodev,relatime,nobarrier\nbacking=/var/lib/pt-tmp.ext4\n"
             "us_tmp=180\nus_var/tmp=9310\n")
TMPFS = "mount=tmpfs tmpfs rw,nosuid,nodev,relatime,size=492756k,inode64\nbacking=\nus_tmp=4\nus_var/tmp=8800\n"


class TmpNoFlush(unittest.TestCase):
    def test_parse(self):
        d = s.parse(NOBARRIER)
        self.assertEqual((d["dev"], d["type"], d["backing"], d["us_tmp"], d["us_var/tmp"]),
                         ("/dev/loop0", "ext4", "/var/lib/pt-tmp.ext4", 180, 9310))
        self.assertIn("nobarrier", d["opts"])
        self.assertIsNone(s.parse("mount=/dev/loop0 ext4 rw\nus_tmp=\n")["us_tmp"])

    def test_only_the_disk_backed_image_counts(self):
        self.assertTrue(s.is_pt_tmp(s.parse(BARRIER)))
        self.assertFalse(s.is_pt_tmp(s.parse(TMPFS)))
        self.assertFalse(s.is_pt_tmp(s.parse(BARRIER.replace("/var/lib/pt-tmp.ext4", "/home/u/scratch.ext4"))))
        self.assertFalse(s.is_pt_tmp(s.parse(BARRIER.replace("/dev/loop0", "/dev/vdc"))))

    def test_flag_on(self):
        self.assertIsNone(s.verdict(s.parse(NOBARRIER), True))
        self.assertIn("flag is on", s.verdict(s.parse(BARRIER), True))
        slow = NOBARRIER.replace("us_tmp=180", f"us_tmp={s.TMP_MAX_US + 1}")
        self.assertIn("synchronous 4 KiB write", s.verdict(s.parse(slow), True))

    def test_flag_off(self):
        self.assertIsNone(s.verdict(s.parse(BARRIER), False))
        self.assertIn("still mounted nobarrier", s.verdict(s.parse(NOBARRIER), False))

    def test_a_tmpfs_tmp_is_never_judged(self):
        self.assertIsNone(s.verdict(s.parse(TMPFS), True))
        self.assertIsNone(s.verdict(s.parse(TMPFS), False))

    def test_the_guest_probe_prints_what_the_parser_reads(self):
        # This machine's own /tmp and /var/tmp: every line parses, both writes are timed.
        out = subprocess.run(["sh", "-c", s.PROBE.replace(f"count={s.WRITES}", "count=2")],
                             capture_output=True, text=True, check=True).stdout
        d = s.parse(out)
        self.assertTrue(d["type"] or d["dev"] == "")
        self.assertIsInstance(d["us_tmp"], int)
        self.assertIsInstance(d["us_var/tmp"], int)


if __name__ == "__main__":
    unittest.main()
