'use strict';
const {
  app, BrowserWindow, ipcMain, Tray, Menu, dialog, clipboard, shell, Notification, nativeImage, nativeTheme, safeStorage,
} = require('electron');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Engine } = require('./src/engine');
const { setAutoStart, isAutoStartEnabled } = require('./src/autostart');
const { baseOf, winToVirtual, virtualToWin, fileCategory, isPreviewable } = require('./src/utils');

const START_HIDDEN = process.argv.includes('--hidden');
const JUNK_FILE_RE = /^(~\$|desktop\.ini$|thumbs\.db$|\.ds_store$)/i;

// Folder names from before the Tele2Cloud rename. They hold the user's session, file index and links,
// so they stay as they are. The shared lock also stops the old and new version from running together.
const appData = process.env.TELE2CLOUD_DATA || app.getPath('appData');
const DATA_DIR = path.join(appData, 'TelegramDrive');
app.setPath('userData', path.join(appData, 'telegram-drive'));

let mainWindow = null;
let tray = null;
let engine = null;
let isQuitting = false;
let shutdownDone = false;
let pendingShellAction = null; // right-click action waiting for the window to finish loading
let rendererReady = false;

const ICON_PNG = path.join(__dirname, 'assets', 'icon.png');
const ICON_ICO = path.join(__dirname, 'assets', 'icon.ico');

app.setName('Tele2Cloud');
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.tele2cloud.app' : process.execPath); // needed for Windows notifications

// Single instance lock so clicking tray/Explorer context menu focuses the running app
const QUIT_ONLY = process.argv.includes('--quit'); // used by the installer to close a running app
if (!app.requestSingleInstanceLock() || QUIT_ONLY) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', (_, argv) => {
  if (argv.includes('--quit')) return app.quit();
  if (codeWasUpdated() && engine && !isQuitting) {
    if (!engine.publicTransfers().some((t) => t.status === 'active')) {
      app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--hidden') });
      return app.quit();
    }
    notify('Update ready', 'Open Tele2Cloud again after the current transfers finish to use the new version.');
  }
  if (!argv.includes('--hidden')) showWindow();
});

/** True when the files in the app folder are newer than the version that is running. */
function codeWasUpdated() {
  try {
    const onDisk = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version;
    return onDisk !== app.getVersion();
  } catch {
    return false;
  }
}

