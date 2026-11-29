// Every fact about the browser we run, in one place: the pinned browser image
// (headless Chromium for Testing on Ubuntu, Apache-2.0), what of it the guest
// starts, how it is packaged as a template, how its sandbox is sized, and how we
// tell that Chromium is up. A rig finding that changes any of these is a change
// to this file only.

import { createHash } from 'node:crypto';

/** Tags are commit SHAs and can move, so the pin is the digest (the index of tag af957dc; amd64 only). */
const BROWSER_IMAGE = 'docker.io/onkernel/chromium-headless@sha256:3d8e0ae1995b049656f62663b1517a48347781f8f1069c19aa399236faff2443';

/** The headful variant's image: the same upstream commit (af957dc) as BROWSER_IMAGE, so the same
 *  Chromium build, plus an X server (Xvfb), a window manager (openbox) and a desktop's font set
 *  (about thirty font packages against the headless image's four). amd64 only. */
const HEADFUL_IMAGE = 'docker.io/onkernel/chromium-headful@sha256:de0a4992b546f880ce13a1aa58235be11b9e1185133fde5ec790b8fad0de0559';

/** A browser is headless (the default) or headful: a real Chromium window on a virtual display. */
export type BrowserKind = 'headless' | 'headful';

/** The CDP endpoint clients reach through the edge. The only port exposed, and only privately. */
export const BROWSER_PORT = 3000;

/** Inside the default org caps. */
export const BROWSER_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;
/** The headful browser's sandbox: the same, measured to fit. The display costs about 80 MiB:
 *  Xvfb about 66 MiB PSS (its 1920x1080x24 framebuffer included) and openbox 10 MiB, with
 *  Chromium's own processes about the same as headless (Linux, 8 vCPU, same flags, same
 *  Chromium; idle 321 MiB against 235 MiB, three news pages 500 against 463, 2026-11-29). A
 *  bigger size would also put headful past the default per-sandbox RAM cap (2048 MiB,
 *  limits.org_max_ram_mb), so a free org could not create one. */
export const HEADFUL_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

/** The headful browser's screen: what screen.width/height, colorDepth and devicePixelRatio read. */
export const HEADFUL_SCREEN = { width: 1920, height: 1080, depth: 24, dpi: 96 } as const;

/** Chromium's profile, on the sandbox root disk so a pause keeps it. The in-guest profile
 *  capture reads its localStorage database (profiles.ts). */
export const PROFILE_DIR = '/var/lib/platinum-browser/profile';
/** Chromium's HOME, owned by the browser user. Not the image's /home/kernel: that home's NSS
 *  database trusts a CA whose private key ships in the image, so any holder of the image could
 *  sign a certificate Chromium accepts for any site. A fresh HOME starts with an empty one. */
const HOME_DIR = '/var/lib/platinum-browser';
/** Chromium's own DevTools port. Bound to 127.0.0.1 by Chromium; profile capture and load use it. */
const CHROMIUM_CDP_PORT = 9222;
const RUN_DIR = '/run/pt-browser';
const APP_LOG = '/var/log/pt-app.log';

/**
 * The image's headless defaults (its wrapper's flag list at the pinned commit), less nothing:
 * they carry its stealth settings (no AutomationControlled, hover and pointer types of a
 * desktop) and leave out the GPU. Ours on top: the profile, the DevTools port, a desktop
 * window, and media that may autoplay with sound (as before).
 *
 * --no-sandbox stays: the browser runs as the image's unprivileged user, and Chromium's own
 * sandbox needs unprivileged user namespaces, which this change has not proven in our guest
 * (browsers.fence records whether the guest allows them).
 */
