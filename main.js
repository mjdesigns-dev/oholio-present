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

/* ---------- updates ---------- */
// Windows: downloads new versions in the background and installs them the next time the app opens.
// Mac: an unsigned Mac app can't replace itself, so it shows a notice with a Download button instead.
let updater = null, readyVersion = '', lastManual = false, lastErr = 0;
function sendUpdate(u) { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('update', u); }
function sendErr(manual) { if (Date.now() - lastErr < 3000) return; lastErr = Date.now(); sendUpdate({ state: 'error', manual }); }
function newer(a, b) { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }
async function checkForUpdates(manual) {
  manual = !!manual;
  if (!app.isPackaged) { if (manual) sendUpdate({ state: 'none', manual }); return; }
  if (isMac || process.platform === 'linux') {
    try {
      const r = await net.fetch(`https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Oholio-Present' } });
      if (r.status === 404) return sendUpdate({ state: 'none', manual });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const v = String((await r.json()).tag_name || '').replace(/^v/, '');
      if (v && newer(v, app.getVersion())) sendUpdate({ state: 'available', version: v, url: DOWNLOAD_PAGE, manual });
      else sendUpdate({ state: 'none', manual });
    } catch (e) { sendErr(manual); }
    return;
  }
  try {
    if (!updater) {
      updater = require('electron-updater').autoUpdater;
      updater.autoDownload = true;
      updater.autoInstallOnAppQuit = true;
      updater.on('update-available', i => sendUpdate({ state: 'downloading', version: i.version, manual: lastManual }));
      updater.on('update-not-available', () => sendUpdate({ state: 'none', manual: lastManual }));
      updater.on('update-downloaded', i => { readyVersion = i.version; sendUpdate({ state: 'ready', version: i.version, manual: lastManual }); });
      updater.on('error', () => sendErr(lastManual));
    }
    lastManual = manual;
    if (readyVersion) return sendUpdate({ state: 'ready', version: readyVersion, manual });
    await updater.checkForUpdates();
  } catch (e) { sendErr(manual); }
}
ipcMain.on('check-updates', (e, manual) => checkForUpdates(manual));
ipcMain.on('install-update', () => {
  if (updater && readyVersion) setImmediate(() => updater.quitAndInstall(true, true));
  else { app.relaunch(); app.quit(); }
});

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
  if (req.method === 'GET' && url.pathname === '/icon.png') {
    return fs.readFile(path.join(APP_DIR, 'remote-icon.png'), (err, buf) => err ? send(404, '') : send(200, buf, 'image/png'));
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
