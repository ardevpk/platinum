#!/usr/bin/env python3
"""benchboard — live optimization + system observability panel.

Panels: the multi-armed bandit (which search backend is winning), the
empirical-Bernstein cut-early race, convergence, the Pareto front, the REAL run
ledger (every workload run against the bench with its gate verdicts), the
spawn-latency distribution of the latest run (client-observed vs server-side),
the stress knee, and the system-under-test vitals (the bench CP's aec_* gauges +
health latency). Reads benchloop's benchstate.json (the optimization), the
harness ledger benchruns.jsonl (the measurements), kneestate.json (the stress
ramp), and polls the CP. Basic-auth gated; tokens stay server-side.

  CP_URL=http://<cp>:3000 BENCH_ADMIN_TOKEN=.. BENCH_USER=admin BENCH_PASS=.. \
  BENCH_STATE=/root/benchstate.json BENCH_LEDGER=/root/benchruns.jsonl python3 benchboard.py
"""
from __future__ import annotations

import base64
import hmac
import json
import os
import threading
import time
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import loadlab_panel  # the Load Lab page + its server-side proxy to the bench-CP engine (verify/giga/LOADLAB.md)

CP = os.environ.get("CP_URL", "http://127.0.0.1:3000").rstrip("/")
TOKEN = os.environ.get("BENCH_ADMIN_TOKEN", "")
PORT = int(os.environ.get("PORT", "8080"))
PANEL_USER = os.environ.get("BENCH_USER", "admin")
PANEL_PASS = os.environ.get("BENCH_PASS", "")
STATE = os.environ.get("BENCH_STATE", "/root/benchstate.json")
LEDGER = os.environ.get("BENCH_LEDGER", "/root/benchruns.jsonl")
KNEE = os.environ.get("BENCH_KNEE", "/root/kneestate.json")
# What the bench hardware is, shown on the panel so nobody reads an absolute
# bench latency as a prod number.
FIDELITY = os.environ.get("BENCH_FIDELITY_NOTE", "")
# Code experiments (paired A/B of candidate patches), written by ab_analyze runs.
EXPERIMENTS = os.environ.get("BENCH_EXPERIMENTS", "/root/experiments.json")
# Twin fidelity: prod-measured vs twin-predicted phase latencies (written by twin.py fit).
TWIN = os.environ.get("BENCH_TWIN", "/root/twin.json")
# Code proposals (propose.py → proposals.jsonl): candidate patches and their gates.
PROPOSALS = os.environ.get("BENCH_PROPOSALS", "/root/proposals.jsonl")
# Prod health, read-only (pae observe -> prod_tail.py --summary, copied in here).
PRODWATCH = os.environ.get("BENCH_PRODWATCH", "/root/prodwatch.json")
WINS = os.environ.get("BENCH_WINS", "/root/wins.json")  # ship.py: every win walked to prod
# The 24/7 twin suite (suite.py on the bench CP, served next to the CP API).
SUITE_URL = os.environ.get("BENCH_SUITE_URL", CP.rsplit(":", 1)[0] + ":8080/suite-latest.json")
_suite: dict = {}
# The eval leaderboard (rate.py on the bench CP): every candidate rated by the same exam.
LB_URL = os.environ.get("BENCH_LB_URL", SUITE_URL.rsplit("/", 1)[0] + "/leaderboard.json")
_lb: dict = {}
# The giga eval (verify/giga on the bench CP): correctness + every start kind, twin and prod synthetic.
GIGA_URL = os.environ.get("BENCH_GIGA_URL", SUITE_URL.rsplit("/", 1)[0] + "/giga-summary.json")
_giga: dict = {}
# The per-deploy Dev regression diff (giga-sync on the bench CP): what the last Dev deploy broke or fixed.
DEVREG_URL = os.environ.get("BENCH_DEVREG_URL", SUITE_URL.rsplit("/", 1)[0] + "/giga-dev-regressions.json")
_devreg: dict = {}


def _suite_poller():
    global _suite, _lb, _giga, _devreg
    while True:
        for url, name in ((SUITE_URL, "_suite"), (LB_URL, "_lb"), (GIGA_URL, "_giga"), (DEVREG_URL, "_devreg")):
            try:
                with urllib.request.urlopen(url, timeout=8) as r:
                    globals()[name] = json.loads(r.read().decode())
            except Exception:
                pass  # keep the last good copy; the card shows its age
        time.sleep(60)


def _proposals(n=12):
    try:
        rows = [json.loads(l) for l in open(PROPOSALS) if l.strip()]
    except Exception:
        return []
    keep = ("id", "hypothesis", "title", "base", "verdict", "gates", "tests", "diff_stat", "codex_s", "model", "ts")
    return [{k: r.get(k) for k in keep} for r in rows[-n:]]
WINDOW = 180
_samples: deque = deque(maxlen=WINDOW)
_lock = threading.Lock()
_GAUGES = ("aec_host_mem_used_pct", "aec_hosts_healthy", "aec_hosts_total",
           "aec_sandboxes", "aec_cells_running", "aec_commands_oldest_in_progress_age_s")


def _probe():
    t = time.perf_counter()
    ok = False
    try:
        with urllib.request.urlopen(CP + "/health", timeout=5) as r:
            r.read()
            ok = 200 <= r.status < 400
    except Exception:
        pass
    lat = (time.perf_counter() - t) * 1000.0
    g = {}
    if TOKEN:
        try:
            req = urllib.request.Request(CP + "/metrics", headers={"authorization": f"Bearer {TOKEN}"})
            with urllib.request.urlopen(req, timeout=5) as r:
                for line in r.read().decode().splitlines():
                    if line and line[0] != "#" and " " in line:
                        k, _, v = line.rpartition(" ")
                        base = k.split("{")[0]
                        if base in _GAUGES:
                            try:
                                # mem_used_pct is per-host: keep the max, sum the rest
                                fv = float(v)
                                g[base] = max(g.get(base, 0.0), fv) if base == "aec_host_mem_used_pct" else g.get(base, 0.0) + fv
                            except ValueError:
                                pass
        except Exception:
            pass
    return {"t": time.time(), "lat": round(lat, 1), "ok": ok, "g": g}


def _poller():
    while True:
        s = _probe()
        with _lock:
            _samples.append(s)
        time.sleep(2.0)


def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return {}