function showWindow() {
  if (!engine) return; // still starting; the window opens by itself
  if (!mainWindow) return createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function send(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

function createWindow() {
  rendererReady = false;
  nativeTheme.themeSource = engine.settings.theme || 'system';
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 760,
    minWidth: 820,
    minHeight: 560,
    show: false,
    title: 'Tele2Cloud',
    icon: process.platform === 'win32' ? ICON_ICO : ICON_PNG,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0d141f' : '#f4f7fb',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true, // built-in PDF viewer
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });

  mainWindow.on('close', (e) => {
    if (!isQuitting && engine && engine.settings.minimizeToTray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function updateTrayMenu() {
  if (!tray || !engine) return;
  const ms = engine.mountStatus();
  const name = engine.settings.volumeLabel;
  const menu = Menu.buildFromTemplate([
    { label: 'Open Tele2Cloud', click: () => showWindow() },
    {
      label: ms.mounted ? `Open ${name} (${ms.letter}:) in Explorer` : 'Drive not connected',
      enabled: ms.mounted,
      click: () => shell.openPath(`${ms.letter}:\\`),
    },
    {
      label: ms.mounted ? `Disconnect drive (${ms.letter}:)` : `Connect drive (${engine.settings.driveLetter}:)`,
      click: async () => {
        try {
          if (ms.mounted) await engine.unmountDrive();
          else await engine.mountDrive();
          updateTrayMenu();
        } catch (e) {
          dialog.showErrorBox('Tele2Cloud', e.message);
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => app.quit(),
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(ms.mounted ? `Tele2Cloud: ${name} (${ms.letter}:)` : 'Tele2Cloud (drive not connected)');
}

function createTray() {
  const iconImg = fs.existsSync(ICON_PNG) ? nativeImage.createFromPath(ICON_PNG).resize({ width: 16, height: 16 }) : undefined;
  tray = new Tray(iconImg);
  tray.on('double-click', () => showWindow());
  updateTrayMenu();
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: ICON_PNG });
  n.on('click', () => showWindow());
  n.show();
}

function handleShellAction({ action, osPath, link, error }) {
  if (action === 'copy-link') {
    if (error) return notify('Could not copy the link', error);
    clipboard.writeText(link.url);
    return notify('Link copied', link.isPublic
      ? `${link.name}\n${link.url}`
      : `${link.name}\nThis link works only on your own network until public links are on.`);
  }
  const event = { action, path: winToVirtual(osPath, engine.settings.driveLetter) || '/' };
  showWindow();
  if (rendererReady) send('shell-action', event);
  else pendingShellAction = event;
}

function toItem(n) {
  const name = baseOf(n.path);
  const category = n.type === 'dir' ? 'folder' : fileCategory(name);
  const wantsThumb = n.parts && n.parts[0] && !n.parts[0].nonce && ['image', 'video', 'pdf'].includes(category);
  return {
    path: n.path,
    name,
    type: n.type,
    size: n.size || 0,
    mtime: n.mtime,
    category,
    previewable: n.type === 'file' && isPreviewable(name),
    hasShare: !!engine.shares.getByPath(n.path),
    thumb: wantsThumb ? engine.shareServer.localUrl(n.path, 'thumb') : null,
  };
}

const visible = (n) => !JUNK_FILE_RE.test(baseOf(n.path));

function registerIpc() {
  // Everything here is already in memory, so the window fills in immediately. Slow checks
  // (free drive letters, registry) have their own calls.
  ipcMain.handle('app:bootstrap', () => {
    rendererReady = true;
    const shellAction = pendingShellAction;
    pendingShellAction = null;
    return {
      authorized: !!engine.settings.session,
      online: engine.isTelegramOnline(),
      user: engine.user,
      channel: engine.settings.channelRef,
      settings: engine.publicSettings(),
      mount: engine.mountStatus(),
      stats: engine.index.stats(),
      tunnel: engine.tunnelStatus(),
      logs: engine.logs,
      transfers: engine.publicTransfers(),
      version: app.getVersion(),
      shellAction,
    };
  });

  // Auth
  ipcMain.handle('auth:sendCode', (_, payload) => engine.sendLoginCode(payload));
  ipcMain.handle('auth:verifyCode', (_, code) => engine.verifyLoginCode(code));
  ipcMain.handle('auth:verifyPassword', (_, pwd) => engine.verify2FAPassword(pwd));
  ipcMain.handle('auth:startQr', (_, payload) => engine.startQrLogin(payload));
  ipcMain.handle('auth:cancelQr', () => engine.cancelQrLogin());
  ipcMain.handle('auth:logout', () => engine.logout());
  ipcMain.handle('qr:render', (_, text) => QRCode.toDataURL(String(text || ''), { margin: 1, width: 220 }));

  // Channels
  ipcMain.handle('channels:list', () => engine.listChannels());
  ipcMain.handle('channels:select', (_, ref) => engine.selectChannel(ref));
  ipcMain.handle('channels:create', (_, title) => engine.createChannel(title));

  // Files
  ipcMain.handle('files:list', (_, dirPath) => (engine.index.list(dirPath || '/') || []).filter(visible).map(toItem));
  ipcMain.handle('files:search', (_, q) => engine.index.search(q).filter(visible).slice(0, 500).map(toItem));
  ipcMain.handle('files:stats', () => engine.index.stats());
  ipcMain.handle('files:mkdir', (_, vPath) => engine.mkdir(vPath));
  ipcMain.handle('files:delete', (_, vPath) => engine.deletePath(vPath));
  ipcMain.handle('files:move', (_, { from, to }) => engine.movePath(from, to, true));

  const pickAndUpload = async (targetDir, title, properties) => {
    const res = await dialog.showOpenDialog(mainWindow, { title, properties });
    if (res.canceled || !res.filePaths.length) return null;
    return await engine.uploadPaths(res.filePaths, targetDir);
  };
  ipcMain.handle('files:uploadDialog', (_, dir) => pickAndUpload(dir, 'Upload files', ['openFile', 'multiSelections']));
  ipcMain.handle('files:uploadFolderDialog', (_, dir) => pickAndUpload(dir, 'Upload a folder', ['openDirectory']));
  ipcMain.handle('files:uploadPaths', (_, { paths, targetDir }) => engine.uploadPaths(paths, targetDir));
  ipcMain.handle('files:pending', () => engine.mounter.pendingUploads());

  ipcMain.handle('files:downloadDialog', async (_, vPath) => {
    const node = engine.index.get(vPath);
    if (!node || node.type !== 'file') throw new Error('File not found');
    const res = await dialog.showSaveDialog(mainWindow, {
      defaultPath: baseOf(node.path),
    });
    if (res.canceled || !res.filePath) return { cancelled: true };
    return await engine.downloadToLocalFile(vPath, res.filePath);
  });

  ipcMain.handle('files:openInExplorer', (_, vPath) => {
    const ms = engine.mountStatus();
    if (!ms.mounted) throw new Error('The drive is not connected yet. Connect it first.');
    const winPath = virtualToWin(vPath || '/', ms.letter);
    const node = engine.index.get(vPath || '/');
    if (node && node.type === 'file') shell.showItemInFolder(winPath);
    else shell.openPath(winPath);
    return { ok: true };
  });

  // Share Links
  ipcMain.handle('shares:getOrCreate', (_, { path: vPath, forceNew }) => engine.buildShareInfo(vPath, { forceNew: !!forceNew }));
  ipcMain.handle('shares:copy', (_, vPath) => {
    const info = engine.buildShareInfo(vPath);
    clipboard.writeText(info.url);
    return info;
  });
  ipcMain.handle('shares:list', () => engine.listShares());
  ipcMain.handle('shares:update', (_, { token, opts }) => {
    const updated = engine.shares.update(token, opts);
    return updated ? engine.shares.toPublic(updated) : null;
  });
  ipcMain.handle('shares:revoke', (_, token) => engine.shares.revoke(token));
  // Looking at your own file must not create a public link, so previews use a separate local address.
  ipcMain.handle('files:previewUrl', (_, vPath) => {
    const node = engine.index.get(vPath);
    if (!node || node.type !== 'file') throw new Error('File not found');
    return { url: engine.shareServer.localUrl(node.path, 'raw'), item: toItem(node) };
  });

  // Mount & Settings
  ipcMain.handle('mount:mount', (_, letter) => engine.mountDrive(letter));
  ipcMain.handle('mount:unmount', () => engine.unmountDrive());
  ipcMain.handle('mount:freeLetters', () => engine.freeLetters());
  // Public Tunnel
  ipcMain.handle('tunnel:start', (_, provider) => engine.startTunnel(provider));
  ipcMain.handle('tunnel:stop', () => engine.stopTunnel());
  ipcMain.handle('tunnel:status', () => engine.tunnelStatus());
  ipcMain.handle('settings:theme', (_, theme) => {
    nativeTheme.themeSource = theme;
    return engine.saveSettings({ theme });
  });
  ipcMain.handle('settings:drive', async (_, patch) => {
    const settings = await engine.updateDrive(patch);
    updateTrayMenu();
    return settings;
  });
  ipcMain.handle('settings:save', async (_, patch) => {
    const needShareRestart = ('sharePort' in patch) || ('shareLanAccess' in patch);
    const pub = engine.saveSettings(patch);
    if ('startWithWindows' in patch) {
      await setAutoStart({
        enabled: !!patch.startWithWindows,
        projectDir: __dirname,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
      });
    }
    if (needShareRestart) await engine.restartShareServer();
    return { settings: pub, tunnel: engine.tunnelStatus() };
  });
  ipcMain.handle('app:autoStartStatus', () => isAutoStartEnabled());
  ipcMain.handle('contextMenu:set', (_, payload) => engine.setContextMenu(payload));
  ipcMain.handle('contextMenu:status', () => engine.contextMenuStatus());
  ipcMain.handle('dialog:pickRclone', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select rclone.exe',
      filters: [{ name: 'rclone executable', extensions: ['exe'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  ipcMain.handle('encryption:setup', (_, pass) => engine.setupEncryption(pass));
  ipcMain.handle('encryption:unlock', (_, pass) => engine.unlockEncryption(pass));
  ipcMain.handle('encryption:disable', () => engine.disableEncryption());
  ipcMain.handle('transfers:cancel', (_, id) => engine.cancelTransfer(id));
  ipcMain.handle('index:backup', () => engine.backupNow());
  ipcMain.handle('shell:openExternal', (_, url) => {
    if (/^https?:\/\//i.test(String(url || ''))) return shell.openExternal(url);
  });
  ipcMain.handle('clipboard:write', (_, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });
}

app.whenReady().then(async () => {
  engine = new Engine({
    dataDir: DATA_DIR,
    keyVault: safeStorage.isEncryptionAvailable() ? {
      seal: (buf) => safeStorage.encryptString(buf.toString('hex')).toString('base64'),
      open: (text) => Buffer.from(safeStorage.decryptString(Buffer.from(text, 'base64')), 'hex'),
    } : null,
    onEvent: (type, payload) => {
      send(`event:${type}`, payload);
      if (type === 'mount-changed') updateTrayMenu();
    },
    onShellAction: handleShellAction,
  });

  registerIpc();
  createTray();
  if (!START_HIDDEN && !mainWindow) createWindow();
  await engine.start();
  if (engine.settings.startWithWindows) {
    await setAutoStart({
      enabled: true,
      projectDir: __dirname,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
    }).catch(() => {});
  }
  updateTrayMenu();
});

app.on('before-quit', (e) => {
  isQuitting = true;
  if (shutdownDone || !engine) return;
  // Save the index and disconnect the drive cleanly first, so its letter is free next time.
  e.preventDefault();
  const limit = new Promise((r) => setTimeout(r, 8000));
  Promise.race([engine.shutdown().catch(() => {}), limit]).then(() => {
    shutdownDone = true;
    app.quit();
  });
});

app.on('window-all-closed', () => {
  if (!engine || !engine.settings.minimizeToTray) app.quit();
});