export const CHROMIUM_FLAGS = [
  '--headless=new', `--remote-debugging-port=${CHROMIUM_CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
  '--window-size=1920,1080', '--autoplay-policy=no-user-gesture-required',
  '--disable-background-networking', '--disable-component-update',
  '--accept-lang=en-US,en', '--allow-pre-commit-input',
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  '--crash-dumps-dir=/tmp/chromium-dumps', '--disable-back-forward-cache', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-blink-features=AutomationControlled', '--disable-breakpad',
  '--disable-client-side-phishing-detection', '--disable-component-extensions-with-background-pages',
  '--disable-crash-reporter', '--disable-crashpad', '--disable-dev-shm-usage',
  '--disable-features=AcceptCHFrame,AutoExpandDetailsElement,AvoidUnnecessaryBeforeUnloadCheckSync,'
    + 'CertificateTransparencyComponentUpdater,DeferRendererTasksAfterInput,DestroyProfileOnBrowserClose,'
    + 'DialMediaRouteProvider,ExtensionManifestV2Disabled,GlobalMediaControls,HttpsUpgrades,ImprovedCookieControls,'
    + 'LazyFrameLoading,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,Translate',
  '--disable-field-trial-config', '--disable-gcm-registration', '--disable-gpu', '--disable-gpu-compositing',
  '--disable-hang-monitor', '--disable-ipc-flooding-protection', '--disable-notifications', '--disable-popup-blocking',
  '--disable-prompt-on-repost', '--disable-renderer-backgrounding', '--disable-search-engine-choice-screen',
  '--disable-software-rasterizer', '--enable-features=WebMCPTesting,DevToolsWebMCPSupport',
  '--enable-use-zoom-for-dsf=false', '--export-tagged-pdf', '--force-color-profile=srgb',
  '--hide-crash-restore-bubble', '--hide-scrollbars', '--metrics-recording-only', '--no-default-browser-check',
  '--no-first-run', '--no-sandbox', '--no-service-autorun', '--ozone-platform=headless', '--password-store=basic',
  '--silent-debugger-extension-api', '--unsafely-disable-devtools-self-xss-warnings', '--use-angle=swiftshader',
  '--use-gl=angle', '--use-mock-keychain',
];

/**
 * The headful browser's flags: the headless list without what makes it headless and what a
 * desktop Chromium never has. No --headless, an X11 window instead of the headless platform,
 * and scrollbars kept (a desktop Chromium's take 15 px of the viewport; none at all is a tell).
 * The window is maximized by the window manager, so outerWidth/outerHeight are the screen's;
 * with --window-size beside it Chromium mapped a 1919x1079 window that was never maximized
 * (rig, 2026-11-29), so it has none.
 *
 * WebGL: the headless list turns the software rasterizer off, and with no GPU that leaves a
 * page no WebGL context at all, which no desktop browser lacks. Here SwiftShader (CPU) serves
 * WebGL and WebGL2; Chromium only allows that for WebGL when told to, hence
 * --enable-unsafe-swiftshader. The GPU process runs unsandboxed like every other Chromium
 * process here (--no-sandbox); the boundary stays the VM.
 */
const HEADFUL_DROPPED = new Set([
  '--headless=new', '--ozone-platform=headless', '--hide-scrollbars', '--window-size=1920,1080', '--disable-software-rasterizer',
]);
export const HEADFUL_FLAGS = [
  ...CHROMIUM_FLAGS.filter((f) => !HEADFUL_DROPPED.has(f)),
  '--ozone-platform=x11', '--start-maximized', '--enable-unsafe-swiftshader',
];

/**
 * The CDP proxy on BROWSER_PORT, run by node from the image. Chromium's DevTools server stays
 * on 127.0.0.1 and accepts a WebSocket only at /devtools/browser/<id>, with a Host of an IP or
 * localhost; a client's URL is the edge's host with any path. Each upgrade is answered by
 * opening that path on Chromium (its id read from Chromium's own /json/version)
 * and joining the two sockets byte for byte: no frame is parsed, so a message of any size
 * passes. Only the WebSocket headers go on; Origin is dropped, so Chromium needs no
 * --remote-allow-origins and its own port refuses every page in the browser.
 *
 * An upgrade that carries an Origin from inside the guest is refused: that is a page in this
 * very browser (on 127.0.0.1 or the guest's own address) reaching for its controls. Clients
 * without a browser send none, and the edge's connection comes from the host, so the
 * dashboard's live view (which does send one) is let through. Anything that is not an
 * upgrade answers 404, and an upgrade that is not a WebSocket handshake (no `Upgrade: websocket`
 * or no Sec-WebSocket-Key) answers 400: this is the only listener reachable from outside the guest.
 */
const CDP_PROXY_JS = String.raw`
const http = require('http'), net = require('net');
const keep = new Set(['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
const local = (s) => s.remoteAddress === s.localAddress || /^(::ffff:)?127\./.test(s.remoteAddress || '') || s.remoteAddress === '::1';
// The browser target's path, as Chromium names it on /json/version; null while it does not answer.
const browserPath = () => new Promise((resolve) => {
  const g = http.get({ host: '127.0.0.1', port: ${CHROMIUM_CDP_PORT}, path: '/json/version', timeout: 5000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (d) => { b += d; });
    r.on('end', () => { try { const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(JSON.parse(b).webSocketDebuggerUrl); resolve(m ? m[1] : null); } catch { resolve(null); } });
  });
  g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
});
const refuse = (s, status) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
const srv = http.createServer((q, r) => { r.writeHead(404, { 'content-length': 0 }).end(); });
srv.on('upgrade', async (q, c, head) => {
  c.on('error', () => {});
  if (!/^websocket$/i.test(q.headers.upgrade || '') || !q.headers['sec-websocket-key']) return refuse(c, '400 Bad Request');
  if (q.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  const path = await browserPath();
  if (!path) return refuse(c, '503 Service Unavailable');
  let req = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:${CHROMIUM_CDP_PORT}\r\n';
  for (let i = 0; i < q.rawHeaders.length; i += 2) if (keep.has(q.rawHeaders[i].toLowerCase())) req += q.rawHeaders[i] + ': ' + q.rawHeaders[i + 1] + '\r\n';
  const u = net.connect(${CHROMIUM_CDP_PORT}, '127.0.0.1');
  const end = () => { u.destroy(); c.destroy(); };
  u.on('error', end); u.on('close', end); c.on('close', end);
  u.on('connect', () => {
    u.setNoDelay(true); c.setNoDelay(true);
    u.write(req + '\r\n');
    if (head && head.length) u.write(head);
    u.pipe(c); c.pipe(u);
  });
});
srv.listen(${BROWSER_PORT}, '0.0.0.0');
`;

/** How the watch asks: Browser.getVersion over a fresh WebSocket through BROWSER_PORT, what a
 *  client asks. websocat is in the image: a static binary, a few ms of CPU per ask. */
const WATCH_EVERY_S = 5;
const WATCH_ANSWER_S = 5;
const WATCH_MISSES = 6;
/** Until the first answer the watch asks every second and counts no miss, unless this long has
 *  passed since the start: as long as a create waits for Chromium (CDP_READY_TIMEOUT_MS). */
const WATCH_BOOT_S = 90;
/** Memory "full" pressure (avg10, %) at or over which the watch neither asks nor counts: a browser
 *  stalled for memory is the memory guard's (pt-guard), which takes its heaviest tab. */
const WATCH_HOLD_MEM_FULL = 10;
const LOG_CAP_BYTES = 16 * 1024 * 1024;
/** A simple command, never a shell function, so `$!` of a backgrounded Chromium is Chromium's own pid. */
const AS_BROWSER = `HOME=${HOME_DIR} setpriv --reuid=kernel --regid=kernel --init-groups --`;
/** The proxy, by its command line and the browser user only: no other process can be named. */
const KILL_PROXY = `pkill -9 -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js'`;

/**
 * The watch beside one Chromium (argv: its pid; or `logs`, the app log's cap), run as root by bash: a long-lived process the
 * memory guard never picks (it spares shells), which waits on a FIFO with `read -t` and reads the
 * pressure with builtins, so it starts no process between asks. While memory "full" pressure is at
 * WATCH_HOLD_MEM_FULL or over it starts none at all. The guard throttles the process that grew most
 * in a second; under a full stall the renderers are blocked and do not grow, while a probe just
 * started still pages itself in: the guard picked the probe ("slowed websocat"), saw it exit on its
 * timeout, and from then on wanted a pick growing 64 MiB/s, which a stalled tab never is, so no
 * tab was taken for minutes (release gate, 2026-11-23).
 */
const WATCH_SH = `exec 3<>${RUN_DIR}/tick
pressure() { p=0; local k a; while read -r k a _; do [ "$k" = full ] && { p=\${a#avg10=}; p=\${p%.*}; }; done </proc/pressure/memory; } 2>/dev/null
if [ "$1" = logs ]; then
  # The app log, copied aside and truncated past LOG_CAP_BYTES; not looked at under pressure.
  while :; do
    read -r -t 10 -u 3 _
    pressure; [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ] && continue
    [ "$(wc -c <${APP_LOG})" -gt ${LOG_CAP_BYTES} ] && cp ${APP_LOG} ${APP_LOG}.1 && : >${APP_LOG}
  done
fi
c=$1 up= n=0 soft=1 start=$SECONDS
while kill -0 "$c" 2>/dev/null; do
  t0=$SECONDS
  on=$up; [ $((SECONDS - start)) -ge ${WATCH_BOOT_S} ] && on=1
  pressure
  if [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ]; then :
  elif echo '{"id":1,"method":"Browser.getVersion"}' | timeout ${WATCH_ANSWER_S} websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/ 2>/dev/null | grep -q '"product"'; then up=1 n=0 soft=1
  elif [ -n "$on" ]; then n=$((n + 1))
  fi
  if [ "$n" -ge ${WATCH_MISSES} ]; then
    if [ -n "$soft" ] && curl -sf -m ${WATCH_ANSWER_S} http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1; then
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $n checks in a row and Chromium does; restarting the CDP proxy"
      ${KILL_PROXY}; soft= n=0
    else
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $n checks in a row; restarting the browser"
      ${KILL_PROXY}; kill -9 "$c" 2>/dev/null; exit
    fi
  fi
  if [ -n "$on" ]; then left=$((${WATCH_EVERY_S} - (SECONDS - t0))); else left=$((1 - (SECONDS - t0))); fi
  [ "$left" -gt 0 ] && read -r -t "$left" -u 3 _
done
`;

/** The image bakes a TLS proxy CA into the system trust store and both users' NSS databases
 *  (CA:TRUE, no name constraints), and ships its private key: anyone holding the image could sign
 *  a certificate for any site that the guest would accept. Removed at boot, before anything
 *  starts: the file, its links, its PEM in the bundle (the block holding the file's second line,
 *  which only it has), the key, and the NSS databases. A few ms; nothing in it runs again once
 *  the file is gone. */
const CA_FILE = '/usr/local/share/ca-certificates/kernel-envoy-proxy.crt';
const DROP_IMAGE_CA = `if [ -f ${CA_FILE} ]; then
  k=$(sed -n 2p ${CA_FILE}) b=/etc/ssl/certs/ca-certificates.crt
  [ -n "$k" ] && awk -v k="$k" '/-----BEGIN CERTIFICATE-----/{i=1;t="";x=0} i{t=t $0 ORS; if($0==k)x=1; if(/-----END CERTIFICATE-----/){i=0; if(!x)printf "%s",t}; next} {print}' $b >$b.new && mv $b.new $b
  rm -rf ${CA_FILE} /etc/ssl/certs/kernel-envoy-proxy.pem /kernel-envoy-proxy.crt /etc/envoy/certs /root/.pki/nssdb /home/kernel/.pki/nssdb
  find /etc/ssl/certs -xtype l -delete
fi`;

/** The X display the headful browser draws on, its socket directory, and what waits for it. */
const X_DISPLAY = ':1';
const X_SOCKETS = '/tmp/.X11-unix';
/** Bounded (10 s): a Chromium started without a display exits, and the loop starts it again. */
const WAIT_FOR_DISPLAY = `  n=0; until [ -S ${X_SOCKETS}/X1 ] && DISPLAY=${X_DISPLAY} xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done`;

/**
 * The headful browser's display: Xvfb (a framebuffer X server: no GPU, no input devices, no
 * listening port, only its socket in the guest) and openbox, the window manager, so Chromium's
 * window is maximized and focused as on a desktop (with none, a page reads document.hasFocus()
 * false). Both as the browser user, each restarted on its own when it exits; a lost display
 * takes Chromium with it, and Chromium's loop waits for the display before starting it again.
 * The socket directory is made afresh by root (a symlink left there is removed, not followed).
 */
const HEADFUL_DISPLAY = `X=${X_SOCKETS}
rm -rf $X /tmp/.X1-lock; mkdir -m 1777 $X || exit 1
(while :; do
  ${AS_BROWSER} Xvfb ${X_DISPLAY} -screen 0 ${HEADFUL_SCREEN.width}x${HEADFUL_SCREEN.height}x${HEADFUL_SCREEN.depth} -dpi ${HEADFUL_SCREEN.dpi} -ac -nolisten tcp
  echo "[pt-browser] the display server exited ($?); starting it again"
  rm -f $X/X1 /tmp/.X1-lock
  sleep 0.5
done) &
(while :; do
  until [ -S $X/X1 ]; do sleep 0.1; done
  DISPLAY=${X_DISPLAY} ${AS_BROWSER} openbox --sm-disable
  echo "[pt-browser] the window manager exited ($?); starting it again"
  sleep 0.5
done) &
`;

/**
 * What the template runs instead of the image's entrypoint (which starts a display server,
 * dbus, an audio server, a WebDriver server and an HTTP API that runs commands as root, none of
 * which a headless CDP browser needs). Two things run, both as the image's unprivileged user:
 *
 * - Chromium, restarted within a second of exiting. What is left of an earlier one is killed
 *   and its profile lock removed first. Open tabs are lost either way.
 * - The CDP proxy (CDP_PROXY_JS), restarted on its own: it holds no state, so its restart
 *   costs no tab.
 *
 * A Chromium or proxy that is alive but no longer answers (stopped, wedged, held by the
 * memory guard) never exits, so a watch beside each Chromium asks what a client asks every
 * WATCH_EVERY_S, and every second until it first answers, so a browser that wedges right after a
 * start is caught too. Once it has answered (or WATCH_BOOT_S after the start, for one that never
 * comes up), WATCH_MISSES misses in a row (about 30 s) act. When Chromium's own port still answers, only
 * the proxy is restarted and the tabs stay; if the misses go on after that, or Chromium does not
 * answer either, both are killed and restart as on an exit. Chromium answers Browser.getVersion
 * on its browser target while a page is busy (a 45 s full-page capture answered every probe within
 * 3.2 s), so only a browser that stopped answering is restarted. While memory "full" pressure is
 * at WATCH_HOLD_MEM_FULL or over the watch does not ask (WATCH_SH): the memory guard acts on that
 * (it kills the heaviest tab), and a restart would close every client's connection and every tab.
 * The loops are shells, which the guard never picks; nor does it pick the headful browser's
 * display server or window manager (pt-guard.sh spared), so the display outlives a tab's kill.
 *
 * Root writes only into paths the browser user cannot have redirected: the run directory is made
 * afresh and stays root's (the proxy only reads from it), a symlink put where the profile goes is
 * removed, and ownership is set with `chown -h`.
 *
 * Chromium's log goes to the app log, which is copied aside and truncated past LOG_CAP_BYTES.
 * The headful browser's adds its display (HEADFUL_DISPLAY) and starts Chromium on it.
 */
function supervisor(flags: readonly string[], display: boolean): string {
  return `exec >>${APP_LOG} 2>&1
R=${RUN_DIR}
${DROP_IMAGE_CA}
rm -rf $R; [ -L ${PROFILE_DIR} ] && rm -f ${PROFILE_DIR}
mkdir -p ${PROFILE_DIR} $R || exit 1
echo ${Buffer.from(CDP_PROXY_JS).toString('base64')} | base64 -d >$R/cdp-proxy.js
echo ${Buffer.from(WATCH_SH).toString('base64')} | base64 -d >$R/watch.sh
mkfifo $R/tick
chown -h kernel:kernel ${HOME_DIR} ${PROFILE_DIR} || exit 1
bash $R/watch.sh logs &
${display ? HEADFUL_DISPLAY : ''}(while :; do
  ${AS_BROWSER} node $R/cdp-proxy.js
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &
while :; do
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  rm -f ${PROFILE_DIR}/Singleton*
${display ? `${WAIT_FOR_DISPLAY}\n  DISPLAY=${X_DISPLAY} ` : '  '}${AS_BROWSER} /usr/bin/chromium ${flags.join(' ')} &
  c=$!
  bash $R/watch.sh $c &
  w=$!
  wait $c
  echo "[pt-browser] Chromium exited ($?); starting it again"
  kill $w 2>/dev/null
  sleep 1
done`;
}

export const BROWSER_SUPERVISOR = supervisor(CHROMIUM_FLAGS, false);
/** The headful browser's: the same, plus its display, and Chromium drawing on it. */
export const HEADFUL_SUPERVISOR = supervisor(HEADFUL_FLAGS, true);

/** The build writes an explicit entrypoint into the guest as `exec sh -c "<entrypoint>"`
 *  (infra/scripts/template-from-docker.sh), so the script goes in escaped for double quotes. */
export const forDoubleQuotes = (s: string) => s.replace(/[\\"$`]/g, '\\$&');

/** Everything that goes into the template. Any change to it is a new template (below). */
const BROWSER_RECIPE = {
  image: BROWSER_IMAGE,
  entrypoint: forDoubleQuotes(BROWSER_SUPERVISOR),
  default_cpu: BROWSER_SANDBOX.cpu,
  default_ram_mb: BROWSER_SANDBOX.ram_mb,
  default_disk_gb: BROWSER_SANDBOX.disk_gb,
  size_mb: 4096,
} as const;

/** Every browser template's name starts with one of these, whatever its recipe: the current
 *  prefix, then the one before it, whose ready template serves creates until the current one
 *  is built (service.ts readyTemplateId). */
export const BROWSER_TEMPLATE_PREFIXES = ['browser-', 'steel-browser-'] as const;

/** The per-sandbox env a create passes for a template of this name. The current image takes
 *  none: everything is in its recipe. The previous image, whose ready template serves creates
 *  while the current one builds, read its profile path, extra flags and dropped flags from env;
 *  without them its profile would live in /tmp and its session recorder would load. */
export function envFor(templateName: string): Record<string, string> | undefined {
  if (!templateName.startsWith(BROWSER_TEMPLATE_PREFIXES[1])) return undefined;
  const recorder = '/app/api/extensions/recorder';
  return {
    CHROME_USER_DATA_DIR: PROFILE_DIR,
    CHROME_ARGS: '--autoplay-policy=no-user-gesture-required',
    FILTER_CHROME_ARGS: `--load-extension=${recorder} --disable-extensions-except=${recorder}`,
  };
}

/** The global template, named from the pin and the recipe: an install already holding
 *  an older recipe's template builds this one rather than reusing the old one by name. */
export const BROWSER_TEMPLATE = `${BROWSER_TEMPLATE_PREFIXES[0]}${BROWSER_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  createHash('sha256').update(JSON.stringify(BROWSER_RECIPE)).digest('hex').slice(0, 8)}`;

/** Body for POST /v1/templates/from-image (global, admin only). */
export const BROWSER_TEMPLATE_BUILD = { global: true, name: BROWSER_TEMPLATE, ...BROWSER_RECIPE } as const;

/** The headful template: its own image and supervisor, the same sandbox shape. Bigger than the
 *  headless one by the image (2.67 GB unpacked against 2.21 GB). */
const HEADFUL_RECIPE = {
  image: HEADFUL_IMAGE,
  entrypoint: forDoubleQuotes(HEADFUL_SUPERVISOR),
  default_cpu: HEADFUL_SANDBOX.cpu,
  default_ram_mb: HEADFUL_SANDBOX.ram_mb,
  default_disk_gb: HEADFUL_SANDBOX.disk_gb,
  size_mb: 5120,
} as const;

/** Every headful template's name starts with this. It matches none of BROWSER_TEMPLATE_PREFIXES
 *  (a LIKE 'browser-%' never sees it), so a headful template never serves a headless create as
 *  its "previous" template, nor the other way round. */
export const HEADFUL_TEMPLATE_PREFIXES = ['headful-browser-'] as const;

export const HEADFUL_TEMPLATE = `${HEADFUL_TEMPLATE_PREFIXES[0]}${HEADFUL_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  createHash('sha256').update(JSON.stringify(HEADFUL_RECIPE)).digest('hex').slice(0, 8)}`;

export const HEADFUL_TEMPLATE_BUILD = { global: true, name: HEADFUL_TEMPLATE, ...HEADFUL_RECIPE } as const;

/** Everything a create of one kind needs: the template it runs on, the names an earlier recipe
 *  of that kind had, the build body, and the sandbox size. */
export const BROWSER_KINDS = {
  headless: { template: BROWSER_TEMPLATE, prefixes: BROWSER_TEMPLATE_PREFIXES, build: BROWSER_TEMPLATE_BUILD, sandbox: BROWSER_SANDBOX },
  headful: { template: HEADFUL_TEMPLATE, prefixes: HEADFUL_TEMPLATE_PREFIXES, build: HEADFUL_TEMPLATE_BUILD, sandbox: HEADFUL_SANDBOX },
} as const satisfies Record<BrowserKind, unknown>;

/** The kind a browser is, read off its sandbox's template name. */
export const kindOfTemplate = (name: string | null | undefined): BrowserKind =>
  name?.startsWith(HEADFUL_TEMPLATE_PREFIXES[0]) ? 'headful' : 'headless';

/** One look, no waiting: does a CDP client get through right now? What a read of a
 *  running browser asks the guest (browsers/service.ts checkedView). */
export function oneCdpProbe(): { cmd: string[]; timeoutMs: number } {
  return { cmd: cdpProbeCmd(1), timeoutMs: 1_000 + CDP_PROBE_EXEC_SLACK_MS };
}

/** How often the guest asks while it waits. A refused local connect costs a few
 *  milliseconds, so this is cheap even while Chromium is still starting. */
export const CDP_PROBE_POLL_MS = 50;
/** The longest one probe exec waits inside the guest before answering "not yet". */
export const CDP_PROBE_WAIT_MS = 15_000;
/** Added to a probe's wait for its exec timeout: the exec round trip itself. */
export const CDP_PROBE_EXEC_SLACK_MS = 5_000;
/** Between probe execs that failed outright (the guest agent not answering yet). */
export const CDP_PROBE_INTERVAL_MS = 250;

/** What a client does, from inside the guest: a CDP WebSocket through BROWSER_PORT that asks
 *  Browser.getVersion, so the proxy and Chromium are both proven. One node process waits in
 *  the guest, trying every CDP_PROBE_POLL_MS until a client gets through or `waitS` seconds
 *  pass, so readiness is seen within a poll rather than one exec round trip per check. Prints
 *  the version object and exits 0 once one does; exits 1 when the wait runs out. node is in
 *  this image and in the one before it, whose browsers this probe still reads. */
export function cdpProbeCmd(waitS: number): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  return ['sh', '-c',
    `exec node -e "const end=Date.now()+${s * 1000};`
    + 'const f=()=>{let done=0;'
    + `const w=new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/');`
    + 'const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}'
    + `if(t){console.log(t);process.exit(0)}Date.now()<end?setTimeout(f,${CDP_PROBE_POLL_MS}):process.exit(1)};`
    + 'const k=setTimeout(()=>fin(),2000);'
    + "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&JSON.stringify(r.result))};'
    + 'w.onerror=w.onclose=()=>fin()};f()"'];
}

/** A probe answered when it exited 0 and printed the browser's version object. */
export function cdpProbeOk(r: { exit_code?: number; stdout?: string } | null | undefined): boolean {
  return !!r && (r.exit_code ?? 1) === 0 && /"product"/.test(r.stdout ?? '');
}

/** Chromium after a cold boot or a resume. */
export const CDP_READY_TIMEOUT_MS = 90_000;
/** The sandbox reaching `running`, counted from the create/resume call (which holds up to 60 s
 *  itself). With CDP_READY_TIMEOUT_MS (plus one probe's slack) it keeps a create under Bun's
 *  255 s per-request cap. */
export const SANDBOX_RUNNING_TIMEOUT_MS = 120_000;
/** How often the sandbox row is read while a box that the create/resume hold did not see
 *  reach `running` is still on its way. One primary-key read. */
export const SANDBOX_RUNNING_POLL_MS = 200;
