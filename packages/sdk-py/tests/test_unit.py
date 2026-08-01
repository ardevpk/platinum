"""Offline unit tests — every request goes through httpx.MockTransport, so
``pytest`` passes with no control plane, no network, no credentials.

Run:  pip install -e '.[test]' && pytest
"""

import asyncio
import json
import os

import httpx
import pytest

import platinum
from platinum import (
    AsyncPlatinum,
    AsyncSandbox,
    AuthenticationError,
    ConflictError,
    ExecResult,
    ForbiddenError,
    NotFoundError,
    Platinum,
    PlatinumConnectionError,
    PlatinumError,
    PlatinumTimeoutError,
    RateLimitError,
    Sandbox,
    ServerError,
    Template,
    ValidationError,
    # private, but the projections' fallback behavior (only alias, only
    # env_name, neither) is easiest to pin directly rather than through a
    # route that always sends both.
    _to_binding,
    _to_sandbox_secrets,
)


def make_client(handler):
    return Platinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def run(coro):
    return asyncio.run(coro)


# ── constructor ────────────────────────────────────────────────────────────

def test_token_env_fallback(monkeypatch):
    monkeypatch.delenv("PT_TOKEN", raising=False)
    with pytest.raises(ValueError):
        Platinum(api_url="http://t")
    monkeypatch.setenv("PT_TOKEN", "env-tok")
    assert Platinum(api_url="http://t").token == "env-tok"


def test_api_url_trailing_slash():
    assert Platinum(token="t", api_url="http://a//").api_url == "http://a"


def test_share_removed_from_surface():
    """virtio-fs share is disabled — neither client exposes `.share`."""
    assert not hasattr(Sandbox(Platinum(token="t", api_url="http://t"), "sbx_x"), "share")
    assert not hasattr(AsyncSandbox(AsyncPlatinum(token="t", api_url="http://t"), "sbx_x"), "share")


# ── error mapping ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("status,code,cls", [
    (400, "bad_request", ValidationError),
    (401, "unauthorized", AuthenticationError),
    (403, "scope_forbidden", ForbiddenError),
    (404, "sandbox_not_found", NotFoundError),
    (409, "sandbox_not_running", ConflictError),
    (429, "rate_limited", RateLimitError),
    (500, "internal", ServerError),
])
def test_error_mapping(status, code, cls):
    dn = make_client(lambda req: httpx.Response(status, json={"error": "detail-here", "code": code}))
    with pytest.raises(cls) as ei:
        dn.sandboxes.get("sbx_x")
    assert isinstance(ei.value, PlatinumError)
    assert ei.value.code == code
    # message is actionable from a bare log line: carries code AND detail
    assert code in str(ei.value)
    assert "detail-here" in str(ei.value)


def test_retry_after_seconds():
    dn = make_client(lambda req: httpx.Response(
        429, json={"error": "slow", "code": "rate_limited"}, headers={"retry-after": "17"}))
    with pytest.raises(RateLimitError) as ei:
        dn.me()
    assert ei.value.retry_after_seconds == 17


def test_transport_errors_wrapped():
    def boom(req):
        raise httpx.ConnectError("refused")
    dn = make_client(boom)
    with pytest.raises(PlatinumConnectionError):
        dn.me()

    def slow(req):
        raise httpx.ReadTimeout("too slow")
    dn2 = make_client(slow)
    with pytest.raises(PlatinumTimeoutError):
        dn2.me()


def test_redirects_followed():
    def handler(req):
        if req.url.path == "/v1/orgs":
            return httpx.Response(308, headers={"location": "http://t/v1/orgs/"})
        return httpx.Response(200, json={"rows": []})
    dn = make_client(handler)
    assert dn.request("GET", "/v1/orgs") == {"rows": []}


# ── exec / run_code ────────────────────────────────────────────────────────

def test_exec_normalizes_missing_fields():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"ok": True, "exit_code": 0}}))
    r = Sandbox(dn, "sbx_1").exec("true")
    assert r.stdout == "" and r.stderr == "" and r.exit_code == 0
    assert r.check() is r


