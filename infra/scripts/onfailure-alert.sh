#!/bin/sh
# Posted by platinum-host-agent-alert.service's ExecStart when the host-agent
# unit enters the failed state (OnFailure=). Kept as a standalone script — NOT
# inline in the unit's ExecStart — because systemd applies its own C-style
# unescaping to ExecStart lines (\" becomes ") BEFORE handing the command to
# /bin/sh, which silently collapsed the JSON's quotes into a malformed body.
# A plain script file has no such layer, so the quotes survive verbatim.
#
# No-op (exit 0) when PT_ONFAILURE_URL is unset, so a host with no alert webhook
# configured never errors. The trailing `|| true` on curl means a failed POST
# never turns this oneshot itself into a failed unit.
#
# PT_ONFAILURE_URL is provided by the unit's EnvironmentFile=/etc/platinum/host.env.
#
# Optional $1 = the failed unit's name (e.g. platinum-edge-proxy). Defaults to
# platinum-host-agent so the original host-agent alert (which calls this with no
# argument) is unchanged. This lets one script serve every OnFailure= unit.
[ -n "${PT_ONFAILURE_URL:-}" ] || exit 0
unit="${1:-platinum-host-agent}"
h=$(hostname)
curl -fsS --max-time 10 -X POST "$PT_ONFAILURE_URL" \
  -H 'Content-Type: application/json' \
  -d "{\"text\":\"🚨 ${unit} entered failed state on ${h}\",\"host\":\"${h}\",\"unit\":\"${unit}\",\"state\":\"failed\"}" \
  || true
