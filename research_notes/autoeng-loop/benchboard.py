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


def _suite_poller():
    global _suite, _lb, _giga
    while True:
        for url, name in ((SUITE_URL, "_suite"), (LB_URL, "_lb"), (GIGA_URL, "_giga")):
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
<title>Platinum Bench Panel</title>
<style>
:root{color-scheme:dark;--bg:#0b0e14;--p:#141a23;--ln:#232c3a;--fg:#e6edf3;--mut:#8b98a9;
 --blue:#4f9dff;--grn:#36d399;--amb:#fbbf24;--red:#f87171;--pur:#a78bfa;--cy:#22d3ee}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 ui-sans-serif,system-ui,Segoe UI,Roboto,sans-serif;padding:18px}
h1{font-size:15px;margin:0;font-weight:650;display:flex;gap:10px;align-items:center}
.badge{font-size:10px;padding:2px 8px;border-radius:99px;font-weight:600;letter-spacing:.5px}
.sub{color:var(--mut);font-size:11px;margin:2px 0 14px}
.grid{display:grid;grid-template-columns:repeat(12,1fr);gap:12px}
.card{background:var(--p);border:1px solid var(--ln);border-radius:12px;padding:13px 15px;min-width:0}
.card h2{font-size:11px;color:var(--mut);margin:0 0 10px;text-transform:uppercase;letter-spacing:.6px;font-weight:600}
.span2{grid-column:span 2}.span3{grid-column:span 3}.span4{grid-column:span 4}.span6{grid-column:span 6}.span8{grid-column:span 8}.span12{grid-column:span 12}
@media(max-width:900px){.span3,.span4,.span6,.span8{grid-column:span 12}.span2{grid-column:span 6}body{padding:16px}}
.kpi .v{font-size:23px;font-weight:650;letter-spacing:-.5px;font-variant-numeric:tabular-nums}
.kpi .l{color:var(--mut);font-size:10px;text-transform:uppercase;letter-spacing:.5px}
.bar{height:22px;border-radius:5px;background:#0d1117;position:relative;margin:5px 0;overflow:hidden}
.bar>i{position:absolute;left:0;top:0;bottom:0;border-radius:5px;opacity:.85}
.bar>span{position:absolute;left:8px;top:0;line-height:22px;font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap}
.bar>em{position:absolute;right:8px;top:0;line-height:22px;font-size:11px;color:var(--mut);font-style:normal}
svg{width:100%;display:block}
.tw{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
td,th{padding:3px 7px;text-align:left;font-size:12px;white-space:nowrap}
th{color:var(--mut);font-weight:500;font-size:10px;text-transform:uppercase}
tr+tr td{border-top:1px solid #1b2330}
.cut{color:var(--red);text-decoration:line-through;opacity:.6}
.win{color:var(--grn);font-weight:600}
.log{font-size:11px;color:var(--mut);max-height:92px;overflow:auto;margin-top:6px}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px}
.chip{display:inline-block;font-size:10px;padding:0 6px;border-radius:4px;margin-right:3px;background:#3a1d1d;color:var(--red)}
.chip.ok{background:#12301f;color:var(--grn)}
.leg{font-size:11px;color:var(--mut)}.leg b{display:inline-block;width:10px;height:3px;vertical-align:middle;margin:0 4px 0 10px}
code{color:var(--cy);font-size:11px}
</style></head><body>
<h1>Platinum bench <span class=badge id=mode>—</span> <a href="/loadlab" style="font-size:12px;font-weight:600;color:#22d3ee;margin-left:8px">Load Lab →</a></h1>
<div class=sub id=sub>loading…</div>
<div class=sub id=fid style="margin-top:-10px;color:#fbbf24"></div>
<div class=grid>
 <div class="card span2 kpi"><div class=v id=k_done>—</div><div class=l>trials done</div></div>
 <div class="card span2 kpi"><div class=v id=k_pruned>—</div><div class=l>cut early (pruned)</div></div>
 <div class="card span2 kpi"><div class=v id=k_feas>—</div><div class=l>feasible %</div></div>
 <div class="card span2 kpi"><div class=v id=k_best>—</div><div class=l>best €/1k verified tasks</div></div>
 <div class="card span2 kpi"><div class=v id=k_vs>—</div><div class=l>best vs prod config</div></div>
 <div class="card span2 kpi"><div class=v id=k_cv>—</div><div class=l>control noise (CV)</div></div>

 <div class="card span12"><h2>real runs · every workload against the bench, with its gate verdicts</h2>
   <div class=tw><table id=runs><thead><tr><th>when</th><th>run</th><th>conc</th><th>verified / n</th>
   <th>ready p50</th><th>ready p95</th><th>server p95</th><th>exec p95</th><th>tasks/s</th><th>€/1k</th><th>gates</th></tr></thead><tbody></tbody></table></div></div>

 <div class="card span6"><h2>spawn latency · latest run (CDF)</h2>
   <svg id=cdf viewBox="0 0 640 200"></svg>
   <div class=leg><b style="background:#4f9dff"></b>client-observed ready<b style="background:#fbbf24"></b>server created→started</div></div>
 <div class="card span6"><h2>stress knee · concurrency until it breaks</h2>
   <svg id=knee viewBox="0 0 640 200"></svg>
   <div class=leg><b style="background:#f87171"></b>ready p95 (ms)<b style="background:#36d399"></b>success rate<span id=kneetxt></span></div></div>

 <div class="card span12"><h2>GIGA EVAL · does Platinum work, and how fast does every kind of start feel · twin every 6 h (all checks) · prod synthetic every 15 min (light, real api.platinum.dev) · a release whose candidate breaks a check the baseline passes is a FAIL</h2><div id=giga class=tw></div></div>

 <div class="card span12"><h2>WINS PIPELINE · every candidate that beat prod, walked to users: rated → confirmed → CI → merged → staging → prod → measured on prod · refreshed by <code>pae wins</code></h2><div id=wins class=tw></div></div>

 <div class="card span12"><h2>PROD WATCH · read-only health of api.platinum.dev (creates, failures, hosts) · refreshed by <code>pae observe</code></h2><div id=pw class=tw></div></div>

 <div class="card span12"><h2>EVAL LEADERBOARD · every candidate, whoever made it (agent swarm, Codex proposer, human PR, branch), rated by the same exam vs prod's agent on the twin</h2><div id=lb class=tw></div></div>

 <div class="card span12"><h2>24/7 twin suite · prod code on the prod-twin, every 3 h · regression = stat above its gate (5× own run-to-run MAD, 5–15%) vs last 5 valid runs at p&lt;0.01 · bursts use the median of burst means · a run on a drifted twin is shown, never flagged</h2><div id=suite class=tw></div></div>

 <div class="card span12"><h2>twin fidelity · does the bench predict prod? (fitted across cores, evaluated at prod's 48)</h2><div id=twin class=tw></div></div>

 <div class="card span12"><h2>proposer · candidate patches written by Codex, gated before they get bench time</h2><div id=props class=tw></div></div>

 <div class="card span12"><h2>code experiments · paired A/B of candidate patches on the bench</h2><div id=exps class=tw></div></div>

 <div class="card span6"><h2>multi-armed bandit · which search strategy is winning</h2><div id=bandit></div></div>
 <div class="card span6"><h2>cut-early race · empirical-Bernstein elimination</h2>
   <table id=racetbl><thead><tr><th>candidate</th><th>mean</th><th>state</th></tr></thead><tbody></tbody></table>
   <div class=log id=racelog></div></div>

 <div class="card span6"><h2>convergence · best feasible objective</h2>
   <svg id=conv viewBox="0 0 640 180" preserveAspectRatio=none></svg></div>
 <div class="card span6"><h2>pareto front · cost vs spawn-latency</h2>
   <svg id=pareto viewBox="0 0 640 180"></svg></div>

 <div class="card span12"><h2>system under test · bench control plane + fleet</h2>
   <div class=grid style="gap:10px">
     <div class="card span3 kpi" style="background:#0d1117"><div class=v id=s_status>—</div><div class=l>CP status</div></div>
     <div class="card span3 kpi" style="background:#0d1117"><div class=v id=s_hosts>—</div><div class=l>hosts healthy / total</div></div>
     <div class="card span3 kpi" style="background:#0d1117"><div class=v id=s_sb>—</div><div class=l>sandboxes</div></div>
     <div class="card span3 kpi" style="background:#0d1117"><div class=v id=s_mem>—</div><div class=l>host mem used % (max)</div></div>
   </div>
   <svg id=latchart viewBox="0 0 640 90" preserveAspectRatio=none style="margin-top:10px"></svg>
   <div class=leg>CP /health latency, last 6 min · p50 <span id=s_lat>—</span> ms</div></div>
</div>
<script>
const $=i=>document.getElementById(i);
const COLORS={random:'#8b98a9',lahc:'#fbbf24',tpe:'#4f9dff','warm+portfolio':'#a78bfa',surrogate:'#22d3ee'};
const f0=v=>v==null?'—':Math.round(v).toLocaleString();
function line(vals,w,h,pad,color){if(!vals||vals.length<2)return'';const lo=Math.min(...vals),hi=Math.max(...vals),r=(hi-lo)||1;
 const d=vals.map((v,i)=>`${i?'L':'M'}${(pad+i/(vals.length-1)*(w-2*pad)).toFixed(1)},${(h-pad-(v-lo)/r*(h-2*pad)).toFixed(1)}`).join(' ');
 return `<path d="${d}" fill=none stroke="${color}" stroke-width=2/>`;}
function cdf(series,w,h){ // series: [{vals,color}] on a shared x axis (ms)
 const all=series.flatMap(s=>s.vals);if(!all.length)return `<text x=10 y=20 fill="#8b98a9" font-size=11>no runs yet — waiting for the first workload</text>`;
 const lo=0,hi=Math.max(...all)*1.05||1,P=34;let out='';
 for(let k=0;k<=4;k++){const x=P+k/4*(w-P-10);out+=`<line x1=${x} x2=${x} y1=10 y2=${h-24} stroke="#232c3a"/><text x=${x} y=${h-8} fill="#8b98a9" font-size=10 text-anchor=middle>${Math.round(hi*k/4)}ms</text>`;}
 for(const q of [0.5,0.95]){const y=10+(1-q)*(h-34);out+=`<line x1=${P} x2=${w-10} y1=${y} y2=${y} stroke="#232c3a" stroke-dasharray=3/><text x=2 y=${y+3} fill="#8b98a9" font-size=10>p${q*100}</text>`;}
 for(const s of series){if(!s.vals.length)continue;const v=[...s.vals].sort((a,b)=>a-b);
  const d=v.map((x,i)=>`${i?'L':'M'}${(P+(x-lo)/(hi-lo)*(w-P-10)).toFixed(1)},${(10+(1-(i+1)/v.length)*(h-34)).toFixed(1)}`).join(' ');
  out+=`<path d="${d}" fill=none stroke="${s.color}" stroke-width=2/>`;}
 return out;}
function kneeChart(rows,knee,w,h){
 if(!rows||!rows.length)return `<text x=10 y=20 fill="#8b98a9" font-size=11>no stress ramp yet</text>`;
 const P=34,xs=rows.map(r=>r.concurrency),ys=rows.map(r=>r.ready_p95||0),ymax=Math.max(...ys,1)*1.1;
 const X=i=>P+(rows.length<2?0.5:i/(rows.length-1))*(w-P-14),Y=v=>10+(1-v/ymax)*(h-34),S=v=>10+(1-v)*(h-34);
 let out='';rows.forEach((r,i)=>{out+=`<text x=${X(i)} y=${h-8} fill="#8b98a9" font-size=10 text-anchor=middle>c=${r.concurrency}</text>`;});
 out+=`<path d="${rows.map((r,i)=>`${i?'L':'M'}${X(i)},${Y(r.ready_p95||0)}`).join(' ')}" fill=none stroke="#f87171" stroke-width=2/>`;
 out+=`<path d="${rows.map((r,i)=>`${i?'L':'M'}${X(i)},${S(r.success_rate)}`).join(' ')}" fill=none stroke="#36d399" stroke-width=2/>`;
 rows.forEach((r,i)=>{out+=`<circle cx=${X(i)} cy=${Y(r.ready_p95||0)} r=4 fill="${r.broke?'#f87171':'#e6edf3'}"/>`;
  if(r.concurrency===knee)out+=`<line x1=${X(i)} x2=${X(i)} y1=10 y2=${h-24} stroke="#a78bfa" stroke-dasharray=4/><text x=${X(i)+4} y=22 fill="#a78bfa" font-size=11>knee</text>`;});
 out+=`<text x=2 y=16 fill="#8b98a9" font-size=10>${Math.round(ymax)}ms</text>`;return out;}
function gchips(s){const n=Math.max(1,s.n),o=s.outcomes||{},c=[];
 const fs=(o['failed-start']||0)+(o['timeout']||0);if(fs)c.push(`failed-start ${fs}`);
 if(o.rejected)c.push(`rejected ${o.rejected}`);if(o.unverified)c.push(`unverified ${o.unverified}`);
 if((s.leaks||[]).length)c.push(`leaked ${s.leaks.length}`);if(!s.cp_ok)c.push('cp down');
 return c.length?c.map(x=>`<span class=chip>${x}</span>`).join(''):'<span class="chip ok">all green</span>';}
async function tick(){
 let d; try{d=await(await fetch('/data'+location.search,{cache:'no-store'})).json();}catch(e){return;}  // the sandbox edge wants ?t= on every request
 const o=d.opt||{}, cp=d.cp||[], runs=d.runs||[], recs=d.last_records||[], kn=d.knee||{};
 const live=o.mode==='live';
 $('mode').textContent=live?'LIVE · bench fleet':'SIM'; $('mode').style.background=live?'#12301f':'#2a2410'; $('mode').style.color=live?'#36d399':'#fbbf24';
 $('sub').textContent=`updated ${new Date().toLocaleTimeString()} · ${live?'optimizing real knobs on the isolated bench':'optimizer running on the simulator'} · ${runs.length} real runs in ledger · ${(o.cost||0).toFixed(0)} eval-units spent`;
 $('fid').textContent=d.fidelity?('⚠ '+d.fidelity):'';
 const c=o.counts||{};
 $('k_done').textContent=c.done??'—'; $('k_pruned').textContent=c.pruned??'—';
 $('k_feas').textContent=(o.feasible_pct!=null?o.feasible_pct.toFixed(0)+'%':'—');
 $('k_best').textContent=o.best?o.best.objectives.cost_per_ktask?.toFixed(live?3:1):'—';
 const ct=o.control||{},cv=ct.cv_cost,vs=ct.best_vs_prod;
 $('k_cv').textContent=cv!=null?(100*cv).toFixed(1)+'%':(live?'measuring…':'n/a (sim)');
 // a gain inside the control's own noise band is not a gain: show it only once |vs| > 2·CV
 if(vs==null){$('k_vs').textContent=live?'measuring…':'n/a (sim)';$('k_vs').style.color='';}
 else if(cv!=null&&Math.abs(vs)<=2*cv){$('k_vs').textContent='within noise';$('k_vs').style.color='var(--mut)';}
 else{$('k_vs').textContent=(vs<0?'−':'+')+Math.abs(100*vs).toFixed(1)+'%';$('k_vs').style.color=vs<0?'var(--grn)':'var(--red)';}
 // real runs (newest first)
 $('runs').querySelector('tbody').innerHTML=runs.slice().reverse().slice(0,14).map(s=>
  `<tr><td>${new Date(s.ts*1000).toLocaleTimeString()}</td><td><code>${s.label}</code></td><td>${s.concurrency}</td>`+
  `<td>${s.verified} / ${s.n}</td><td>${f0(s.ready_p50)}</td><td>${f0(s.ready_p95)}</td><td>${f0(s.srv_p95)}</td><td>${f0(s.exec_p95)}</td>`+
  `<td>${(s.throughput_per_s||0).toFixed(2)}</td><td>${s.cost_per_ktask!=null?s.cost_per_ktask.toFixed(3):'—'}</td><td>${gchips(s)}</td></tr>`).join('')
  ||'<tr><td colspan=11 class=sub>no real runs yet — the harness writes here the moment the bench fleet serves its first sandbox</td></tr>';
 $('cdf').innerHTML=cdf([{vals:recs.filter(r=>r.ready_ms!=null).map(r=>r.ready_ms),color:'#4f9dff'},
                        {vals:recs.filter(r=>r.srv_ms!=null).map(r=>r.srv_ms),color:'#fbbf24'}],640,200);
 $('knee').innerHTML=kneeChart(kn.rows,kn.knee,640,200);
 const su=(d.suite||{}).latest, sh=(d.suite||{}).history||[];
 const spf=su&&su.preflight||{},inv=(su&&su.invalid)||[];
 $('suite').innerHTML=su?`<div class=sub style="margin-bottom:6px">last run ${new Date(su.ts*1000).toLocaleString()} · agent <code>${(su.fingerprint||{}).agent_md5||'?'}</code> · kernel ${(su.fingerprint||{}).kernel||'?'} · scheduler ${(su.fingerprint||{}).scheduler||'?'} · twin S3 connect ${(spf.probe||{}).s3_ms??'?'} ms${(spf.healed||[]).length?' · healed: '+spf.healed.join(', '):''} · ${sh.length} runs on record (${sh.filter(h=>(h.invalid||[]).length).length} invalid)</div>`+
   (inv.length?`<div class="chip" style="background:#f59e0b33;color:#f59e0b;margin-bottom:6px">TWIN DRIFT — this run cannot accuse the code: ${inv.join('; ')}</div>`:'')+
   `<table><thead><tr><th>scenario</th><th>ok</th><th>host total p50</th><th>p90</th><th>max</th><th>materialize p90</th><th>clone p50</th><th>guest boot p50</th><th>vs last 5</th><th>trend (p50, oldest→newest)</th></tr></thead><tbody>`+
   Object.entries(su.scenarios||{}).map(([n,x])=>{if(x.error)return `<tr><td>${n}</td><td colspan=9 class=sub>error: ${x.error}</td></tr>`;
     const cs=(su.cusum||{})[n], csChip=cs?` <span class="chip ${cs.alarm?'':'ok'}" title="CUSUM vs frozen reference ${cs.ref} (first ${cs.ref_n} runs of this fingerprint), sigma ${cs.sigma_pct}% · S- ${cs.s_minus}${cs.improved?' (sustained improvement)':''}">${cs.alarm?'CUSUM ALARM':'cusum'} S+ ${cs.s_plus}/${cs.h}</span>`:'';
     const ph=x.phases||{},rg=(su.regressions||{})[n],tr=sh.filter(h=>(h.p50||{})[n]!=null).slice(-12).map(h=>(h.invalid||[]).length?`<s title="invalid: ${h.invalid.join('; ')}">${(h.p50||{})[n]}</s>`:(h.p50||{})[n]);
     const f=v=>v==null?'—':Math.round(v);
     return `<tr><td><b>${n}</b></td><td>${x.verified}/${x.n}</td><td>${f((ph.total||{}).p50)}</td><td>${f((ph.total||{}).p90)}</td><td>${f((ph.total||{}).max)}</td><td>${f((ph.materialize||{}).p90)}</td><td>${f((ph.cloneRootfs||{}).p50)}</td><td>${f((ph.waitGuestReady||{}).p50)}</td>`+
     `<td>${csChip}${rg?(rg.suppressed?`<span class=chip style="background:#f59e0b33;color:#f59e0b" title="${rg.suppressed}">drift ${rg.delta>0?'+':''}${(100*rg.delta).toFixed(1)}%</span>`:`<span class="chip ${rg.flag?'':'ok'}" title="${rg.stat||'p50'} ${Math.round(rg.now_p50)} vs ${Math.round(rg.baseline_p50)} · gate ${rg.gate!=null?(100*rg.gate).toFixed(0)+'%':'15%'} · p=${rg.p.toPrecision(2)}">${rg.flag?'REGRESSION ':''}${rg.delta>0?'+':''}${(100*rg.delta).toFixed(1)}%</span>`):'<span class=sub>building baseline</span>'}</td><td class=sub>${tr.join(' · ')}</td></tr>`;}).join('')+`</tbody></table>`
   :'<span class=sub>no suite run yet (bench CP :8080/suite-latest.json)</span>';
 const pw=d.prodwatch||{};
 if(pw.ts){const fl=pw.failures||{},dead=fl.dead||[],age=Math.round((Date.now()/1000-pw.ts)/60);
   const r=v=>v==null?'—':Math.round(v);
   $('pw').innerHTML=`<div class=sub style="margin-bottom:6px">${pw.hours} h window · measured ${age} min ago${age>180?' <span class=chip>STALE</span>':''}</div>`+
   `<div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:8px">`+
   [['creates',pw.creates_db],['p50 ms',r(pw.p50)],['p90',r(pw.p90)],['p99',r(pw.p99)],['p99.9',r(pw.p999)],[`slow ≥${(pw.slow_ms||5000)/1000}s`,`${pw.slow} (${pw.slow_pct}%)`],
    ['failed creates',`${fl.failed??'—'} / ${fl.total??'—'}`]].map(([k,v])=>`<div><div class=sub>${k}</div><div style="font-size:18px"><b>${v}</b></div></div>`).join('')+`</div>`+
   (dead.length?`<div class=chip style="background:#ef444433;color:#ef4444;margin-bottom:6px">EVERY CREATE FAILS: ${dead.map(x=>`${x.host} × ${x.tpl} (${x.failed} failed, tpl kernel ${x.tk}, host kernel ${x.hk})`).join(' · ')}</div>`:'<span class="chip ok">no host×template where every create fails</span>')+
   `<table style="margin-top:6px"><thead><tr><th>host</th><th>state</th><th>cordon</th><th>disk</th><th>guest kernel</th><th>agent</th><th>heartbeat</th></tr></thead><tbody>`+
   (pw.hosts||[]).map(h=>`<tr><td>${h.ip}</td><td>${h.state==='ready'?h.state:`<span class=chip>${h.state}</span>`}</td><td>${h.cordon?`<span class=chip>${h.cordon}</span>`:'—'}</td>`+
     `<td style="color:${h.disk_pct>=85?'var(--red)':h.disk_pct>=80?'#f59e0b':'inherit'}">${h.disk_pct??'—'}%</td><td>${h.guest_kernel||'<span class=sub>unreported</span>'}</td><td><code>${(h.agent||'').replace('git:','').slice(0,9)}</code></td><td>${h.hb_age_s}s</td></tr>`).join('')+`</tbody></table>`+
   `<table style="margin-top:6px"><thead><tr><th>slow-create cause</th><th>n</th><th>p50 ms</th><th>max ms</th><th>share of slow time</th></tr></thead><tbody>`+
   (pw.causes||[]).map(c=>`<tr><td>${c.cause}</td><td>${c.n}</td><td>${r(c.p50)}</td><td>${r(c.max)}</td><td>${c.share_pct}%</td></tr>`).join('')+`</tbody></table>`;
 } else $('pw').innerHTML='<span class=sub>no prod snapshot yet — run <code>pae observe</code></span>';
 const gg=d.giga||{}, gt=gg.targets||{};
 if(Object.keys(gt).length){
   const age=r=>{const m=/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(r||'');if(!m)return null;
     return Math.round((Date.now()-Date.UTC(+m[1],m[2]-1,+m[3],+m[4],+m[5],+m[6]))/60000);};
   const tnames=Object.keys(gt).sort();
   const head=tnames.map(t=>{const x=gt[t],a=age(x.run),stale=a!=null&&a>(t==='prod'?45:480);
     const ok=!x.fail&&!x.error;
     return `<span class="chip ${ok?'ok':''}" ${ok?'':'style="background:#ef444433;color:#ef4444"'}>${t}: ${x.pass} pass · ${x.fail} fail · ${x.error} err · ${x.skip} skip</span> <span class=sub>${a==null?'':a+' min ago'}${stale?' <b>STALE</b>':''}</span>`;}).join(' &nbsp; ');
   const cats={};tnames.forEach(t=>Object.values(gt[t].checks||{}).forEach(c=>{cats[c.category]=1;}));
   const cell=(t,cat)=>{const cs=Object.values(gt[t].checks||{}).filter(c=>c.category===cat);if(!cs.length)return '<td class=sub>—</td>';
     const p=cs.filter(c=>c.status==='pass').length,f=cs.filter(c=>c.status==='fail'||c.status==='error').length;
     return `<td style="color:${f?'var(--red)':'var(--grn)'}">${p}/${cs.length}${f?' ✗'+f:''}</td>`;};
   const matrix=`<table><thead><tr><th>category</th>${tnames.map(t=>`<th>${t}</th>`).join('')}</tr></thead><tbody>`+
     Object.keys(cats).sort().map(cat=>`<tr><td>${cat}</td>${tnames.map(t=>cell(t,cat)).join('')}</tr>`).join('')+`</tbody></table>`;
   const fails=tnames.flatMap(t=>(gt[t].failed||[]).map(f=>`<tr><td>${t}</td><td><code>${f.check}</code></td><td class=sub>${(f.detail||'').replace(/</g,'&lt;').slice(0,220)}</td></tr>`));
   const kinds={};tnames.forEach(t=>Object.keys(gt[t].start_kinds||{}).forEach(k=>{kinds[k]=1;}));
   const sk=Object.keys(kinds).sort().map(k=>`<tr><td><code>${k}</code></td>`+tnames.map(t=>{const v=(gt[t].start_kinds||{})[k];
     return v?`<td>${Math.round(v.p50)}</td><td>${Math.round(v.p90)}</td><td class=sub>${v.n}</td>`:'<td class=sub>—</td><td class=sub>—</td><td class=sub>—</td>';}).join('')+'</tr>').join('');
   const ps=(gg.prod_series||{}).timings||{};
   const pst=Object.keys(ps).filter(k=>k.endsWith('_ttfc')).sort().map(k=>{const v=ps[k],slow=v.base_runs>=12&&v.p90>2*v.base_median;
     return `<tr><td><code>${k.slice(0,-5)}</code></td><td>${Math.round(v.p50)}</td><td style="${slow?'color:var(--red)':''}">${Math.round(v.p90)}</td><td class=sub>${v.n}</td><td class=sub>${Math.round(v.base_median)}</td></tr>`;}).join('');
   $('giga').innerHTML=`<div style="margin-bottom:8px">${head}</div>`+
     (fails.length?`<table style="margin-bottom:8px"><thead><tr><th>target</th><th>failing check</th><th>detail</th></tr></thead><tbody>${fails.join('')}</tbody></table>`:'<div class="chip ok" style="margin-bottom:8px">every correctness check passes on every target</div>')+
     `<div style="display:flex;gap:18px;flex-wrap:wrap"><div>${matrix}</div>`+
     (sk?`<div><table><thead><tr><th>start kind (ms to first command)</th>${tnames.map(t=>`<th>${t} p50</th><th>p90</th><th>n</th>`).join('')}</tr></thead><tbody>${sk}</tbody></table></div>`:'')+
     (pst?`<div><table><thead><tr><th>prod synthetic, last 24 h (ms to first command)</th><th>p50</th><th>p90</th><th>n</th><th>7-day median</th></tr></thead><tbody>${pst}</tbody></table></div>`:'')+`</div>`;
 } else $('giga').innerHTML='<span class=sub>no giga eval run yet (bench CP :8080/giga-summary.json)</span>';
 const wn=d.wins||{};
 if(wn.ts){const rows=wn.rows||[],age=Math.round((Date.now()/1000-wn.ts)/60),stg={};
   rows.forEach(r=>{const k=r.next.split(':')[0].split(' (')[0];stg[k]=(stg[k]||0)+1;});
   const onp=rows.filter(r=>r.on_prod).length,uh=rows.reduce((a,r)=>a+(((r.eval||{}).user_h_per_day)||0),0);
   const tick=b=>b?'<span class="chip ok">✓</span>':'<span class=sub>·</span>';
   $('wins').innerHTML=`<div class=sub style="margin-bottom:6px">${rows.length} PRs tracked · <b>${onp} on prod</b>${uh?` · ${uh.toFixed(1)} user-h/day rated (exam-v4)`:''} · prod CP <code>${wn.cp||'?'}</code> · measured ${age} min ago${age>120?' <span class=chip>STALE</span>':''}</div>`+
   `<div style="margin-bottom:6px">${Object.entries(stg).sort((a,b)=>b[1]-a[1]).map(([k,n])=>`<span class=chip>${k} ${n}</span>`).join(' ')}</div>`+
   `<table><thead><tr><th>PR</th><th>what</th><th>kind</th><th>eval</th><th>confirm</th><th>CI</th><th>main</th><th>staging</th><th>prod</th><th>live</th><th>next action</th></tr></thead><tbody>`+
   rows.map(r=>{const e=r.eval||{};const v=e.verdict?`<span class="chip ${e.verdict==='WIN'?'ok':''}">${e.verdict}</span> ${e.speedup_pct!=null?(e.speedup_pct>0?'+':'')+e.speedup_pct+'%':''} <span class=sub>${(e.exam||'').replace('exam-','')}</span>${e.user_h_per_day!=null?` · ${e.user_h_per_day} user-h/d`:''}`:'<span class=sub>—</span>';
     return `<tr><td><a href="https://github.com/kortix-ai/platinum/pull/${r.pr}" target=_blank>#${r.pr}</a></td><td>${r.title}</td><td>${r.kind}</td><td>${v}</td><td>${r.confirm||'—'}</td>`+
       `<td>${r.ci==='green'?'<span class="chip ok">green</span>':r.ci.startsWith('red')?`<span class=chip style="background:#ef444433;color:#ef4444">${r.ci}</span>`:`<span class=sub>${r.ci}</span>`}</td>`+
       `<td>${tick(r.merged)}</td><td>${tick(r.on_staging)}</td><td>${tick(r.on_prod)}</td><td class=sub>${Object.entries(r.live||{}).map(([k,x])=>`${k} ${x}`).join(' · ')||'—'}</td><td><b>${r.next}</b></td></tr>`;}).join('')+`</tbody></table>`;
 } else $('wins').innerHTML='<span class=sub>no wins table yet — run <code>pae wins</code></span>';
 const lb=d.leaderboard||{}, le=lb.entries||[], lq=lb.queue||[];
 const W=(lb.weights||{}).default||{}, G=lb.gates||{};
 const pct=v=>v==null?'—':`<span style="color:${v>0?'var(--grn)':v<0?'var(--red)':'inherit'}">${v>0?'+':''}${v.toFixed(1)}%</span>`;
 const VC={WIN:'ok',NEUTRAL:'',FAIL:'',INVALID:''};
 const scen=Object.keys(W);
 $('lb').innerHTML=`<div class=sub style="margin-bottom:6px"><b>${lb.exam||'exam'}</b> · objective = ${lb.exam>='exam-v4'?'prod user-wait seconds saved per day (OEC v4): each scenario weighted by its measured share of prod user wait':'prod-weighted time a user waits for a sandbox, creates + resumes'} (${scen.map(s=>`${s} ${Math.round(100*W[s])}%`).join(' · ')}) · speedup = ${lb.exam==='exam-v3'||(lb.exam||'')>'exam-v3'?'weighted Hodges-Lehmann shift of log latency per ABBA block pair, 95% CI pooled with the suite\'s own A/A history':'1 − weighted geometric mean of candidate/prod p50'} · `+
   `gates first: every create verified, no scenario &gt;${Math.round(100*(G.regression_tol||0.05))}% slower with its CI above 1 · WIN = ≥${Math.round(100*(1-(G.win_score||0.99)))}% faster AND the whole 95% CI faster · ABBA blocks, fresh template each · submit: <code>pae submit &lt;git-ref&gt; [FLAG=1]</code></div>`+
   ((lb.power||{}).certifies_pct_by_pairs?`<div class=sub style="margin-bottom:6px"><b>resolution:</b> this exam certifies speedups ≥${lb.power.certifies_pct_by_pairs[2]}% with 2 pairs, ≥${lb.power.certifies_pct_by_pairs[4]}% with 4 (80% power) · pair sd ${lb.power.pair_sd_pct}%${(lb.power.no_history||[]).length?` · still conservative: no A/A history yet for ${lb.power.no_history.join(', ')}`:''}</div>`:'')+
   (()=>{const nw=lb.now||{},pl=lb.plan||[],tm=x=>x?new Date(x*1000).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):'?';
     const cur=nw.state==='rating'?`<b>NOW</b> rating <code>${nw.id}</code> (${nw.producer||'?'}) · block ${nw.block}/${nw.blocks}${nw.arm?' arm '+nw.arm:''} · ${nw.scenario} · ETA ${tm(nw.eta)}`
       :`<b>NOW</b> idle${nw.last?` · last rated <code>${nw.last}</code> → ${nw.last_verdict}`:''}`;
     return `<div class=sub style="margin-bottom:6px">${cur} · next suite run ${tm(lb.next_suite)}`+
       (pl.length?` · queue: ${pl.map(p=>`<code>${p.id}</code> starts ~${tm(p.start)} (${p.minutes} min)`).join(', ')}`:' · queue empty')+`</div>`;})()+
   (le.length?`<table><thead><tr><th>#</th><th>candidate</th><th>producer</th><th>verdict</th><th>prod-weighted speedup</th><th>tail (p90)</th>${scen.map(s=>`<th>${s}</th>`).join('')}<th>gates</th><th>when</th></tr></thead><tbody>`+
   le.map((e,i)=>{const ps=e.per_scenario||{};
     return `<tr><td>${i+1}</td><td><b>${e.id}</b>${e.pr?` <a href="https://github.com/kortix-ai/platinum/pull/${e.pr}" target=_blank>#${e.pr}</a>`:''}<div class=sub>${e.ref||''} ${e.sha?('<code>'+e.sha.slice(0,9)+'</code>'):''} ${Object.entries(e.env||{}).map(([k,v])=>k+'='+v).join(' ')}</div>${e.note?`<div class=sub>${e.note}</div>`:''}</td>`+
     `<td>${e.producer||'—'}</td><td><span class="chip ${VC[e.verdict]||''}" ${e.exam!==lb.exam?'title="older exam version"':''}>${e.confirm_of?'replication ':''}${e.verdict}${e.exam!==lb.exam?' ('+e.exam+')':''}</span>${e.status?`<div class=sub><span class="chip ${e.status==='CONFIRMED'?'ok':''}">${e.status}</span>${e.combined_speedup_pct!=null?' combined '+e.combined_speedup_pct+'%':''}</div>`:''}${e.evalue!=null?`<div class=sub title="e-value against 'no faster than the WIN bar'; a replication is an FDR-controlled discovery (e-LOND, 5%) when its e-value clears the stream's current threshold">e=${e.evalue>1e6?e.evalue.toExponential(1):e.evalue.toPrecision(3)}${e.fdr?` · needs ≥${e.fdr.e_needed} · ${e.fdr.discovery?'FDR discovery':'not yet'}`:''}</div>`:''}${e.sequential&&e.sequential.stopped?`<div class=sub>stopped early after ${e.sequential.pairs_run}/${e.sequential.planned_pairs} pairs (${e.sequential.stopped.replace('STOP_','')})</div>`:''}</td>`+
     `<td style="font-size:15px"><b>${pct(e.speedup_pct)}</b>${e.wait_s_saved_per_day!=null?`<div class=sub title="prod user-wait seconds saved per day, from each scenario's twin speedup x prod volume x seconds">≈ <b>${(e.wait_s_saved_per_day/3600).toFixed(1)} user-hours/day</b> [${(e.wait_s_saved_ci[0]/3600).toFixed(1)}…${(e.wait_s_saved_ci[1]/3600).toFixed(1)}]</div>`:''}${e.ci_pct?`<div class=sub>95% CI ${e.ci_pct[0].toFixed(1)}…${e.ci_pct[1].toFixed(1)}%</div>`:''}${e.certifies_pct!=null?`<div class=sub>certifies ≥${e.certifies_pct}%</div>`:''}</td><td>${pct(e.tail_speedup_pct)}</td>`+
     scen.map(s=>{const x=ps[s];if(!x)return '<td>—</td>';const dlt=100*(1-x.ratio);
       const stat=x.ci?`CI ${(100*(1-x.ci[1])).toFixed(1)}…${(100*(1-x.ci[0])).toFixed(1)}%${x.aa?'':' (no A/A yet)'}`:(x.p!=null?`p=${x.p.toPrecision(2)}`:'');
       return `<td title="prod p50 ${Math.round(x.base_p50)} → ${Math.round(x.cand_p50)} ms · p90 ${Math.round(x.base_p90)} → ${Math.round(x.cand_p90)} · n ${x.n.join('/')}">${pct(dlt)}<div class=sub>${Math.round(x.base_p50)}→${Math.round(x.cand_p50)} ms · ${stat}</div></td>`;}).join('')+
     `<td>${(e.gates||[]).length?e.gates.map(g=>`<span class=chip title="${g.replace(/"/g,'&quot;')}">gate</span>`).join(''):(e.invalid||[]).length?`<span class=chip title="${e.invalid.join('; ').replace(/"/g,'&quot;')}">twin drift</span>`:'<span class="chip ok">all green</span>'}</td>`+
     `<td>${e.ts?new Date(e.ts*1000).toLocaleString():'—'}<div class=sub>${e.blocks||'?'} blocks · ${e.duration_min||'?'} min</div></td></tr>`;}).join('')+`</tbody></table>`
   :'<span class=sub>no candidate rated yet</span>');
 const tw=d.twin||{};
 $('twin').innerHTML=(tw.rows||[]).length?
   `<div class=sub style="margin-bottom:6px">${tw.note||''}</div><table><thead><tr><th>phase</th><th>burst k</th>${(tw.cores||[]).map(c=>`<th>c=${c}</th>`).join('')}<th>model</th><th>pred @48</th><th>95% CI</th><th>prod</th><th>verdict</th></tr></thead><tbody>`+
   tw.rows.map(r=>`<tr><td>${r.phase}</td><td>${r.k}</td>${(tw.cores||[]).map(c=>`<td>${r.by_c[c]!=null?Math.round(r.by_c[c]):'—'}</td>`).join('')}<td>${r.form}</td><td>${Math.round(r.pred)}</td><td>[${Math.round(r.ci[0])}, ${Math.round(r.ci[1])}]</td><td>${r.prod??'—'}</td>`+
   `<td>${r.fidelity==null?'<span class=sub>stress · no prod ref</span>':`<span class="chip ${r.fidelity?'ok':''}">${r.fidelity?'OK':'MISMATCH'}</span>`}</td></tr>`).join('')+`</tbody></table>`
   :'<span class=sub>twin surface not fitted yet</span>';
 const pr=d.proposals||[];
 $('props').innerHTML=pr.length?`<table><thead><tr><th>when</th><th>hypothesis</th><th>base</th><th>change</th><th>new tests</th><th>gates</th><th>verdict</th></tr></thead><tbody>`+
   pr.slice().reverse().map(p=>{const g=p.gates||{};const ok=p.verdict==='READY_FOR_BENCH';
     return `<tr><td>${p.ts?new Date(p.ts*1000).toLocaleTimeString():'—'}</td><td><b>${p.hypothesis}</b> <span class=sub>${p.title||''}</span></td><td><code>${p.base||''}</code></td>`+
     `<td>${(p.diff_stat||[]).join(' ')}</td><td>${(p.tests||[]).join(', ')||'—'}</td>`+
     `<td>${Object.entries(g).map(([k,v])=>`<span class="chip ${v==='ok'?'ok':''}" title="${String(v).replace(/"/g,'&quot;')}">${k}</span>`).join('')}</td>`+
     `<td><span class="chip ${ok?'ok':''}">${p.verdict}</span></td></tr>`;}).join('')+`</tbody></table>`
   :'<span class=sub>no proposals yet</span>';
 const ex=(d.experiments||{}).experiments||[];
 $('exps').innerHTML=ex.length?ex.map(e=>{const v=e.verdict||'';const ok=/ACCEPT/i.test(v);
   return `<div style="margin:4px 0 10px"><b>${e.id}</b> · ${e.title} <span class="chip ${ok?'ok':''}">${v}</span>`+
   `<div class=sub style="margin:2px 0 6px">${e.hypothesis||''}</div>`+
   `<table><thead><tr><th>metric</th><th>A</th><th>B</th><th>Δ median</th><th>95% CI</th><th>p</th></tr></thead><tbody>`+
   (e.rows||[]).map(r=>`<tr><td>${r.metric}</td><td>${r.a}</td><td>${r.b}</td><td style="color:${r.delta_pct<0?'var(--grn)':'var(--red)'}">${r.delta_pct==null?'—':(r.delta_pct>0?'+':'')+r.delta_pct+'%'}</td><td>${r.ci}</td><td>${r.p}</td></tr>`).join('')+
   `</tbody></table><div class=sub style="margin-top:4px">${e.conclusion||''}</div></div>`;}).join('')
   :'<span class=sub>no code experiments yet</span>';
 $('kneetxt').innerHTML=kn.rows&&kn.rows.length?` · knee <b style="width:auto;height:auto;background:none;color:#a78bfa">${kn.knee??'none held'}</b>${kn.done?'':' (ramping…)'}`:'';
 // bandit
 const b=o.bandit||{}; const names=Object.keys(b); const maxp=Math.max(1,...names.map(n=>b[n].pulls));
 $('bandit').innerHTML=names.map(n=>{const x=b[n];const col=COLORS[n]||'#4f9dff';
   return `<div class=bar><i style="width:${(100*x.pulls/maxp).toFixed(0)}%;background:${col}"></i>`+
     `<span>${n}</span><em>${x.pulls} pulls · ${x.wins} wins · credit ${x.credit}</em></div>`;}).join('')||'<span class=sub>warming up…</span>';
 // race
 const r=o.race;
 if(r){const tb=$('racetbl').querySelector('tbody');
  tb.innerHTML=Array.from({length:r.n},(_,i)=>{const cut=!r.survivors.includes(i);const win=i===r.winner_index;
   return `<tr class="${cut?'cut':''}"><td class="${win?'win':''}">#${i}${win?' ★':''}</td><td>${r.means[i]??'—'}</td>`+
    `<td>${cut?'eliminated':(win?'winner':'racing')} <span class=sub>(${r.samples[i]||0} evals)</span></td></tr>`;}).join('');
  $('racelog').innerHTML=(r.cuts||[]).map(x=>`round ${x.round}: cut #${x.candidate} (mean ${x.mean} vs leader ${x.leader_mean})`).join('<br>')||'no eliminations yet — contenders too close';
 } else {$('racetbl').querySelector('tbody').innerHTML='<tr><td class=sub colspan=3>race starts after 25 trials…</td></tr>';}
 $('conv').innerHTML=line(o.convergence,640,180,10,'#36d399')+
   (o.convergence&&o.convergence.length?`<text x=10 y=16 fill="#8b98a9" font-size=11>start ${o.convergence[0]} → best ${o.convergence[o.convergence.length-1]}</text>`:'');
 const pf=o.pareto||[];
 if(pf.length){const xs=pf.map(p=>p[0]),ys=pf.map(p=>p[1]||0);const xl=Math.min(...xs),xh=Math.max(...xs),yl=Math.min(...ys),yh=Math.max(...ys);
  const xr=(xh-xl)||1,yr=(yh-yl)||1;
  $('pareto').innerHTML=pf.map(p=>`<circle cx=${(30+(p[0]-xl)/xr*580).toFixed(1)} cy=${(160-(p[1]-yl)/yr*140).toFixed(1)} r=4 fill="#a78bfa"/>`).join('')+
    `<text x=10 y=175 fill="#8b98a9" font-size=10>cost_per_ktask →</text>`;
 } else $('pareto').innerHTML='<text x=10 y=20 fill="#8b98a9" font-size=11>no Pareto points yet</text>';
 const cur=cp[cp.length-1]||{g:{}}; const g=cur.g||{};
 $('s_status').innerHTML=`<span class=dot style="background:${cur.ok?'var(--grn)':'var(--red)'}"></span>${cur.ok?'up':'down'}`;
 $('s_hosts').textContent=g.aec_hosts_total!=null?`${g.aec_hosts_healthy.toFixed(0)} / ${g.aec_hosts_total.toFixed(0)}`:'— (no metrics token)';
 $('s_sb').textContent=g.aec_sandboxes!=null?g.aec_sandboxes.toFixed(0):'—';
 $('s_mem').textContent=g.aec_host_mem_used_pct!=null?g.aec_host_mem_used_pct.toFixed(1):'—';
 const lats=cp.map(x=>x.lat).filter(x=>x!=null).sort((a,b)=>a-b);
 $('s_lat').textContent=lats.length?lats[Math.floor(lats.length/2)].toFixed(0):'—';
 $('latchart').innerHTML=line(cp.map(x=>x.lat),640,90,6,'#4f9dff');
}
tick(); setInterval(tick,2000);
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
        if self.path.startswith("/data"):
            runs, last = _ledger_tail()
            with _lock:
                body = json.dumps({"cp": list(_samples), "opt": _read_json(STATE), "runs": runs,
                                   "last_records": last, "knee": _read_json(KNEE),
                                   "fidelity": FIDELITY, "experiments": _read_json(EXPERIMENTS),
                                   "twin": _read_json(TWIN), "proposals": _proposals(), "suite": _suite,
                                   "leaderboard": _lb, "prodwatch": _read_json(PRODWATCH), "wins": _read_json(WINS), "giga": _giga}).encode()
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