def test_exec_check_raises_with_stderr():
    dn = make_client(lambda req: httpx.Response(200, json={"result": {"stderr": "ka-boom", "exit_code": 3}}))
    r = Sandbox(dn, "sbx_1").exec(["false"])
    with pytest.raises(PlatinumError) as ei:
        r.check()
    assert ei.value.code == "exec_nonzero_exit"
    assert "ka-boom" in str(ei.value)


def test_exec_accepts_string_command():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"result": {"exit_code": 0}})
    dn = make_client(handler)
    Sandbox(dn, "sbx_1").exec("echo hi && ls")
    assert bodies[0]["cmd"] == "echo hi && ls"


def test_run_code_lang_omitted_unless_set():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"stdout": "42", "exit_code": 0, "duration_ms": 7, "lang": "python"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    r = sbx.run_code("print(42)")
    assert "lang" not in bodies[0]
    assert r.duration_ms == 7 and r.lang == "python"
    sbx.run_code("console.log(1)", lang="node")
    assert bodies[1]["lang"] == "node"


# ── waits ──────────────────────────────────────────────────────────────────

def test_wait_running_polls_at_least_once():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "running"}))
    assert Sandbox(dn, "sbx_1").wait_running(timeout=0)["state"] == "running"


def test_wait_state_timeout_and_terminal():
    dn = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "stopping"}))
    with pytest.raises(PlatinumTimeoutError):
        Sandbox(dn, "sbx_1").wait_state("stopped", timeout=0.05, interval=0.02)

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "sbx_1", "state": "failed-start"}))
    with pytest.raises(PlatinumError) as ei:
        Sandbox(dn2, "sbx_1").wait_running(timeout=0.2)
    assert ei.value.code == "terminal_state"


# ── create / list / connect ────────────────────────────────────────────────

def test_create_wait_timeout_ms_implies_wait():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
    dn = make_client(handler)
    dn.sandboxes.create(template="t", wait_timeout_ms=5000)
    assert seen[0] == {"wait_for_state": "running", "wait_timeout_ms": "5000"}
    dn.sandboxes.create(template="t")
    assert seen[1] == {}


def test_create_serializes_template_without_nulls():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})
    dn = make_client(handler)
    dn.sandboxes.create(image=Template.from_alpine_image("3.20").run_cmd("true"))
    img = bodies[0]["image"]
    assert img["base_image"] == "alpine:3.20"
    assert "entrypoint" not in img and "ready_cmd" not in img and "default_cpu" not in img


def test_connect_hydrates_and_404s():
    def handler(req):
        if req.url.path.endswith("sbx_ok"):
            return httpx.Response(200, json={"id": "sbx_ok", "state": "running", "name": "web", "hostId": "h9"})
        return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
    dn = make_client(handler)
    sbx = dn.sandboxes.connect("sbx_ok")
    assert sbx.name == "web" and sbx.host_id == "h9"
    with pytest.raises(NotFoundError):
        dn.sandboxes.connect("sbx_missing")


def test_iter_walks_pages():
    pages = {0: {"rows": [{"id": "a"}, {"id": "b"}], "total": 3, "has_more": True},
             2: {"rows": [{"id": "c"}], "total": 3, "has_more": False}}
    def handler(req):
        return httpx.Response(200, json=pages[int(req.url.params["offset"])])
    dn = make_client(handler)
    assert [s["id"] for s in dn.sandboxes.iter(page_size=2)] == ["a", "b", "c"]


# ── files / networking params ──────────────────────────────────────────────

def test_files_delete_recurse_param():
    seen = []
    def handler(req):
        seen.append(dict(req.url.params))
        return httpx.Response(200, json={"ok": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.files.delete("/tmp/dir", recurse=True)
    assert seen[0].get("recurse") == "true"
    sbx.files.delete("/tmp/f")
    assert "recurse" not in seen[1]


def test_files_exists():
    def handler(req):
        if req.url.params.get("path") == "/there":
            return httpx.Response(200, json={"ok": True, "size": 1, "mode": 420})
        return httpx.Response(404, json={"error": "no such file", "code": "not_found"})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    assert sbx.files.exists("/there") is True
    assert sbx.files.exists("/nope") is False


def test_expose_optional_params():
    bodies = []
    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"url": "u", "port": 8080, "sandbox_id": "sbx_1", "public": True})
    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.expose(8080, public=True, ttl_seconds=60)
    assert bodies[0] == {"port": 8080, "public": True, "ttl_seconds": 60}
    sbx.expose(8080)
    assert bodies[1] == {"port": 8080}