def _ledger_tail(max_runs=40, max_bytes=4_000_000):
    """Last `max_runs` run entries. Reads only the file tail; a torn last line
    (writer mid-append) is skipped, never fatal."""
    try:
        with open(LEDGER, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            chunk = f.read().decode("utf-8", "replace")
    except Exception:
        return [], []
    runs = []
    for line in chunk.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("kind") == "run":
            runs.append(e)
    runs = runs[-max_runs:]
    last_recs = runs[-1].get("records", []) if runs else []
    return [r["summary"] for r in runs], last_recs


HTML = r"""<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Platinum</title>
<link rel=preconnect href="https://fonts.googleapis.com"><link rel=preconnect href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono:wght@400;500&display=swap" rel=stylesheet>
<style>
:root{color-scheme:dark;--bg:#000;--card:#0a0a0a;--line:#1f1f1f;--ring:#27272a;--fg:#fafafa;--mut:#a1a1aa;--dim:#71717a;
 --ok:#22c55e;--bad:#ef4444;--warn:#f59e0b;--run:#3b82f6;--r:8px;
 --sans:Geist,Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
html,body{background:var(--bg)}
body{margin:0;color:var(--fg);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
a{color:var(--fg);text-decoration:none}a:hover{text-decoration:underline}
header{position:sticky;top:0;z-index:10;background:rgba(0,0,0,.9);border-bottom:1px solid var(--line)}
.bar{max-width:1280px;margin:0 auto;padding:0 24px;height:52px;display:flex;align-items:center;gap:12px}
.brand{font-weight:600;font-size:14px;letter-spacing:-.01em}
.env{font:12px var(--mono);color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:1px 8px}
.upd{margin-left:auto;color:var(--dim);font-size:12px}
nav{max-width:1280px;margin:0 auto;padding:0 16px;display:flex;gap:4px;overflow-x:auto}
nav a{color:var(--mut);font-size:13px;padding:8px 8px 10px;border-bottom:1px solid transparent;white-space:nowrap}
nav a:hover{color:var(--fg);text-decoration:none}
nav a.on{color:var(--fg);border-bottom-color:var(--fg)}
main{max-width:1280px;margin:0 auto;padding:24px}
section.tab{display:none}section.tab.on{display:block}
h2{font-size:14px;font-weight:600;margin:0}
.h{display:flex;align-items:baseline;gap:12px;margin:32px 0 12px;flex-wrap:wrap}.tab>.h:first-child{margin-top:0}
.h .s{color:var(--dim);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.pad{padding:16px}
.kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
@media(max-width:900px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:520px){.kpis{grid-template-columns:minmax(0,1fr)}}
.kpi{padding:16px;cursor:pointer;text-align:left;color:inherit;font:inherit;background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.kpi:hover{border-color:var(--ring)}.kpi.on{border-color:#52525b}
.kpi .l{font-size:12px;color:var(--mut);display:flex;align-items:center;gap:8px}
.kpi .kb{margin-left:auto;font-size:12px;white-space:nowrap}
.kpi .v{font-size:28px;font-weight:600;letter-spacing:-.02em;margin:8px 0 4px;line-height:1.1}
.kpi .c{font-size:12px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3f3f46;flex:none}
.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}.dot.warn{background:var(--warn)}.dot.run{background:var(--run)}
.t-ok{color:var(--ok)}.t-bad{color:var(--bad)}.t-warn{color:var(--warn)}.t-run{color:var(--run)}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
.badge.ok{color:var(--ok)}.badge.bad{color:var(--bad)}.badge.warn{color:var(--warn)}.badge.run{color:var(--run)}
.detail{margin-top:12px}.detail>div{display:none}.detail>div.on{display:block}
table{width:100%;border-collapse:collapse}
th,td{padding:9px 12px;text-align:left;font-size:13px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:500;font-size:12px;white-space:nowrap}
tbody tr:last-child td{border-bottom:0}
td.n,th.n{text-align:right}
tbody tr.x{cursor:pointer}tbody tr.x:hover td{background:#0f0f0f}
tr.more{display:none}tr.more.on{display:table-row}tr.more td{background:#050505;color:var(--mut);font-size:12px;padding:12px 16px}
.mono,code{font-family:var(--mono);font-size:12px}code{color:var(--mut)}
.trunc{max-width:440px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
table.fixed{table-layout:fixed;min-width:1000px}table.fixed .trunc{max-width:none}table.fixed tr.more td{white-space:normal}
.muted{color:var(--mut)}.dim{color:var(--dim)}.sm{font-size:12px}
.stats{display:flex;gap:32px;flex-wrap:wrap;padding:16px}
.stat .l{font-size:12px;color:var(--dim)}.stat .v{font-size:20px;font-weight:600}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:12px}
.list{padding:4px 0}.list div{padding:8px 16px;display:flex;gap:10px;align-items:baseline;font-size:13px;border-bottom:1px solid var(--line)}.list div:last-child{border-bottom:0}
details{border:1px solid var(--line);border-radius:var(--r);background:var(--card);margin-top:12px}
details>summary{cursor:pointer;padding:12px 16px;font-size:13px;color:var(--mut);list-style:none}
details>summary .dim{margin-left:8px}
details>summary::-webkit-details-marker{display:none}
details>summary::after{content:"+";float:right;color:var(--dim)}details[open]>summary::after{content:"\2212"}
details[open]>summary{border-bottom:1px solid var(--line);color:var(--fg)}
.empty{padding:16px;color:var(--dim);font-size:13px}
.detail,.detail [id]{scroll-margin-top:112px}
.alh{display:flex;gap:10px;align-items:center;padding:12px 16px;font-size:13px;border-bottom:1px solid var(--line)}.alh:last-child{border-bottom:0}
.alh .go{margin-left:auto;color:var(--mut);font-size:12px;white-space:nowrap}.alh .go+.go{margin-left:12px}.alh .go:hover{color:var(--fg)}
.stages{display:inline-flex;gap:4px;align-items:center}
.stages i{width:6px;height:6px;border-radius:50%;background:#27272a}.stages i.y{background:var(--ok)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.chip{font:12px var(--sans);color:var(--mut);background:transparent;border:1px solid var(--line);border-radius:6px;padding:3px 10px;cursor:pointer}
.chip:hover{border-color:var(--ring)}.chip.on{color:var(--fg);border-color:#52525b}
svg{display:block;width:100%}
.scroll{overflow-x:auto}
.note{color:var(--dim);font-size:12px;padding:0 16px 16px;line-height:1.6}
@media(max-width:720px){.bar,main{padding-left:16px;padding-right:16px}nav{padding:0 8px}.trunc{max-width:180px}}
</style></head><body>
<header><div class=bar><span class=brand>Platinum</span><span class=env id=env>—</span><span class=upd id=upd>loading…</span></div>
<nav id=nav><a href="#overview" data-t=overview>Overview</a><a href="#wins" data-t=wins>Wins</a><a href="#eval" data-t=eval>Eval</a><a href="/loadlab" id=ll>Load Lab</a><a href="#twin" data-t=twin>Twin</a></nav></header>
<main>
<section class=tab id=tab-overview>
 <div class=kpis>
  <button class=kpi data-d=pw><div class=l><span class=dot id=kd_fail></span>Prod failed creates</div><div class=v id=k_fail>—</div><div class=c id=kc_fail>&nbsp;</div></button>
  <button class=kpi data-d=d_syn><div class=l><span class=dot id=kd_syn></span>Prod synthetic</div><div class=v id=k_syn>—</div><div class=c id=kc_syn>&nbsp;</div></button>
  <button class=kpi data-d=d_can><div class=l><span class=dot id=kd_can></span><span id=kl_can>Canary</span><span class=kb id=kb_can></span></div><div class=v id=k_can>—</div><div class=c id=kc_can>&nbsp;</div></button>
  <button class=kpi data-d=d_twin><div class=l><span class=dot id=kd_twin></span>Twin</div><div class=v id=k_twin>—</div><div class=c id=kc_twin>&nbsp;</div></button>
  <button class=kpi data-d=d_dev><div class=l><span class=dot id=kd_dev></span>Dev regressions</div><div class=v id=k_dev>—</div><div class=c id=kc_dev>&nbsp;</div></button>
  <button class=kpi data-d=d_alerts><div class=l><span class=dot id=kd_alerts></span>Open alerts</div><div class=v id=k_alerts>—</div><div class=c id=kc_alerts>&nbsp;</div></button>
 </div>
 <div class="sm dim" id=hint style="margin-top:12px">Select a card for its details.</div>
 <div class=detail id=detail><div id=pw></div><div id=d_syn></div><div id=d_can></div><div id=d_twin></div><div id=d_dev></div><div id=d_alerts></div></div>
</section>
<section class=tab id=tab-wins><div class=h><h2>Wins</h2><span class=s id=wins_s></span></div><div id=winlist></div></section>
<section class=tab id=tab-eval>
 <div class=h><h2>Giga eval</h2><span class=s id=giga_s></span></div><div id=giga></div>
 <details><summary>Failing checks <span class=dim id=gf_n></span></summary><div class=scroll id=giga_fail></div></details>
 <details><summary>Checks by category <span class=dim id=gc_n></span></summary><div class=scroll id=giga_cat></div></details>
 <details><summary>Start kinds <span class=dim id=gs_n></span></summary><div class=scroll id=giga_sk></div></details>
 <div class="sm dim" style="margin-top:8px">Twin every 6 h, all checks. Prod synthetic every 15 min, light, against api.platinum.dev. A release whose candidate breaks a check the baseline passes is a FAIL.</div>
 <div class=h><h2>Leaderboard</h2><span class=s id=lb_s></span></div><div id=lb></div>
 <details><summary>How the exam scores</summary><div class=note id=lbhow style="padding-top:12px"></div></details>
</section>
<section class=tab id=tab-twin>
 <div class=h><h2>Suite</h2><span class=s id=suite_s></span></div><div id=suite></div>
 <div class=h><h2>Bench control plane</h2><span class=s>live, every 2 s</span></div><div id=sut class=card></div>
 <div class=h><h2>Fidelity</h2><span class=s>does the twin predict prod</span></div><div id=fidelity></div>
 <div class=h><h2>Bench runs</h2><span class=s id=runs_s></span></div><div id=runs></div>
 <details><summary>Spawn latency and stress knee</summary><div class="grid2 pad"><div><div class="sm muted">Spawn latency, latest run (CDF)</div><svg id=cdf viewBox="0 0 640 200"></svg><div class="sm dim" id=cdfleg></div></div><div><div class="sm muted">Stress knee</div><svg id=knee viewBox="0 0 640 200"></svg><div class="sm dim" id=kneetxt></div></div></div></details>
 <details><summary>Optimizer (simulator)</summary><div id=opt></div></details>
 <details><summary>Proposals</summary><div id=props></div></details>
 <details><summary>Code experiments</summary><div id=exps></div></details>
</section>
</main>
<script>
const $=i=>document.getElementById(i);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const L=v=>Array.isArray(v)?v.length:(+v||0);
const f0=v=>v==null||isNaN(v)?'—':Math.round(v).toLocaleString();
const sha=s=>String(s||'').replace('git:','').slice(0,9);
const ago=ts=>{if(!ts)return null;const m=Math.round((Date.now()/1000-ts)/60);return m<1?'just now':m<60?m+' min ago':Math.round(m/60)+' h ago';};
const mins=ts=>ts?(Date.now()/1000-ts)/60:1e9;
const runAge=r=>{const m=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(r||'');if(!m)return null;return (Date.now()-Date.UTC(+m[1],m[2]-1,+m[3],+m[4],+m[5],+m[6]))/60000;};
const hm=ts=>ts?new Date(ts*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):'—';
const pct=v=>v==null?'—':`<span class="${v>0?'t-ok':v<0?'t-bad':''}">${v>0?'+':''}${(+v).toFixed(1)}%</span>`;
const dotc=s=>`<span class="dot ${s||''}"></span>`;
const badge=(t,s)=>`<span class="badge ${s||''}">${esc(t)}</span>`;
const empty=t=>`<div class="card empty">${esc(t)}</div>`;
const tbl=(head,rows,cls,w)=>`<div class="card scroll ${cls||''}"><table${w?' class=fixed':''}>${w?`<colgroup>${w.map(x=>`<col${x?` style="width:${x}"`:''}>`).join('')}</colgroup>`:''}<thead><tr>${head.map(h=>typeof h==='string'?`<th>${h}</th>`:`<th class=n>${h[0]}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
let D={}, TAB='overview', OPEN=null, WF=null, EXP=new Set();

function spark(vals,w,h,color){vals=(vals||[]).filter(v=>v!=null&&!isNaN(v));if(vals.length<2)return '';const lo=Math.min(...vals),hi=Math.max(...vals),r=(hi-lo)||1;
 const d=vals.map((v,i)=>`${i?'L':'M'}${(i/(vals.length-1)*(w-2)+1).toFixed(1)},${(h-2-(v-lo)/r*(h-4)).toFixed(1)}`).join(' ');
 return `<svg viewBox="0 0 ${w} ${h}" style="width:${w}px;height:${h}px" preserveAspectRatio=none><path d="${d}" fill=none stroke="${color||'#a1a1aa'}" stroke-width=1.5 stroke-linejoin=round /></svg>`;}
function cdf(series,w,h){const all=series.flatMap(s=>s.vals);if(!all.length)return `<text x=8 y=20 fill="#71717a" font-size=12>no runs yet</text>`;
 const hi=Math.max(...all)*1.05||1,P=40;let out='';
 for(let k=0;k<=2;k++){const x=P+k/2*(w-P-10);out+=`<text x=${x} y=${h-6} fill="#71717a" font-size=11 text-anchor=${k===0?'start':k===2?'end':'middle'}>${Math.round(hi*k/2)} ms</text>`;}
 for(const q of [0.5,0.95]){const y=10+(1-q)*(h-34);out+=`<line x1=${P} x2=${w-10} y1=${y} y2=${y} stroke="#1f1f1f"/><text x=2 y=${y+4} fill="#71717a" font-size=11>p${q*100}</text>`;}
 for(const s of series){if(!s.vals.length)continue;const v=[...s.vals].sort((a,b)=>a-b);
  out+=`<path d="${v.map((x,i)=>`${i?'L':'M'}${(P+x/hi*(w-P-10)).toFixed(1)},${(10+(1-(i+1)/v.length)*(h-34)).toFixed(1)}`).join(' ')}" fill=none stroke="${s.color}" stroke-width=1.5/>`;}
 return out;}
function kneeChart(rows,knee,w,h){if(!rows||!rows.length)return `<text x=8 y=20 fill="#71717a" font-size=12>no stress ramp yet</text>`;
 const P=40,ys=rows.map(r=>r.ready_p95||0),ymax=Math.max(...ys,1)*1.1;
 const X=i=>P+(rows.length<2?0.5:i/(rows.length-1))*(w-P-14),Y=v=>10+(1-v/ymax)*(h-34),S=v=>10+(1-v)*(h-34);
 let out=`<line x1=${P} x2=${w-10} y1=${Y(ymax/2)} y2=${Y(ymax/2)} stroke="#1f1f1f"/>`;
 rows.forEach((r,i)=>{out+=`<text x=${X(i)} y=${h-6} fill="#71717a" font-size=11 text-anchor=middle>c=${r.concurrency}</text>`;});
 out+=`<path d="${rows.map((r,i)=>`${i?'L':'M'}${X(i)},${Y(r.ready_p95||0)}`).join(' ')}" fill=none stroke="#fafafa" stroke-width=1.5/>`;
 out+=`<path d="${rows.map((r,i)=>`${i?'L':'M'}${X(i)},${S(r.success_rate)}`).join(' ')}" fill=none stroke="#22c55e" stroke-width=1.5 stroke-dasharray="4 3"/>`;
 rows.forEach((r,i)=>{if(r.broke)out+=`<circle cx=${X(i)} cy=${Y(r.ready_p95||0)} r=3 fill="#ef4444"/>`;
  if(r.concurrency===knee)out+=`<line x1=${X(i)} x2=${X(i)} y1=10 y2=${h-24} stroke="#52525b" stroke-dasharray="3 3"/><text x=${X(i)+4} y=20 fill="#a1a1aa" font-size=11>knee</text>`;});
 return out+`<text x=2 y=16 fill="#71717a" font-size=11>${Math.round(ymax)} ms</text>`;}

// ---------------- overview ----------------
function alerts(){const out=[];const pw=D.prodwatch||{},fl=pw.failures||{},gt=(D.giga||{}).targets||{},dr=D.devreg||{};
 const A=(sev,text,go,more)=>out.push({sev,text,go,more:more||[]});
 if(fl.total){const p=100*fl.failed/fl.total;if(p>1)A('bad',`Prod failed creates ${p.toFixed(2)}% (${fl.failed} of ${fl.total})`,'pw');}
 (fl.dead||[]).forEach(x=>A('bad',`Every create fails on ${x.host} × ${x.tpl} (${x.failed} failed)`,'pw',[[`template kernel ${x.tk||'?'}`,`host kernel ${x.hk||'?'}`]]));
 (pw.hosts||[]).forEach(h=>{if((h.disk_pct||0)>=88)A('bad',`Host ${h.ip} disk ${h.disk_pct}%`,'pw');else if((h.disk_pct||0)>=80)A('warn',`Host ${h.ip} disk ${h.disk_pct}%`,'pw');
  if(h.cordon)A('warn',`Host ${h.ip} cordoned: ${h.cordon}`,'pw');if(h.state&&h.state!=='ready')A('warn',`Host ${h.ip} state ${h.state}`,'pw');});
 ['prod','prod-journey'].forEach(t=>{const x=gt[t];if(!x)return;if(x.fail||x.error)A('bad',`${t}: ${x.fail+x.error} check(s) failing`,'d_syn',(x.failed||[]).map(f=>[f.check,f.detail]));
  const a=runAge(x.run);if(a!=null&&a>(t==='prod'?45:150))A('warn',`${t} synthetic stale (${Math.round(a)} min)`,'d_syn');});
 if(L(dr.newly_failing))A('bad',`Dev: ${L(dr.newly_failing)} newly failing after deploy ${sha(dr.sha_to)}`,'d_dev#dev-newfail',dr.newly_failing.map(x=>[x.check,x.detail]));
 if(L(dr.continuity_worse))A('warn',`Dev continuity worse in ${L(dr.continuity_worse)} cell(s) after deploy ${sha(dr.sha_to)}`,'d_dev#dev-cont',dr.continuity_worse.map(x=>[`${x.cell} ${x.prev||''} → ${x.now||''}`,(x.reasons||[]).join('; ')]));
 const su=(D.suite||{}).latest;if(su){Object.entries(su.regressions||{}).forEach(([n,r])=>{if(r&&r.flag&&!r.suppressed)A('bad',`Twin suite regression: ${n} ${r.delta>0?'+':''}${(100*r.delta).toFixed(1)}%`,'#twin');});
  if((su.invalid||[]).length)A('warn',`Twin drift: ${su.invalid.join('; ')}`,'#twin');}
 if(pw.ts&&mins(pw.ts)>180)A('warn',`Prod watch stale (${ago(pw.ts)})`,'pw');
 const wn=D.wins||{};if(wn.ts&&mins(wn.ts)>120)A('warn',`Wins table stale (${ago(wn.ts)})`,'#wins');
 const c=canary();if(c&&c.verdict==='BLOCKED'&&c.gate_ts&&Date.now()/1000>=c.gate_ts)A('warn',`Full-roll gate BLOCKED for ${sha(c.build)}`,'d_can',(c.why||[]).map(w=>[w,'']));
 return out;}
const SRC={pw:'Prod failed creates',d_syn:'Prod synthetic',d_can:'Canary',d_dev:'Dev regressions','#twin':'Twin tab','#wins':'Wins tab'};
function goTo(go){const i=go.indexOf('#'),t=i<0?go:go.slice(0,i),anchor=i<0?null:go.slice(i+1);
 if(!t){location.hash=anchor;return;}  // a tab
 OPEN=t;try{history.replaceState(null,'','#overview:'+t);}catch(e){}renderOverview();
 const el=anchor?$(anchor):$(t);if(el&&el.scrollIntoView)el.scrollIntoView({block:'start',behavior:'smooth'});}
function canary(){const wn=D.wins||{},hosts=Object.values(wn.hosts||{});
 if(wn.canary)return wn.canary;
 if(!hosts.length)return null;
 // a wins.json from before ship.py wrote `canary`: the prod CP's build on the host agents, undated
 const on=hosts.filter(h=>h.sha&&String(wn.cp||'').startsWith(h.sha)).map(h=>h.ip).sort();
 return {build:wn.cp,hosts:on,total:hosts.length,state:!on.length?'none':on.length===hosts.length?'rolled':'soaking',since:null,gate_ts:null,verdict:null,why:[],undated:true};}
const utc=t=>t?new Date(t*1000).toISOString().slice(5,16).replace('T',' ')+' UTC':'—';
const left=t=>{const m=Math.round((t-Date.now()/1000)/60);return m<=0?'due':m<60?m+' min':Math.floor(m/60)+' h '+String(m%60).padStart(2,'0')+' m';};
function canaryNow(c){if(!c)return null;let st=c.state;if(st==='soaking'&&c.gate_ts&&Date.now()/1000>=c.gate_ts)st=c.verdict==='BLOCKED'?'blocked':c.verdict==='PASS'?'pass':'measure';return st;}
function setK(k,v,c,s){$('k_'+k).textContent=v;$('kc_'+k).textContent=c||'\u00a0';const d=$('kd_'+k);if(d)d.className='dot '+(s||'');}
function renderOverview(){const pw=D.prodwatch||{},fl=pw.failures||{},gt=(D.giga||{}).targets||{},wn=D.wins||{},lb=D.leaderboard||{},dr=D.devreg||{};
 if(fl.total!=null){const p=100*fl.failed/Math.max(1,fl.total);setK('fail',p.toFixed(2)+'%',`${fl.failed} of ${fl.total} · ${pw.hours} h · ${ago(pw.ts)}`,p>1?'bad':p>0.3?'warn':'ok');}
 else setK('fail','—','no prod snapshot yet','');
 const syn=['prod','prod-journey'].map(t=>gt[t]).filter(Boolean);
 if(syn.length){const ok=syn.reduce((a,x)=>a+x.pass,0),n=syn.reduce((a,x)=>a+x.pass+x.fail+x.error,0),bad=n-ok;
  setK('syn',`${ok}/${n}`,['prod','prod-journey'].filter(t=>gt[t]).map(t=>`${t==='prod'?'pulse':'journey'} ${gt[t].pass}/${gt[t].pass+gt[t].fail+gt[t].error}`).join(' · ')+(syn[0]?` · ${ago(Date.now()/1000-60*(runAge(syn[0].run)||0))}`:''),bad?'bad':'ok');}
 else setK('syn','—','no synthetic run yet','');
 const hosts=Object.values(wn.hosts||{}),cp=sha(wn.cp);
 if(hosts.length){const c=canary();
  const st=canaryNow(c),hs=(c.hosts||[]).join(', ');
  const cap=st==='none'?`no host runs the prod head ${sha(c.build)} yet`:st==='rolled'?`${sha(c.build)} on all ${c.total} hosts`:
   `${sha(c.build)} · ${hs} · ${c.since?utc(c.since).slice(0,-4):'since unknown'} → ${c.gate_ts?utc(c.gate_ts):'gate unknown'}`;
  setK('can',st==='soaking'&&c.gate_ts?left(c.gate_ts):st,cap,{soaking:'run',pass:'ok',rolled:'ok',blocked:'warn',measure:'warn'}[st]||'');
  $('kl_can').textContent=st==='soaking'&&c.gate_ts?'Canary · gate in':'Canary';
  const kb=$('kb_can');kb.textContent=c.verdict?'full-roll gate '+c.verdict:'';kb.className='kb '+(c.verdict==='BLOCKED'?'t-warn':c.verdict==='PASS'?'t-ok':'');}
 else setK('can','—','no wins data','');
 const nw=lb.now||{};
 if(nw.state==='rating')setK('twin','rating',`${nw.id} · ${nw.block}/${nw.blocks} · ETA ${hm(nw.eta)}`,'run');
 else if(nw.state)setK('twin','idle',nw.last?`last ${nw.last} · ${nw.last_verdict||''}`:'queue '+(lb.plan||[]).length,'');
 else setK('twin','—','no leaderboard','');
 if(dr.ts){const n=L(dr.newly_failing);setK('dev',String(n),`newly failing · ${sha(dr.sha_to)} · ${L(dr.newly_passing)} fixed · ${L(dr.flaky)} flaky`,n?'bad':L(dr.continuity_worse)?'warn':'ok');}
 else setK('dev','—','no deploy diff yet','');
 const al=alerts(),nb=al.filter(a=>a.sev==='bad').length;
 setK('alerts',String(al.length),al.length?al[0].text+(al.length>1?` · +${al.length-1} more`:''):'all clear',nb?'bad':al.length?'warn':'ok');
 // details
 $('d_alerts').innerHTML=al.length?al.map((a,i)=>`<div class=card style="margin-bottom:12px"><div class=alh>${dotc(a.sev)}<span>${esc(a.text)}</span><a class=go href="#" data-go="${esc(a.go)}">${esc(SRC[a.go.split('#')[0]]||SRC[a.go]||'details')} →</a>${a.go.startsWith('d_dev')?`<a class=go href="/giga-dev-regressions.json${esc(location.search||'')}" target=_blank>raw JSON</a>`:''}</div>`+
   (a.more.length?`<table class=fixed style="min-width:0"><colgroup><col style="width:34%"><col></colgroup><tbody>${a.more.slice(0,12).map(([k,v])=>`<tr><td class=mono style="white-space:normal">${esc(k)}</td><td class=dim style="white-space:normal">${esc(String(v||'').slice(0,400))}</td></tr>`).join('')}</tbody></table>${a.more.length>12?`<div class=note style="padding-top:8px">and ${a.more.length-12} more in the source</div>`:''}`:'')+`</div>`).join(''):empty('Nothing needs attention.');
 renderProd(); renderSyn(); renderCanary(); renderTwinNow(); renderDev();
 document.querySelectorAll('.kpi').forEach(b=>b.classList.toggle('on',b.getAttribute('data-d')===OPEN));
 ['pw','d_syn','d_can','d_twin','d_dev','d_alerts'].forEach(id=>$(id).classList.toggle('on',id===OPEN));
 $('hint').style.display=OPEN?'none':'';}
function renderProd(){const pw=D.prodwatch||{};if(!pw.ts){$('pw').innerHTML=empty('No prod snapshot yet: run pae observe.');return;}
 const fl=pw.failures||{},dead=fl.dead||[],r=v=>v==null?'—':f0(v);
 const st=[['creates',f0(pw.creates_db)],['p50',r(pw.p50)+' ms'],['p90',r(pw.p90)+' ms'],['p99',r(pw.p99)+' ms'],['p99.9',r(pw.p999)+' ms'],[`slow ≥ ${(pw.slow_ms||5000)/1000} s`,`${pw.slow} · ${pw.slow_pct}%`],['failed',`${fl.failed??'—'} / ${fl.total??'—'}`]];
 $('pw').innerHTML=`<div class=card><div class=stats>${st.map(([l,v])=>`<div class=stat><div class=l>${l}</div><div class=v>${v}</div></div>`).join('')}</div>`+
  `<div class=note>${pw.hours} h window · measured ${ago(pw.ts)} · ${dead.length?`<span class=t-bad>every create fails on ${dead.map(x=>esc(x.host+' × '+x.tpl)).join(', ')}</span>`:'no host × template where every create fails'}</div></div>`+
  `<div class=h><h2>Hosts</h2></div>`+tbl(['Host','State','Disk','Guest kernel','Agent',['Heartbeat']],(pw.hosts||[]).map(h=>
   `<tr><td class=mono>${esc(h.ip)}</td><td>${h.state==='ready'?'ready':badge(h.state,'warn')}${h.cordon?' '+badge('cordoned','warn'):''}</td><td class="${h.disk_pct>=88?'t-bad':h.disk_pct>=80?'t-warn':''}">${h.disk_pct??'—'}%</td><td class="mono dim">${esc(h.guest_kernel||'unreported')}</td><td class=mono>${esc(sha(h.agent))}</td><td class=n>${h.hb_age_s} s</td></tr>`))+
  ((pw.causes||[]).length?`<div class=h><h2>Slow-create causes</h2></div>`+tbl(['Cause',['n'],['p50 ms'],['max ms'],['Share of slow time']],(pw.causes||[]).map(c=>`<tr><td>${esc(c.cause)}</td><td class=n>${c.n}</td><td class=n>${r(c.p50)}</td><td class=n>${r(c.max)}</td><td class=n>${c.share_pct}%</td></tr>`)):'');}
function renderSyn(){const g=D.giga||{},gt=g.targets||{};const ts=Object.keys(gt).sort();
 if(!ts.length){$('d_syn').innerHTML=empty('No giga eval results yet.');return;}
 const fails=ts.flatMap(t=>(gt[t].failed||[]).map(f=>[t,f]));
 const ps=(g.prod_series||{}).timings||{};const pst=Object.keys(ps).filter(k=>k.endsWith('_ttfc')).sort();
 $('d_syn').innerHTML=tbl(['Target',['Pass'],['Fail'],['Error'],['Skip'],['Last run']],ts.map(t=>{const x=gt[t],a=runAge(x.run);return `<tr><td>${dotc(x.fail||x.error?'bad':'ok')} ${esc(t)}</td><td class=n>${x.pass}</td><td class="n ${x.fail?'t-bad':''}">${x.fail}</td><td class="n ${x.error?'t-bad':''}">${x.error}</td><td class="n dim">${x.skip}</td><td class="n dim">${a==null?'—':Math.round(a)+' min ago'}</td></tr>`;}))+
  (pst.length?`<div class=h><h2>Prod, last 24 h</h2><span class=s>ms to first command · red when p90 is over 2× its 7-day median</span></div>`+tbl(['Start kind',['p50'],['p90'],['n'],['7-day median']],pst.map(k=>{const v=ps[k],slow=v.base_runs>=12&&v.p90>2*v.base_median;
   return `<tr><td class=mono>${esc(k.slice(0,-5))}</td><td class=n>${f0(v.p50)}</td><td class="n ${slow?'t-bad':''}">${f0(v.p90)}</td><td class="n dim">${v.n}</td><td class="n dim">${f0(v.base_median)}</td></tr>`;})):'')+
  (fails.filter(([t])=>t.startsWith('prod')).length?`<div class=h><h2>Failing on prod</h2></div>`+tbl(['Target','Check','Detail'],fails.filter(([t])=>t.startsWith('prod')).map(([t,f])=>`<tr><td>${esc(t)}</td><td class=mono>${esc(f.check)}</td><td class="dim trunc" title="${esc(f.detail)}">${esc(f.detail)}</td></tr>`)):'');}
function renderCanary(){const wn=D.wins||{},hosts=Object.values(wn.hosts||{}),c=canary();
 if(!hosts.length||!c){$('d_can').innerHTML=empty('No wins data yet: run pae wins.');return;}
 const st=canaryNow(c),on=new Set(c.hosts||[]);
 const gate=c.verdict==='BLOCKED'?`<span class=t-warn>BLOCKED</span>`:c.verdict==='PASS'?`<span class=t-ok>PASS</span>`:'<span class=dim>not measured</span>';
 const stats=[['Build',`<span class=mono>${esc(sha(c.build))}</span>`],['Canary hosts',on.size?`${on.size} of ${c.total}`:'none'],['Since',c.since?utc(c.since):'unknown'],['Gate',c.gate_ts?utc(c.gate_ts):'unknown'],['Full-roll gate',gate]];
 $('d_can').innerHTML=`<div class=card><div class=stats>${stats.map(([l,v])=>`<div class=stat><div class=l>${l}</div><div class=v style="font-size:16px">${v}</div></div>`).join('')}</div>`+
  `<div class=note>The canary is the hosts running exactly the prod head's agent build. Since = when the first of them got it (${esc(c.since_src||(c.undated?'not dated: this wins table predates canary dating':'unknown'))}); the gate is due 24 h later. ${st==='soaking'?`Soaking, ${left(c.gate_ts)} to the gate.`:st==='measure'?'The gate is due: measure the canary (prod_effect.py).':''}</div></div>`+
  ((c.why||[]).length?`<div class=h><h2>Full-roll gate BLOCKED</h2><span class=s>as ship.py last applied it${(c.blocked_prs||[]).length?` · PRs ${c.blocked_prs.map(n=>'#'+n).join(', ')}`:''}</span></div><div class="card list">${c.why.map(w=>`<div>${dotc('warn')}<span>${esc(w)}</span></div>`).join('')}</div>`:'')+
  `<div class=h><h2>Host agents</h2><span class=s>prod CP ${esc(sha(wn.cp))}</span></div>`+
  tbl(['Host','Agent build','Since',''],hosts.sort((a,b)=>String(a.ip).localeCompare(String(b.ip))).map(h=>`<tr><td class=mono>${esc(h.ip)}</td><td class=mono>${esc(sha(h.sha))}</td><td class=dim>${h.since?utc(h.since):'—'}</td><td>${on.has(h.ip)?`${dotc('run')} canary · prod head`:String(c.build||'').startsWith(h.sha)?'':'<span class=dim>other build</span>'}</td></tr>`));}
function renderTwinNow(){const lb=D.leaderboard||{},nw=lb.now||{},pl=lb.plan||[];
 $('d_twin').innerHTML=`<div class=card><div class=stats>`+
  (nw.state==='rating'?`<div class=stat><div class=l>Rating</div><div class=v>${esc(nw.id)}</div></div><div class=stat><div class=l>Block</div><div class=v>${nw.block}/${nw.blocks}${nw.arm?' · '+esc(nw.arm):''}</div></div><div class=stat><div class=l>Scenario</div><div class=v>${esc(nw.scenario||'—')}</div></div><div class=stat><div class=l>ETA</div><div class=v>${hm(nw.eta)}</div></div>`
   :`<div class=stat><div class=l>State</div><div class=v>idle</div></div>${nw.last?`<div class=stat><div class=l>Last</div><div class=v>${esc(nw.last)}</div></div><div class=stat><div class=l>Verdict</div><div class=v>${esc(nw.last_verdict||'—')}</div></div>`:''}`)+
  `<div class=stat><div class=l>Next suite</div><div class=v>${hm(lb.next_suite)}</div></div></div></div>`+
  (pl.length?`<div class=h><h2>Queue</h2><span class=s>${pl.length} waiting</span></div>`+tbl(['Candidate',['Starts'],['Minutes']],pl.map(p=>`<tr><td class=mono>${esc(p.id)}</td><td class=n>${hm(p.start)}</td><td class="n dim">${p.minutes}</td></tr>`)):'');}
function renderDev(){const dr=D.devreg||{};if(!dr.ts){$('d_dev').innerHTML=empty('No per-deploy Dev diff yet.');return;}
 const st=[['Newly failing',L(dr.newly_failing),L(dr.newly_failing)?'t-bad':''],['Fixed',L(dr.newly_passing),''],['Known failing',L(dr.known),''],['Flaky',L(dr.flaky),''],['Timing drift',L(dr.drift),''],['Continuity worse',L(dr.continuity_worse),L(dr.continuity_worse)?'t-warn':'']];
 $('d_dev').innerHTML=`<div class=card><div class=stats>${st.map(([l,v,c])=>`<div class=stat><div class=l>${l}</div><div class="v ${c}">${v}</div></div>`).join('')}</div>`+
  `<div class=note>deploy ${dr.compare?`<a href="${esc(dr.compare)}" target=_blank>${esc(sha(dr.sha_from))}..${esc(sha(dr.sha_to))}</a>`:esc(sha(dr.sha_from)+'..'+sha(dr.sha_to))} · run <span class=mono>${esc(dr.run||'')}</span> · ${ago(dr.ts)}</div></div>`+
  `<div id=dev-newfail></div>`+devList('Newly failing',dr.newly_failing,'bad')+
  (L(dr.continuity_worse)?`<div class=h id=dev-cont><h2>Continuity worse</h2><span class=s>${L(dr.continuity_worse)} cells · workflow × condition, previous run → this run</span></div>`+
   tbl(['Cell','Was → now','Why'],dr.continuity_worse.map(x=>`<tr><td class=mono style="white-space:nowrap">${dotc('warn')} ${esc(x.cell)}</td><td style="white-space:nowrap">${esc(x.prev||'')} → ${esc(x.now||'')}</td><td class=dim>${(x.reasons||[]).map(r=>`<div style="margin-bottom:4px;word-break:break-word">${esc(r)}</div>`).join('')||'—'}<div class=sm style="margin-top:4px">vs run ${esc(x.prev_run||'')}</div></td></tr>`),'',['150px','110px','']):'')+
  devList('Fixed',dr.newly_passing,'ok')+devList('Flaky',dr.flaky,'')+
  (L(dr.drift)?`<div class=h><h2>Timing drift</h2><span class=s>p50 vs its baseline</span></div>`+tbl(['Timing',['p50'],['Baseline'],['Change']],dr.drift.map(x=>`<tr><td class=mono>${esc(x.timing)}</td><td class=n>${f0(x.p50)}</td><td class="n dim">${f0(x.baseline_p50)}</td><td class="n ${x.pct<0?'t-ok':'t-bad'}">${x.pct>0?'+':''}${x.pct}%</td></tr>`)):'')+
  devList('Known failing',dr.known,'');}
function devList(t,rows,s){rows=Array.isArray(rows)?rows:[];if(!rows.length)return '';
 return `<div class=h><h2>${t}</h2><span class=s>${rows.length}</span></div>`+tbl(['Check','Detail'],rows.map(x=>`<tr><td class=mono style="white-space:nowrap">${dotc(s)} ${esc(x.check||x.cell)}</td><td class="dim trunc" title="${esc(x.detail)}">${esc(x.detail||'')}</td></tr>`));}

// ---------------- wins ----------------
function stageOf(r){return (r.next||'').split(':')[0].split(' (')[0];}
function renderWins(){const wn=D.wins||{},rows=wn.rows||[];
 if(!wn.ts){$('winlist').innerHTML=empty('No wins table yet: run pae wins.');$('wins_s').textContent='';return;}
 const onp=rows.filter(r=>r.on_prod).length;
 $('wins_s').textContent=`${rows.length} tracked · ${onp} on prod · prod CP ${sha(wn.cp)} · ${ago(wn.ts)}`;
 const stg={};rows.forEach(r=>{const k=stageOf(r);stg[k]=(stg[k]||0)+1;});
 const vis=rows.filter(r=>!WF||stageOf(r)===WF);
 $('winlist').innerHTML=`<div class=chips><button class="chip ${WF?'':'on'}" data-wf="">All ${rows.length}</button>${Object.entries(stg).sort((a,b)=>b[1]-a[1]).map(([k,n])=>`<button class="chip ${WF===k?'on':''}" data-wf="${esc(k)}">${esc(k)} ${n}</button>`).join('')}</div>`+
  tbl(['PR','Change','Eval','CI','Main · staging · prod','Next'],vis.flatMap(r=>{const e=r.eval||{},key='w'+r.pr;
   const v=e.verdict?`${badge(e.verdict,e.verdict==='WIN'?'ok':e.verdict==='FAIL'?'bad':'')} ${e.speedup_pct!=null?pct(e.speedup_pct):''}`:'<span class=dim>—</span>';
   const ci=r.ci==='green'?`${dotc('ok')} green`:String(r.ci||'').startsWith('red')?`${dotc('bad')} ${esc(r.ci)}`:`${dotc('')} <span class=dim>${esc(r.ci||'—')}</span>`;
   const nx=r.next||'',ns=/^BLOCKED|^full-roll gate BLOCKED|^eval said FAIL/.test(nx)?'t-warn':'';
   return [`<tr class=x data-x="${key}"><td><a href="https://github.com/kortix-ai/platinum/pull/${r.pr}" target=_blank class=mono>#${r.pr}</a></td><td class=trunc title="${esc(r.title)}">${esc(r.title)}</td><td class=trunc>${v}</td><td style="white-space:nowrap">${ci}</td>`+
    `<td><span class=stages><i class="${r.merged?'y':''}"></i><i class="${r.on_staging?'y':''}"></i><i class="${r.on_prod?'y':''}"></i></span></td><td class="trunc ${ns}" title="${esc(nx)}">${esc(nx)}</td></tr>`,
    `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=6>${esc(r.title)}<br>${esc(nx)}<br><span class=dim>kind ${esc(r.kind||'—')} · ${esc(r.state||'')}${r.confirm?' · confirm '+esc(r.confirm):''}${e.user_h_per_day!=null?' · '+e.user_h_per_day+' user-h/day':''}${e.exam?' · '+esc(e.exam):''} · live ${esc(Object.entries(r.live||{}).map(([k,x])=>k+' '+x).join(' · ')||'—')}</span>${r.note?`<br><span class=dim>${esc(r.note)}</span>`:''}</td></tr>`];}),'',['72px','','150px','104px','128px','36%']);}

// ---------------- eval ----------------
function renderGiga(){const g=D.giga||{},gt=g.targets||{},ts=Object.keys(gt).sort();
 if(!ts.length){$('giga').innerHTML=empty('No giga eval run yet.');$('giga_s').textContent='';['giga_fail','giga_cat','giga_sk'].forEach(i=>{$(i).innerHTML='';});['gf_n','gc_n','gs_n'].forEach(i=>{$(i).textContent='';});return;}
 const tot=ts.reduce((a,t)=>a+gt[t].fail+gt[t].error,0);
 $('giga_s').textContent=tot?`${tot} failing across ${ts.length} targets`:`every check passes on ${ts.length} targets`;
 const fails=ts.flatMap(t=>(gt[t].failed||[]).map(f=>[t,f]));
 const cats={};ts.forEach(t=>Object.values(gt[t].checks||{}).forEach(c=>{cats[c.category]=1;}));
 const cell=(t,cat)=>{const cs=Object.values(gt[t].checks||{}).filter(c=>c.category===cat);if(!cs.length)return '<td class="n dim">—</td>';
  const p=cs.filter(c=>c.status==='pass').length,f=cs.filter(c=>c.status==='fail'||c.status==='error').length;return `<td class="n ${f?'t-bad':''}">${p}/${cs.length}</td>`;};
 const kinds={};ts.forEach(t=>Object.keys(gt[t].start_kinds||{}).forEach(k=>{kinds[k]=1;}));
 const skT=ts.filter(t=>Object.keys(gt[t].start_kinds||{}).length);
 $('giga').innerHTML=tbl(['Target',['Pass'],['Fail'],['Error'],['Skip'],['Last run']],ts.map(t=>{const x=gt[t],a=runAge(x.run);return `<tr><td>${dotc(x.fail||x.error?'bad':'ok')} ${esc(t)}</td><td class=n>${x.pass}</td><td class="n ${x.fail?'t-bad':''}">${x.fail}</td><td class="n ${x.error?'t-bad':''}">${x.error}</td><td class="n dim">${x.skip}</td><td class="n dim">${a==null?'—':Math.round(a)+' min ago'}</td></tr>`;}));
 $('gf_n').textContent=fails.length?String(fails.length):'none';
 $('giga_fail').innerHTML=fails.length?`<table class=fixed><colgroup><col style="width:120px"><col style="width:36%"><col></colgroup><thead><tr><th>Target</th><th>Check</th><th>Detail</th></tr></thead><tbody>${fails.flatMap(([t,f],i)=>[`<tr class=x data-x="gf${i}"><td>${dotc('bad')} ${esc(t)}</td><td class="mono trunc" title="${esc(f.check)}">${esc(f.check)}</td><td class="dim trunc">${esc(f.detail)}</td></tr>`,`<tr class="more ${EXP.has('gf'+i)?'on':''}" data-m="gf${i}"><td colspan=3 class=mono>${esc(f.detail)}</td></tr>`]).join('')}</tbody></table>`:'<div class=empty>Every check passes on every target.</div>';
 $('gc_n').textContent=`${Object.keys(cats).length} categories`;
 $('giga_cat').innerHTML=`<table><thead><tr><th>Category</th>${ts.map(t=>`<th class=n>${esc(t)}</th>`).join('')}</tr></thead><tbody>${Object.keys(cats).sort().map(cat=>`<tr><td>${esc(cat)}</td>${ts.map(t=>cell(t,cat)).join('')}</tr>`).join('')}</tbody></table>`;
 $('gs_n').textContent=skT.length?`${Object.keys(kinds).length} kinds · ms to first command`:'none';
 $('giga_sk').innerHTML=skT.length?`<table><thead><tr><th>Start kind</th>${skT.map(t=>`<th class=n>${esc(t)} p50</th><th class=n>p90</th>`).join('')}</tr></thead><tbody>${Object.keys(kinds).sort().map(k=>`<tr><td class=mono>${esc(k)}</td>${skT.map(t=>{const v=(gt[t].start_kinds||{})[k];return v?`<td class=n>${f0(v.p50)}</td><td class="n dim">${f0(v.p90)}</td>`:'<td class="n dim">—</td><td class="n dim">—</td>';}).join('')}</tr>`).join('')}</tbody></table>`:'';}
function renderLb(){const lb=D.leaderboard||{},le=lb.entries||[],W=(lb.weights||{}).default||{},scen=Object.keys(W),nw=lb.now||{};
 const G=lb.gates||{},pw=lb.power||{};
 $('lbhow').innerHTML=`<b>${esc(lb.exam||'exam')}</b>. Objective: ${lb.exam>='exam-v4'?'prod user-wait seconds saved per day; each scenario weighted by its measured share of prod user wait':'prod-weighted time a user waits for a sandbox, creates and resumes'} (${scen.map(s=>`${esc(s)} ${Math.round(100*W[s])}%`).join(', ')}).<br>`+
  `Speedup: ${(lb.exam||'')>='exam-v3'?'weighted Hodges-Lehmann shift of log latency per ABBA block pair, 95% CI pooled with the suite’s own A/A history':'1 − weighted geometric mean of candidate/prod p50'}.<br>`+
  `Gates first: every create verified, no scenario more than ${Math.round(100*(G.regression_tol||0.05))}% slower with its CI above 1. WIN = at least ${Math.round(100*(1-(G.win_score||0.99)))}% faster and the whole 95% CI faster. ABBA blocks, fresh template each.<br>`+
  (pw.certifies_pct_by_pairs?`Resolution: certifies speedups ≥ ${pw.certifies_pct_by_pairs[2]}% with 2 pairs, ≥ ${pw.certifies_pct_by_pairs[4]}% with 4 (80% power), pair sd ${pw.pair_sd_pct}%${(pw.no_history||[]).length?`; no A/A history yet for ${pw.no_history.map(esc).join(', ')}`:''}.<br>`:'')+
  `Submit: <code>pae submit &lt;git-ref&gt; [FLAG=1]</code>`;
 $('lb_s').textContent=`${lb.exam||'exam'} · `+(nw.state==='rating'?`now rating ${nw.id} (${nw.block}/${nw.blocks}, ETA ${hm(nw.eta)})`:'idle')+` · ${(lb.plan||[]).length} queued`;
 if(!le.length){$('lb').innerHTML=empty('No candidate rated yet.');return;}
 $('lb').innerHTML=tbl(['#','Candidate','Producer','Verdict',['Speedup'],['User-h/day'],'Gates',['When']],le.flatMap((e,i)=>{const key='lb'+i,ps=e.per_scenario||{};
  const v=badge(`${e.confirm_of?'replication ':''}${e.verdict}${e.exam!==lb.exam?' · '+(e.exam||'').replace('exam-',''):''}`,e.verdict==='WIN'?'ok':e.verdict==='FAIL'?'bad':e.verdict==='INVALID'?'warn':'');
  const g=(e.gates||[]).length?badge(e.gates.length+' gate'+(e.gates.length>1?'s':''),'bad'):(e.invalid||[]).length?badge('drift','warn'):'<span class=dim>none</span>';
  return [`<tr class=x data-x="${key}"><td class="dim">${i+1}</td><td><span class=mono>${esc(e.id)}</span>${e.pr?` <a class="dim mono" href="https://github.com/kortix-ai/platinum/pull/${e.pr}" target=_blank>#${e.pr}</a>`:''}</td><td class="dim trunc" style="max-width:200px">${esc(e.producer||'—')}</td><td>${v}${e.status?' '+badge(e.status,e.status==='CONFIRMED'?'ok':''):''}</td>`+
   `<td class=n>${pct(e.speedup_pct)}${e.ci_pct?`<div class="dim sm">${e.ci_pct[0].toFixed(1)} … ${e.ci_pct[1].toFixed(1)}</div>`:''}</td><td class=n>${e.wait_s_saved_per_day!=null?(e.wait_s_saved_per_day/3600).toFixed(1):'—'}</td><td>${g}</td><td class="n dim">${e.ts?new Date(e.ts*1000).toLocaleDateString([], {month:'short',day:'numeric'})+' '+hm(e.ts):'—'}</td></tr>`,
   `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=8>${scen.length?`<table style="margin-bottom:8px"><thead><tr><th>Scenario</th><th class=n>Speedup</th><th class=n>Prod p50</th><th class=n>Candidate p50</th><th class=n>Interval</th><th class=n>n</th></tr></thead><tbody>${scen.map(s=>{const x=ps[s];return x?`<tr><td>${esc(s)} <span class=dim>${Math.round(100*W[s])}%</span></td><td class=n>${pct(100*(1-x.ratio))}</td><td class=n>${f0(x.base_p50)}</td><td class=n>${f0(x.cand_p50)}</td><td class="n dim">${x.ci?`CI ${(100*(1-x.ci[1])).toFixed(1)} … ${(100*(1-x.ci[0])).toFixed(1)}%${x.aa?'':' (no A/A)'}`:x.p!=null?'p='+x.p.toPrecision(2):''}</td><td class="n dim">${(x.n||[]).join('/')}</td></tr>`:'';}).join('')}</tbody></table>`:''}`+
    `<div style="margin-bottom:6px">${[e.tail_speedup_pct!=null?'tail p90 '+pct(e.tail_speedup_pct):'',e.wait_s_saved_ci?`user-h/day CI ${(e.wait_s_saved_ci[0]/3600).toFixed(1)} … ${(e.wait_s_saved_ci[1]/3600).toFixed(1)}`:'',e.certifies_pct!=null?`certifies ≥ ${e.certifies_pct}%`:'',e.combined_speedup_pct!=null?`combined ${e.combined_speedup_pct}%`:'',e.evalue!=null?`e = ${e.evalue>1e6?e.evalue.toExponential(1):e.evalue.toPrecision(3)}${e.fdr?` (needs ≥ ${e.fdr.e_needed}, ${e.fdr.discovery?'FDR discovery':'not yet'})`:''}`:'',e.sequential&&e.sequential.stopped?`stopped after ${e.sequential.pairs_run}/${e.sequential.planned_pairs} pairs (${esc(e.sequential.stopped.replace('STOP_',''))})`:'',`${e.blocks||'?'} blocks · ${e.duration_min||'?'} min`].filter(Boolean).join(' · ')}</div>`+
    `${esc(e.ref||'')} <span class=mono>${esc(sha(e.sha))}</span> ${esc(Object.entries(e.env||{}).map(([k,v])=>k+'='+v).join(' '))}${e.note?`<br>${esc(e.note)}`:''}${(e.gates||[]).length?`<br><span class=t-bad>${e.gates.map(esc).join('<br>')}</span>`:''}${e.rescored?`<br>rescored: ${esc(e.rescored.why)}`:''}</td></tr>`];}));}

// ---------------- twin ----------------
function renderSuite(){const su=(D.suite||{}).latest,sh=(D.suite||{}).history||[];
 if(!su){$('suite').innerHTML=empty('No suite run yet.');$('suite_s').textContent='';return;}
 const fp=su.fingerprint||{},inv=su.invalid||[];
 const spf=su.preflight||{};
 $('suite_s').textContent=`prod code on the prod twin, every 3 h · last ${new Date(su.ts*1000).toLocaleString()} · ${sh.length} runs`;
 $('suite').innerHTML=(inv.length?`<div class="card list" style="margin-bottom:12px"><div>${dotc('warn')}<span>Twin drift, this run cannot accuse the code: ${esc(inv.join('; '))}</span></div></div>`:'')+
  tbl(['Scenario',['OK'],['p50'],['p90'],['max'],'vs last 5','Trend'],Object.entries(su.scenarios||{}).flatMap(([n,x],i)=>{if(x.error)return [`<tr><td>${esc(n)}</td><td colspan=6 class=t-bad>${esc(x.error)}</td></tr>`];
   const t=(x.phases||{}).total||{},rg=(su.regressions||{})[n],tr=sh.filter(h=>(h.p50||{})[n]!=null&&!(h.invalid||[]).length).slice(-16).map(h=>h.p50[n]);
   const vs=rg?(rg.suppressed?badge('drift '+(rg.delta>0?'+':'')+(100*rg.delta).toFixed(1)+'%','warn'):badge((rg.flag?'regression ':'')+(rg.delta>0?'+':'')+(100*rg.delta).toFixed(1)+'%',rg.flag?'bad':'')):'<span class=dim>building baseline</span>';
   const ph=x.phases||{},cs=(su.cusum||{})[n],key='su'+i;
   return [`<tr class=x data-x="${key}"><td>${esc(n)}</td><td class=n>${x.verified}/${x.n}</td><td class=n>${f0(t.p50)}</td><td class="n dim">${f0(t.p90)}</td><td class="n dim">${f0(t.max)}</td><td>${vs}${cs&&cs.alarm?' '+badge('CUSUM alarm','bad'):''}</td><td>${spark(tr,120,20)}</td></tr>`,
    `<tr class="more ${EXP.has(key)?'on':''}" data-m="${key}"><td colspan=7>materialize p90 ${f0((ph.materialize||{}).p90)} ms · clone p50 ${f0((ph.cloneRootfs||{}).p50)} ms · guest boot p50 ${f0((ph.waitGuestReady||{}).p50)} ms`+
     (rg&&!rg.suppressed?` · ${esc(rg.stat||'p50')} ${f0(rg.now_p50)} vs ${f0(rg.baseline_p50)}, gate ${rg.gate!=null?(100*rg.gate).toFixed(0)+'%':'15%'}, p=${rg.p!=null?rg.p.toPrecision(2):'—'}`:rg&&rg.suppressed?` · ${esc(rg.suppressed)}`:'')+
     (cs?`<br>CUSUM vs frozen reference ${cs.ref} (first ${cs.ref_n} runs), sigma ${cs.sigma_pct}% · S+ ${cs.s_plus}/${cs.h} · S− ${cs.s_minus}${cs.improved?' · sustained improvement':''}`:'')+`</td></tr>`];}))+
  `<div class="sm dim" style="margin-top:8px">agent ${esc(fp.agent_md5||'?')} · kernel ${esc(fp.kernel||'?')} · scheduler ${esc(fp.scheduler||'?')} · twin S3 connect ${(spf.probe||{}).s3_ms??'?'} ms${(spf.healed||[]).length?' · healed '+spf.healed.map(esc).join(', '):''} · ${sh.filter(h=>(h.invalid||[]).length).length} invalid runs · regression = stat above its gate (5× own run-to-run MAD, 5–15%) vs last 5 valid runs at p &lt; 0.01; a drifted twin is shown, never flagged</div>`;}
function renderSut(){const cp=D.cp||[],cur=cp[cp.length-1]||{g:{}},g=cur.g||{};const lats=cp.map(x=>x.lat).filter(x=>x!=null).sort((a,b)=>a-b);
 $('sut').innerHTML=`<div class=stats><div class=stat><div class=l>CP</div><div class="v ${cur.ok?'t-ok':'t-bad'}">${cur.ok?'up':'down'}</div></div>`+
  `<div class=stat><div class=l>Hosts healthy</div><div class=v>${g.aec_hosts_total!=null?`${g.aec_hosts_healthy.toFixed(0)} / ${g.aec_hosts_total.toFixed(0)}`:'—'}</div></div>`+
  `<div class=stat><div class=l>Sandboxes</div><div class=v>${g.aec_sandboxes!=null?g.aec_sandboxes.toFixed(0):'—'}</div></div>`+
  `<div class=stat><div class=l>Host memory, max</div><div class=v>${g.aec_host_mem_used_pct!=null?g.aec_host_mem_used_pct.toFixed(1)+'%':'—'}</div></div>`+
  `<div class=stat><div class=l>/health p50</div><div class=v>${lats.length?lats[Math.floor(lats.length/2)].toFixed(0)+' ms':'—'}</div></div>`+
  `<div class=stat style="flex:1;min-width:200px"><div class=l>/health, last 6 min</div>${spark(cp.map(x=>x.lat),360,32,'#fafafa')}</div></div>`;}
function renderFid(){const tw=D.twin||{},rows=tw.rows||[];
 if(!rows.length){$('fidelity').innerHTML=empty('Twin surface not fitted yet.');return;}
 const ks=[...new Set(rows.map(r=>r.k))].sort((a,b)=>a-b),ph=[...new Set(rows.map(r=>r.phase))];
 $('fidelity').innerHTML=tbl(['Phase'].concat(ks.map(k=>['burst '+k]),['Verdict']),ph.flatMap((p,i)=>{const rs=rows.filter(r=>r.phase===p),gd=rs.filter(r=>r.fidelity!=null),bad=gd.filter(r=>!r.fidelity).length;
   const v=gd.length?badge(bad?`mismatch ${bad}/${gd.length}`:`OK ${gd.length}/${gd.length}`,bad?'bad':'ok'):'<span class=dim>stress only</span>';
   return [`<tr class=x data-x="tw${i}"><td>${esc(p)}</td>${ks.map(k=>{const r=rs.find(x=>x.k===k);return `<td class="n ${r&&r.fidelity===false?'t-bad':''}">${r?f0(r.pred):'—'}</td>`;}).join('')}<td>${v}</td></tr>`,
    `<tr class="more ${EXP.has('tw'+i)?'on':''}" data-m="tw${i}"><td colspan=${ks.length+2}>${rs.map(r=>`burst ${r.k}: predicted ${f0(r.pred)} [${f0(r.ci[0])} … ${f0(r.ci[1])}]${r.prod!=null?` · prod ${r.prod} · ${r.fidelity?'OK':'mismatch'}`:' · stress, no prod ref'} · ${esc(r.form||'')} · ${(tw.cores||[]).map(c=>`c=${c} ${r.by_c&&r.by_c[c]!=null?f0(r.by_c[c]):'—'}`).join(' ')}`).join('<br>')}</td></tr>`];}))+
  `<div class="sm dim" style="margin-top:8px">ms, predicted at prod's 48 cores. Select a row for each cell's 95% CI, the prod reference and the per-core fit.</div>`+
  (tw.note?`<div class=note style="padding:8px 0 0">${esc(tw.note)}</div>`:'')+(D.fidelity?`<div class=note style="padding:8px 0 0">${esc(D.fidelity)}</div>`:'');}
function gstate(s){const o=s.outcomes||{},c=[];const fs=(o['failed-start']||0)+(o['timeout']||0);if(fs)c.push(`failed-start ${fs}`);if(o.rejected)c.push(`rejected ${o.rejected}`);if(o.unverified)c.push(`unverified ${o.unverified}`);if((s.leaks||[]).length)c.push(`leaked ${s.leaks.length}`);if(!s.cp_ok)c.push('CP down');
 return c.length?badge(c.join(' · '),'bad'):'<span class=dim>green</span>';}
function renderRuns(){const runs=D.runs||[],recs=D.last_records||[],kn=D.knee||{};
 $('runs_s').textContent=runs.length?`${runs.length} in ledger`:'';
 $('runs').innerHTML=runs.length?tbl(['When','Run',['Conc'],['Verified'],['Ready p50'],['Ready p95'],'Gates'],runs.slice().reverse().slice(0,14).flatMap((s,i)=>[`<tr class=x data-x="rn${i}"><td class=dim>${new Date(s.ts*1000).toLocaleTimeString()}</td><td class=mono>${esc(s.label)}</td><td class=n>${s.concurrency}</td><td class=n>${s.verified}/${s.n}</td><td class=n>${f0(s.ready_p50)}</td><td class=n>${f0(s.ready_p95)}</td><td>${gstate(s)}</td></tr>`,`<tr class="more ${EXP.has('rn'+i)?'on':''}" data-m="rn${i}"><td colspan=7>server p95 ${f0(s.srv_p95)} ms · exec p95 ${f0(s.exec_p95)} ms · ${(s.throughput_per_s||0).toFixed(2)} tasks/s · €/1k ${s.cost_per_ktask!=null?s.cost_per_ktask.toFixed(3):'—'}</td></tr>`])):empty('No bench runs in the ledger. The harness writes here the moment the bench fleet serves its first sandbox.');
 $('cdf').innerHTML=cdf([{vals:recs.filter(r=>r.ready_ms!=null).map(r=>r.ready_ms),color:'#fafafa'},{vals:recs.filter(r=>r.srv_ms!=null).map(r=>r.srv_ms),color:'#71717a'}],640,200);
 $('cdfleg').textContent=recs.length?'white: client-observed ready · gray: server created → started':'';
 $('knee').innerHTML=kneeChart(kn.rows,kn.knee,640,200);
 $('kneetxt').textContent=kn.rows&&kn.rows.length?`white: ready p95 · green dashed: success rate · knee ${kn.knee??'none held'}${kn.done?'':' (ramping)'}`:'';}
function renderOpt(){const o=D.opt||{},c=o.counts||{},b=o.bandit||{},r=o.race,ct=o.control||{};
 const vs=ct.best_vs_prod,cv=ct.cv_cost,live=o.mode==='live';
 const vsT=vs==null?(live?'measuring':'n/a'):(cv!=null&&Math.abs(vs)<=2*cv)?'within noise':`<span class="${vs<0?'t-ok':'t-bad'}">${vs<0?'−':'+'}${Math.abs(100*vs).toFixed(1)}%</span>`;
 const st=[['Mode',o.mode==='live'?'live':'simulator'],['Spent',(o.cost||0).toFixed(0)+' units'],['Best vs prod',vsT],['Trials',c.done??'—'],['Cut early',c.pruned??'—'],['Feasible',o.feasible_pct!=null?o.feasible_pct.toFixed(0)+'%':'—'],['Best €/1k tasks',o.best&&o.best.objectives&&o.best.objectives.cost_per_ktask!=null?o.best.objectives.cost_per_ktask.toFixed(2):'—'],['Control noise',ct.cv_cost!=null?(100*ct.cv_cost).toFixed(1)+'%':'—']];
 const names=Object.keys(b),mx=Math.max(1,...names.map(n=>b[n].pulls));
 $('opt').innerHTML=`<div class=stats>${st.map(([l,v])=>`<div class=stat><div class=l>${l}</div><div class=v>${v}</div></div>`).join('')}</div>`+
  (names.length?`<table><thead><tr><th>Search strategy</th><th class=n>Pulls</th><th class=n>Wins</th><th class=n>Credit</th><th>Share</th></tr></thead><tbody>${names.map(n=>`<tr><td>${esc(n)}</td><td class=n>${b[n].pulls}</td><td class=n>${b[n].wins}</td><td class="n dim">${b[n].credit??'—'}</td><td><div style="height:4px;background:#1f1f1f;border-radius:2px;max-width:240px"><div style="height:4px;width:${(100*b[n].pulls/mx).toFixed(0)}%;background:#a1a1aa;border-radius:2px"></div></div></td></tr>`).join('')}</tbody></table>`:'')+
  (r?`<table><thead><tr><th>Race candidate</th><th class=n>Mean</th><th>State</th></tr></thead><tbody>${Array.from({length:r.n},(_,i)=>{const cut=!r.survivors.includes(i),win=i===r.winner_index;return `<tr><td class=mono>#${i}</td><td class=n>${r.means[i]??'—'}</td><td class="${win?'t-ok':cut?'dim':''}">${cut?'eliminated':win?'winner':'racing'} <span class=dim>· ${r.samples[i]||0} evals</span></td></tr>`;}).join('')}</tbody></table>${(r.cuts||[]).length?`<div class=note style="padding-top:8px">${r.cuts.map(x=>`round ${x.round}: cut #${x.candidate} (mean ${x.mean} vs leader ${x.leader_mean})`).join('<br>')}</div>`:''}`:'<div class=note style="padding-top:12px">The cut-early race starts after 25 trials.</div>')+
  ((o.pareto||[]).length?`<div class=pad><div class="sm dim">Pareto front, cost per 1k tasks (x) vs spawn latency (y)</div>${pareto(o.pareto)}</div>`:'')+
  ((o.convergence||[]).length>1?`<div class=pad><div class="sm dim">Convergence, best feasible objective</div>${spark(o.convergence,640,60,'#fafafa')}</div>`:'');}
function pareto(pf){const xs=pf.map(p=>p[0]),ys=pf.map(p=>p[1]||0),xl=Math.min(...xs),yl=Math.min(...ys),xr=(Math.max(...xs)-xl)||1,yr=(Math.max(...ys)-yl)||1;
 return `<svg viewBox="0 0 640 160">${pf.map(p=>`<circle cx=${(20+(p[0]-xl)/xr*600).toFixed(1)} cy=${(150-((p[1]||0)-yl)/yr*140).toFixed(1)} r=3 fill="#a1a1aa"/>`).join('')}</svg>`;}
function renderProps(){const pr=D.proposals||[];
 $('props').innerHTML=pr.length?`<table><thead><tr><th>When</th><th>Hypothesis</th><th>Base</th><th>Change</th><th>Gates</th><th>Verdict</th></tr></thead><tbody>${pr.slice().reverse().map(p=>`<tr><td class=dim>${p.ts?new Date(p.ts*1000).toLocaleTimeString():'—'}</td><td>${esc(p.hypothesis)} <span class=dim>${esc(p.title||'')}</span>${(p.tests||[]).length?`<div class="sm dim">tests: ${p.tests.map(esc).join(', ')}</div>`:''}</td><td class="mono dim">${esc(p.base||'')}</td><td class="mono dim">${esc((p.diff_stat||[]).join(' '))}</td><td>${Object.entries(p.gates||{}).map(([k,v])=>`<span title="${esc(v)}" style="margin-right:8px">${dotc(v==='ok'?'ok':'bad')} <span class=sm>${esc(k)}</span></span>`).join('')}</td><td>${badge(p.verdict,p.verdict==='READY_FOR_BENCH'?'ok':'')}</td></tr>`).join('')}</tbody></table>`:'<div class=empty>No proposals yet.</div>';}
function renderExps(){const ex=(D.experiments||{}).experiments||[];
 $('exps').innerHTML=ex.length?ex.map(e=>`<div class=pad style="border-bottom:1px solid var(--line)"><div class=row style="display:flex;gap:8px;align-items:center"><b>${esc(e.id)}</b> <span class=muted>${esc(e.title)}</span> ${badge(e.verdict||'',/ACCEPT/i.test(e.verdict||'')?'ok':'')}</div><div class="sm dim" style="margin:4px 0 8px">${esc(e.hypothesis||'')}</div>`+
  `<table><thead><tr><th>Metric</th><th class=n>A</th><th class=n>B</th><th class=n>Δ median</th><th class=n>95% CI</th><th class=n>p</th></tr></thead><tbody>${(e.rows||[]).map(r=>`<tr><td>${esc(r.metric)}</td><td class=n>${esc(r.a)}</td><td class=n>${esc(r.b)}</td><td class="n ${r.delta_pct<0?'t-ok':'t-bad'}">${r.delta_pct==null?'—':(r.delta_pct>0?'+':'')+r.delta_pct+'%'}</td><td class="n dim">${esc(r.ci)}</td><td class="n dim">${esc(r.p)}</td></tr>`).join('')}</tbody></table>${e.conclusion?`<div class="sm dim" style="margin-top:8px">${esc(e.conclusion)}</div>`:''}</div>`).join(''):'<div class=empty>No code experiments yet.</div>';}

// ---------------- shell ----------------
function show(t){TAB=t||'overview';['overview','wins','eval','twin'].forEach(x=>{const s=$('tab-'+x);if(s)s.classList.toggle('on',x===TAB);});
 document.querySelectorAll('#nav a[data-t]').forEach(a=>a.classList.toggle('on',a.getAttribute('data-t')===TAB));}
// #tab or #overview:<card> (a link can open one overview card's details)
function hashState(){let h='';try{h=String(location.hash||'').replace('#','');}catch(e){}const [t,o]=h.split(':');return {tab:['overview','wins','eval','twin'].includes(t)?t:'overview',open:o||null};}
function render(){const wn=D.wins||{};$('env').textContent=wn.cp?'prod '+sha(wn.cp):'prod —';
 $('upd').textContent='updated '+new Date().toLocaleTimeString();
 const ll=$('ll');if(ll&&location.search)ll.setAttribute('href','/loadlab'+location.search);
 renderOverview(); renderWins(); renderGiga(); renderLb(); renderSuite(); renderSut(); renderFid(); renderRuns(); renderOpt(); renderProps(); renderExps();}
document.addEventListener('click',ev=>{let el=ev.target;for(let i=0;el&&i<6;i++,el=el.parentNode){if(!el.getAttribute)continue;
  const d=el.getAttribute('data-d');if(d){OPEN=OPEN===d?null:d;try{history.replaceState(null,'','#overview'+(OPEN?':'+OPEN:''));}catch(e){}renderOverview();return;}
  const go=el.getAttribute('data-go');if(go){ev.preventDefault&&ev.preventDefault();goTo(go);return;}
  const wf=el.getAttribute('data-wf');if(wf!==null){WF=wf||null;renderWins();return;}
  const x=el.getAttribute('data-x');if(x&&!(ev.target.tagName==='A')){if(EXP.has(x))EXP.delete(x);else EXP.add(x);const m=document.querySelector(`tr[data-m="${x}"]`);if(m)m.classList.toggle('on',EXP.has(x));return;}}});
window.onhashchange=()=>{const h=hashState();OPEN=h.open;show(h.tab);renderOverview();};
OPEN=hashState().open;
async function tick(){
 let d; try{d=await(await fetch('/data'+location.search,{cache:'no-store'})).json();}catch(e){return;}  // the sandbox edge wants ?t= on every request
 D=d||{}; render(); show(hashState().tab);}
tick(); setInterval(tick,5000);
</script></body></html>"""


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _authed(self):
        if not PANEL_PASS:
            return True
        h = self.headers.get("Authorization", "")
        if not h.startswith("Basic "):
            return False
        try:
            u, _, p = base64.b64decode(h[6:]).decode("utf-8", "ignore").partition(":")
        except Exception:
            return False
        return hmac.compare_digest(u, PANEL_USER) and hmac.compare_digest(p, PANEL_PASS)

    def do_GET(self):
        if not self._authed():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="platinum bench panel"')
            self.end_headers(); self.wfile.write(b"auth required"); return
        if self.path == "/loadlab" or self.path.startswith("/loadlab?"):
            self._send(200, loadlab_panel.HTML.encode(), "text/html; charset=utf-8")
            return
        if self.path.startswith("/loadlab/api/"):
            self._loadlab("GET", None)
            return
        if self.path == "/giga-dev-regressions.json" or self.path.startswith("/giga-dev-regressions.json?"):
            # the Dev deploy diff the panel polls from the bench CP, so an alert can link its raw source
            self._send(200, json.dumps(_devreg, indent=1).encode(), "application/json")
            return
        if self.path.startswith("/data"):
            runs, last = _ledger_tail()
            with _lock:
                body = json.dumps({"cp": list(_samples), "opt": _read_json(STATE), "runs": runs,
                                   "last_records": last, "knee": _read_json(KNEE),
                                   "fidelity": FIDELITY, "experiments": _read_json(EXPERIMENTS),
                                   "twin": _read_json(TWIN), "proposals": _proposals(), "suite": _suite,
                                   "leaderboard": _lb, "prodwatch": _read_json(PRODWATCH), "wins": _read_json(WINS), "giga": _giga, "devreg": _devreg}).encode()
            self.send_response(200); self.send_header("content-type", "application/json")
            self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(200); self.send_header("content-type", "text/html; charset=utf-8")
            self.end_headers(); self.wfile.write(HTML.encode())


    def _send(self, code, body, ctype="application/json"):
        self.send_response(code); self.send_header("content-type", ctype)
        self.send_header("cache-control", "no-store"); self.end_headers(); self.wfile.write(body)

    def _loadlab(self, method, body):
        path, _, query = self.path[len("/loadlab/api/"):].partition("?")
        code, out = loadlab_panel.proxy(method, path, query, body)
        self._send(code, out)

    def do_POST(self):
        if not self._authed():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="platinum bench panel"')
            self.end_headers(); self.wfile.write(b"auth required"); return
        if not self.path.startswith("/loadlab/api/"):
            self._send(404, b'{"error":"not found"}'); return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = -1
        if n < 0 or n > loadlab_panel.MAX_BODY:
            self._send(413, b'{"error":"body too large"}'); return
        self._loadlab("POST", self.rfile.read(n) if n else b"")


if __name__ == "__main__":
    threading.Thread(target=_poller, daemon=True).start()
    threading.Thread(target=_suite_poller, daemon=True).start()
    print(f"benchboard :{PORT} -> CP {CP}, state {STATE}, ledger {LEDGER}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), H).serve_forever()
