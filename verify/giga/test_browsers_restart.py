"""browsers.restart_on_request's guest script and parser (checks_browsers_restart): the script parses in
sh and dash, finds the supervisor that skips its pause by the line image.ts writes (and not by its own
text), and the parser reads every timing the script prints."""
import os
import subprocess
import tempfile
import unittest

import checks_browsers_restart as r

# The supervisor's lines after a Chromium exit, as apps/api/src/browsers/image.ts writes them.
NEW = 'echo "[pt-browser] Chromium exited ($?); starting it again"\n  kill $w 2>/dev/null\n  rm $R/restart 2>/dev/null || sleep 1\ndone'
OLD = 'echo "[pt-browser] Chromium exited ($?); starting it again"\n  kill $w 2>/dev/null\n  sleep 1\ndone'


class RestartOnRequest(unittest.TestCase):
    def test_the_script_parses_in_every_guest_shell(self):
        for sh in ("sh", "dash", "bash"):
            if subprocess.run(["which", sh], capture_output=True).returncode:
                continue
            p = subprocess.run([sh, "-n", "-c", r.guest_script()], capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, f"{sh}: {p.stderr}")

    def test_the_supervisor_is_told_apart_by_its_line_not_by_this_script(self):
        line = r.guest_script().splitlines()[0]
        with tempfile.TemporaryDirectory() as t:
            proc = os.path.join(t, "proc")
            for pid, cmd in ((1, NEW), (2, line)):
                os.makedirs(os.path.join(proc, str(pid)))
                with open(os.path.join(proc, str(pid), "cmdline"), "wb") as f:
                    f.write(b"sh\0-c\0" + cmd.encode() + b"\0")
            probe = line.replace("/proc/", proc + "/")
            self.assertEqual(subprocess.run(["sh", "-c", probe], capture_output=True, text=True).stdout.strip(), "sup=new")
            with open(os.path.join(proc, "1", "cmdline"), "wb") as f:
                f.write(b"sh\0-c\0" + OLD.encode() + b"\0")
            # Only this script's own command line is left, and it does not count.
            self.assertEqual(subprocess.run(["sh", "-c", probe], capture_output=True, text=True).stdout.strip(), "sup=old")

    def test_the_parser_reads_each_timing(self):
        out = "sup=new\nspawn_ms=412\ndevtools_ms=903\nproxy_ms=1290\ncrash_spawn_ms=1188\nmark=gone\n"
        self.assertEqual(r.parse(out), {"sup": "new", "spawn_ms": 412, "devtools_ms": 903, "proxy_ms": 1290,
                                        "crash_spawn_ms": 1188, "mark": "gone"})
        self.assertEqual(r.parse("sup=old\n"), {"sup": "old"})


if __name__ == "__main__":
    unittest.main()
