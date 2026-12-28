'use strict';
// Core orchestrator connecting TelegramStorage, IndexStore, ShareStore,
// WebDAVServer, ShareServer, DriveMounter, and Windows Explorer Context Menu.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { IndexStore, partKey } = require('./index-store');
const { ShareStore } = require('./share-store');
const { TelegramStorage } = require('./telegram');
const { WebDAVServer } = require('./webdav');
const { ShareServer } = require('./share-server');
const { DriveMounter, freeDriveLetters } = require('./mount');
const { TunnelManager } = require('./tunnel');
const {
  installContextMenu, uninstallContextMenu, isContextMenuInstalled, setStandardDriveIcon, refreshExplorerIcons,
} = require('./context-menu');
const { deriveKey, keyVerifier } = require('./crypto');
const {
  norm, baseOf, parentOf, mimeOf, winToVirtual, getLanIp, telegramMessageLink, cleanDriveName, DEFAULT_DRIVE_NAME,
} = require('./utils');

const UPLOAD_CONCURRENCY = 3;
const KEEP_BACKUPS = 5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_SETTINGS = {
  apiId: '',
  apiHash: '',
  session: '',
  channelRef: null,
  driveLetter: 'T',
  volumeLabel: DEFAULT_DRIVE_NAME,
  useCache: true,
  cacheSizeGB: 10,
  autoMount: true,
  startWithWindows: true,
  rclonePath: '',
  sharePort: 8787,
  shareLanAccess: true,
  publicBaseUrl: '',
  tunnelProvider: 'cloudflare', // 'cloudflare' | 'cloudflare-named' | 'ngrok'
  tunnelAutoStart: true,
  cloudflareToken: '',
  defaultLinkType: 'web', // 'web' | 'telegram'
  contextMenuEnabled: true,
  contextMenuScopeAll: false,
  encryptionEnabled: false,
  encryptionSalt: '',
  encryptionVerifier: '',
  minimizeToTray: true,
  theme: 'system', // 'system' | 'light' | 'dark'
  user: null, // last signed-in account, so the window can open before Telegram answers
  backupMsgs: [], // index backups made by this version, oldest first
};

class Engine {
  constructor({ dataDir, onEvent, onShellAction, keyVault }) {
    this.dataDir = dataDir;
    this.onEvent = onEvent || (() => {});
    this.onShellAction = onShellAction || (() => {});
    this.keyVault = keyVault || null; // { seal(buffer) -> string, open(string) -> buffer }, backed by Windows
    fs.mkdirSync(this.dataDir, { recursive: true });

    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.runtimeFile = path.join(this.dataDir, 'runtime.json');
    this.cacheDir = path.join(this.dataDir, 'cache');
    this.tempDir = path.join(this.dataDir, 'tmp');
    this.logs = [];

    this.settings = { ...DEFAULT_SETTINGS };
    this._loadSettings();

    this.index = new IndexStore(path.join(this.dataDir, 'index.json'));
    this.index.load();
    this.index.onChange = () => {
      this._scheduleIndexBackup();
      this._emitIndexChanged();
    };
    this.index.onSaveError = (e) => this.log('Could not save the file index:', e.message);

    this.shares = new ShareStore(path.join(this.dataDir, 'shares.json'));
    this.shares.load();
    this.shares.onChange = () => this.emit('shares-changed', {});

    this.shellToken = crypto.randomBytes(24).toString('hex');
    this.webdav = new WebDAVServer({ engine: this, log: (...a) => this.log(...a) });
    this.shareServer = new ShareServer({
      engine: this,
      shellToken: this.shellToken,
      onShellAction: (evt) => this.onShellAction(evt),
      log: (...a) => this.log(...a),
    });
    this.mounter = new DriveMounter({ cacheDir: this.cacheDir, log: (...a) => this.log(...a) });
    this._shuttingDown = false;
    this._remountTimer = null;
    this.mounter.onUnexpectedExit = (code) => {
      this.emit('mount-changed', this.mountStatus());
      if (!this._shuttingDown && this.settings.autoMount && this.settings.session) {
        this.log(`Drive unmounted unexpectedly (code ${code}), auto-remounting in 3s...`);
        clearTimeout(this._remountTimer);
        this._remountTimer = setTimeout(() => {
          if (!this._shuttingDown && !this.mounter.letter) {
            this.mountDrive().catch((e) => this.log('Auto-remount failed:', e.message));
          }
        }, 3000);
      }
    };
    this.tunnel = new TunnelManager({
      binDir: path.join(this.dataDir, 'bin'),
      log: (...a) => this.log(...a),
      onStatusChange: () => {
        this.emit('tunnel-changed', this.tunnelStatus());
        this._superviseTunnel();
      },
    });
    this._tunnelWanted = false;
    this._tunnelRetryMs = 5000;
    this._tunnelTimer = null;

    this.tg = null;
    this.user = this.settings.user;
    this.encKey = this._openSavedKey();
    this._deadParts = [];
    this._deadPartsTimer = null;
    this._indexEmitTimer = null;
    this.transfers = new Map(); // id -> { id, type, name, path, done, total, startedAt, status, error, controller }
    this._backupTimer = null;
    this._transferEmitTimer = null;
    this._reconnectTimer = null;
    this._connecting = false;
    this._qrCancel = null;
    this.started = false;
  }

