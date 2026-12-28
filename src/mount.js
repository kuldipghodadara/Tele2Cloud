'use strict';
// Mounts the local WebDAV server as a real Windows drive letter (e.g. T:\).
// Primary: rclone + WinFsp with a persistent disk cache (instant paste, instant re-open, offline reads).
// Fallback: Windows native WebDAV client (net use) if WinFsp/rclone is unavailable.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { DEFAULT_DRIVE_NAME } = require('./utils');

// rclone names its cache folder after the remote. A fixed name keeps the cache (and any upload still
// waiting in it) valid across restarts; the port and token change every time, so they go in the config.
const REMOTE = 'tele2cloud';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function winfspInstalled() {
  return [
    'C:\\Program Files (x86)\\WinFsp\\bin\\winfsp-x64.dll',
    'C:\\Program Files\\WinFsp\\bin\\winfsp-x64.dll',
  ].some((p) => fs.existsSync(p));
}

/** Auto-detect rclone.exe in vendor/, PATH, or a Tele2Drive install. */
function findRclone(customPath) {
  const candidates = [];
  if (customPath) candidates.push(customPath);
  candidates.push(
    path.join(__dirname, '..', 'vendor', 'rclone.exe'),
    path.join(process.resourcesPath || '', 'vendor', 'rclone.exe'),
    'D:\\Application\\Tele2Drive Public\\resources\\vendor\\rclone.exe',
    'C:\\Program Files\\rclone\\rclone.exe',
    'C:\\rclone\\rclone.exe',
  );
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(dir, 'rclone.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Async check whether a drive letter is occupied (never use sync fs calls on our own virtual drive!). */
function driveExists(letter) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(true), 2500);
    fs.promises.access(`${letter}:\\`).then(
      () => finish(true),
      (e) => finish(e && e.code !== 'ENOENT')
    );
  });
}

async function freeDriveLetters(preferCurrent) {
  const letters = [];
  for (let c = 68; c <= 90; c++) letters.push(String.fromCharCode(c)); // D..Z
  const used = await Promise.all(letters.map((L) => (L === preferCurrent ? false : driveExists(L))));
  return letters.filter((L, i) => !used[i]);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function run(cmd, args, env = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout) + String(stderr) });
    });
  });
}

/** rclone arguments, kept in one place so tests can run the same settings on any system. */
function rcloneArgs({ target, label, useCache, cacheSizeGB, cacheDir, confPath, rcPort }) {
  return [
    'mount', `${REMOTE}:`, target,
    `--config=${confPath}`,
    `--cache-dir=${cacheDir}`,
    `--temp-dir=${path.join(cacheDir, 'tmp')}`,
    ...(useCache
      ? [
          // Pasting finishes at disk speed and uploads in the background; opened files stay on disk.
          '--vfs-cache-mode=full',
          `--vfs-cache-max-size=${cacheSizeGB || 10}G`,
          '--vfs-cache-max-age=720h',
          '--vfs-write-back=1s',
          '--vfs-fast-fingerprint',
          '--vfs-cache-poll-interval=30s',
        ]
      : ['--vfs-cache-mode=off']),
    // Small first read for thumbnails and headers, growing quickly for whole-file reads.
    '--vfs-read-chunk-size=1M',
    '--vfs-read-chunk-size-limit=128M',
    '--buffer-size=1M',
    // Folder listings are kept in memory. They cannot go stale: the drive is the only other writer,
    // and refresh() below tells rclone about every change made from the app.
    '--dir-cache-time=24h',
    '--attr-timeout=1s',
    '--poll-interval=0',
    '--timeout=60s',
    '--contimeout=5s',
    '--low-level-retries=3',
    '--retries=1',
    '--transfers=4',
    '--no-checksum',
    `--volname=${label || DEFAULT_DRIVE_NAME}`,
    ...(process.platform === 'win32' ? ['-o', 'FileSystemName=Tele2Cloud'] : []),
    '--rc',
    `--rc-addr=127.0.0.1:${rcPort}`,
    '--log-level=NOTICE',
  ];
}

class DriveMounter {
  constructor({ cacheDir, log }) {
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.proc = null;
    this.mode = null;
    this.letter = null;
    this.rc = null; // { port, auth } remote control of the running rclone
    this.onUnexpectedExit = null;
    this._refreshDirs = new Set();
    this._refreshTimer = null;
  }

  status(customRclonePath) {
    const rclone = findRclone(customRclonePath);
    return {
      mounted: !!this.letter,
      letter: this.letter,
      mode: this.mode,
      rclonePath: rclone,
      hasRclone: !!rclone,
      hasWinFsp: winfspInstalled(),
    };
  }

