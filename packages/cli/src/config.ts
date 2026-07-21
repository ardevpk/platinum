// Config + named profiles. Non-secret settings live in an XDG TOML file
// (~/.config/platinum/config.toml); the API key lives in a sibling 0600
// credentials file (see auth.ts). Resolution precedence everywhere is: explicit flag > env var >
// profile > built-in default — the universal CLI rule (AWS, clig.dev).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export const DEFAULT_API_URL = 'https://api.platinum.dev';

export function configDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? join(xdg, 'platinum') : join(homedir(), '.config', 'platinum');
}
export function configPath(): string { return join(configDir(), 'config.toml'); }
export function credentialsPath(): string { return join(configDir(), 'credentials'); }

export interface ProfileSettings { api_url?: string; web_url?: string; region?: string; output?: string }
export interface CliConfig { default_profile?: string; profile?: Record<string, ProfileSettings> }

export function loadConfig(): CliConfig {
  try { return (parseToml(readFileSync(configPath(), 'utf8')) as CliConfig) ?? {}; }
  catch { return {}; }
}
export function saveConfig(cfg: CliConfig): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configPath(), stringifyToml(cfg as Record<string, unknown>), 'utf8');
}

export interface Resolved { profile: string; apiUrl: string; webUrl: string; region?: string; output: string }

// The dashboard/web origin that pairs with an API origin. Regular deploys pair
// api.<dom> with <dom>; irregular ones (e.g. a dev api-dev.<dom> served by a
// preview.<dom> dashboard) don't follow the rule — set `web_url` explicitly with
// `pt config web …` for those.
export function defaultWebUrl(apiUrl: string): string {
  return apiUrl.replace(/^(https?:\/\/)api\./, '$1').replace(/\/+$/, '');
}

// Merge flags/env/profile/defaults into the effective settings for a run.
export function resolveSettings(opts: { profile?: string; apiUrl?: string; output?: string }): Resolved {
  const cfg = loadConfig();
  const profile = opts.profile || process.env.PLATINUM_PROFILE || cfg.default_profile || 'default';
  const p = cfg.profile?.[profile] ?? {};
  const apiUrl = opts.apiUrl || process.env.PLATINUM_API_URL || process.env.PT_API_URL || p.api_url || DEFAULT_API_URL;
  const webUrl = (process.env.PLATINUM_WEB_URL || p.web_url || defaultWebUrl(apiUrl)).replace(/\/+$/, '');
  const region = process.env.PLATINUM_REGION || p.region;
  const output = opts.output || process.env.PLATINUM_OUTPUT || p.output || 'table';
  return { profile, apiUrl, webUrl, region, output };
}

export function setProfileSettings(profile: string, patch: ProfileSettings, makeDefault = false): void {
  const cfg = loadConfig();
  cfg.profile = cfg.profile ?? {};
  // Patch semantics: undefined fields must not clobber existing values (e.g.
  // `pt configure` with no --api-url mustn't wipe a url set by `pt config url`).
  const clean: ProfileSettings = {};
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) (clean as Record<string, unknown>)[k] = v;
  cfg.profile[profile] = { ...cfg.profile[profile], ...clean };
  // First profile written becomes the default; explicit makeDefault overrides.
  if (makeDefault || !cfg.default_profile) cfg.default_profile = profile;
  saveConfig(cfg);
}