def test_files_watch_parses_sse():
    sse = (b"event: ready\nid: 1\ndata: ok\n\n"
           b"event: change\nid: 2\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/a.txt\"}\n\n"
           b"event: heartbeat\nid: 3\ndata: ok\n\n")
    dn = make_client(lambda req: httpx.Response(200, content=sse))
    events = list(Sandbox(dn, "sbx_1").files.watch("/w", max_seconds=5))
    assert [e["event"] for e in events] == ["ready", "change", "heartbeat"]
    assert events[1]["data"]["path"] == "/w/a.txt"


# ── Template builder ───────────────────────────────────────────────────────

def test_template_specs_never_emit_none():
    t = Template.from_python_image("3.12-slim").pip_install(["fastapi"])
    for spec in (t.to_spec("x"), t.to_image_spec()):
        assert all(v is not None for v in spec.values()), spec
    with_ep = Template.from_alpine_image("3.20").entrypoint("sleep inf")
    assert with_ep.to_image_spec()["entrypoint"] == "sleep inf"
    assert "ready_cmd" not in with_ep.to_image_spec()


def test_template_dataclass_compat():
    """0.1.0 shipped Template as a dataclass — construction patterns, equality
    and asdict from that release must keep working."""
    import dataclasses
    t1 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])   # positional, 0.1.0-style
    t2 = Template("alpine:3.20", [{"op": "run", "cmd": "true"}])
    assert t1 == t2
    assert dataclasses.asdict(t1)["base"] == "alpine:3.20"
    assert Template("a") != Template("b")


def test_template_build_ready_and_timeout():
    polls = {"n": 0}
    def handler(req):
        if req.method == "POST":
            return httpx.Response(200, json={"id": "tpl_9"})
        if req.url.path == "/v1/templates/tpl_9":   # detail row carries the logs
            return httpx.Response(200, json={"id": "tpl_9", "state": "ready", "buildLogs": "step 1/1 done"})
        polls["n"] += 1
        state = "ready" if polls["n"] > 1 else "building"
        return httpx.Response(200, json=[{"id": "tpl_9", "state": state}])
    dn = make_client(handler)
    r = Template.from_alpine_image("3.20").build(dn, "sdk-unit", wait_ms=60_000)
    assert r["state"] == "ready"
    assert r["build_logs"] == "step 1/1 done"

    dn2 = make_client(lambda req: httpx.Response(200, json={"id": "tpl_9"})
                      if req.method == "POST" else httpx.Response(200, json=[{"id": "tpl_9", "state": "building"}]))
    with pytest.raises(PlatinumTimeoutError):
        Template.from_alpine_image("3.20").build(dn2, "sdk-unit", wait_ms=1)


# ── async client ───────────────────────────────────────────────────────────

def make_async_client(handler):
    return AsyncPlatinum(token="tok", api_url="http://t", transport=httpx.MockTransport(handler))


def test_async_basic_flow():
    async def main():
        def handler(req):
            p = req.url.path
            if p == "/v1/sandboxes" and req.method == "POST":
                return httpx.Response(200, json={"id": "sbx_1", "state": "running"})
            if p.endswith("/exec"):
                return httpx.Response(200, json={"result": {"exit_code": 0}})
            if p == "/v1/sandboxes/sbx_404":
                return httpx.Response(404, json={"error": "gone", "code": "sandbox_not_found"})
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            sbx = await dn.sandboxes.create(template="t", wait_for_running=True)
            r = await sbx.exec("true")
            assert isinstance(r, ExecResult) and r.stdout == ""
            with pytest.raises(NotFoundError):
                await dn.sandboxes.get("sbx_404")
    run(main())


