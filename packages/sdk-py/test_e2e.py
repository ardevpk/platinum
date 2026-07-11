"""Python SDK E2E. Run with:
    PT_API_URL=http://51.159.202.231:3000 PT_TOKEN=dev_admin_token_change_me \
      python sdk-py/test_e2e.py
"""
import os
import sys
import urllib.request
sys.path.insert(0, os.path.dirname(__file__))
from platinum import Platinum

dn = Platinum()
print("health:", dn.health.check())

sbx = dn.sandboxes.create(template=os.environ.get("PT_TEMPLATE", "pt-base"), ram_mb=int(os.environ.get("PT_RAM_MB", "768")))
print("created:", sbx.id)
state = sbx.wait_running(timeout=30)
print("running on host", state["hostId"], "ip", state["internalIp"])

r = sbx.exec(["uname", "-a"]).check()
assert "Linux" in r.stdout, r
print("uname:", r.stdout.strip())

r = sbx.sh("echo aec-py-marker; cat /etc/os-release | head -1").check()
assert "aec-py-marker" in r.stdout
print("shell:", r.stdout.strip())

sbx.sh("rm -f /tmp/*.html; echo via-python > /tmp/index.html; cd /tmp; nohup python3 -m http.server 8000 >/dev/null 2>&1 & sleep 0.6").check()
exp = sbx.expose(8000)
print("URL:", exp["url"])

body = urllib.request.urlopen(exp["url"], timeout=10).read().decode()
assert "via-python" in body, body
print("fetched: ", body.strip())

sbx.delete()
print("deleted ✓")
print("PASS")
