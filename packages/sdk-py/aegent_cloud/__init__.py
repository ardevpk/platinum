"""AegentCloud Python SDK.

Quick start:

    from aegent_cloud import AegentCloud
    dn = AegentCloud(token="dnah_live_...", api_url="https://api.aegent-cloud.xyz")

    sbx = dn.sandboxes.create(template="dnah-base")
    sbx.wait_running()
    print(sbx.exec(["uname", "-a"]).stdout)
    print(sbx.expose(8000)["url"])
    sbx.delete()

Async variant:
    async with AegentCloud(token=..., async_=True) as dn:
        sbx = await dn.sandboxes.create_async(...)
"""

from __future__ import annotations
import os
import time
from dataclasses import dataclass
from typing import Any, Optional

import httpx

__all__ = ["AegentCloud", "Sandbox", "AegentCloudError", "ExecResult"]


class AegentCloudError(Exception):
    def __init__(self, status: int, body: Any, message: str):
        super().__init__(message)
        self.status = status
        self.body = body


@dataclass
class ExecResult:
    stdout: str
    stderr: str
    exit_code: int
    error: Optional[str] = None

    def check(self) -> "ExecResult":
        """Raise if exit_code != 0 (analogous to subprocess.check_output)."""
        if self.exit_code != 0:
            raise AegentCloudError(0, self, f"exec exit_code={self.exit_code}: {self.stderr or self.error}")
        return self


class _Sandboxes:
    def __init__(self, client: "AegentCloud"):
        self._c = client

    def create(self, template: str, cpu: int = 1, ram_mb: int = 512, disk_gb: int = 2,
               metadata: Optional[dict] = None) -> "Sandbox":
        body = {"template": template, "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb}
        if metadata is not None:
            body["metadata"] = metadata
        r = self._c._req("POST", "/v1/sandboxes", json=body)
        return Sandbox(self._c, r["id"])

    def get(self, sandbox_id: str) -> dict:
        return self._c._req("GET", f"/v1/sandboxes/{sandbox_id}")

    def delete(self, sandbox_id: str) -> None:
        self._c._req("DELETE", f"/v1/sandboxes/{sandbox_id}")


class _Templates:
    def __init__(self, client: "AegentCloud"):
        self._c = client

    def list(self) -> list:
        return self._c._req("GET", "/v1/templates")


class AegentCloud:
    def __init__(self, token: Optional[str] = None, api_url: Optional[str] = None,
                 timeout: float = 60.0):
        self.token = token or os.environ.get("AEC_TOKEN")
        if not self.token:
            raise ValueError("AegentCloud(token=...) or AEC_TOKEN env required")
        self.api_url = (api_url or os.environ.get("AEC_API_URL") or "http://127.0.0.1:3000").rstrip("/")
        self._http = httpx.Client(timeout=timeout, headers={"authorization": f"Bearer {self.token}"})
        self.sandboxes = _Sandboxes(self)
        self.templates = _Templates(self)

    def __enter__(self): return self
    def __exit__(self, *a): self._http.close()
    def close(self): self._http.close()

    def _req(self, method: str, path: str, json: Optional[dict] = None) -> Any:
        kwargs: dict = {}
        if json is not None: kwargs["json"] = json
        r = self._http.request(method, self.api_url + path, **kwargs)
        body: Any
        try: body = r.json()
        except Exception: body = r.text
        if r.status_code >= 300:
            raise AegentCloudError(r.status_code, body, f"{method} {path} -> {r.status_code}")
        return body

    def health(self) -> dict:
        return self._req("GET", "/health")


class Sandbox:
    def __init__(self, client: AegentCloud, sandbox_id: str):
        self._c = client
        self.id = sandbox_id

    def refresh(self) -> dict:
        return self._c.sandboxes.get(self.id)

    def wait_running(self, timeout: float = 30.0, interval: float = 0.25) -> dict:
        deadline = time.time() + timeout
        last: dict = {}
        while time.time() < deadline:
            last = self.refresh()
            if last["state"] == "running":
                return last
            if last["state"].startswith("failed") or last["state"] in ("lost", "deleted"):
                raise AegentCloudError(0, last, f"sandbox {self.id} terminal: {last['state']}")
            time.sleep(interval)
        raise AegentCloudError(0, last, f"timeout waiting for running ({last.get('state')})")

    def exec(self, cmd: list, timeout_ms: int = 30_000) -> ExecResult:
        r = self._c._req("POST", f"/v1/sandboxes/{self.id}/exec",
                         json={"cmd": cmd, "timeout_ms": timeout_ms})
        if r.get("error"):
            raise AegentCloudError(0, r, r["error"])
        rr = r["result"]
        return ExecResult(stdout=rr.get("stdout", ""), stderr=rr.get("stderr", ""),
                          exit_code=rr.get("exit_code", 0), error=rr.get("error"))

    def sh(self, script: str, timeout_ms: int = 30_000) -> ExecResult:
        return self.exec(["sh", "-c", script], timeout_ms=timeout_ms)

    def expose(self, port: int) -> dict:
        return self._c._req("POST", f"/v1/sandboxes/{self.id}/expose", json={"port": port})

    def delete(self) -> None:
        self._c.sandboxes.delete(self.id)

    def __repr__(self) -> str:
        return f"<Sandbox id={self.id}>"