  isTelegramOnline() {
    return !!(this.tg && this.tg.peer && typeof this.tg.isOnline === 'function' && this.tg.isOnline());
  }

  log(...args) {
    const line = `[${new Date().toLocaleTimeString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
    this.logs.push(line);
    if (this.logs.length > 300) this.logs.shift();
    this.emit('log', line);
  }

  emit(type, payload) {
    try { this.onEvent(type, payload); } catch {}
  }

  _loadSettings() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      this.settings = { ...DEFAULT_SETTINGS, ...saved };
      if (!saved.perfDefaultsV2) {
        this.settings.useCache = true;
        this.settings.perfDefaultsV2 = true;
        fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
      }
      if (!saved.autoStartDefaultsV3) {
        this.settings.startWithWindows = true;
        this.settings.autoMount = true;
        this.settings.autoStartDefaultsV3 = true;
        fs.writeFileSync(this.settingsFile, JSON.stringify(this.settings, null, 2), 'utf8');
      }
      // Rename to Tele2Cloud: only the old default name changes, a name the user typed stays.
      if (this.settings.volumeLabel === 'Telegram Drive') this.settings.volumeLabel = DEFAULT_DRIVE_NAME;
    } catch {}
  }

  saveSettings(patch = {}) {
    this.settings = { ...this.settings, ...patch };
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.settingsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), 'utf8');
    fs.renameSync(tmp, this.settingsFile);
    this.emit('settings-changed', this.publicSettings());
    return this.publicSettings();
  }

  /** Never expose raw session string or API hash unnecessarily to the renderer UI unless editing settings. */
  publicSettings() {
    return {
      ...this.settings,
      hasSession: !!this.settings.session,
      session: undefined,
      encryptionKeySealed: undefined,
      hasEncryptedFiles: !!this.settings.encryptionVerifier,
      encryptionUnlocked: !!this.encKey,
    };
  }

  _writeRuntimeFile() {
    const data = {
      pid: process.pid,
      port: this.shareServer.port,
      shellToken: this.shellToken,
      driveLetter: this.settings.driveLetter,
      updatedAt: Date.now(),
    };
    fs.writeFileSync(this.runtimeFile, JSON.stringify(data), 'utf8');
  }

  _removeRuntimeFile() {
    try { fs.unlinkSync(this.runtimeFile); } catch {}
  }

  // ---------- Lifecycle ----------
  async start() {
    if (this.started) return;
    this.started = true;

    await this.webdav.start(0);
    const bindHost = this.settings.shareLanAccess ? '0.0.0.0' : '127.0.0.1';
    await this.shareServer.start({ port: Number(this.settings.sharePort) || 8787, host: bindHost });
    this._writeRuntimeFile();

    if (this.settings.session && this.settings.apiId && this.settings.apiHash) {
      // Mount first, from the local index and disk cache, so the drive is there at once, even offline.
      if (this.settings.autoMount) {
        this.mountDrive().catch((e) => this.log('Auto-mount warning:', e.message));
      }
      this._connectBackground();
      this._startReconnectLoop();
    }

    if (this.settings.tunnelAutoStart) {
      this.startTunnel().catch((e) => this.log('Public link warning:', e.message));
    }
    this._installMenu().catch((e) => this.log('Context menu warning:', e.message));
    setTimeout(() => this._cleanOldCaches(), 60000).unref();
  }

  async _installMenu() {
    if (process.platform !== 'win32' || !this.settings.contextMenuEnabled) return { ok: true };
    const r = await installContextMenu({
      driveLetter: this.settings.driveLetter,
      runtimeFile: this.runtimeFile,
      scopeAll: !!this.settings.contextMenuScopeAll,
    });
    if (!r.ok) this.log('Context menu warning:', r.error);
    return r;
  }

  async _cleanOldCaches() {
    if (this._shuttingDown) return;
    const r = await this.mounter.cleanOldCaches().catch(() => null);
    if (!r) return;
    if (r.removed) this.log(`Freed disk space: removed ${r.removed} unused cache folder(s) from older versions.`);
    for (const dir of r.kept) this.log('Kept an old cache folder that may hold files never uploaded:', dir);
  }

  async _connectBackground() {
    if (this._shuttingDown || this._connecting) return;
    if (!this.settings.apiId || !this.settings.apiHash || !this.settings.session) return;
    this._connecting = true;
    try {
      await this.connectWithSavedSession();
    } catch (e) {
      this.log('Offline / waiting for Telegram connection:', e.message);
    } finally {
      this._connecting = false;
    }
  }

  _startReconnectLoop() {
    clearInterval(this._reconnectTimer);
    this._reconnectTimer = setInterval(() => this._checkConnection(), 15000);
    if (this._reconnectTimer.unref) this._reconnectTimer.unref();
  }

  async _checkConnection() {
    if (this._shuttingDown || this._connecting || !this.settings.session || this.isTelegramOnline()) return;
    this._emitOnline();
    // One slow answer is not a lost connection. Rebuilding the client would cancel running uploads,
    // so do that only when Telegram really does not respond.
    if (this.tg && this.tg.peer) {
      this._connecting = true;
      try {
        await this.tg.ping();
        this._emitOnline();
        this.mounter.retryUploads();
        return;
      } catch {} finally {
        this._connecting = false;
      }
    }
    await this._connectBackground();
  }

  _emitOnline() {
    this.emit('online-changed', { online: this.isTelegramOnline() });
  }

  _emitIndexChanged() {
    if (this._indexEmitTimer) return;
    this._indexEmitTimer = setTimeout(() => {
      this._indexEmitTimer = null;
      this.emit('index-changed', { rev: this.index.rev, stats: this.index.stats() });
    }, 120);
  }

  async shutdown() {
    this._shuttingDown = true;
    clearTimeout(this._backupTimer);
    clearTimeout(this._remountTimer);
    clearTimeout(this._transferEmitTimer);
    clearInterval(this._reconnectTimer);
    clearTimeout(this._tunnelTimer);
    clearTimeout(this._indexEmitTimer);
    if (this._qrCancel) this._qrCancel();
    this.index.saveNow();
    this.shares.saveNow();
    await this.tunnel.stop().catch(() => {});
    await this.mounter.unmount().catch(() => {});
    await this.shareServer.close().catch(() => {});
    await this.webdav.close().catch(() => {});
    await Promise.race([this._flushDeadParts(), sleep(2000)]);
    if (this.tg) await Promise.race([this.tg.disconnect(), sleep(2000)]);
    this._removeRuntimeFile();
  }

  // ---------- Telegram Connection & Auth ----------
  async _createTg(apiId, apiHash, session = '') {
    if (this.tg) await this.tg.disconnect().catch(() => {});
    this.tg = new TelegramStorage({
      apiId,
      apiHash,
      session,
      log: (...a) => this.log(...a),
    });
    this._applyKey();
    await this.tg.connect();
    return this.tg;
  }

  async connectWithSavedSession() {
    const tg = await this._createTg(this.settings.apiId, this.settings.apiHash, this.settings.session);
    const ok = await tg.isAuthorized();
    if (!ok) {
      // Telegram itself said this session is over (signed out from another device, for example).
      this.user = null;
      this.saveSettings({ session: '', user: null });
      this.emit('auth-changed', { authorized: false });
      return { authorized: false };
    }
    return await this._finishLogin();
  }

  async initCredentials({ apiId, apiHash }) {
    const id = Number(apiId);
    const hash = String(apiHash || '').trim();
    if (!id || !hash) throw new Error('Please enter a valid Telegram API ID and API Hash from my.telegram.org');
    this.saveSettings({ apiId: id, apiHash: hash });
    await this._createTg(id, hash, '');
    return { ok: true };
  }

  async sendLoginCode({ apiId, apiHash, phone }) {
    if (apiId && apiHash) {
      await this.initCredentials({ apiId, apiHash });
    } else if (!this.tg) {
      await this.initCredentials({ apiId: this.settings.apiId, apiHash: this.settings.apiHash });
    }
    return await this.tg.sendCode(phone);
  }

  async verifyLoginCode(code) {
    if (!this.tg) throw new Error('Please request a login code first');
    const r = await this.tg.signIn(code);
    if (r.needPassword) return { needPassword: true };
    return await this._finishLogin();
  }

  async verify2FAPassword(password) {
    if (!this.tg) throw new Error('Login session not active');
    await this.tg.checkPassword(password);
    return await this._finishLogin();
  }

  async startQrLogin({ apiId, apiHash }) {
    if (this._qrCancel) this._qrCancel();
    let cancelled = false;
    this._qrCancel = () => { cancelled = true; };
    if (apiId && apiHash) {
      await this.initCredentials({ apiId, apiHash });
    } else if (!this.tg) {
      await this.initCredentials({ apiId: this.settings.apiId, apiHash: this.settings.apiHash });
    }
    const r = await this.tg.qrLogin(
      (url) => this.emit('qr-code', { url }),
      () => cancelled
    );
    if (r.cancelled) return { cancelled: true };
    if (r.needPassword) return { needPassword: true };
    return await this._finishLogin();
  }

  cancelQrLogin() {
    if (this._qrCancel) this._qrCancel();
    this._qrCancel = null;
  }

  async _finishLogin() {
    const session = this.tg.sessionString();
    this.user = await this.tg.me();
    await this.tg.ensureStorageChannel(this.settings.channelRef);
    const channelRef = await this.tg.renameLegacyChannel();
    this.saveSettings({ session, channelRef, user: this.user });
    this.log(`Signed in as ${this.user.name}. Storage: ${channelRef.title}`);

    // If local index is empty, try restoring latest backup from Telegram channel
    if (this.index.nodes.size <= 1) {
      const backup = await this.tg.restoreLatestIndex();
      if (backup && Array.isArray(backup.nodes) && backup.nodes.length > 1) {
        this.index.fromJSON(backup);
        this.index.saveNow();
        this._adoptEncryptionInfo(backup.meta);
        this.mounter.refresh(['/']);
        this.log(`Restored ${backup.nodes.length - 1} items from Telegram channel backup.`);
      }
    }
    this._startReconnectLoop();
    this.mounter.retryUploads();

    this.emit('auth-changed', { authorized: true });

    if (this.settings.autoMount && !this.mounter.letter) {
      this.mountDrive().catch((e) => this.log('Auto-mount warning:', e.message));
    }
    return { authorized: true, user: this.user, channel: channelRef };
  }

  async logout() {
    await this.unmountDrive().catch(() => {});
    if (this.tg) await this.tg.logout();
    this.user = null;
    this.saveSettings({ session: '', channelRef: null, user: null });
    this.emit('auth-changed', { authorized: false });
    return { ok: true };
  }

  // ---------- Storage Channel ----------
  async listChannels() {
    if (!this.tg) return [];
    // Only private channels: anything stored in a public one could be opened by strangers.
    const list = (await this.tg.listChannels()).filter((c) => c.type === 'channel' && c.isPrivate);
    const cur = this.settings.channelRef;
    if (cur && !list.some((c) => c.id === cur.id)) list.unshift(cur);
    return list;
  }

  async selectChannel(ref) {
    if (!this.tg) throw new Error('Not signed in to Telegram');
    const updated = await this.tg.setStorageChannel(ref);
    this.saveSettings({ channelRef: updated });
    this._scheduleIndexBackup();
    this.log(`Switched storage channel to: ${updated.title}`);
    return updated;
  }

  async createChannel(title) {
    if (!this.tg) throw new Error('Not signed in to Telegram');
    const ref = await this.tg.createStorageChannel(title);
    this.saveSettings({ channelRef: ref });
    this._scheduleIndexBackup();
    return ref;
  }

  // ---------- Optional Encryption ----------
  /** Turn on encryption for new uploads. The first passphrase stays the drive's passphrase for good. */
  setupEncryption(passphrase) {
    if (this.settings.encryptionVerifier) {
      if (!this.encKey) this._checkPassphrase(passphrase);
      this.saveSettings({ encryptionEnabled: true });
      this._applyKey();
      return { ok: true, unlocked: true };
    }
    if (!passphrase || passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters');
    const { key, saltHex } = deriveKey(passphrase);
    this.saveSettings({ encryptionEnabled: true, encryptionSalt: saltHex, encryptionVerifier: keyVerifier(key) });
    this._setKey(key);
    this._saveEncryptionInfo();
    return { ok: true, unlocked: true };
  }

  unlockEncryption(passphrase) {
    if (!this.settings.encryptionSalt || !this.settings.encryptionVerifier) {
      throw new Error('Encryption is not configured yet');
    }
    this._checkPassphrase(passphrase);
    this.emit('settings-changed', this.publicSettings());
    this.mounter.retryUploads();
    return { ok: true, unlocked: true };
  }

  /** New uploads stop being encrypted. The key is kept: files encrypted earlier still need it. */
  disableEncryption() {
    this.saveSettings({ encryptionEnabled: false });
    this._applyKey();
    return { ok: true };
  }

  _checkPassphrase(passphrase) {
    const { key } = deriveKey(passphrase, this.settings.encryptionSalt);
    if (keyVerifier(key) !== this.settings.encryptionVerifier) throw new Error('Incorrect encryption passphrase');
    this._setKey(key);
  }

  _setKey(key) {
    this.encKey = key;
    this._applyKey();
    if (this.keyVault) {
      try { this.saveSettings({ encryptionKeySealed: this.keyVault.seal(key) }); } catch (e) {
        this.log('The passphrase will be needed again after a restart:', e.message);
      }
    }
  }

  _openSavedKey() {
    const { encryptionKeySealed, encryptionVerifier } = this.settings;
    if (!this.keyVault || !encryptionKeySealed) return null;
    try {
      const key = this.keyVault.open(encryptionKeySealed);
      return keyVerifier(key) === encryptionVerifier ? key : null;
    } catch {
      return null;
    }
  }

  _applyKey() {
    if (!this.tg) return;
    this.tg.encKey = this.encKey;
    this.tg.encryptUploads = !!this.settings.encryptionEnabled;
  }

  /** The salt travels with the index backup, so the passphrase also works on another PC. Neither is secret. */
  _saveEncryptionInfo() {
    this.index.meta.encryption = { salt: this.settings.encryptionSalt, verifier: this.settings.encryptionVerifier };
    this.index.changed();
  }

  _adoptEncryptionInfo(meta) {
    const enc = meta && meta.encryption;
    if (!enc || !enc.salt || !enc.verifier || this.settings.encryptionVerifier) return;
    this.saveSettings({ encryptionEnabled: true, encryptionSalt: enc.salt, encryptionVerifier: enc.verifier });
    this._applyKey();
  }

  // ---------- Virtual Drive Mount ----------
  mountStatus() {
    return this.mounter.status(this.settings.rclonePath);
  }

  async freeLetters() {
    return await freeDriveLetters(this.mounter.letter);
  }

  /** One mount at a time: login, startup and the button can all ask for it. */
  mountDrive(letterOverride) {
    const next = (this._mounting || Promise.resolve()).catch(() => {}).then(() => this._mountDrive(letterOverride));
    this._mounting = next;
    return next;
  }

  async _mountDrive(letterOverride) {
    const letter = (letterOverride || this.settings.driveLetter || 'T').toUpperCase().slice(0, 1);
    const wanted = JSON.stringify([
      letter, this.settings.volumeLabel, this.settings.useCache, this.settings.cacheSizeGB, this.settings.rclonePath,
    ]);
    if (this.mounter.letter && this._mountedAs === wanted) return this.mountStatus();
    let iconChanged = false;
    if (process.platform === 'win32') {
      // Before mounting, so Explorer shows the standard icon when the drive appears.
      const r = await setStandardDriveIcon({ letter, previousLetter: this.settings.driveLetter })
        .catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok) this.log('Drive icon warning:', r.error);
      iconChanged = !!r.changed;
    }
    let res;
    try {
      res = await this.mounter.mount({
        letter,
        port: this.webdav.port,
        token: this.webdav.token,
        label: cleanDriveName(this.settings.volumeLabel),
        useCache: !!this.settings.useCache,
        cacheSizeGB: Number(this.settings.cacheSizeGB) || 10,
        customRclonePath: this.settings.rclonePath,
      });
    } catch (e) {
      this.emit('mount-changed', this.mountStatus());
      throw e;
    }
    this._mountedAs = wanted;
    if (iconChanged) refreshExplorerIcons();
    const letterChanged = res.letter !== this.settings.driveLetter;
    this.saveSettings({ driveLetter: res.letter });
    this._writeRuntimeFile();
    if (letterChanged) this._installMenu().catch(() => {});
    this.emit('mount-changed', this.mountStatus());
    return this.mountStatus();
  }

  /** Save drive options; a changed name, letter or cache setting takes effect right away. */
  async updateDrive(patch) {
    const clean = { ...patch };
    const letter = clean.driveLetter;
    delete clean.driveLetter; // stored only once the drive really is on that letter
    if ('volumeLabel' in clean) clean.volumeLabel = cleanDriveName(clean.volumeLabel);
    this.saveSettings(clean);
    if (this.mounter.letter) await this.mountDrive(letter);
    else if (letter) {
      this.saveSettings({ driveLetter: letter });
      this._installMenu().catch(() => {});
    }
    return this.publicSettings();
  }

  async unmountDrive() {
    clearTimeout(this._remountTimer);
    await this.mounter.unmount();
    this.emit('mount-changed', this.mountStatus());
    return this.mountStatus();
  }

  // ---------- Share Server, Public Tunnel & Context Menu ----------
  shareBaseUrl() {
    if (this.tunnel && this.tunnel.state === 'running' && this.tunnel.publicUrl) {
      return this.tunnel.publicUrl;
    }
    const custom = String(this.settings.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (custom) return custom;
    const host = this.settings.shareLanAccess ? getLanIp() : '127.0.0.1';
    return `http://${host}:${this.shareServer.port}`;
  }

