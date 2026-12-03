'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const info = ipcRenderer.sendSync('desk-info');
contextBridge.exposeInMainWorld('oholioDesktop', {
  version: info.version,
  platform: info.platform,
  downloadPage: info.downloadPage,
  fillOutput: name => ipcRenderer.invoke('fill-output', String(name)),
  checkForUpdates: manual => ipcRenderer.send('check-updates', !!manual),
  installUpdate: () => ipcRenderer.send('install-update'),
  openExternal: url => ipcRenderer.send('open-external', String(url)),
  onUpdate: cb => { ipcRenderer.on('update', (e, u) => cb(u)); },
  onPickSource: fn => {
    ipcRenderer.on('pick-source', async (e, { reqId, list }) => {
      let id = null;
      try { id = await fn(list); } catch (err) { id = null; }
      ipcRenderer.send('source-picked', reqId, id);
    });
  }
});
