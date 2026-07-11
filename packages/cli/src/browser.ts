// Open a URL in the user's default browser (best-effort, cross-platform). Used
// by `pt sandbox open`, `pt app open`, and `pt open`. Never throws — if we can't
// launch a browser (headless/CI), we print the URL so the user can click it.
import { spawn } from 'node:child_process';

export function openUrl(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'cmd'
    : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => process.stderr.write(url + '\n'));
    child.unref();
  } catch {
    process.stderr.write(url + '\n');
  }
}

// api.platinum.dev → https://platinum.dev/dashboard ; api.preview.… → preview.…
export function dashboardUrl(apiUrl: string): string {
  try {
    const u = new URL(apiUrl);
    u.hostname = u.hostname.replace(/^api\./, '');
    u.pathname = '/dashboard';
    return u.origin + u.pathname;
  } catch {
    return apiUrl;
  }
}
