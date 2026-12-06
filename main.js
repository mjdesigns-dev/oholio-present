'use strict';
/* Oholio Present desktop app.
   Loads the app from inside the program (app://oholio), opens output screens full screen on their
   displays, lets you share a window (for Zoom), saves downloads to the Downloads folder, and keeps
   itself up to date from the GitHub releases page. */
const { app, BrowserWindow, protocol, net, session, shell, screen, Menu, dialog, ipcMain, desktopCapturer, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const OWNER = 'mjdesigns-dev';
const REPO = 'oholio-present';
const DOWNLOAD_PAGE = `https://${OWNER}.github.io/${REPO}/`;
const isMac = process.platform === 'darwin';
const APP_DIR = path.join(__dirname, 'app');
const ICON = path.join(__dirname, 'build', 'icon.png');
const OUTPUT_PREFIX = 'lampstand_';

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, codeCache: true } }]);
app.setAppUserModelId('com.mjdesigns.oholiopresent');

let mainWin = null;
const outputs = new Map();           // output window name -> BrowserWindow
let awake = null;                    // keeps the projector from sleeping while outputs are open

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWin) { if (mainWin.isMinimized()) mainWin.restore(); mainWin.focus(); } });
  app.whenReady().then(start);
}

function start() {
  protocol.handle('app', req => {
    let p = decodeURIComponent(new URL(req.url).pathname);
    if (!p || p === '/') p = '/index.html';
    const file = path.normalize(path.join(APP_DIR, p));
    if (!file.startsWith(APP_DIR + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  setupSession(session.defaultSession);
  buildMenu();
  createMainWindow();
  app.on('activate', () => { if (!mainWin) createMainWindow(); });
}

/* ---------- permissions, screen sharing, downloads ---------- */
const ALLOWED = new Set(['media', 'display-capture', 'window-management', 'window-placement', 'local-fonts', 'fullscreen', 'clipboard-read', 'clipboard-sanitized-write', 'speaker-selection', 'pointerLock', 'keyboardLock', 'notifications']);
function setupSession(ses) {
  ses.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOWED.has(perm)));
  ses.setPermissionCheckHandler((wc, perm) => ALLOWED.has(perm));

  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    let answered = false;
    const reply = r => { if (answered) return; answered = true; try { callback(r); } catch (e) { /* a cancelled request can throw here; nothing to do */ } };
    try {
      const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 400, height: 225 } });
      const list = sources.map(s => ({ id: s.id, name: s.name || (s.id.startsWith('screen') ? 'Entire screen' : 'Window'), thumb: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : '' }));
      const id = await askPick(list);
      const src = sources.find(s => s.id === id);
      if (!src) return reply({});
      const res = { video: src };
      if (request.audioRequested && process.platform === 'win32') res.audio = 'loopback';
      reply(res);
    } catch (e) { reply({}); }
  }, { useSystemPicker: true });

  ses.on('will-download', (e, item) => {
    let dir = app.getPath('downloads');
    if (dir === app.getPath('home') && fs.existsSync(path.join(dir, 'Downloads'))) dir = path.join(dir, 'Downloads');
    const name = item.getFilename() || 'download';
    const ext = path.extname(name), base = path.basename(name, ext);
    let p = path.join(dir, name), i = 1;
    while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++})${ext}`);
    item.setSavePath(p);
    // Show a finished backup file in Explorer or Finder, so it's easy to copy to a USB stick.
    item.once('done', (ev, state) => { if (state === 'completed' && process.platform !== 'linux' && /\.(oholio|json)$/i.test(p)) shell.showItemInFolder(p); });
  });
}
let pickSeq = 0;
const pickWait = new Map();
function askPick(list) {
  return new Promise(res => {
    if (!mainWin || mainWin.isDestroyed()) return res(null);
    const reqId = ++pickSeq;
    pickWait.set(reqId, res);
    mainWin.webContents.send('pick-source', { reqId, list });
  });
}
ipcMain.on('source-picked', (e, reqId, id) => { const r = pickWait.get(reqId); if (r) { pickWait.delete(reqId); r(id || null); } });

/* ---------- windows ---------- */
function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640, show: false,
    backgroundColor: '#F0F0F0', title: 'Oholio Present', icon: ICON, autoHideMenuBar: !isMac,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: true }
  });
  mainWin.once('ready-to-show', () => { mainWin.maximize(); mainWin.show(); });
  mainWin.loadURL('app://oholio/index.html');

  const wc = mainWin.webContents;
  wc.setWindowOpenHandler(({ url, frameName }) => {
    if (frameName && frameName.startsWith(OUTPUT_PREFIX)) {
      return { action: 'allow', overrideBrowserWindowOptions: { backgroundColor: '#000000', autoHideMenuBar: true, icon: ICON, minWidth: 320, minHeight: 180 } };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (win, { frameName }) => {
    if (!frameName || !frameName.startsWith(OUTPUT_PREFIX)) return;
    outputs.set(frameName, win);
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' }; });
    win.webContents.on('will-navigate', e => e.preventDefault());
    win.on('closed', () => { if (outputs.get(frameName) === win) outputs.delete(frameName); keepAwake(); });
    keepAwake();
  });
  // Never navigate away from the app (for example when a file is dropped outside a drop zone).
  wc.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); openExternal(url); } });
  wc.on('will-prevent-unload', e => {
    if (quittingForUpdate) { e.preventDefault(); return; }
    const choice = dialog.showMessageBoxSync(mainWin, { type: 'question', buttons: ['Close Oholio Present', 'Cancel'], defaultId: 1, cancelId: 1, title: 'Close Oholio Present?', message: 'Your output screens are open.', detail: 'Closing Oholio Present closes them too.' });
    if (choice === 0) e.preventDefault();
  });
  mainWin.on('closed', () => {
    mainWin = null;
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
    app.quit();
  });
  wc.once('did-finish-load', () => { setTimeout(() => checkForUpdates(false), 8000); setInterval(() => checkForUpdates(false), 60 * 60 * 1000); });
}
function keepAwake() {
  const any = [...outputs.values()].some(w => !w.isDestroyed());
  if (any && awake === null) awake = powerSaveBlocker.start('prevent-display-sleep');
  if (!any && awake !== null) { powerSaveBlocker.stop(awake); awake = null; }
}
function openExternal(url) { if (/^(https?|mailto):/i.test(String(url || ''))) shell.openExternal(url).catch(() => {}); }

// Fill a display edge to edge with an output window, unless it sits on the operator's own screen.
ipcMain.handle('fill-output', (e, name) => {
  const w = outputs.get(name);
  if (!w || w.isDestroyed() || !mainWin) return false;
  const b = w.getBounds();
  const d = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) });
  if (d.id === screen.getDisplayMatching(mainWin.getBounds()).id) return false;
  w.setBounds(d.bounds);
  if (isMac) w.setSimpleFullScreen(true); else w.setFullScreen(true);
  return true;
});
ipcMain.on('desk-info', e => { e.returnValue = { version: app.getVersion(), platform: process.platform, downloadPage: DOWNLOAD_PAGE }; });
ipcMain.on('open-external', (e, url) => openExternal(url));

/* ---------- updates ----------
   New versions are published on GitHub (mjdesigns-dev/oholio-present › Releases). The app asks GitHub for the
   newest release when it opens and every hour. Clicking Update downloads it with a progress bar and installs it
   in place, then Oholio Present reopens on the new version. Nothing has to be reinstalled by hand.
   Mac: the app isn't signed by Apple, so it can't use the usual macOS updater. It downloads the Mac zip, checks
   it byte for byte against the release's checksum, unpacks it, and swaps it in for this copy once the app has
   quit. A copy downloaded by the app itself isn't quarantined, so macOS opens it without asking again.
   Windows: electron-updater downloads the new installer (checked against latest.yml) and runs it quietly.
   (Same approach as Oholio Design.) */
const { spawn } = require('child_process');
const fsp = fs.promises;
const UPDATE_API = process.env.OHOLIO_PRESENT_UPDATE_API || `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
const UA = { 'User-Agent': 'Oholio-Present' };
let updateFound = null, updateBusy = false, quittingForUpdate = false, lastErr = 0;
function sendUpdate(u) { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update', u); }
function newer(a, b) {
  const x = String(a).split(/[.-]/).map(n => parseInt(n, 10) || 0), y = String(b).split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
const appVersion = () => process.env.OHOLIO_PRESENT_TEST_VERSION || app.getVersion();
function bundlePath() {
  if (process.env.OHOLIO_PRESENT_TEST_BUNDLE) return process.env.OHOLIO_PRESENT_TEST_BUNDLE;
  const m = app.getPath('exe').match(/^(.*?\.app)\/Contents\/MacOS\//);
  return m ? m[1] : null;
}
function selfUpdate() {
  if (process.platform === 'win32') return app.isPackaged ? { ok: true, win: true } : { ok: false, why: 'dev' };
  if (!process.env.OHOLIO_PRESENT_TEST_BUNDLE && (!isMac || !app.isPackaged)) return { ok: false, why: 'dev' };
  const b = bundlePath();
  if (!b) return { ok: false, why: 'dev' };
  if (/\/AppTranslocation\//.test(b) || b.startsWith('/Volumes/')) return { ok: false, why: 'not-installed' };
  try { fs.accessSync(path.dirname(b), fs.constants.W_OK); fs.accessSync(b, fs.constants.W_OK); } catch (e) { return { ok: false, why: 'permission' }; }
  return { ok: true, bundle: b };
}
const runTool = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, { timeout: 300000, maxBuffer: 1 << 20 }, (err, out) => (err ? rej(err) : res(String(out)))));
const CONN_ERR = /ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|fetch failed|network/i;
async function checkForUpdates(manual) {
  manual = !!manual;
  if (updateBusy) return;
  if (!app.isPackaged && !process.env.OHOLIO_PRESENT_UPDATE_API) { if (manual) sendUpdate({ state: 'none', manual }); return; }
  try {
    const r = await net.fetch(UPDATE_API, { headers: { ...UA, Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20000) });
    if (r.status === 404) return sendUpdate({ state: 'none', manual });
    if (!r.ok) throw new Error('GitHub answered ' + r.status);
    const j = await r.json();
    const v = String(j.tag_name || '').replace(/^v/i, '');
    if (!v || !newer(v, appVersion())) return sendUpdate({ state: 'none', manual });
    const assets = Array.isArray(j.assets) ? j.assets : [];
    const win = process.platform === 'win32';
    const pkg = win ? assets.find(a => /\.exe$/i.test(a.name)) : assets.find(a => /\.zip$/i.test(a.name) && /mac/i.test(a.name)) || assets.find(a => /\.zip$/i.test(a.name));
    const yml = assets.find(a => (win ? /^latest\.yml$/i : /^latest-mac\.yml$/i).test(a.name));
    updateFound = { version: v, pkg: pkg ? pkg.browser_download_url : null, size: pkg ? pkg.size : 0, pkgName: pkg ? pkg.name : '', yml: yml ? yml.browser_download_url : null };
    const can = selfUpdate(), has = !!updateFound.pkg && !!updateFound.yml;
    sendUpdate({ state: 'available', version: v, size: updateFound.size, canInstall: can.ok && has, why: can.ok ? (has ? null : 'no-package') : can.why, url: DOWNLOAD_PAGE, manual });
  } catch (e) {
    if (!manual && Date.now() - lastErr < 3000) return;
    lastErr = Date.now();
    const m = String(e && e.message || e);
    sendUpdate({ state: 'error', manual, error: CONN_ERR.test(m) || /Timeout|abort/i.test(m) ? 'Couldn’t reach GitHub to check for updates. Check that this computer is online.' : 'Couldn’t check for updates: ' + m });
  }
}
// The release's own checksum for the download (electron-builder writes it into latest-mac.yml).
async function expectedSha512(name) {
  const r = await net.fetch(updateFound.yml, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('The update’s checksum didn’t download (GitHub answered ' + r.status + ').');
  const text = await r.text(), lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*-?\s*url:\s*(.+?)\s*$/);
    if (m && m[1].replace(/^['"]|['"]$/g, '') === name) {
      for (let k = i + 1; k < Math.min(lines.length, i + 4); k++) { const sm = lines[k].match(/^\s*sha512:\s*(\S+)/); if (sm) return sm[1]; }
    }
  }
  const top = text.match(/^path:\s*(.+)$/m), sum = text.match(/^sha512:\s*(\S+)/m);
  if (top && sum && top[1].trim() === name) return sum[1];
  throw new Error('The update’s checksum is missing, so it wasn’t installed.');
}
const SWAP_SCRIPT = `#!/bin/bash
# Oholio Present update: waits for the app to quit, swaps in the new version, opens it.
PID="$1"; OLD="$2"; NEW="$3"; TMP="$4"
for i in $(seq 1 300); do kill -0 "$PID" 2>/dev/null || break; sleep 0.2; done
kill -0 "$PID" 2>/dev/null && kill "$PID" 2>/dev/null && sleep 1
BAK="$OLD.previous-version"
rm -rf "$BAK"
if mv "$OLD" "$BAK"; then
  if mv "$NEW" "$OLD" 2>/dev/null || ditto "$NEW" "$OLD"; then
    rm -rf "$BAK"
  else
    rm -rf "$OLD"; mv "$BAK" "$OLD"
  fi
fi
xattr -dr com.apple.quarantine "$OLD" 2>/dev/null
[ -n "$OHOLIO_PRESENT_UPDATE_NO_OPEN" ] || open "$OLD"
rm -rf "$TMP"
`;
function progress(m) { sendUpdate({ state: 'progress', version: updateFound && updateFound.version, ...m }); }
function quitForUpdate(fn) {
  quittingForUpdate = true;
  setTimeout(() => {
    for (const w of BrowserWindow.getAllWindows()) if (w !== mainWin && !w.isDestroyed()) w.destroy();
    fn();
  }, 600);
}
async function installUpdate() {
  if (updateBusy) return;
  if (!updateFound || !updateFound.pkg) { sendUpdate({ state: 'error', manual: true, error: 'There’s no update to install. Check for updates first.' }); return; }
  const can = selfUpdate();
  if (!can.ok) { sendUpdate({ state: 'available', version: updateFound.version, canInstall: false, why: can.why, url: DOWNLOAD_PAGE, manual: true }); return; }
  updateBusy = true;
  if (can.win) return installUpdateWindows();
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'oholio-present-update-'));
  try {
    const want = await expectedSha512(updateFound.pkgName);
    const r = await net.fetch(updateFound.pkg, { headers: { ...UA, Accept: 'application/octet-stream' } });
    if (!r.ok || !r.body) throw new Error('The download didn’t start (GitHub answered ' + r.status + ').');
    const total = +r.headers.get('content-length') || updateFound.size || 0;
    const zipPath = path.join(tmp, 'update.zip');
    const fh = await fsp.open(zipPath, 'w');
    const hash = crypto.createHash('sha512');
    let got = 0, last = 0;
    progress({ phase: 'download', got, total });
    try {
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hash.update(value); await fh.write(value); got += value.length;
        if (Date.now() - last > 150) { last = Date.now(); progress({ phase: 'download', got, total }); }
      }
    } finally { await fh.close(); }
    progress({ phase: 'download', got, total: total || got });
    if (hash.digest('base64') !== want) throw new Error('The download didn’t match the release exactly, so it wasn’t installed. Try again.');
    progress({ phase: 'install' });
    const out = path.join(tmp, 'unpacked');
    await fsp.mkdir(out);
    if (process.env.OHOLIO_PRESENT_UPDATE_UNZIP) await runTool(process.env.OHOLIO_PRESENT_UPDATE_UNZIP, ['-q', zipPath, '-d', out]);
    else await runTool('/usr/bin/ditto', ['-x', '-k', zipPath, out]);
    const name = (await fsp.readdir(out)).find(n => n.endsWith('.app'));
    if (!name) throw new Error('The download didn’t contain the app.');
    const fresh = path.join(out, name);
    if (isMac) {
      const v = (await runTool('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', path.join(fresh, 'Contents', 'Info.plist')])).trim();
      if (v !== updateFound.version) throw new Error(`The download is version ${v}, not ${updateFound.version}.`);
      await runTool('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', fresh]).catch(() => {});
    }
    const script = path.join(tmp, 'swap.sh');
    await fsp.writeFile(script, SWAP_SCRIPT, { mode: 0o755 });
    spawn('/bin/bash', [script, String(process.pid), can.bundle, fresh, tmp], { detached: true, stdio: 'ignore' }).unref();
    progress({ phase: 'restart' });
    quitForUpdate(() => app.quit());
  } catch (err) {
    updateBusy = false;
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    const m = String(err && err.message || err);
    sendUpdate({ state: 'error', manual: true, failed: true, version: updateFound.version, error: CONN_ERR.test(m) ? 'Couldn’t reach GitHub to download the update. Check that this computer is online.' : m });
  }
}
async function installUpdateWindows() {
  try {
    const { autoUpdater } = require('electron-updater');
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.removeAllListeners('download-progress');
    autoUpdater.on('download-progress', p => progress({ phase: 'download', got: p.transferred || 0, total: p.total || 0 }));
    const r = await autoUpdater.checkForUpdates();
    if (!r || !r.updateInfo || !newer(r.updateInfo.version, appVersion())) throw new Error('There’s no newer version to install.');
    progress({ phase: 'download', got: 0, total: updateFound.size || 0 });
    await autoUpdater.downloadUpdate();
    progress({ phase: 'restart' });
    quitForUpdate(() => autoUpdater.quitAndInstall(true, true));
  } catch (err) {
    updateBusy = false;
    const m = String(err && err.message || err);
    sendUpdate({ state: 'error', manual: true, failed: true, version: updateFound && updateFound.version, error: CONN_ERR.test(m) ? 'Couldn’t reach GitHub to download the update. Check that this computer is online.' : m });
  }
}
ipcMain.on('check-updates', (e, manual) => checkForUpdates(manual));
ipcMain.on('install-update', () => installUpdate());