  async mount({ letter, port, token, label, useCache = true, cacheSizeGB = 10, customRclonePath }) {
    const L = String(letter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
    // Check a new letter before giving up the current drive.
    if (L !== this.letter) {
      if (await driveExists(L) && !(!this.letter && await this._freeLeftover(L))) {
        throw new Error(`Drive ${L}: is already in use. Please choose a different drive letter.`);
      }
    }
    if (this.letter) {
      const previous = this.letter;
      await this.unmount();
      for (let i = 0; previous === L && i < 50 && await driveExists(L); i++) await sleep(100);
    }
    const rclone = findRclone(customRclonePath);
    if (rclone && winfspInstalled()) {
      return await this._mountRclone({ rclone, letter: L, port, token, label, useCache, cacheSizeGB });
    }
    this.log('rclone or WinFsp missing, falling back to Windows native WebDAV (net use).');
    return await this._mountNetUse({ letter: L, port });
  }

  /**
   * A crash (or quitting a 1.x version) can leave rclone running and holding the letter. Stop it if it
   * uses our own cache folder, so it can only be ours. Returns true when the letter became free.
   */
  async _freeLeftover(letter) {
    if (process.platform !== 'win32') return false;
    const script = "Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" | "
      + 'Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:T2C_CACHE) } | '
      + 'ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }';
    const { out } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { T2C_CACHE: this.cacheDir });
    if (!out.trim()) return false;
    this.log('Stopped a drive process left over from a previous run.');
    for (let i = 0; i < 30; i++) {
      if (!(await driveExists(letter))) return true;
      await sleep(100);
    }
    return false;
  }

  _writeConf(port, token) {
    fs.mkdirSync(path.join(this.cacheDir, 'tmp'), { recursive: true });
    const conf = path.join(this.cacheDir, 'rclone.conf');
    fs.writeFileSync(conf, [
      `[${REMOTE}]`, 'type = webdav', `url = http://127.0.0.1:${port}/`, 'vendor = other', `bearer_token = ${token}`, '',
    ].join('\n'), { encoding: 'utf8', mode: 0o600 });
    return conf;
  }