  tunnelStatus() {
    return {
      ...this.tunnel.status(),
      shareBaseUrl: this.shareBaseUrl(),
      isPublic: !!(
        (this.tunnel && this.tunnel.publicUrl && this.tunnel.state === 'running') ||
        (this.settings.publicBaseUrl && /^https?:\/\//i.test(this.settings.publicBaseUrl))
      ),
    };
  }

  async startTunnel(providerOverride) {
    const provider = providerOverride || this.settings.tunnelProvider || 'cloudflare';
    this._tunnelWanted = true;
    clearTimeout(this._tunnelTimer);
    const st = await this.tunnel.start({
      provider,
      localPort: this.shareServer.port,
      namedToken: this.settings.cloudflareToken || '',
      customDomain: this.settings.publicBaseUrl || '',
    });
    return { ...st, shareBaseUrl: this.shareBaseUrl(), isPublic: true };
  }

  async stopTunnel() {
    this._tunnelWanted = false;
    clearTimeout(this._tunnelTimer);
    const st = await this.tunnel.stop();
    return { ...st, shareBaseUrl: this.shareBaseUrl(), isPublic: !!(this.settings.publicBaseUrl && /^https?:\/\//i.test(this.settings.publicBaseUrl)) };
  }

  /** Bring public links back by themselves after a network drop or a crash of the tunnel program. */
  _superviseTunnel() {
    const { state } = this.tunnel;
    clearTimeout(this._tunnelTimer);
    if (state === 'running') this._tunnelRetryMs = 5000;
    if (this._shuttingDown || !this._tunnelWanted || this.tunnel.proc || !['stopped', 'error'].includes(state)) return;
    this._tunnelTimer = setTimeout(() => {
      if (this._tunnelWanted && !this._shuttingDown) this.startTunnel().catch(() => {});
    }, this._tunnelRetryMs);
    this._tunnelRetryMs = Math.min(this._tunnelRetryMs * 2, 120000);
  }

  /** Give a public address that is just coming up a moment, instead of copying a local-only link. */
  async _waitForTunnel(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until && ['starting', 'downloading'].includes(this.tunnel.state)) await sleep(100);
  }

  async restartShareServer() {
    await this.shareServer.close();
    const bindHost = this.settings.shareLanAccess ? '0.0.0.0' : '127.0.0.1';
    await this.shareServer.start({ port: Number(this.settings.sharePort) || 8787, host: bindHost });
    this._writeRuntimeFile();
    return { baseUrl: this.shareBaseUrl(), port: this.shareServer.port, host: bindHost };
  }

  async setContextMenu({ enabled, scopeAll }) {
    this.saveSettings({ contextMenuEnabled: !!enabled, contextMenuScopeAll: !!scopeAll });
    if (enabled) {
      return await this._installMenu();
    }
    return await uninstallContextMenu();
  }

  async contextMenuStatus() {
    const installed = await isContextMenuInstalled();
    return {
      installed,
      enabled: !!this.settings.contextMenuEnabled,
      scopeAll: !!this.settings.contextMenuScopeAll,
      driveLetter: this.settings.driveLetter,
    };
  }

  // ---------- File & Folder Operations ----------
  // `fromDrive` marks changes that came through the mounted drive, which already knows about them.
  mkdir(vPath, { fromDrive = false } = {}) {
    const node = this.index.mkdirp(vPath);
    if (!fromDrive) this.mounter.refresh([parentOf(vPath)]);
    return node;
  }

  async deletePath(vPath, { fromDrive = false } = {}) {
    const removedFiles = this.index.remove(vPath);
    if (!removedFiles) return { ok: false };
    this.shares.handleDelete(vPath);
    this._discardParts(removedFiles.flatMap((f) => f.parts || []));
    if (!fromDrive) this.mounter.refresh([parentOf(vPath), vPath]);
    return { ok: true, deletedFiles: removedFiles.length };
  }

  async movePath(fromPath, toPath, overwrite = true, { fromDrive = false } = {}) {
    const { replacedFiles } = this.index.move(fromPath, toPath, overwrite);
    this.shares.handleMove(fromPath, toPath);
    this._discardParts(replacedFiles.flatMap((f) => f.parts || []));
    if (!fromDrive) this.mounter.refresh([parentOf(fromPath), parentOf(toPath), fromPath]);
    return { ok: true };
  }

  /** Remove messages of deleted files from Telegram, in batches, and never one that another file still uses. */
  _discardParts(parts) {
    if (!parts.length) return;
    this._deadParts.push(...parts);
    if (!this._deadPartsTimer) this._deadPartsTimer = setTimeout(() => this._flushDeadParts(), 1500);
  }

  async _flushDeadParts() {
    clearTimeout(this._deadPartsTimer);
    this._deadPartsTimer = null;
    if (!this.tg || !this._deadParts.length) return;
    const inUse = this.index.referencedParts();
    const parts = this._deadParts.filter((p) => !inUse.has(partKey(p)));
    this._deadParts = [];
    await this.tg.deleteMessages(parts).catch((e) => this.log('Cleanup warning:', e.message));
  }

  _trackTransfer(type, name, vPath, total, cancellable = true) {
    const id = crypto.randomBytes(6).toString('hex');
    const controller = new AbortController();
    const rec = {
      id, type, name, path: vPath,
      done: 0, total: Number(total) || 0,
      startedAt: Date.now(), status: 'active', error: null,
      cancellable,
      controller,
    };
    for (const [oldId, t] of this.transfers) {
      if (this.transfers.size < 100) break;
      if (t.status !== 'active') this.transfers.delete(oldId);
    }
    this.transfers.set(id, rec);
    this._emitTransfers();
    return rec;
  }

  publicTransfers() {
    return [...this.transfers.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 40)
      .map(({ controller, ...pub }) => pub);
  }

  _emitTransfers(immediate = false) {
    const send = () => {
      clearTimeout(this._transferEmitTimer);
      this._transferEmitTimer = null;
      this.emit('transfers-changed', this.publicTransfers());
    };
    if (immediate) return send();
    if (!this._transferEmitTimer) {
      this._transferEmitTimer = setTimeout(send, 250);
    }
  }

  cancelTransfer(id) {
    const t = this.transfers.get(id);
    if (!t || t.status !== 'active') return false;
    t.controller.abort();
    t.status = 'cancelled';
    this._emitTransfers(true);
    return true;
  }

  async uploadLocalFile(localPath, targetDir = '/') {
    const fileName = path.basename(localPath);
    const vPath = norm(norm(targetDir) + '/' + fileName);
    const { size } = await fs.promises.stat(localPath);
    const node = await this._upload(vPath, size, true, (onProgress, signal) =>
      this.tg.uploadLocalFile(localPath, fileName, onProgress, signal, parentOf(vPath)));
    this.mounter.refresh([parentOf(vPath)]);
    return node;
  }

  /** Upload files and whole folders, a few at a time. One bad file does not stop the rest. */
  async uploadPaths(localPaths, targetDir = '/') {
    const jobs = [];
    const failed = [];
    const add = async (localPath, dir) => {
      try {
        const stat = await fs.promises.stat(localPath);
        if (stat.isFile()) return void jobs.push({ localPath, dir });
        if (!stat.isDirectory()) return;
        const sub = norm(`${dir}/${path.basename(localPath)}`);
        this.mkdir(sub);
        for (const name of await fs.promises.readdir(localPath)) await add(path.join(localPath, name), sub);
      } catch (e) {
        failed.push({ name: path.basename(localPath), error: e.message });
      }
    };
    for (const p of localPaths || []) await add(p, norm(targetDir));

    let uploaded = 0;
    const worker = async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        try {
          await this.uploadLocalFile(job.localPath, job.dir);
          uploaded++;
        } catch (e) {
          if (!e.cancelled) failed.push({ name: path.basename(job.localPath), error: e.message });
        }
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker));
    return { uploaded, failed };
  }

