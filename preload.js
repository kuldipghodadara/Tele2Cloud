'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const api = {
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  // Auth
  sendCode: (payload) => ipcRenderer.invoke('auth:sendCode', payload),
  verifyCode: (code) => ipcRenderer.invoke('auth:verifyCode', code),
  verifyPassword: (pwd) => ipcRenderer.invoke('auth:verifyPassword', pwd),
  startQr: (payload) => ipcRenderer.invoke('auth:startQr', payload),
  cancelQr: () => ipcRenderer.invoke('auth:cancelQr'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  renderQr: (text) => ipcRenderer.invoke('qr:render', text),
  // Channels
  listChannels: () => ipcRenderer.invoke('channels:list'),
  selectChannel: (ref) => ipcRenderer.invoke('channels:select', ref),
  createChannel: (title) => ipcRenderer.invoke('channels:create', title),
  // Files
  listFiles: (dirPath) => ipcRenderer.invoke('files:list', dirPath),
  searchFiles: (query) => ipcRenderer.invoke('files:search', query),
  getStats: () => ipcRenderer.invoke('files:stats'),
  mkdir: (vPath) => ipcRenderer.invoke('files:mkdir', vPath),
  deletePath: (vPath) => ipcRenderer.invoke('files:delete', vPath),
  movePath: (from, to) => ipcRenderer.invoke('files:move', { from, to }),
  uploadDialog: (targetDir) => ipcRenderer.invoke('files:uploadDialog', targetDir),
  uploadFolderDialog: (targetDir) => ipcRenderer.invoke('files:uploadFolderDialog', targetDir),
  uploadPaths: (paths, targetDir) => ipcRenderer.invoke('files:uploadPaths', { paths, targetDir }),
  downloadDialog: (vPath) => ipcRenderer.invoke('files:downloadDialog', vPath),
  openInExplorer: (vPath) => ipcRenderer.invoke('files:openInExplorer', vPath),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  // Shares
  getOrCreateShare: (vPath, forceNew = false) => ipcRenderer.invoke('shares:getOrCreate', { path: vPath, forceNew }),
  copyShareLink: (vPath) => ipcRenderer.invoke('shares:copy', vPath),
  listShares: () => ipcRenderer.invoke('shares:list'),
  updateShare: (token, opts) => ipcRenderer.invoke('shares:update', { token, opts }),
  revokeShare: (token) => ipcRenderer.invoke('shares:revoke', token),
  previewUrl: (vPath) => ipcRenderer.invoke('files:previewUrl', vPath),
  pendingUploads: () => ipcRenderer.invoke('files:pending'),
  // Mount & Settings
  mountDrive: (letter) => ipcRenderer.invoke('mount:mount', letter),
  unmountDrive: () => ipcRenderer.invoke('mount:unmount'),
  freeLetters: () => ipcRenderer.invoke('mount:freeLetters'),
  startTunnel: (provider) => ipcRenderer.invoke('tunnel:start', provider),
  stopTunnel: () => ipcRenderer.invoke('tunnel:stop'),
  tunnelStatus: () => ipcRenderer.invoke('tunnel:status'),
  setTheme: (theme) => ipcRenderer.invoke('settings:theme', theme),
  saveDrive: (patch) => ipcRenderer.invoke('settings:drive', patch),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  autoStartStatus: () => ipcRenderer.invoke('app:autoStartStatus'),
  setContextMenu: (payload) => ipcRenderer.invoke('contextMenu:set', payload),
  contextMenuStatus: () => ipcRenderer.invoke('contextMenu:status'),
  pickRclone: () => ipcRenderer.invoke('dialog:pickRclone'),
  setupEncryption: (pass) => ipcRenderer.invoke('encryption:setup', pass),
  unlockEncryption: (pass) => ipcRenderer.invoke('encryption:unlock', pass),
  disableEncryption: () => ipcRenderer.invoke('encryption:disable'),
  cancelTransfer: (id) => ipcRenderer.invoke('transfers:cancel', id),
  backupNow: () => ipcRenderer.invoke('index:backup'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  // Events
  on: (name, cb) => {
    const channel = name === 'shell-action' ? 'shell-action' : `event:${name}`;
    const handler = (_, data) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
};

contextBridge.exposeInMainWorld('t2c', api);