/* ---------- phone remote ----------
   A small web server on the church network. A phone on the same Wi-Fi opens it (usually by scanning
   the QR code in Settings) and gets the remote page. The page receives the live state as a stream
   (server-sent events) and sends button presses back as small POST requests. Every request needs the
   4-digit code shown in Settings. It is off until it is switched on in Settings. */
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const REMOTE_PORT = 4280;
const remote = { server: null, port: 0, pin: '', state: '{}', clients: new Set(), fails: new Map(), error: '' };

const dgram = require('dgram');
const { execFile } = require('child_process');
// Adapters that phones can't reach: virtual machines, VPNs, Bluetooth and the like.
const VIRTUAL = /(vEthernet|Hyper-V|VirtualBox|VMware|VMnet|vboxnet|Docker|WSL|Loopback|Bluetooth|Tailscale|ZeroTier|Npcap|TAP-|OpenVPN|WireGuard|utun|awdl|llw|bridge|anpi|gif|stf)/i;
// Ask the system which address it would use to reach the internet. No traffic is sent.
function primaryIPv4() {
  return new Promise(resolve => {
    let done = false;
    const s = dgram.createSocket('udp4');
    const fin = ip => { if (done) return; done = true; try { s.close(); } catch (e) { /* closed */ } resolve(ip || ''); };
    s.on('error', () => fin(''));
    try { s.connect(53, '8.8.8.8', () => { try { fin(s.address().address); } catch (e) { fin(''); } }); } catch (e) { fin(''); }
    setTimeout(() => fin(''), 1000);
  });
}
let portNames = null;
function macPortNames() {
  if (portNames || process.platform !== 'darwin') return Promise.resolve(portNames || {});
  return new Promise(resolve => execFile('/usr/sbin/networksetup', ['-listallhardwareports'], { timeout: 3000 }, (err, out) => {
    portNames = {};
    if (!err) String(out).split(/\n\s*\n/).forEach(b => { const n = /Hardware Port: (.+)/.exec(b), d = /Device: (\S+)/.exec(b); if (n && d) portNames[d[1]] = n[1].trim(); });
    resolve(portNames);
  }));
}
async function lanAddresses() {
  const [primary, names] = await Promise.all([primaryIPv4(), macPortNames()]);
  const out = [], seen = new Set();
  for (const [dev, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.') || seen.has(a.address)) continue;
      seen.add(a.address);
      const name = names[dev] || dev;
      out.push({ ip: a.address, name, virt: VIRTUAL.test(dev) || VIRTUAL.test(name), primary: a.address === primary });
    }
  }
  const rank = a => (a.primary ? -10 : 0) + (a.virt ? 6 : 0) + (/^192\.168\./.test(a.ip) ? 0 : /^10\./.test(a.ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a.ip) ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}
// What the firewall is doing, so Settings can say what to change.
let fwCache = { t: 0, v: null };
function firewallStatus() {
  if (Date.now() - fwCache.t < 20000 && fwCache.v) return Promise.resolve(fwCache.v);
  const done = v => { fwCache = { t: Date.now(), v }; return v; };
  if (process.platform === 'win32') {
    return new Promise(resolve => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-NetConnectionProfile | ForEach-Object { $_.InterfaceAlias + '=' + $_.NetworkCategory }"], { windowsHide: true, timeout: 6000 }, (err, out) => {
      const nets = err ? [] : String(out).split(/\r?\n/).map(x => x.trim()).filter(Boolean).map(x => { const i = x.lastIndexOf('='); return { name: x.slice(0, i), kind: x.slice(i + 1) }; });
      resolve(done({ os: 'win', nets, publicNet: nets.some(n => /public/i.test(n.kind)) }));
    }));
  }
  if (process.platform === 'darwin') {
    const fw = '/usr/libexec/ApplicationFirewall/socketfilterfw';
    return new Promise(resolve => execFile(fw, ['--getglobalstate'], { timeout: 3000 }, (e1, o1) => execFile(fw, ['--getblockall'], { timeout: 3000 }, (e2, o2) => {
      resolve(done({ os: 'mac', on: !e1 && /enabled|State = [12]/i.test(String(o1)), blockAll: !e2 && /enabled/i.test(String(o2)) && !/disabled/i.test(String(o2)) }));
    })));
  }
  return Promise.resolve(done({ os: process.platform }));
}
// Windows: let phones reach Oholio Present on every network type. Asks for permission (UAC) once.
// It first removes any rule Windows made for this app (including "block" rules made when someone
// clicked Cancel or left "Public networks" unticked), then adds allow rules for the app and its port.
function windowsFirewallFix() {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'Only needed on Windows.' });
  return new Promise(resolve => {
    const exe = process.execPath;
    const script = path.join(os.tmpdir(), `oholio-present-firewall-${process.pid}.cmd`);
    const lines = ['@echo off', 'chcp 65001 >nul',
      `netsh advfirewall firewall delete rule name=all program="${exe}" >nul 2>&1`,
      'netsh advfirewall firewall delete rule name="Oholio Present phone remote" >nul 2>&1',
      `netsh advfirewall firewall add rule name="Oholio Present phone remote" dir=in action=allow program="${exe}" enable=yes profile=any`,
      `netsh advfirewall firewall add rule name="Oholio Present phone remote" dir=in action=allow protocol=TCP localport=${REMOTE_PORT}-${REMOTE_PORT + 9} enable=yes profile=any`,
      'exit /b %errorlevel%'];
    try { fs.writeFileSync(script, lines.join('\r\n') + '\r\n', 'utf8'); } catch (e) { return resolve({ ok: false, error: e.message }); }
    const ps = `$p = Start-Process -FilePath '${script.replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { windowsHide: true, timeout: 180000 }, (err, out, errOut) => {
      try { fs.unlinkSync(script); } catch (e) { /* gone */ }
      fwCache.t = 0;
      if (!err) return resolve({ ok: true });
      const msg = String(errOut || err.message || '');
      resolve({ ok: false, cancelled: /cancel/i.test(msg), error: msg.split(/\r?\n/).find(x => x.trim()) || 'Unknown error' });
    });
  });
}
function pinOk(given) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(remote.pin);
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}
function tooManyFails(ip) {
  const f = remote.fails.get(ip);
  if (!f) return false;
  if (Date.now() - f.t > 60000) { remote.fails.delete(ip); return false; }
  return f.n >= 10;
}
function noteFail(ip) {
  const f = remote.fails.get(ip);
  if (!f || Date.now() - f.t > 60000) remote.fails.set(ip, { n: 1, t: Date.now() }); else f.n++;
}
function sendClientCount() { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('remote-clients', remote.clients.size); }
function remoteHandler(req, res) {
  const url = new URL(req.url, 'http://x');
  const ip = req.socket.remoteAddress || '';
  const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body); };
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return fs.readFile(path.join(APP_DIR, 'remote.html'), (err, buf) => err ? send(500, 'Missing remote page') : send(200, buf, 'text/html; charset=utf-8'));
  }
  if (req.method === 'GET' && (url.pathname === '/icon.png' || url.pathname === '/touch-icon.png')) {
    const file = url.pathname === '/touch-icon.png' ? 'remote-touch.png' : 'remote-icon.png';
    return fs.readFile(path.join(APP_DIR, file), (err, buf) => err ? send(404, '') : send(200, buf, 'image/png'));
  }
  // everything below needs the code
  if (tooManyFails(ip)) return send(429, 'Too many wrong codes. Wait a minute and try again.');
  const given = req.headers['x-oholio-pin'] || url.searchParams.get('pin');
  if (!pinOk(given)) { noteFail(ip); return send(401, 'Wrong code'); }
  remote.fails.delete(ip);
  if (req.method === 'GET' && url.pathname === '/ping') return send(200, 'ok');
  if (req.method === 'GET' && url.pathname === '/api/q') {
    const args = Object.fromEntries(url.searchParams.entries()); delete args.pin;
    const t = String(args.t || ''); delete args.t;
    return askRenderer(t, args).then(data => send(data == null ? 404 : 200, JSON.stringify(data == null ? { error: 'Not found' } : data), 'application/json; charset=utf-8'));
  }
  if (req.method === 'GET' && url.pathname === '/thumb') {
    return slideThumb(url.searchParams.get('pid'), +url.searchParams.get('k') || 0).then(buf => {
      if (!buf) return send(404, '');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'Content-Length': buf.length }); res.end(buf);
    }).catch(() => send(500, ''));
  }
  if (req.method === 'GET' && url.pathname === '/mthumb') {
    return askRenderer('mthumb', { id: url.searchParams.get('id') }).then(d => {
      const m = /^data:(image\/[a-z+]+);base64,(.+)$/.exec(String(d || ''));
      if (!m) return send(404, '');
      const buf = Buffer.from(m[2], 'base64');
      res.writeHead(200, { 'Content-Type': m[1], 'Cache-Control': 'private, max-age=86400', 'Content-Length': buf.length }); res.end(buf);
    });
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    res.write(`data: ${remote.state}\n\n`);
    const client = { res, ping: setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* closed */ } }, 15000) };
    remote.clients.add(client);
    sendClientCount();
    req.on('close', () => { clearInterval(client.ping); remote.clients.delete(client); sendClientCount(); });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/cmd') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let cmd = null;
      try { cmd = JSON.parse(body); } catch (e) { return send(400, 'Bad request'); }
      if (!cmd || typeof cmd.a !== 'string') return send(400, 'Bad request');
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('remote-cmd', cmd);
      send(204, '');
    });
    return;
  }
  send(404, 'Not found');
}
function remoteBroadcast(json) {
  remote.state = json;
  for (const c of remote.clients) { try { c.res.write(`data: ${json}\n\n`); } catch (e) { /* closed */ } }
}
async function remoteInfo(pref) {
  if (pref !== undefined) remote.pref = pref || '';
  const addrs = remote.server ? (await lanAddresses()).map(a => ({ ...a, url: `http://${a.ip}:${remote.port}` })) : [];
  const sel = addrs.find(a => a.ip === remote.pref) || addrs[0];
  if (sel) { addrs.splice(addrs.indexOf(sel), 1); addrs.unshift(sel); }
  let qr = '';
  if (sel) {
    try { qr = await require('qrcode').toDataURL(`${sel.url}/#k=${remote.pin}`, { margin: 1, width: 360, color: { dark: '#111111', light: '#FFFFFF' } }); } catch (e) { qr = ''; }
  }
  const fw = remote.server ? await firewallStatus() : null;
  return { on: !!remote.server, port: remote.port, url: sel ? sel.url : '', urls: addrs.map(a => a.url), addrs, qr, clients: remote.clients.size, error: remote.error, fw };
}
function remoteListen(port) {
  return new Promise(resolve => {
    const srv = http.createServer(remoteHandler);
    srv.once('error', err => resolve({ err }));
    srv.listen(port, '0.0.0.0', () => resolve({ srv }));
  });
}
async function remoteStart(pin, pref) {
  if (pref !== undefined) remote.pref = pref || '';
  remote.pin = String(pin || '').replace(/\D/g, '').slice(0, 8);
  if (remote.server) return remoteInfo();
  remote.error = '';
  for (let port = REMOTE_PORT; port < REMOTE_PORT + 10; port++) {
    const r = await remoteListen(port);
    if (r.srv) { remote.server = r.srv; remote.port = port; return remoteInfo(); }
    if (r.err && r.err.code !== 'EADDRINUSE') { remote.error = r.err.message; break; }
  }
  if (!remote.error) remote.error = 'No free network port was found.';
  return remoteInfo();
}
/* Questions from the phone go to the app window, which owns the songs and services. */
let askSeq = 0;
const askWait = new Map();
function askRenderer(type, args) {
  return new Promise(resolve => {
    if (!mainWin || mainWin.isDestroyed()) return resolve(null);
    const id = ++askSeq;
    const t = setTimeout(() => { if (askWait.delete(id)) resolve(null); }, 15000);
    askWait.set(id, d => { clearTimeout(t); resolve(d); });
    mainWin.webContents.send('remote-query', { id, type, args: args || {} });
  });
}
ipcMain.on('remote-reply', (e, id, data) => { const r = askWait.get(id); if (r) { askWait.delete(id); r(data); } });

/* Slide pictures for the phone. A hidden window draws a slide exactly like the app's own thumbnails
   (same styles, fonts and backgrounds) and takes a picture of it. Pictures are kept by content, so a
   slide is only drawn again after it changes. */
const THUMB_W = 640;
let thumbWin = null, thumbReady = null, thumbChain = Promise.resolve();
const thumbCache = new Map();
function ensureThumbWin() {
  if (thumbWin && !thumbWin.isDestroyed()) return thumbReady;
  thumbWin = new BrowserWindow({ show: false, width: THUMB_W, height: Math.round(THUMB_W * 9 / 16), useContentSize: true, frame: false, skipTaskbar: true, paintWhenInitiallyHidden: true,
    webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
  thumbWin.webContents.setFrameRate(30);
  thumbWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  thumbWin.on('closed', () => { thumbWin = null; thumbReady = null; });
  thumbReady = thumbWin.loadURL('app://oholio/index.html?thumbs').then(() => thumbWin.webContents.executeJavaScript('window.__thumbReady'));
  return thumbReady;
}
function slideThumb(pid, k) {
  return askRenderer('thumb', { pid, k }).then(d => {
    if (!d || !d.key) return null;
    if (thumbCache.has(d.key)) return thumbCache.get(d.key);
    const job = thumbChain.then(async () => {
      if (thumbCache.has(d.key)) return thumbCache.get(d.key);
      await ensureThumbWin();
      const h = Math.round(THUMB_W * d.h / d.w);
      if (thumbWin.getContentSize()[1] !== h) thumbWin.setContentSize(THUMB_W, h);
      await thumbWin.webContents.executeJavaScript(`window.renderThumb(${JSON.stringify(d)}, ${THUMB_W})`);
      const img = await thumbWin.webContents.capturePage();
      const buf = img.toJPEG(80);
      thumbCache.set(d.key, buf);
      if (thumbCache.size > 600) thumbCache.delete(thumbCache.keys().next().value);
      return buf;
    });
    thumbChain = job.catch(() => null);
    return job;
  });
}

function remoteStop() {
  for (const c of remote.clients) { clearInterval(c.ping); try { c.res.end(); } catch (e) { /* closed */ } }
  remote.clients.clear();
  if (remote.server) { remote.server.close(); if (remote.server.closeAllConnections) remote.server.closeAllConnections(); remote.server = null; }
  remote.port = 0;
  if (thumbWin && !thumbWin.isDestroyed()) thumbWin.destroy();
  sendClientCount();
}
ipcMain.handle('remote-start', (e, pin, pref) => remoteStart(pin, pref));
ipcMain.handle('remote-info', (e, pref) => remoteInfo(pref));
ipcMain.handle('remote-firewall', () => windowsFirewallFix());
ipcMain.handle('remote-stop', () => { remoteStop(); return remoteInfo(); });
ipcMain.on('remote-state', (e, json) => { if (typeof json === 'string' && json.length < 2000000) remoteBroadcast(json); });
// A new code signs out every phone that is connected with the old one.
ipcMain.handle('remote-pin', (e, pin) => { remote.pin = String(pin || '').replace(/\D/g, '').slice(0, 8); for (const c of remote.clients) { try { c.res.end(); } catch (err) { /* closed */ } } return remoteInfo(); });

/* ---------- menu ---------- */
function buildMenu() {
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [isMac ? { role: 'close' } : { role: 'quit', label: 'Exit' }] },
    { label: 'Edit', submenu: [
      { role: 'undo', registerAccelerator: false }, { role: 'redo', registerAccelerator: false }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Oholio Present download page', click: () => shell.openExternal(DOWNLOAD_PAGE) }] }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