def test_async_iter_and_watch():
    async def main():
        pages = {0: {"rows": [{"id": "a"}], "total": 2, "has_more": True},
                 1: {"rows": [{"id": "b"}], "total": 2, "has_more": False}}
        sse = (b"event: ready\ndata: ok\n\n"
               b"event: change\ndata: {\"ts\":1,\"type\":\"file\",\"path\":\"/w/x\"}\n\n")
        def handler(req):
            if req.url.path == "/v1/sandboxes":
                return httpx.Response(200, json=pages[int(req.url.params["offset"])])
            if req.url.path.endswith("/files/watch"):
                return httpx.Response(200, content=sse)
            return httpx.Response(200, json={"ok": True})
        async with make_async_client(handler) as dn:
            got = [s["id"] async for s in dn.sandboxes.iter(page_size=1)]
            assert got == ["a", "b"]
            from platinum.aio import AsyncSandbox
            sb = AsyncSandbox(dn, "sbx_1")
            events = [e async for e in sb.files.watch("/w", max_seconds=5)]
            assert [e["event"] for e in events] == ["ready", "change"]
    run(main())


# ── org secrets ────────────────────────────────────────────────────────────

SECRET = {
    "id": "sec_01J", "name": "stripe", "description": "live key", "current_gen": 3,
    "allow": ["api.stripe.com"], "headers": ["authorization"], "on_echo": "block",
    "created_at": "2026-07-29T00:00:00.000Z", "created_by": "usr_1", "last_used_at": None,
}
BINDING = {
    "id": "sb_01J", "sandbox_id": "sbx_1", "secret_id": "sec_01J", "env_name": "STRIPE",
    "created_at": "2026-07-29T00:00:00.000Z", "revoked_at": None,
}


def test_secrets_create_body_and_projection():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    s = dn.secrets.create("stripe", "sk_live_x", allow=["api.stripe.com"], headers=["authorization"])
    assert seen[0][:2] == ("POST", "/v1/secrets")
    assert seen[0][2] == {"name": "stripe", "value": "sk_live_x",
                          "allow": ["api.stripe.com"], "headers": ["authorization"]}
    assert s["name"] == "stripe" and s["current_gen"] == 3
    # unset optionals are ABSENT, not null
    assert "description" not in seen[0][2] and "on_echo" not in seen[0][2]


@pytest.mark.parametrize("bad", ["*.s3.amazonaws.com", "*", "api.*.com"])
def test_secrets_wildcard_allow_refused_before_the_wire(bad):
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=SECRET)

    dn = make_client(handler)
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[bad], headers=["x"])
    assert ei.value.code == "wildcard_allow_forbidden"
    # update() guards the same field for the same reason
    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.update("sec_01J", allow=[bad])
    assert ei2.value.code == "wildcard_allow_forbidden"
    assert calls == []


def test_secrets_empty_allow_refused():
    dn = make_client(lambda req: httpx.Response(201, json=SECRET))
    with pytest.raises(PlatinumError) as ei:
        dn.secrets.create("a", "v", allow=[], headers=["x"])
    assert ei.value.code == "invalid_allow"


def test_secrets_list_normalizes_both_page_shapes():
    wire = make_client(lambda req: httpx.Response(
        200, json={"rows": [SECRET], "next_cursor": "sec_01H", "limit": 50}))
    a = wire.secrets.list(limit=2, cursor="sec_01K")
    assert [x["id"] for x in a["items"]] == ["sec_01J"]
    assert a["cursor"] == "sec_01H"

    contract = make_client(lambda req: httpx.Response(
        200, json={"items": [SECRET], "total": 1, "cursor": None}))
    b = contract.secrets.list()
    assert b["total"] == 1 and b["cursor"] is None


