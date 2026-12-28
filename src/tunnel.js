'use strict';
// Public HTTPS Tunnel Manager so share links work from ANY network / ANY location worldwide
// (just like Google Drive or Dropbox) without router port forwarding.
// Supports:
//   1. Cloudflare Quick Tunnel (cloudflared) — FREE, zero account, instant https://*.trycloudflare.com
//   2. Cloudflare Named Tunnel (cloudflared + token) — permanent custom domain
//   3. ngrok (auto-detected if installed on Windows)
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const CLOUDFLARED_DL_URL = 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findInPath(exeName) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    const full = path.join(d, exeName);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function findCloudflared(binDir) {
  const candidates = [
    binDir ? path.join(binDir, 'cloudflared.exe') : '',
    path.join(__dirname, '..', 'vendor', 'cloudflared.exe'),
    path.join(process.resourcesPath || '', 'vendor', 'cloudflared.exe'),
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return findInPath('cloudflared.exe');
}

function findNgrok(binDir) {
  const candidates = [
    binDir ? path.join(binDir, 'ngrok.exe') : '',
    path.join(__dirname, '..', 'vendor', 'ngrok.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'ngrok.exe'),
    'C:\\Program Files\\ngrok\\ngrok.exe',
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return findInPath('ngrok.exe');
}

/** Follow HTTP/HTTPS redirects and download a file with progress callback. */
function downloadFile(url, destPath, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 8) return reject(new Error('Too many redirects while downloading cloudflared'));
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { headers: { 'User-Agent': 'Tele2Cloud/2.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return resolve(downloadFile(nextUrl, destPath, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers['content-length']) || 0;
      let done = 0;
      const tmp = destPath + '.download';
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const ws = fs.createWriteStream(tmp);
      res.on('data', (chunk) => {
        done += chunk.length;
        if (onProgress) onProgress(done, total);
      });
      res.on('error', (err) => { ws.destroy(); fs.unlink(tmp, () => {}); reject(err); });
      ws.on('error', (err) => { fs.unlink(tmp, () => {}); reject(err); });
      ws.on('finish', () => {
        ws.close(() => {
          fs.rename(tmp, destPath, (err) => (err ? reject(err) : resolve(destPath)));
        });
      });
      res.pipe(ws);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('Download timed out')));
  });
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 2500 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Timeout')));
  });
}

class TunnelManager {
  constructor({ binDir, log, onStatusChange }) {
    this.binDir = binDir;
    this.log = log || (() => {});
    this.onStatusChange = onStatusChange || (() => {});
    this.proc = null;
    this.provider = null;      // 'cloudflare' | 'cloudflare-named' | 'ngrok'
    this.publicUrl = null;     // e.g. https://xxxx.trycloudflare.com
    this.state = 'stopped';    // 'stopped' | 'downloading' | 'starting' | 'running' | 'error'
    this.error = null;
    this.downloadProgress = 0; // 0..100
  }

  status() {
    const cfPath = findCloudflared(this.binDir);
    const ngPath = findNgrok(this.binDir);
    return {
      state: this.state,
      running: this.state === 'running' && !!this.publicUrl,
      provider: this.provider,
      publicUrl: this.publicUrl,
      error: this.error,
      downloadProgress: this.downloadProgress,
      hasCloudflared: !!cfPath,
      cloudflaredPath: cfPath,
      hasNgrok: !!ngPath,
      ngrokPath: ngPath,
    };
  }

  _emit() {
    this.onStatusChange(this.status());
  }

  async ensureCloudflared() {
    const existing = findCloudflared(this.binDir);
    if (existing) return existing;
    const dest = path.join(this.binDir, 'cloudflared.exe');
    this.state = 'downloading';
    this.error = null;
    this.downloadProgress = 0;
    this._emit();
    this.log('Downloading official cloudflared binary for public HTTPS links...');
    await downloadFile(CLOUDFLARED_DL_URL, dest, (done, total) => {
      if (total > 0) {
        const pct = Math.min(100, Math.round((done / total) * 100));
        if (pct !== this.downloadProgress) {
          this.downloadProgress = pct;
          this._emit();
        }
      }
    });
    this.downloadProgress = 100;
    this.log(`Downloaded cloudflared to ${dest}`);
    return dest;
  }

  async start({ provider = 'cloudflare', localPort, namedToken = '', customDomain = '' }) {
    await this.stop();
    if (!localPort) throw new Error('Share server port is not active');
    this.provider = provider;
    this.error = null;
    this.publicUrl = null;
    this.state = 'starting';
    this._emit();

    try {
      if (provider === 'ngrok') {
        return await this._startNgrok(localPort);
      }
      if (provider === 'cloudflare-named') {
        return await this._startCloudflareNamed(namedToken, customDomain);
      }
      return await this._startCloudflareQuick(localPort);
    } catch (e) {
      this.state = 'error';
      this.error = e.message;
      this.publicUrl = null;
      this._emit();
      throw e;
    }
  }

