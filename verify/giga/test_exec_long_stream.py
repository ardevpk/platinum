"""exec.long_command_streams (checks_exec.py) turns the org's execLongStream on with the operator key and
must put it back without hiding why the check failed: a failed restore is recorded and the check's own
failure propagates, and a successful restore is followed by a pause so the serial checks after it do not
run under the setting. Offline: the API is faked at gutil.raw."""
import json
import types

import pytest

import checks_exec as ce
import core


class FakeAPI:
    def __init__(self, exec_answer, restore_ok=True):
        self.exec_answer = exec_answer
        self.restore_ok = restore_ok
        self.patches = []

    def raw(self, ctx, method, path, data=None, headers=None, timeout=60, auth=True, absolute=False,
            retry_429=True, response_headers=None):
        if method == "PATCH":
            body = json.loads(data)
            self.patches.append(body)
            if "set" in body and body["set"].get(ce.LONG_FIELD) is True:
                return 200, json.dumps({"old": {}, "value": {}, "entry": {}}).encode()
            return (200, b'{"old": {}}') if self.restore_ok else (503, b'{"error": "unavailable"}')
        code, hdrs, body = self.exec_answer
        if response_headers is not None:
            response_headers.update(hdrs)
        return code, body


def _ctx(tmp_path):
    key = tmp_path / "admin.key"
    key.write_text("ADMINKEY\n")
    metrics, notes = {}, []
    return types.SimpleNamespace(
        t=types.SimpleNamespace(api="http://t", key="k", meta={"admin_key_file": str(key)}),
        req=lambda *a, **k: (200, {"orgId": "org_x"}, 1.0), create=lambda: ("sbx_1", 1.0),
        note=notes.append, time=lambda *a: None, metric=metrics.__setitem__, metrics=metrics, notes=notes)


@pytest.fixture
def run(monkeypatch, tmp_path):
    pauses = []
    monkeypatch.setattr(ce, "request_pause", lambda ctx, s: pauses.append(s))
    monkeypatch.setattr(ce, "CONFIG_SETTLE_S", 0)
    clock = iter([0.0, 101.0])
    monkeypatch.setattr(ce, "time", types.SimpleNamespace(time=lambda: next(clock), monotonic=lambda: 0.0))

    def go(api):
        monkeypatch.setattr(ce.g, "raw", api.raw)
        ctx = _ctx(tmp_path)
        return ctx, pauses, (lambda: ce.long_command_streams(ctx))
    return go


STREAMED_OK = (200, {"x-pt-exec-streamed": "1"}, b'  {"result": {"ok": true, "stdout": "done\\n", "exit_code": 0}}')
CLAMPED = (200, {}, b'{"result": {"ok": false, "exit_code": -1, "error": "timeout", "timed_out": true}, "timeout_ms": 85000}')


def test_a_failed_restore_does_not_mask_the_checks_own_failure(run):
    api = FakeAPI(CLAMPED, restore_ok=False)
    ctx, pauses, check = run(api)
    with pytest.raises(core.Fail) as e:
        check()
    assert "x-pt-exec-streamed" in str(e.value)            # the check's own failure, not the restore's
    assert "503" in ctx.metrics["restore_failed"]
    assert api.patches[-1] == {"unset": [ce.LONG_FIELD]}


def test_a_failed_restore_after_a_pass_is_the_failure(run):
    api = FakeAPI(STREAMED_OK, restore_ok=False)
    ctx, pauses, check = run(api)
    with pytest.raises(core.Fail) as e:
        check()
    assert "org-overrides" in str(e.value)
    assert pauses == [0]                                    # no settle pause after a restore that failed


def test_the_restore_is_followed_by_a_pause(run):
    api = FakeAPI(STREAMED_OK)
    ctx, pauses, check = run(api)
    check()
    assert api.patches == [{"set": {ce.LONG_FIELD: True}}, {"unset": [ce.LONG_FIELD]}]
    assert pauses == [0, ce.RESTORE_SETTLE_S]
    assert ce.RESTORE_SETTLE_S >= 20                       # past one app_config refresh (20 s)
