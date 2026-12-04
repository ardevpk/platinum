"""Offline oracle tests for browsers.proxy_targeting, not live platform evidence.

A fake target answers the way a control plane with managed-proxy targeting does (the 400s, the state's
zone in the page, the exit's place reported, mobile served or refused with the reason), and the way one
without it does (a strict proxy schema that refuses `state` outright)."""
import contextlib
import json
import unittest

import checks_browser_proxy_targeting as c
from core import Fail, REGISTRY


class Target:
    def __init__(self, targeting=True, mobile=True, refusal=None, state_tz="America/Los_Angeles"):
        self.targeting, self.mobile, self.refusal, self.state_tz = targeting, mobile, refusal, state_tz
        self.notes, self.metrics, self.deleted, self.tz = [], {}, [], {}

    def reserve(self, n=1):
        pass

    def adopt(self, sid):
        pass

    def time(self, name, ms):
        pass

    def note(self, msg):
        self.notes.append(msg)

    def metric(self, name, value):
        self.metrics[name] = value

    def req(self, method, path, body=None, **_):
        if method == "DELETE":
            self.deleted.append(path)
            return 200, {}, 1
        proxy = body["proxy"]
        if not self.targeting and set(proxy) - {"type", "country"}:
            return 400, {"code": "invalid_request", "error": "proxy: Unrecognized key"}, 1
        if proxy.get("state") == "US-ZZ":
            return 400, {"code": "proxy_invalid", "error": "proxy: state US-ZZ is not an ISO 3166-2 subdivision of US"}, 1
        if proxy.get("city") and not proxy.get("country"):
            return 400, {"code": "proxy_invalid", "error": "proxy: city needs a country (or a state)"}, 1
        if proxy.get("asn") == "ASX":
            return 400, {"code": "proxy_invalid", "error": "proxy: asn must be an autonomous system number"}, 1
        if self.refusal:
            return self.refusal[0], {"code": self.refusal[1], "error": "refused"}, 1
        if proxy.get("network") == "mobile" and not self.mobile:
            return 400, {"code": "residential_targeting_unsupported",
                         "error": "proxy: no residential provider on this deployment can target country US, the mobile pool (iproyal: no mobile pool)"}, 1
        sid = f"sbx_{len(self.tz)}"
        tz = self.state_tz if proxy.get("state") else "America/New_York"
        self.tz[sid] = tz
        view = {"type": "managed", "country": "US", "state": proxy.get("state"), "city": proxy.get("city"),
                "network": proxy.get("network", "residential"), "exit_ip": "198.51.100.1", "exit_city": "Newark",
                "exit_region": "New Jersey", "exit_in_target": False, "timezone": tz}
        return 201, {"id": f"brw_{sid}", "sandbox_id": sid, "proxy": view}, 1

    def exec(self, sid, cmd, timeout_ms=0, check_rc=True):
        return json.dumps({"tz": self.tz[sid], "language": "en-US"}) + "\n", "", 0


class ProxyTargeting(unittest.TestCase):
    def setUp(self):
        self._on = c.browsers_on
        c.browsers_on = lambda ctx: contextlib.nullcontext()

    def tearDown(self):
        c.browsers_on = self._on

    def test_registered_as_a_heavy_serial_correctness_check(self):
        chk = REGISTRY["browsers.proxy_targeting"]
        self.assertEqual((chk.category, chk.kind, chk.cost, chk.serial), ("browsers", "correctness", "heavy", True))

    def test_passes_with_targeting_and_records_the_exit_best_effort(self):
        t = Target()
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["mobile"], "served")
        self.assertEqual(t.metrics["city_exit"]["exit_in_target"], False)
        self.assertEqual(len(t.deleted), 3)

    def test_mobile_refused_with_the_reason_passes(self):
        t = Target(mobile=False)
        c.browsers_proxy_targeting(t)
        self.assertTrue(t.metrics["mobile"].startswith("refused: proxy: no residential provider"))

    def test_a_documented_refusal_of_the_managed_proxy_passes_after_the_400s(self):
        t = Target(refusal=(402, "residential_proxy_requires_payment"))
        c.browsers_proxy_targeting(t)
        self.assertEqual(t.metrics["proxy_targeting"], "residential_proxy_requires_payment")

    def test_fails_without_targeting(self):
        with self.assertRaises(Fail):
            c.browsers_proxy_targeting(Target(targeting=False))

    def test_fails_when_the_state_does_not_set_the_zone(self):
        with self.assertRaisesRegex(Fail, "America/Los_Angeles"):
            c.browsers_proxy_targeting(Target(state_tz="America/New_York"))


if __name__ == "__main__":
    unittest.main()