def test_secrets_routes_and_bindings():
    seen = []

    def handler(req):
        body = json.loads(req.content) if req.content else None
        seen.append((req.method, req.url.path, body))
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "GET":
            return httpx.Response(200, json={**SECRET, "bindings": [BINDING]})
        if req.url.path == "/v1/secrets/sec_01J" and req.method == "DELETE":
            return httpx.Response(200, json={"id": "sec_01J", "name": "stripe",
                                             "deleted": True, "value_erased": True})
        if req.url.path == "/v1/secrets/bindings":
            return httpx.Response(201, json=BINDING)
        if req.url.path.startswith("/v1/secrets/bindings/"):
            return httpx.Response(200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"})
        return httpx.Response(200, json=SECRET)

    dn = make_client(handler)

    detail = dn.secrets.get("sec_01J")
    assert [b["env_name"] for b in detail["bindings"]] == ["STRIPE"]

    dn.secrets.rotate("sec_01J", "sk_live_new")
    assert seen[1][:2] == ("POST", "/v1/secrets/sec_01J/versions")
    assert seen[1][2] == {"value": "sk_live_new"}

    dn.secrets.update("sec_01J", description="d", headers=["x-api-key"])
    assert seen[2][0] == "PATCH" and seen[2][2] == {"description": "d", "headers": ["x-api-key"]}

    assert dn.secrets.delete("sec_01J")["value_erased"] is True

    b = dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE")
    # BOTH spellings on the wire, always equal, so a control plane that only
    # knows one of them still understands the request.
    assert seen[4][2] == {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}
    assert b["id"] == "sb_01J"

    u = dn.secrets.unbind("sb_01J")
    assert seen[5][0] == "DELETE"
    assert u["revoked_at"] == "2026-07-29T01:00:00.000Z"


def test_secrets_update_sends_name():
    """A rename is reachable through the SDK, sync and async alike."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json={**SECRET, "name": "stripe-live"})

    dn = make_client(handler)
    s = dn.secrets.update("sec_01J", name="stripe-live", description="d")
    assert seen[0][0] == "PATCH"
    assert seen[0][2] == {"name": "stripe-live", "description": "d"}
    assert s["name"] == "stripe-live"

    async def main():
        async with make_async_client(handler) as adn:
            await adn.secrets.update("sec_01J", name="stripe-live", description="d")
    run(main())
    assert seen[1] == seen[0]


WARNING = ("the credential is revoked, but the host did not accept the updated egress policy — "
           "requests from this sandbox to that hostname will fail closed until the policy "
           "is re-applied")


def test_unbind_carries_the_warning_through():
    """The ONLY signal that a revoke left the sandbox's datapath failing closed.
    A projection that drops it turns a broken egress policy into a success."""
    warned = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
    assert warned.secrets.unbind("sb_01J")["warning"] == WARNING

    clean = make_client(lambda req: httpx.Response(
        200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z"}))
    assert "warning" not in clean.secrets.unbind("sb_01J")

    # An empty string is not a warning.
    blank = make_client(lambda req: httpx.Response(200, json={**BINDING, "warning": ""}))
    assert "warning" not in blank.secrets.unbind("sb_01J")

    # bind() shares the projection and simply never sees the field.
    bound = make_client(lambda req: httpx.Response(201, json=BINDING))
    assert "warning" not in bound.secrets.bind(sandbox_id="sbx_1", secret="a", env_name="A")


def test_async_unbind_carries_the_warning_too():
    """aio reuses _to_binding, so this pins the shared projection, not a copy."""
    async def main():
        handler = (lambda req: httpx.Response(
            200, json={**BINDING, "revoked_at": "2026-07-29T01:00:00.000Z", "warning": WARNING}))
        async with make_async_client(handler) as adn:
            assert (await adn.secrets.unbind("sb_01J"))["warning"] == WARNING
    run(main())


def test_secrets_id_is_one_path_segment():
    seen = []

    def handler(req):
        # raw_path, not path: httpx's .path gives the DECODED form, which would
        # hide the very escaping this test exists to pin.
        seen.append(req.url.raw_path.decode())
        return httpx.Response(200, json=SECRET)

    make_client(handler).secrets.get("sec_x/../sandboxes")
    assert seen[0] == "/v1/secrets/sec_x%2F..%2Fsandboxes"


# ── bind(): alias / env_name, one field with two spellings ─────────────────

def test_secrets_bind_alias_and_env_name_equivalence():
    """env_name (positional, the original spelling) and alias (keyword) name
    the same field. Both must reach the wire, always equal, and a positional
    call — the shape that ships today — must still work unchanged."""
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)
    want = {"sandbox_id": "sbx_1", "secret": "stripe", "alias": "STRIPE", "env_name": "STRIPE"}

    dn.secrets.bind("sbx_1", "stripe", "STRIPE")           # positional, pre-alias call shape
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", alias="STRIPE")     # new keyword spelling
    assert seen[-1][2] == want

    dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="STRIPE")  # agreeing is fine
    assert seen[-1][2] == want


def test_secrets_bind_alias_conflict_and_required_refused_client_side():
    calls = []

    def handler(req):
        calls.append(req.url.path)
        return httpx.Response(201, json=BINDING)

    dn = make_client(handler)

    with pytest.raises(PlatinumError) as ei:
        dn.secrets.bind("sbx_1", "stripe", env_name="STRIPE", alias="OTHER")
    assert ei.value.code == "alias_conflict"

    with pytest.raises(PlatinumError) as ei2:
        dn.secrets.bind("sbx_1", "stripe")
    assert ei2.value.code == "alias_required"

    # Both refusals are client-side — neither ever reached the transport.
    assert calls == []


def test_async_secrets_bind_alias_conflict():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content)))
            return httpx.Response(201, json=BINDING)

        async with make_async_client(handler) as adn:
            await adn.secrets.bind("sbx_1", "stripe", "STRIPE")
            assert seen[-1][2] == {"sandbox_id": "sbx_1", "secret": "stripe",
                                   "alias": "STRIPE", "env_name": "STRIPE"}
            with pytest.raises(PlatinumError) as ei:
                await adn.secrets.bind("sbx_1", "stripe", env_name="A", alias="B")
            assert ei.value.code == "alias_conflict"
    run(main())


# ── _to_binding / _to_sandbox_secrets projections ───────────────────────────

def test_to_binding_carries_both_alias_spellings_and_header():
    # only env_name on the wire -> alias falls back to it
    b1 = _to_binding({**BINDING, "header": "authorization"})
    assert b1["alias"] == "STRIPE" and b1["env_name"] == "STRIPE" and b1["header"] == "authorization"

    # only alias on the wire (a control plane that only knows the new spelling)
    b2 = _to_binding({"id": "sb_1", "alias": "OPENAI"})
    assert b2["alias"] == "OPENAI" and b2["env_name"] == "OPENAI"

    # neither -> both empty, never one populated and the other missing
    b3 = _to_binding({"id": "sb_1"})
    assert b3["alias"] == "" and b3["env_name"] == ""
    # no header on the wire -> None, not absent and not ""
    assert b3["header"] is None


SANDBOX_SECRETS_BODY = {
    "sandbox_id": "sbx_1", "epoch": 3, "leased_epoch": 3, "state": "armed",
    "implied_egress": {
        "domains": ["api.stripe.com"],
        "rules": {"api.stripe.com": ["authorization"]},
        "proxy": True,
    },
    "secrets": [{
        "binding_id": "sb_01J", "secret_id": "sec_01J", "secret_name": "stripe",
        "env_name": "STRIPE", "hosts": ["api.stripe.com"], "header": "authorization",
        "on_echo": "block", "gen": 1, "state": "armed",
    }],
}


def test_to_sandbox_secrets_projection():
    out = _to_sandbox_secrets(SANDBOX_SECRETS_BODY)
    assert out["sandbox_id"] == "sbx_1" and out["epoch"] == 3 and out["leased_epoch"] == 3
    assert out["state"] == "armed"
    assert out["implied_egress"] == {
        "domains": ["api.stripe.com"], "rules": {"api.stripe.com": ["authorization"]}, "proxy": True,
    }
    item = out["secrets"][0]
    # alias/env_name fall back to each other exactly like a binding does.
    assert item["alias"] == "STRIPE" and item["env_name"] == "STRIPE"
    assert item["header"] == "authorization" and item["hosts"] == ["api.stripe.com"]
    # policy_blocked/warning are ABSENT, not padded to []/"" — a caller must be
    # able to check `"policy_blocked" in result` rather than a falsy value.
    assert "policy_blocked" not in out and "warning" not in out

    blocked = _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "unavailable",
                                   "policy_blocked": ["proxy_required"], "warning": "w"})
    assert blocked["policy_blocked"] == ["proxy_required"] and blocked["warning"] == "w"
    assert blocked["state"] == "unavailable"

    # an unrecognized state string never leaks through as-is
    assert _to_sandbox_secrets({**SANDBOX_SECRETS_BODY, "state": "bogus"})["state"] == "unavailable"

    # garbage input never raises — same defensive-default rule as _to_secret
    assert _to_sandbox_secrets(None)["secrets"] == []
    assert _to_sandbox_secrets(None)["state"] == "unavailable"


# ── sandbox-scoped secrets: sbx.secrets.{list,set,detach} ──────────────────

def test_sandbox_secrets_list_hits_the_right_route():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    got = Sandbox(dn, "sbx_1").secrets.list()
    assert seen[0] == ("GET", "/v1/sandboxes/sbx_1/secrets")
    assert got["sandbox_id"] == "sbx_1" and got["secrets"][0]["alias"] == "STRIPE"


def test_sandbox_secrets_set_serializes_entries_and_hits_put():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.path, json.loads(req.content)))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    sbx = Sandbox(dn, "sbx_1")
    sbx.secrets.set(["stripe-live",
                    {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
                    {"secret_id": "sec_02K"}])
    assert seen[0][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
    assert seen[0][2] == {"secrets": [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]}
    # set([]) is a real request that detaches everything, not a no-op skip.
    sbx.secrets.set([])
    assert seen[1][2] == {"secrets": []}


def test_sandbox_secrets_detach_quotes_the_alias():
    seen = []

    def handler(req):
        seen.append((req.method, req.url.raw_path.decode()))
        return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

    dn = make_client(handler)
    Sandbox(dn, "sbx_1").secrets.detach("weird/../alias")
    assert seen[0] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/weird%2F..%2Falias")


def test_async_sandbox_secrets_mirror_sync_routes():
    async def main():
        seen = []

        def handler(req):
            seen.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SANDBOX_SECRETS_BODY)

        async with make_async_client(handler) as adn:
            from platinum.aio import AsyncSandbox
            sbx = AsyncSandbox(adn, "sbx_1")
            got = await sbx.secrets.list()
            assert seen[-1][:2] == ("GET", "/v1/sandboxes/sbx_1/secrets")
            assert got["secrets"][0]["env_name"] == "STRIPE"

            await sbx.secrets.set(["stripe-live"])
            assert seen[-1][:2] == ("PUT", "/v1/sandboxes/sbx_1/secrets")
            assert seen[-1][2] == {"secrets": ["stripe-live"]}

            await sbx.secrets.detach("stripe-live")
            assert seen[-1][:2] == ("DELETE", "/v1/sandboxes/sbx_1/secrets/stripe-live")
    run(main())


# ── sandboxes.create(secrets=...) ───────────────────────────────────────────

def test_create_secrets_param_reaches_the_body_serialized():
    """The kwarg whitelist in create() builds `body` key by key — a new kwarg
    not added there is silently dropped. This pins that `secrets=` survives,
    serialized through the same normalizer PUT /:id/secrets uses."""
    bodies = []

    def handler(req):
        bodies.append(json.loads(req.content))
        return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

    dn = make_client(handler)
    dn.sandboxes.create(template="pt-base", secrets=[
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret_id": "sec_02K", "name": "ignored-once-secret_id-is-present"},
    ])
    assert bodies[0]["secrets"] == [
        "stripe-live",
        {"secret": "openai", "alias": "OPENAI", "header": "authorization"},
        {"secret": "sec_02K"},
    ]

    # omitted entirely when not given — never a stray `"secrets": null`.
    dn.sandboxes.create(template="pt-base")
    assert "secrets" not in bodies[1]


def test_async_create_secrets_param_reaches_the_body():
    async def main():
        bodies = []

        def handler(req):
            bodies.append(json.loads(req.content))
            return httpx.Response(200, json={"id": "sbx_1", "state": "provisioning"})

        async with make_async_client(handler) as adn:
            await adn.sandboxes.create(template="pt-base", secrets=["stripe-live"])
            assert bodies[0]["secrets"] == ["stripe-live"]
    run(main())


POISON = {
    "value": "sk_live_LEAKED", "secret_value": "sk_live_LEAKED", "plaintext": "sk_live_LEAKED",
    "placeholder": "pt_secret_0123456789ABCDEFGHJKMNPQRS",
    "value_enc": {"v": 2, "c": "sk_live_LEAKED"},
}


def _poison_handler(req):
    if req.url.path == "/v1/secrets" and req.method == "GET":
        return httpx.Response(200, json={"rows": [{**SECRET, **POISON}], "next_cursor": None})
    if req.url.path.startswith("/v1/secrets/bindings"):
        return httpx.Response(200, json={**BINDING, **POISON})
    if req.url.path.startswith("/v1/sandboxes/") and "/secrets" in req.url.path:
        # GET/PUT/DELETE /:id/secrets — same guarantee, one level down.
        return httpx.Response(200, json={
            **SANDBOX_SECRETS_BODY, **POISON,
            "secrets": [{**SANDBOX_SECRETS_BODY["secrets"][0], **POISON}],
        })
    if req.method == "GET":
        return httpx.Response(200, json={**SECRET, **POISON,
                                         "bindings": [{**BINDING, **POISON}]})
    return httpx.Response(200, json={**SECRET, **POISON})


def _assert_no_value(results):
    for r in results:
        dump = json.dumps(r)
        assert "sk_live_LEAKED" not in dump
        assert "pt_secret_" not in dump
        for k in ("value", "secret_value", "plaintext", "placeholder", "value_enc"):
            assert k not in r


def test_no_sync_method_returns_a_value_even_if_the_api_sends_one():
    """The product guarantee, pinned at the client boundary. Any new secrets
    method must be added here."""
    dn = make_client(_poison_handler)
    _assert_no_value([
        dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
        dn.secrets.list(),
        dn.secrets.get("sec_01J"),
        dn.secrets.update("sec_01J", description="d"),
        dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
        dn.secrets.delete("sec_01J"),
        dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
        dn.secrets.unbind("sb_01J"),
        Sandbox(dn, "sbx_1").secrets.list(),
        Sandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
        Sandbox(dn, "sbx_1").secrets.detach("stripe-live"),
    ])


def test_no_async_method_returns_a_value_either():
    async def main():
        async with make_async_client(_poison_handler) as dn:
            _assert_no_value([
                await dn.secrets.create("a", "sk_live_LEAKED", allow=["h.example.com"], headers=["x"]),
                await dn.secrets.list(),
                await dn.secrets.get("sec_01J"),
                await dn.secrets.update("sec_01J", description="d"),
                await dn.secrets.rotate("sec_01J", "sk_live_LEAKED"),
                await dn.secrets.delete("sec_01J"),
                await dn.secrets.bind(sandbox_id="sbx_1", secret="stripe", env_name="STRIPE"),
                await dn.secrets.unbind("sb_01J"),
                await AsyncSandbox(dn, "sbx_1").secrets.list(),
                await AsyncSandbox(dn, "sbx_1").secrets.set(["stripe-live"]),
                await AsyncSandbox(dn, "sbx_1").secrets.detach("stripe-live"),
            ])
    run(main())


def test_async_secrets_mirror_the_sync_bodies():
    """Same route, same body, awaited — the mirror rule, checked not assumed."""
    sync_seen, async_seen = [], []

    def rec(sink):
        def handler(req):
            sink.append((req.method, req.url.path, json.loads(req.content) if req.content else None))
            return httpx.Response(200, json=SECRET)
        return handler

    dn = make_client(rec(sync_seen))
    dn.secrets.create("stripe", "v", allow=["api.stripe.com"], headers=["authorization"],
                      description="d", on_echo="redact")
    dn.secrets.rotate("sec_01J", "v2")

    async def main():
        async with make_async_client(rec(async_seen)) as adn:
            await adn.secrets.create("stripe", "v", allow=["api.stripe.com"],
                                     headers=["authorization"], description="d", on_echo="redact")
            await adn.secrets.rotate("sec_01J", "v2")
    run(main())

    assert sync_seen == async_seen


def test_async_mirrors_sync_surface():
    """Every sync method in the parity manifest must exist on the async client
    with the same (python) name — keeps platinum.aio from drifting."""
    import platinum.aio as aio
    manifest_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                 "..", "..", "sdk-parity.json")
    if not os.path.exists(manifest_path):
        pytest.skip("sdk-parity.json not present (installed-package run)")
    with open(manifest_path) as f:
        manifest = json.load(f)
    dn = AsyncPlatinum(token="x", api_url="http://127.0.0.1:1")
    sbx = aio.AsyncSandbox(dn, "sbx_x")
    roots = {"client": dn, "sandbox": sbx}
    missing = []
    for root, obj in roots.items():
        for e in manifest[root]:
            cur = obj
            ok = True
            for part in e["py"].split("."):
                if not hasattr(cur, part):
                    ok = False
                    break
                cur = getattr(cur, part)
            if not ok:
                missing.append(f"async {root}.{e['py']}")
    assert not missing, f"async client missing: {missing}"
