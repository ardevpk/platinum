# The smallest useful loop: create a sandbox, run a command, clean up.
#
#   pip install platinum-sdk        (from source: pip install -e packages/sdk-py)
#   PT_API_URL=… PT_TOKEN=… python packages/sdk-py/examples/01_create_exec_delete.py

from platinum import Platinum

dn = Platinum()  # PT_TOKEN / PT_API_URL from env

sbx = dn.sandboxes.create(template="pt-base", wait_for_running=True)
print(f"created {sbx.id}")

try:
    r = sbx.exec(["uname", "-a"]).check()   # .check() raises on non-zero exit
    print(f"exit={r.exit_code}", r.stdout.strip())

    w = sbx.sh("echo hello from $(hostname)")
    print(w.stdout.strip())
finally:
    sbx.delete()
    print("deleted")
