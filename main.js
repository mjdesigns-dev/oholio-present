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
