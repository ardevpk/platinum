#!/usr/bin/env node
// pt — Platinum CLI.
// Credentials: PT_TOKEN / PT_API_URL env vars, falling back to ~/.pt/config.json
// ({"token": "pt_live_...", "api_url": "https://..."}). Env always wins.
//
// Commands:
//   pt health
//   pt sandbox create [--template T] [--cpu N] [--ram M] [--disk G] [--no-wait]
//   pt sandbox list [--state S] [--limit N]
//   pt sandbox get <id>
//   pt sandbox exec <id> -- <cmd...>
//   pt sandbox sh <id> "<script>"
//   pt sandbox expose <id> <port>
//   pt sandbox delete <id>
//   pt template list

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Platinum, PlatinumError, Sandbox } from '../../sdk-ts/src/index';

const ANSI = { reset: '\x1b[0m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m' };

const argv = process.argv.slice(2);
const cmd  = argv[0];
const sub  = argv[1];
const rest = argv.slice(2);

// Help must work without credentials.
if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
  help();
  process.exit(0);
}

const fileCfg = loadConfigFile();
const API   = process.env.PT_API_URL ?? fileCfg.api_url ?? 'http://127.0.0.1:3000';
const TOKEN = process.env.PT_TOKEN ?? fileCfg.token;
if (!TOKEN) die('PT_TOKEN env var (or "token" in ~/.pt/config.json) required');
const dn = new Platinum({ apiUrl: API, token: TOKEN });

try {
  if (cmd === 'health' || cmd === 'h') {
    json(await dn.health.check());
  }
  else if (cmd === 'sandbox' || cmd === 'sbx') {
    if (sub === 'create') {
      const opts = parseFlags(rest, { template: 'pt-base', cpu: '1', ram: '512', disk: '2' });
      const sbx = await dn.sandboxes.create({
        template: opts.template, cpu: +opts.cpu, ram_mb: +opts.ram, disk_gb: +opts.disk,
      });
      log(`${ANSI.g}✓${ANSI.reset} created ${sbx.id}`);
      const wait = !rest.includes('--no-wait');
      if (wait) {
        const state = await sbx.waitRunning({ timeoutMs: 30_000 });
        log(`${ANSI.g}✓${ANSI.reset} running on ${state.hostId}, ip=${state.internalIp}`);
      }
      console.log(sbx.id);
    }
    else if (sub === 'list' || sub === 'ls') {
      const opts = parseFlags(rest, { limit: '50' });
      const { rows, total } = await dn.sandboxes.list({ limit: +opts.limit, state: opts.state });
      for (const s of rows) {
        console.log(`${s.id}\t${s.state}\t${s.name ?? ANSI.d + '-' + ANSI.reset}\t${s.region ?? '-'}\t${s.cpu}c/${s.ramMb}MB\t${s.createdAt}`);
      }
      log(`${ANSI.d}${rows.length} of ${total}${ANSI.reset}`);
    }
    else if (sub === 'get') {
      const id = need(rest[0], 'sandbox id required');
      json(await dn.sandboxes.get(id));
    }
    else if (sub === 'exec') {
      const dashIdx = rest.indexOf('--');
      const id  = need(rest[0], 'sandbox id required');
      const command = dashIdx > 0 ? rest.slice(dashIdx + 1) : rest.slice(1);
      if (command.length === 0) die('exec: command required after --');
      const res = await new Sandbox(dn, id).exec(command);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.stdout) process.stdout.write(res.stdout);
      process.exit(res.exit_code);
    }
    else if (sub === 'sh') {
      const id = need(rest[0], 'sandbox id required');
      const script = need(rest[1], 'script required');
      const res = await new Sandbox(dn, id).sh(script);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.stdout) process.stdout.write(res.stdout);
      process.exit(res.exit_code);
    }
    else if (sub === 'expose') {
      const id = need(rest[0], 'sandbox id required');
      const port = parseInt(need(rest[1], 'port required'));
      const r = await new Sandbox(dn, id).expose(port);
      log(`${ANSI.g}✓${ANSI.reset} ${r.url}`);
    }
    else if (sub === 'delete' || sub === 'rm') {
      const id = need(rest[0], 'sandbox id required');
      await dn.sandboxes.delete(id);
      log(`${ANSI.g}✓${ANSI.reset} deleted ${id}`);
    }
    else {
      help(); process.exit(2);
    }
  }
  else if (cmd === 'template' || cmd === 'tpl') {
    if (sub === 'list' || !sub) {
      const tpls = await dn.templates.list();
      for (const t of tpls) console.log(`${t.id}\t${t.name}@${t.version}\t${t.state}`);
    }
  }
  else {
    log(`${ANSI.r}unknown command: ${cmd}${ANSI.reset}`);
    help(); process.exit(2);
  }
} catch (e: any) {
  if (e instanceof PlatinumError) {
    log(`${ANSI.r}✗ ${e.status} ${e.message}${ANSI.reset}`);
    if (e.body) console.error(typeof e.body === 'string' ? e.body : JSON.stringify(e.body, null, 2));
  } else {
    log(`${ANSI.r}✗ ${e.message ?? e}${ANSI.reset}`);
  }
  process.exit(1);
}

function loadConfigFile(): { token?: string; api_url?: string } {
  try {
    const raw = readFileSync(join(homedir(), '.pt', 'config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    return { token: typeof cfg.token === 'string' ? cfg.token : undefined,
             api_url: typeof cfg.api_url === 'string' ? cfg.api_url : undefined };
  } catch {
    return {};
  }
}
function log(s: string)  { process.stderr.write(s + '\n'); }
function json(o: unknown) { console.log(JSON.stringify(o, null, 2)); }
function need<T>(v: T | undefined, msg: string): T { if (v === undefined || v === null) die(msg); return v as T; }
function die(msg: string): never { log(`${ANSI.r}✗ ${msg}${ANSI.reset}`); process.exit(2); }
function parseFlags(args: string[], defaults: Record<string,string>) {
  const out = { ...defaults } as Record<string,string>;
  for (let i=0; i<args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = args[i+1];
    if (v && !v.startsWith('--')) { out[k] = v; i++; }
    else { out[k] = 'true'; }
  }
  return out;
}

function help() {
  process.stderr.write(`pt — Platinum CLI

Usage:
  pt health
  pt sandbox create [--template T] [--cpu N] [--ram M] [--disk G] [--no-wait]
  pt sandbox list [--state S] [--limit N]
  pt sandbox get <id>
  pt sandbox exec <id> -- <cmd> <args...>
  pt sandbox sh <id> "<script>"
  pt sandbox expose <id> <port>
  pt sandbox delete <id>
  pt template list

Credentials (env wins over ~/.pt/config.json):
  PT_API_URL   control-plane URL, e.g. https://api.platinum.dev
  PT_TOKEN     API key (pt_live_...) — mint one in the dashboard

Example:
  PT_API_URL=https://api.platinum.dev PT_TOKEN=pt_live_... \\
    pt sandbox create --template pt-base --ram 512
`);
}