  async _startCloudflareQuick(localPort) {
    const cfExe = await this.ensureCloudflared();
    this.state = 'starting';
    this._emit();

    const args = ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${localPort}`];
    this.log(`Starting Cloudflare Quick Tunnel -> http://127.0.0.1:${localPort}`);

    return await new Promise((resolve, reject) => {
      let settled = false;
      let lastLines = [];
      const proc = spawn(cfExe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = proc;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.stop();
          reject(new Error('Timed out waiting for Cloudflare public URL. ' + lastLines.slice(-2).join(' ')));
        }
      }, 45000);

      const onData = (buf) => {
        const text = buf.toString('utf8');
        for (const line of text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          lastLines.push(line);
          if (lastLines.length > 8) lastLines.shift();
          const m = /(https:\/\/[a-z0-9-]+\.trycloudflare\.com)/i.exec(line);
          if (m && !settled) {
            settled = true;
            clearTimeout(timer);
            this.publicUrl = m[1].replace(/\/+$/, '');
            this.state = 'running';
            this.error = null;
            this.log(`Public tunnel LIVE: ${this.publicUrl}`);
            this._emit();
            resolve(this.status());
          }
        }
      };

      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
      proc.on('exit', (code) => {
        if (this.proc === proc) {
          this.proc = null;
          this.publicUrl = null;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error(`cloudflared exited early (code ${code}): ${lastLines.slice(-2).join(' ')}`));
          } else if (this.state !== 'stopped') {
            this.state = 'stopped';
            this.log(`Cloudflare tunnel stopped (code ${code})`);
            this._emit();
          }
        }
      });
    });
  }

  async _startCloudflareNamed(namedToken, customDomain) {
    const token = String(namedToken || '').trim();
    const domain = String(customDomain || '').trim().replace(/\/+$/, '');
    if (!token) throw new Error('Enter your Cloudflare Tunnel Token in Settings.');
    if (!domain || !/^https?:\/\//i.test(domain)) {
      throw new Error('Enter your custom Public Base URL (e.g. https://drive.yourdomain.com).');
    }
    const cfExe = await this.ensureCloudflared();
    this.state = 'starting';
    this._emit();

    const args = ['tunnel', '--no-autoupdate', 'run', '--token', token];
    this.log(`Starting Cloudflare Named Tunnel -> ${domain}`);

    const proc = spawn(cfExe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;

    let lastErr = '';
    const onData = (buf) => {
      for (const line of buf.toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (/err|fail/i.test(line)) { lastErr = line; this.log('[cloudflared]', line); }
        if (/Registered tunnel connection/i.test(line) && this.state === 'starting') {
          this.publicUrl = domain;
          this.state = 'running';
          this.log(`Named tunnel LIVE: ${domain}`);
          this._emit();
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.publicUrl = null;
        this.state = code === 0 ? 'stopped' : 'error';
        this.error = code === 0 ? null : (`cloudflared exited (${code}) ${lastErr}`);
        this._emit();
      }
    });

    for (let i = 0; i < 30; i++) {
      if (this.state === 'running') return this.status();
      if (!this.proc) throw new Error(this.error || 'Named tunnel failed to start.');
      await sleep(500);
    }
    this.publicUrl = domain;
    this.state = 'running';
    this._emit();
    return this.status();
  }

  async _startNgrok(localPort) {
    const ngExe = findNgrok(this.binDir);
    if (!ngExe) throw new Error('ngrok.exe not found. Choose Cloudflare Quick Tunnel or install ngrok.');
    this.log(`Starting ngrok tunnel -> http://127.0.0.1:${localPort}`);
    const proc = spawn(ngExe, ['http', `http://127.0.0.1:${localPort}`, '--log=stdout'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;

    let lastLine = '';
    const onData = (buf) => {
      const s = buf.toString('utf8').trim();
      if (s) lastLine = s.split(/\r?\n/).pop();
      const m = /url=(https:\/\/[^\s]+)/i.exec(s);
      if (m && this.state === 'starting') {
        this.publicUrl = m[1].replace(/\/+$/, '');
        this.state = 'running';
        this.error = null;
        this.log(`ngrok tunnel LIVE: ${this.publicUrl}`);
        this._emit();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.publicUrl = null;
        if (this.state !== 'stopped') {
          this.state = 'error';
          this.error = `ngrok exited (code ${code}). ${lastLine}`;
          this._emit();
        }
      }
    });

    // Poll ngrok local API (4040) as well
    for (let i = 0; i < 40; i++) {
      if (this.state === 'running') return this.status();
      if (!this.proc) {
        throw new Error(this.error || `ngrok failed to start. Make sure your ngrok authtoken is configured or use Cloudflare Quick Tunnel (no account required). ${lastLine}`);
      }
      try {
        const data = await fetchJson('http://127.0.0.1:4040/api/tunnels');
        const httpsTunnel = (data.tunnels || []).find((t) => /^https:\/\//i.test(t.public_url));
        if (httpsTunnel) {
          this.publicUrl = httpsTunnel.public_url.replace(/\/+$/, '');
          this.state = 'running';
          this.error = null;
          this.log(`ngrok tunnel LIVE: ${this.publicUrl}`);
          this._emit();
          return this.status();
        }
      } catch {}
      await sleep(500);
    }

    await this.stop();
    throw new Error('Timed out waiting for ngrok public URL. Check ngrok auth or use Cloudflare Quick Tunnel.');
  }

  async stop() {
    this.state = 'stopped';
    this.publicUrl = null;
    this.error = null;
    const p = this.proc;
    this.proc = null;
    if (p) {
      try { p.kill('SIGTERM'); } catch {}
      await sleep(300);
      try { if (p.exitCode === null) p.kill('SIGKILL'); } catch {}
    }
    this._emit();
    return this.status();
  }
}

module.exports = { TunnelManager, findCloudflared, findNgrok };
