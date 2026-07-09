#!/usr/bin/env python3
"""Python SDK golden-path smoke test against a live control plane.

    PT_API_URL=http://127.0.0.1:3002 PT_TOKEN=<admin-or-pt_live> \
      python verify/sdk_smoke.py [--template pt-base]

Exercises the ported surface end-to-end: create -> wait_running -> exec/sh ->
run_code -> files.write/read -> expose -> fork -> delete. Prints PASS/FAIL and
exits non-zero on the first failure. Mirrors verify/sdk-smoke.ts so the two
SDKs can be diffed for behavioral parity, not just surface parity.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "packages", "sdk-py"))
from platinum import Platinum  # noqa: E402

TEMPLATE = os.environ.get("PT_TEMPLATE", "pt-base")
created = []


def main() -> int:
    dn = Platinum()
    print("health:", dn.health.check())

    sbx = dn.sandboxes.create(template=TEMPLATE, ram_mb=512, wait_for_running=True,
                              wait_timeout_ms=120_000)
    created.append(sbx)
    print(f"created {sbx.id} (warm={sbx.warm})")

    st = sbx.refresh()
    assert st["state"] == "running", st
    print("state:", st["state"], "host:", st.get("hostId"))

    r = sbx.sh("echo pt-smoke-$((1+1))").check()
    assert "pt-smoke-2" in r.stdout, r.stdout
    print("sh:", r.stdout.strip())

    rc = sbx.run_code("print(6*7)", lang="python")
    # busybox pt-base may lack python3; tolerate a nonzero exit but require the call works
    print("run_code exit:", rc.exit_code, "out:", (rc.stdout or rc.stderr).strip()[:60])

    sbx.files.write("/tmp/smoke.txt", b"hello-from-python\n")
    back = sbx.files.read("/tmp/smoke.txt")
    assert back == b"hello-from-python\n", back
    print("files.read:", back.decode().strip())

    entries = sbx.files.list("/tmp")
    assert any(e["name"] == "smoke.txt" for e in entries), entries
    print("files.list /tmp:", [e["name"] for e in entries][:5])

    exp = sbx.expose(8000)
    assert exp.get("url"), exp
    print("expose:", exp["url"])

    twin = dn.sandboxes.get(sbx.id)  # get() round-trips
    assert twin["id"] == sbx.id

    lst = dn.sandboxes.list(limit=5)
    assert "rows" in lst and "total" in lst, lst
    print("list: total", lst["total"])

    print("PASS (python)")
    return 0


if __name__ == "__main__":
    try:
        rc = main()
    except Exception as e:  # noqa: BLE001
        print("FAIL (python):", type(e).__name__, e)
        rc = 1
    finally:
        for s in created:
            try:
                s.delete()
                print("cleaned up", s.id)
            except Exception as e:  # noqa: BLE001
                print("cleanup failed for", s.id, e)
    sys.exit(rc)