  async _mountRclone({ rclone, letter, port, token, label, useCache, cacheSizeGB }) {
    const confPath = this._writeConf(port, token);
    const rcPort = await freePort();
    const rcPass = crypto.randomBytes(18).toString('hex');
    const args = rcloneArgs({ target: `${letter}:`, label, useCache, cacheSizeGB, cacheDir: this.cacheDir, confPath, rcPort });

    this.log(`Mounting ${letter}: (${useCache ? 'with disk cache' : 'direct, no disk cache'})...`);
    const startedAt = Date.now();
    const tmpDir = path.join(this.cacheDir, 'tmp');
    const proc = spawn(rclone, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir, RCLONE_RC_USER: REMOTE, RCLONE_RC_PASS: rcPass },
    });
    this.proc = proc;
    this.rc = { port: rcPort, auth: 'Basic ' + Buffer.from(`${REMOTE}:${rcPass}`).toString('base64') };

    let lastErr = '';
    const noise = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common|doesn't support modtime|Serving remote control/i;
    const onData = (buf) => {
      for (const line of buf.toString().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (noise.test(line)) continue;
        lastErr = line;
        this.log('[rclone]', line);
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);

    let exited = false;
    const onGone = (code) => {
      if (exited) return;
      exited = true;
      this.log(`rclone exited with code ${code}`);
      if (this.proc !== proc) return; // unmount() or a newer mount already took over
      const wasMounted = !!this.letter;
      this.proc = null;
      this.mode = null;
      this.letter = null;
      this.rc = null;
      if (wasMounted && this.onUnexpectedExit) this.onUnexpectedExit(code);
    };
    proc.on('error', (e) => { lastErr = e.message; onGone(-1); });
    proc.on('exit', onGone);

    while (Date.now() - startedAt < 25000) {
      if (exited) throw new Error(`Could not mount ${letter}: ${lastErr}`);
      if (await driveExists(letter)) {
        if (this.proc !== proc) throw new Error('Mount was cancelled.');
        this.mode = 'rclone';
        this.letter = letter;
        this.log(`Mounted ${letter}:\\ in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
        return { mode: 'rclone', letter };
      }
      await sleep(100);
    }

    await this.unmount();
    throw new Error(`Timed out waiting for ${letter}: to mount. ${lastErr}`);
  }

  async _mountNetUse({ letter, port }) {
    await run('sc', ['start', 'WebClient']);
    const r = await run('net', ['use', `${letter}:`, `http://127.0.0.1:${port}/`, '/persistent:no']);
    if (!r.ok) {
      throw new Error(`Native mount failed: ${r.out.trim()}. Install WinFsp + rclone for full drive support.`);
    }
    this.mode = 'netuse';
    this.letter = letter;
    return { mode: 'netuse', letter };
  }

  // ---------- rclone remote control ----------
  _rc(command, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.rc) return reject(new Error('Drive is not mounted'));
      const body = JSON.stringify(params);
      const req = http.request({
        host: '127.0.0.1',
        port: this.rc.port,
        path: `/${command}`,
        method: 'POST',
        headers: { Authorization: this.rc.auth, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 5000,
      }, (res) => {
        let out = '';
        res.on('data', (c) => { out += c; });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`rclone ${command}: HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(out || '{}')); } catch (e) { reject(e); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('rclone did not answer')));
      req.end(body);
    });
  }

  /** Tell the drive that folders changed from the app side, so Explorer shows it right away. */
  refresh(dirs) {
    if (!this.rc) return;
    for (const d of dirs) this._refreshDirs.add(String(d).replace(/^\/+/, ''));
    if (this._refreshTimer) return;
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      const list = [...this._refreshDirs];
      this._refreshDirs.clear();
      const params = {};
      // Too many folders at once, or the root itself: drop the whole listing cache instead.
      if (list.length <= 50 && !list.includes('')) list.forEach((d, i) => { params[`dir${i || ''}`] = d; });
      this._rc('vfs/forget', params).catch((e) => this.log('Drive refresh skipped:', e.message));
    }, 150);
  }

  /** Files pasted into the drive that are not on Telegram yet: [{ id, name: '/Docs/a.pdf', size, uploading }]. */
  async pendingUploads() {
    if (!this.rc) return [];
    try {
      const { queue } = await this._rc('vfs/queue');
      return (queue || []).map((q) => ({
        id: q.id, name: '/' + String(q.name).replace(/^\/+/, ''), size: Number(q.size) || 0, uploading: !!q.uploading,
      }));
    } catch {
      return [];
    }
  }

  /** Retry waiting uploads now instead of after rclone's back-off (used when the internet returns). */
  async retryUploads() {
    for (const q of await this.pendingUploads()) {
      if (!q.uploading) await this._rc('vfs/queue-set-expiry', { id: q.id, expiry: 0 }).catch(() => {});
    }
  }

  /**
   * Versions before 2.0 started a new cache folder on every launch and never reused or removed the old
   * ones. Delete those that rclone recorded as fully uploaded; keep anything with a pending or unreadable file.
   */
  async cleanOldCaches() {
    const fsp = fs.promises;
    const result = { removed: 0, kept: [] };
    const dirs = await fsp.readdir(path.join(this.cacheDir, 'vfs')).catch(() => []);
    for (const dir of dirs) {
      if (dir === REMOTE) continue;
      const data = path.join(this.cacheDir, 'vfs', dir);
      const meta = path.join(this.cacheDir, 'vfsMeta', dir);
      if (await this._allUploaded(data, meta)) {
        await fsp.rm(data, { recursive: true, force: true }).catch(() => {});
        await fsp.rm(meta, { recursive: true, force: true }).catch(() => {});
        result.removed++;
      } else {
        result.kept.push(data);
      }
    }
    return result;
  }

  async _allUploaded(dataDir, metaDir) {
    const fsp = fs.promises;
    try {
      for (const e of await fsp.readdir(dataDir, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const rel = path.relative(dataDir, path.join(e.parentPath || e.path, e.name));
        const info = JSON.parse(await fsp.readFile(path.join(metaDir, rel), 'utf8'));
        if (info.Dirty !== false) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async unmount() {
    clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    this._refreshDirs.clear();
    if (this.mode === 'netuse' && this.letter) {
      await run('net', ['use', `${this.letter}:`, '/delete', '/yes']);
    }
    const p = this.proc;
    this.proc = null; // marks the exit as intentional
    this.mode = null;
    this.letter = null;
    this.rc = null;
    if (p && p.exitCode === null) {
      const gone = new Promise((r) => p.once('exit', r));
      try { p.kill('SIGTERM'); } catch {}
      await Promise.race([gone, sleep(3000)]);
      if (p.exitCode === null && p.signalCode === null) { try { p.kill('SIGKILL'); } catch {} }
    }
  }
}

module.exports = { DriveMounter, rcloneArgs, REMOTE, findRclone, winfspInstalled, freeDriveLetters, driveExists };
