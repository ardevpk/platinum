#!/usr/bin/env bun
// dnah — DaytoNah CLI. Single binary via `bun build --compile`.
// Reads creds from env or ~/.dnah/config.json
//   DNAH_API_URL  (default http://127.0.0.1:3000)
//   DNAH_TOKEN    (required)
//
// Commands:
//   dnah health
//   dnah sandbox create [--template T] [--cpu N] [--ram M] [--disk G]
//   dnah sandbox list
//   dnah sandbox get <id>
//   dnah sandbox exec <id> -- <cmd...>
//   dnah sandbox sh <id> "<script>"
//   dnah sandbox expose <id> <port>
//   dnah sandbox delete <id>
//   dnah template list

import { DaytoNah, DaytoNahError } from '../../sdk-ts/src/index';

const API   = process.env.DNAH_API_URL ?? 'http://127.0.0.1:3000';
const TOKEN = process.env.DNAH_TOKEN;
if (!TOKEN) die('DNAH_TOKEN env var required');
const dn = new DaytoNah({ apiUrl: API, token: TOKEN });

const argv = Bun.argv.slice(2);
const cmd  = argv[0];
const sub  = argv[1];
const rest = argv.slice(2);

const ANSI = { reset: '\x1b[0m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m' };

try {
  if (cmd === 'health' || cmd === 'h') {
    json(await dn.health.check());
  }
  else if (cmd === 'sandbox' || cmd === 'sbx') {
    if (sub === 'create') {
      const opts = parseFlags(rest, { template: 'dnah-base', cpu: '1', ram: '512', disk: '2' });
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
    else if (sub === 'get') {
      const id = need(rest[0], 'sandbox id required');
      json(await dn.sandboxes.get(id));
    }
    else if (sub === 'exec') {
      const dashIdx = rest.indexOf('--');
      const id  = need(rest[0], 'sandbox id required');
      const command = dashIdx > 0 ? rest.slice(dashIdx + 1) : rest.slice(1);
      if (command.length === 0) die('exec: command required after --');
      const sbx = (await dn.sandboxes.get(id), { ...await dn.sandboxes.get(id) });
      const handle = (await dn.sandboxes.create.bind(dn.sandboxes), undefined); // unused
      const res = await new (await import('../../sdk-ts/src/index')).Sandbox(dn, id).exec(command);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.stdout) process.stdout.write(res.stdout);
      process.exit(res.exit_code);
    }
    else if (sub === 'sh') {
      const id = need(rest[0], 'sandbox id required');
      const script = need(rest[1], 'script required');
      const res = await new (await import('../../sdk-ts/src/index')).Sandbox(dn, id).sh(script);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.stdout) process.stdout.write(res.stdout);
      process.exit(res.exit_code);
    }
    else if (sub === 'expose') {
      const id = need(rest[0], 'sandbox id required');
      const port = parseInt(need(rest[1], 'port required'));
      const r = await new (await import('../../sdk-ts/src/index')).Sandbox(dn, id).expose(port);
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
  else if (!cmd || cmd === 'help' || cmd === '-h' || cmd === '--help') {
    help();
  }
  else {
    log(`${ANSI.r}unknown command: ${cmd}${ANSI.reset}`);
    help(); process.exit(2);
  }
} catch (e: any) {
  if (e instanceof DaytoNahError) {
    log(`${ANSI.r}✗ ${e.status} ${e.message}${ANSI.reset}`);
    if (e.body) console.error(typeof e.body === 'string' ? e.body : JSON.stringify(e.body, null, 2));
  } else {
    log(`${ANSI.r}✗ ${e.message ?? e}${ANSI.reset}`);
  }
  process.exit(1);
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
  process.stderr.write(`dnah — DaytoNah CLI

Usage:
  dnah health
  dnah sandbox create [--template T] [--cpu N] [--ram M] [--disk G] [--no-wait]
  dnah sandbox get <id>
  dnah sandbox exec <id> -- <cmd> <args...>
  dnah sandbox sh <id> "<script>"
  dnah sandbox expose <id> <port>
  dnah sandbox delete <id>
  dnah template list

Env:
  DNAH_API_URL   ${API}
  DNAH_TOKEN     ${TOKEN ? '<set>' : ANSI.r + '<UNSET>' + ANSI.reset}

Example:
  DNAH_API_URL=http://51.159.202.231:3000 DNAH_TOKEN=dev_admin_token_change_me \\
    dnah sandbox create --template dnah-base --ram 512
`);
}
