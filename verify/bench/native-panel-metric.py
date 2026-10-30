#!/usr/bin/env python3
"""Read the committed candidate's canonical panel; never trigger or infer a run."""
import argparse
import json
import math
from pathlib import Path
import re
import shlex
import subprocess
import sys


def count(value):
    if type(value) is not int or value < 0:
        raise ValueError('invalid nonnegative evidence count')
    return value


def remote(sha, pr, metric):
    if not re.fullmatch(r'[0-9a-f]{40}', sha):
        raise ValueError('an exact candidate commit is required')
    config = json.loads(Path('/etc/giga/pr-benchmark.json').read_text())
    if config['repository'] != 'kortix-ai/platinum':
        raise ValueError('unexpected benchmark repository')
    sys.path.insert(0, str(Path(config['source_root']).resolve() / 'verify/giga'))
    import pr_benchmark_worker as worker
    import pr_benchmark_github as github
    backend = worker.NativeBackend(config)
    compiled, jobs, selection = backend.prepare()  # Read-only compiler/catalog authority checks.
    declared = set(selection['selected'])
    for job in jobs:
        declared.update(job['spec'].get('checks') or [])
    bank = compiled['native']['case_set']
    loads = set(compiled['native']['payloads'])
    if len(loads) != 8:
        raise ValueError('incomplete native plan')
    native_required = count(bank['required_cases']) * len(loads)
    if native_required < 4000 or not declared:
        raise ValueError('incomplete declared evaluation coverage')
    path = worker.job_path(config, f'pr-{pr}-{sha}')
    if not path.exists() or not (path / 'status.json').exists():
        if metric != 'unproven':
            raise ValueError('UNPROVEN: no candidate panel, no qualified latency ratio')
        print(f'UNPROVEN: no current-source panel; {len(declared)} checks and {native_required} native case-loads', file=sys.stderr)
        return len(declared) + native_required
    saved = json.loads((path / 'request.json').read_text())
    request = worker.validate_request(saved['request'], config)
    if (worker.job_id(request) != path.name or request['pr_head_sha'] != sha
            or request['mode'] != 'benchmark' or saved['source_sha256'] != config['source_sha256']):
        raise ValueError('candidate or protected instrument binding mismatch')
    status = json.loads((path / 'status.json').read_text())
    if status['state'] != 'finished':
        if metric != 'unproven':
            raise ValueError('UNPROVEN: candidate panel is unfinished')
        print('UNPROVEN: current-source benchmark has not finished', file=sys.stderr)
        return len(declared) + native_required
    job = worker.safe_summary(config, path.name)
    if job['evidence'].get('instrument_sha256') != request['instrument_sha256']:
        raise ValueError('observed protected instrument does not match its request')
    report = job['report']
    if not github.exact_binding(report, 'live', sha):
        raise ValueError('live source is not exactly bound to the committed candidate')
    live = json.loads((path / 'live-report.json').read_text())
    manifest = json.loads((path / 'manifest.json').read_text())
    plan = manifest['native_plan']
    if (set(plan['load_ids']) != loads or plan['case_count'] != bank['required_cases']
            or plan['case_set_id'] != bank['id'] or plan['case_set_sha256'] != bank['case_set_sha256']):
        raise ValueError('native plan does not match the protected compiler')
    coverage = backend.nightly.report_verdict(live)['coverage']
    if not declared.issubset(set(coverage['requested'])):
        raise ValueError('declared checks are absent from the candidate report')
    correct = report['correctness']
    dynamic = correct['dynamic']
    required, passed = count(correct['required']), count(correct['passed'])
    native_passed = count(dynamic['passed_case_loads'])
    if (required != len(set(coverage['requested'])) or required < len(declared)
            or passed != len(set(coverage['passed_under_valid_load'])) or passed > required
            or count(dynamic['required_case_loads']) != native_required or native_passed > native_required):
        raise ValueError('inconsistent canonical coverage counts')
    states = github.status_states(job, 'benchmark')
    if metric == 'unproven':
        deficit = required - passed + native_required - native_passed
        # Zero requires the canonical source/load/cleanup qualifications as well as counts.
        return deficit if states['test-live'] == 'success' else max(1, deficit)
    performance = report['performance']
    value = performance.get('metric')
    if (states['test-live'] != 'success' or performance.get('eligible') is not True
            or performance.get('status') not in ('PASS', 'FAIL')
            or not github.exact_binding(report, 'benchmark', sha)
            or type(value) not in (int, float) or not math.isfinite(value) or value <= 0):
        raise ValueError('UNPROVEN: no correctness-qualified native W1 p95 ratio')
    return value


def local(pr, metric):
    import paramiko
    root = Path(__file__).resolve().parents[2]
    sha = subprocess.check_output(['git', '-C', str(root), 'rev-parse', 'HEAD'], text=True).strip()
    home = Path.home()
    client = paramiko.SSHClient()
    client.load_system_host_keys(str(home / '.ssh/known_hosts'))
    client.set_missing_host_key_policy(paramiko.RejectPolicy())
    try:
        client.connect('78.232.61.137', username='root', key_filename=str(home / '.ssh/pt_bench_ed25519'),
                       look_for_keys=False, allow_agent=True, timeout=15, auth_timeout=15, banner_timeout=15)
        command = shlex.join(['python3', '-', '--remote', '--pr', str(pr), '--metric', metric, '--sha', sha])
        stdin, stdout, stderr = client.exec_command(command, timeout=120)
        stdin.write(Path(__file__).read_text())
        stdin.flush()
        stdin.channel.shutdown_write()
        text, errors = stdout.read().decode(), stderr.read().decode()
        result = stdout.channel.recv_exit_status()
        if errors:
            print(errors, file=sys.stderr, end='')
        if result:
            raise RuntimeError('canonical panel metric refused the evidence')
        value = float(text.strip())
        if not math.isfinite(value):
            raise ValueError('nonfinite panel metric')
        print(text.strip())
    finally:
        client.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pr', type=int, default=2271)
    parser.add_argument('--metric', choices=('unproven', 'w1-ratio'), required=True)
    parser.add_argument('--remote', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--sha', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not 1 <= args.pr <= 9999999999:
        parser.error('invalid PR number')
    if args.remote:
        print(remote(args.sha, args.pr, args.metric))
    else:
        local(args.pr, args.metric)


if __name__ == '__main__':
    main()