  /** Upload from the mounted drive. Not cancellable here: the drive would simply send the file again. */
  async uploadStream(vPath, readable, knownSize) {
    return await this._upload(vPath, knownSize, false, (onProgress, signal) =>
      this.tg.uploadFromStream(readable, baseOf(vPath), knownSize, this.tempDir, onProgress, signal, parentOf(vPath)));
  }

  async _upload(vPath, size, cancellable, send) {
    if (!this.isTelegramOnline()) {
      const e = new Error('Not connected to Telegram');
      e.code = 'OFFLINE';
      throw e;
    }
    const name = baseOf(vPath);
    const tr = this._trackTransfer('upload', name, vPath, size, cancellable);
    try {
      const uploaded = await send((done, total) => {
        tr.done = Math.round(done);
        tr.total = Math.round(total);
        this._emitTransfers();
      }, tr.controller.signal);
      const { replaced } = this.index.putFile(vPath, {
        size: uploaded.size,
        parts: uploaded.parts,
        mime: mimeOf(name),
        enc: uploaded.encrypted || undefined,
      });
      if (replaced) this._discardParts(replaced.parts || []);
      tr.done = uploaded.size;
      tr.total = uploaded.size;
      tr.status = 'done';
      this.log(`Uploaded: ${vPath}`);
      return this.index.get(vPath);
    } catch (e) {
      tr.status = e.cancelled ? 'cancelled' : 'error';
      tr.error = e.message;
      throw e;
    } finally {
      this._emitTransfers(true);
    }
  }

