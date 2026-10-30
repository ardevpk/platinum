#!/usr/bin/env python3
"""Exercise the checkout's real lane resolver on the bench, without mutations."""
import json
import sys
from pathlib import Path
import paramiko

proof = sys.argv[1:] == ['--proof']
source = Path.cwd() / 'research_notes/autoeng-loop/lane_target.py'
failed = 1
if not source.is_file():
    print('authoritative lane preflight is unavailable', file=sys.stderr)
else:
    home = Path('/Users/vukasinkubet')
    client = paramiko.SSHClient()
    client.load_system_host_keys(str(home / '.ssh/known_hosts'))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    try:
        client.connect('78.232.61.137', username='root', key_filename=str(home / '.ssh/pt_bench_ed25519'),
                       look_for_keys=False, allow_agent=True, timeout=15, auth_timeout=15, banner_timeout=15)
        stdin, stdout, stderr = client.exec_command('python3 - --check', timeout=90)
        stdin.write(source.read_text())
        stdin.flush()
        stdin.channel.shutdown_write()
        text, errors = stdout.read().decode(), stderr.read().decode()
        status = stdout.channel.recv_exit_status()
        if errors:
            print(errors, file=sys.stderr, end='')
        if status == 0:
            result = json.loads(text)
            if result.get('checked') is True and isinstance(result.get('hosts'), list) and result['hosts']:
                failed = 0
        elif text:
            print(text, file=sys.stderr, end='')
    finally:
        client.close()
print(failed)
raise SystemExit(failed if proof else 0)
