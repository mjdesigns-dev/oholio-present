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
  remoteStart: (pin, pref) => ipcRenderer.invoke('remote-start', String(pin), pref == null ? undefined : String(pref)),
  remoteStop: () => ipcRenderer.invoke('remote-stop'),
  remoteInfo: pref => ipcRenderer.invoke('remote-info', pref == null ? undefined : String(pref)),
  remoteFirewall: () => ipcRenderer.invoke('remote-firewall'),
  remotePin: pin => ipcRenderer.invoke('remote-pin', String(pin)),
  remoteState: json => ipcRenderer.send('remote-state', String(json)),
  onRemoteCmd: cb => { ipcRenderer.on('remote-cmd', (e, c) => cb(c)); },
  onRemoteClients: cb => { ipcRenderer.on('remote-clients', (e, n) => cb(n)); },
  onRemoteQuery: fn => {
    ipcRenderer.on('remote-query', async (e, q) => {
      let data = null;
      try { data = await fn(q.type, q.args || {}); } catch (err) { data = null; }
      ipcRenderer.send('remote-reply', q.id, data);
    });
  },
  onPickSource: fn => {
    ipcRenderer.on('pick-source', async (e, { reqId, list }) => {
      let id = null;
      try { id = await fn(list); } catch (err) { id = null; }
      ipcRenderer.send('source-picked', reqId, id);
    });
  }
});