  async *readFileRange(node, start, end) {
    if (!this.tg) {
      const e = new Error('Telegram client not connected');
      e.code = 'EACCES';
      throw e;
    }
    yield* this.tg.readFileRange(node, start, end);
  }

  /** Small JPEG preview made by Telegram, kept on disk after the first time. Null when there is none. */
  async thumbnail(node) {
    const part = node.parts && node.parts[0];
    if (!part || part.nonce) return null;
    const file = path.join(this.dataDir, 'thumbs', `${partKey(part).replace(/[^\w-]/g, '_')}.jpg`);
    try { return await fs.promises.readFile(file); } catch {}
    if (!this.isTelegramOnline()) return null;
    const buf = await this.tg.getThumbnail(node);
    if (buf && buf.length) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, buf);
    }
    return buf;
  }

  async downloadToLocalFile(vPath, destPath) {
    const node = this.index.get(vPath);
    if (!node || node.type !== 'file') throw new Error('File not found');
    const name = baseOf(node.path);
    const tr = this._trackTransfer('download', name, vPath, node.size);
    const ws = fs.createWriteStream(destPath);
    try {
      for await (const chunk of this.readFileRange(node, 0, node.size - 1)) {
        if (tr.controller.signal.aborted) {
          const e = new Error('Download cancelled');
          e.cancelled = true;
          throw e;
        }
        if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
        tr.done += chunk.length;
        this._emitTransfers();
      }
      await new Promise((resolve, reject) => { ws.on('error', reject); ws.end(resolve); });
      tr.done = node.size;
      tr.status = 'done';
      this._emitTransfers();
      return { ok: true, destPath };
    } catch (e) {
      ws.destroy();
      await fs.promises.unlink(destPath).catch(() => {});
      tr.status = e.cancelled ? 'cancelled' : 'error';
      tr.error = e.message;
      this._emitTransfers();
      throw e;
    }
  }

  // ---------- Share Links ----------
  buildShareInfo(vPath, opts = {}) {
    let node = this.index.get(vPath);
    // A file pasted a second ago is still on its way to Telegram; its link can be made already.
    if (!node && opts.pending) node = { path: norm(vPath), type: 'file', parts: [] };
    if (!node) throw new Error(`Not found in your drive: ${vPath}`);
    const rec = this.shares.ensureShare(node.path, node.type, opts);
    const webUrl = `${this.shareBaseUrl()}/s/${rec.token}`;
    let telegramUrl = null;
    if (node.type === 'file' && node.parts && node.parts[0]) {
      telegramUrl = telegramMessageLink(node.parts[0].chat || this.settings.channelRef, node.parts[0].msgId);
    }
    const preferredUrl = this.settings.defaultLinkType === 'telegram' && telegramUrl ? telegramUrl : webUrl;
    return {
      ...this.shares.toPublic(rec),
      name: node.path === '/' ? cleanDriveName(this.settings.volumeLabel) : baseOf(node.path),
      url: preferredUrl,
      webUrl,
      telegramUrl,
      isPublic: this.tunnelStatus().isPublic,
    };
  }

  /** Link for a file or folder clicked in Explorer. */
  async linkFromOsPath(osPath) {
    const vPath = winToVirtual(osPath, this.settings.driveLetter);
    if (!vPath) {
      throw new Error(`This item is not inside your Tele2Cloud drive (${this.settings.driveLetter}:\\).`);
    }
    const pending = !this.index.has(vPath) && await this.isPending(vPath);
    await this._waitForTunnel(6000);
    return this.buildShareInfo(vPath, { pending });
  }

  async isPending(vPath) {
    const want = norm(vPath).toLowerCase();
    return (await this.mounter.pendingUploads()).some((q) => q.name.toLowerCase() === want);
  }

  listShares() {
    const base = this.shareBaseUrl();
    return this.shares.list().map((s) => {
      const node = this.index.get(s.path);
      let telegramUrl = null;
      if (node && node.type === 'file' && node.parts && node.parts[0]) {
        telegramUrl = telegramMessageLink(node.parts[0].chat || this.settings.channelRef, node.parts[0].msgId);
      }
      return {
        ...s,
        name: s.path === '/' ? cleanDriveName(this.settings.volumeLabel) : baseOf(s.path),
        exists: !!node,
        url: `${base}/s/${s.token}`,
        telegramUrl,
      };
    });
  }

  // ---------- Index Backup ----------
  _scheduleIndexBackup() {
    // Wait for a quiet moment, but no longer than two minutes while changes keep coming.
    const now = Date.now();
    this._backupDueBy = this._backupDueBy || now + 120000;
    clearTimeout(this._backupTimer);
    this._backupTimer = setTimeout(() => {
      this._backupDueBy = null;
      if (!this.isTelegramOnline()) return this._scheduleIndexBackup();
      this.backupNow().catch((e) => this.log('Index backup warning:', e.message));
    }, Math.max(1000, Math.min(15000, this._backupDueBy - now)));
  }

  async backupNow() {
    if (!this.isTelegramOnline()) throw new Error('Not connected to Telegram');
    const chat = this.settings.channelRef;
    const msgId = await this.tg.backupIndex(this.index.toJSON());
    this.log(`Backed up the file index to Telegram (msg #${msgId})`);
    // Keep the newest few. Backups made by older versions are not touched.
    const all = [...(this.settings.backupMsgs || []), { msgId, chat }];
    const old = all.splice(0, Math.max(0, all.length - KEEP_BACKUPS));
    this.saveSettings({ backupMsgs: all });
    if (old.length) await this.tg.deleteMessages(old);
    return { ok: true, msgId };
  }
}

module.exports = { Engine };
