'use strict';
// Share Link HTTP server (/s/<token>) + loopback-only Windows Explorer shell API (/api/shell/*).
// Anyone with a valid share link can preview images/videos/audio/PDF/text, browse shared folders,
// and download files in a web browser — just like Google Drive or Dropbox!
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const {
  norm, baseOf, mimeOf, fileCategory, isPreviewable,
  formatBytes, contentDisposition, escHtml,
} = require('./utils');

const PAGE_STYLE = `
:root{color-scheme:light dark;--bg:#f4f7fb;--card:#fff;--line:#dde5ef;--text:#142033;--muted:#5b6b82;--accent:#1467e0;--accent-h:#0f56bf;--on-accent:#fff;--stage:#e9eff7;--danger:#c0362c;}
@media(prefers-color-scheme:dark){:root{--bg:#0d141f;--card:#151f2e;--line:#263449;--text:#e8eef7;--muted:#93a4bc;--accent:#4cb4ff;--accent-h:#76c6ff;--on-accent:#06182b;--stage:#0a101a;--danger:#ff8f85;}}
*{box-sizing:border-box;margin:0;padding:0;}
body{font:15px/1.5 'Segoe UI Variable Text','Segoe UI',system-ui,-apple-system,Roboto,sans-serif;background:var(--bg);color:var(--text);min-height:100vh;display:flex;flex-direction:column;}
header{background:var(--card);border-bottom:1px solid var(--line);padding:12px 24px;display:flex;align-items:center;justify-content:space-between;gap:12px;}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;font-size:17px;}
.brand img{width:30px;height:30px;}
.actions{display:flex;gap:8px;align-items:center;}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:38px;padding:7px 16px;border-radius:9px;border:1px solid var(--line);background:var(--card);color:var(--text);font:inherit;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;white-space:nowrap;}
.btn:hover{border-color:var(--accent);}
.btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);}
.btn-primary:hover{background:var(--accent-h);}
.btn-small{min-height:32px;padding:4px 12px;font-size:13px;}
a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px;}
main{flex:1;max-width:1040px;width:100%;margin:0 auto;padding:28px 20px;}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden;}
.card-head{padding:18px 22px;border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;}
.title{font-size:19px;font-weight:650;word-break:break-word;}
.meta{font-size:13.5px;color:var(--muted);margin-top:4px;}
.preview{background:var(--stage);display:flex;align-items:center;justify-content:center;padding:20px;min-height:280px;}
.preview img{max-width:100%;max-height:72vh;border-radius:8px;object-fit:contain;}
.preview video{width:100%;max-height:72vh;border-radius:8px;background:#000;}
.preview audio{width:100%;max-width:560px;}
.preview iframe{width:100%;height:74vh;border:0;border-radius:8px;background:#fff;}
.preview pre{width:100%;max-height:70vh;overflow:auto;padding:4px;font:13px/1.55 'Cascadia Mono',Consolas,monospace;text-align:left;white-space:pre-wrap;word-break:break-word;}
.placeholder{text-align:center;color:var(--muted);}
.placeholder .btn{margin-top:18px;}
.crumbs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13.5px;color:var(--muted);margin-top:4px;}
.crumbs a{color:var(--accent);text-decoration:none;}
.crumbs a:hover{text-decoration:underline;}
table{width:100%;border-collapse:collapse;}
th,td{padding:11px 22px;text-align:left;border-bottom:1px solid var(--line);font-size:14.5px;}
th{font-size:13px;font-weight:600;color:var(--muted);}
td.num{color:var(--muted);font-variant-numeric:tabular-nums;white-space:nowrap;}
td.act{text-align:right;}
tr:last-child td{border-bottom:0;}
tbody tr:hover td{background:var(--stage);}
.item{color:var(--text);text-decoration:none;display:inline-flex;align-items:center;gap:10px;font-weight:550;word-break:break-word;}
.item:hover{color:var(--accent);}
.note{max-width:440px;margin:72px auto;padding:34px;text-align:center;}
.note h1{font-size:20px;font-weight:650;margin-bottom:6px;}
input[type=password]{width:100%;padding:10px 13px;margin:16px 0 12px;border-radius:9px;border:1px solid var(--line);background:var(--bg);color:var(--text);font:inherit;}
.note .btn{width:100%;}
.err{color:var(--danger);font-size:14px;margin-bottom:10px;}
@media(max-width:640px){.hide-sm{display:none;}header{padding:10px 14px;}main{padding:14px 10px;}th,td{padding:11px 14px;}}
`;

const LOGO = `data:image/svg+xml;base64,${fs.readFileSync(path.join(__dirname, '..', 'assets', 'logo.svg')).toString('base64')}`;

function layoutPage(title, bodyHtml, actionsHtml = '', headHtml = '') {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${escHtml(title)} - Tele2Cloud</title><link rel="icon" href="${LOGO}">${headHtml}<style>${PAGE_STYLE}</style></head><body>`
    + `<header><span class="brand"><img src="${LOGO}" alt="">Tele2Cloud</span>`
    + `<div class="actions">${actionsHtml}</div></header>`
    + `<main>${bodyHtml}</main></body></html>`;
}

function notePage(title, text, headHtml = '') {
  return layoutPage(title, `<div class="card note"><h1>${escHtml(title)}</h1><p class="meta">${escHtml(text)}</p></div>`, '', headHtml);
}

function catIcon(name, isDir) {
  if (isDir) return '&#128193;';
  const c = fileCategory(name);
  if (c === 'image') return '&#128444;';
  if (c === 'video') return '&#127916;';
  if (c === 'audio') return '&#127925;';
  if (c === 'pdf') return '&#128213;';
  if (c === 'document') return '&#128196;';
  if (c === 'text') return '&#128221;';
  if (c === 'archive') return '&#128230;';
  return '&#128206;';
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function parseFormBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c.toString('utf8');
      if (body.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        if ((req.headers['content-type'] || '').includes('application/json')) {
          return resolve(JSON.parse(body || '{}'));
        }
        const params = new URLSearchParams(body);
        const obj = {};
        for (const [k, v] of params.entries()) obj[k] = v;
        resolve(obj);
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/** Requests relayed by the public tunnel also arrive from loopback, but carry the public host name. */
function isLocalRequest(req) {
  return isLoopback(req.socket.remoteAddress) && /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || '')
    && !req.headers['x-forwarded-for'] && !req.headers['cf-connecting-ip'];
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

class ShareServer {
  constructor({ engine, shellToken, onShellAction, log }) {
    this.engine = engine;
    this.shellToken = shellToken || crypto.randomBytes(24).toString('hex');
    this.onShellAction = onShellAction || (() => {});
    this.log = log || (() => {});
    this.server = null;
    this.port = 0;
    this.bindHost = '0.0.0.0';
    this.cookieSecret = crypto.randomBytes(32);
  }

  _signUnlockCookie(token) {
    return crypto.createHmac('sha256', this.cookieSecret).update(token).digest('hex');
  }

  start({ port = 8787, host = '0.0.0.0' } = {}) {
    return new Promise((resolve, reject) => {
      const tryListen = (p) => {
        const server = http.createServer((req, res) => {
          this._handle(req, res).catch((e) => {
            this.log('ShareServer error:', e && (e.stack || e.message));
            if (!res.destroyed && !res.writableEnded) {
              // Headers already out means a cut-off file: break the connection so it is not taken as complete.
              if (res.headersSent) return res.destroy();
              res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Internal server error');
            }
          });
        });
        server.timeout = 0;
        server.requestTimeout = 0;
        server.once('error', (err) => {
          if (err.code === 'EADDRINUSE' && p !== 0) {
            this.log(`Share port ${p} in use, picking a free port...`);
            tryListen(0);
          } else {
            reject(err);
          }
        });
        server.listen(p, host, () => {
          this.server = server;
          this.port = server.address().port;
          this.bindHost = host;
          this.log(`Share server listening on http://${host}:${this.port}`);
          resolve({ port: this.port, host });
        });
      };
      tryListen(port);
    });
  }

  close() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
      this.server.closeAllConnections();
      this.server = null;
    });
  }

  _json(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  _html(res, status, html) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    res.end(html);
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const pathname = u.pathname;

    // 1. Loopback-only shell integration API (called by Windows Explorer right-click menu)
    if (pathname.startsWith('/api/shell/')) {
      if (!isLocalRequest(req)) return this._json(res, 403, { error: 'Loopback only' });
      const auth = req.headers['x-tele2cloud-token'] || '';
      if (!safeEqual(auth, this.shellToken)) {
        return this._json(res, 401, { error: 'Unauthorized' });
      }
      return await this._handleShellApi(pathname, u, req, res);
    }

    // 2. Previews and thumbnails for the app window (signed, this PC only, never creates a share link)
    const local = /^\/local\/([0-9a-f]{64})\/(raw|thumb)$/.exec(pathname);
    if (local) {
      const vPath = norm(u.searchParams.get('path') || '');
      if (!isLocalRequest(req) || !safeEqual(local[1], this._signPath(vPath))) {
        return this._json(res, 403, { error: 'Forbidden' });
      }
      return await this._handleLocal(local[2], vPath, req, res);
    }

    // 3. Share links (/s/<token> and /s/<token>/raw)
    const m = /^\/s\/([A-Za-z0-9_-]+)(\/(raw|unlock))?\/?$/.exec(pathname);
    if (m) {
      const token = m[1];
      const sub = m[3] || '';
      return await this._handleShare(token, sub, u, req, res);
    }

    if (pathname === '/' || pathname === '/health') {
      return this._html(res, 200, notePage('Tele2Cloud links', 'Open the full link you received to see the shared file or folder.'));
    }
    this._html(res, 404, notePage('Page not found', 'This link does not exist or has been removed.'));
  }

  _signPath(vPath) {
    return crypto.createHmac('sha256', this.shellToken).update('local:' + vPath).digest('hex');
  }

  /** URL the app window can load a file from. kind: 'raw' or 'thumb'. */
  localUrl(vPath, kind) {
    const p = norm(vPath);
    return `http://127.0.0.1:${this.port}/local/${this._signPath(p)}/${kind}?path=${encodeURIComponent(p)}`;
  }

  async _handleLocal(kind, vPath, req, res) {
    const node = this.engine.index.get(vPath);
    if (!node || node.type !== 'file') return this._json(res, 404, { error: 'Not found' });
    // The URL is an unguessable signature, so the app's file:// page may read it.
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (kind === 'raw') return await this._streamFile(req, res, node, null, false);
    const buf = await this.engine.thumbnail(node).catch(() => null);
    if (!buf) return this._json(res, 404, { error: 'No thumbnail' });
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400' });
    res.end(buf);
  }

  async _handleShellApi(pathname, u, req, res) {
    const body = req.method === 'POST' ? await parseFormBody(req) : {};
    const targetPath = body.path || u.searchParams.get('path') || '';

    if (pathname === '/api/shell/ping') {
      return this._json(res, 200, { ok: true, driveLetter: this.engine.settings.driveLetter });
    }

    if (pathname === '/api/shell/copy-link') {
      try {
        const link = await this.engine.linkFromOsPath(targetPath);
        this.onShellAction({ action: 'copy-link', osPath: targetPath, link });
        return this._json(res, 200, { ok: true, ...link });
      } catch (e) {
        this.onShellAction({ action: 'copy-link', osPath: targetPath, error: e.message });
        return this._json(res, 400, { ok: false, error: e.message });
      }
    }

    if (pathname === '/api/shell/open') {
      this.onShellAction({ action: 'open', osPath: targetPath });
      return this._json(res, 200, { ok: true });
    }

    if (pathname === '/api/shell/share') {
      this.onShellAction({ action: 'share', osPath: targetPath });
      return this._json(res, 200, { ok: true });
    }

    return this._json(res, 404, { ok: false, error: 'Unknown shell action' });
  }

  async _handleShare(token, sub, u, req, res) {
    const rec = this.engine.shares.getByToken(token);
    if (!rec) return this._html(res, 404, notePage('Link not found', 'This link was removed or never existed.'));
    if (this.engine.shares.isExpired(rec)) {
      return this._html(res, 410, notePage('Link expired', 'Ask the owner for a new link.'));
    }

    // Check optional password protection
    if (rec.passwordHash) {
      if (sub === 'unlock' && req.method === 'POST') {
        const body = await parseFormBody(req);
        if (this.engine.shares.verifyPassword(rec, body.password || '')) {
          const sig = this._signUnlockCookie(token);
          res.writeHead(302, {
            Location: `/s/${token}` + (u.search || ''),
            'Set-Cookie': `td_unlock_${token}=${encodeURIComponent(sig)}; Path=/s/${token}; HttpOnly; SameSite=Lax`,
          });
          return res.end();
        }
        return this._renderPasswordGate(res, token, u.search, 'Incorrect password. Please try again.');
      }
      const cookies = parseCookies(req.headers.cookie);
      const expected = this._signUnlockCookie(token);
      if (!safeEqual(cookies[`td_unlock_${token}`] || '', expected)) {
        return this._renderPasswordGate(res, token, u.search, '');
      }
    }

    const rootNode = this.engine.index.get(rec.path);
    if (!rootNode) {
      if (await this.engine.isPending(rec.path)) {
        return this._html(res, 200, notePage('Still uploading', 'The owner just added this file. This page opens it as soon as the upload finishes.', '<meta http-equiv="refresh" content="5">'));
      }
      return this._html(res, 404, notePage('No longer available', 'The shared file or folder was deleted.'));
    }

    // Sub-path resolution strictly confined inside rootNode
    const relParam = u.searchParams.get('p') || '';
    let targetNode = rootNode;
    let relPath = '';
    if (rootNode.type === 'dir' && relParam) {
      const cleanRel = norm('/' + relParam).slice(1);
      const fullPath = cleanRel ? norm(rootNode.path + '/' + cleanRel) : rootNode.path;
      const rootPrefix = rootNode.path === '/' ? '/' : rootNode.path + '/';
      if (fullPath !== rootNode.path && !fullPath.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
        return this._html(res, 403, notePage('Not available', 'This path is not part of the shared folder.'));
      }
      targetNode = this.engine.index.get(fullPath);
      if (!targetNode) {
        return this._html(res, 404, notePage('Not found', 'This item is no longer in the shared folder.'));
      }
      relPath = cleanRel;
    }

    // Raw file stream / download
    if (sub === 'raw') {
      if (targetNode.type !== 'file') {
        res.writeHead(400);
        return res.end('Cannot stream a folder');
      }
      const forceDl = u.searchParams.get('download') === '1';
      if (forceDl && rec.allowDownload === false) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Downloads are disabled for this link');
      }
      return await this._streamFile(req, res, targetNode, rec, forceDl);
    }

    // Render folder view
    if (targetNode.type === 'dir') {
      this.engine.shares.recordView(token);
      return this._renderFolder(res, rec, rootNode, targetNode, relPath);
    }

    // Render file preview page
    this.engine.shares.recordView(token);
    return await this._renderFilePage(res, rec, targetNode, relPath);
  }

  _renderPasswordGate(res, token, search, errMsg) {
    this._html(res, 401, layoutPage('Password required', `
      <div class="card note">
        <h1>Password required</h1>
        <p class="meta">Enter the password you got from the owner.</p>
        <form method="POST" action="/s/${escHtml(token)}/unlock${escHtml(search || '')}">
          <input type="password" name="password" aria-label="Password" autofocus required>
          ${errMsg ? `<div class="err" role="alert">${escHtml(errMsg)}</div>` : ''}
          <button type="submit" class="btn btn-primary">Open</button>
        </form>
      </div>
    `));
  }

  _renderFolder(res, rec, rootNode, dirNode, relPath) {
    const items = this.engine.index.list(dirNode.path) || [];
    const rootName = rootNode.path === '/' ? this.engine.settings.volumeLabel : baseOf(rootNode.path);
    const crumbs = [`<a href="/s/${escHtml(rec.token)}">${escHtml(rootName)}</a>`];
    if (relPath) {
      const segs = relPath.split('/').filter(Boolean);
      let acc = '';
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg;
        crumbs.push(`<span>/</span><a href="/s/${escHtml(rec.token)}?p=${encodeURIComponent(acc)}">${escHtml(seg)}</a>`);
      }
    }

    const rows = items.map((item) => {
      const name = baseOf(item.path);
      const itemRel = relPath ? `${relPath}/${name}` : name;
      const href = `/s/${encodeURIComponent(rec.token)}?p=${encodeURIComponent(itemRel)}`;
      const dlHref = `/s/${encodeURIComponent(rec.token)}/raw?p=${encodeURIComponent(itemRel)}&download=1`;
      const sizeStr = item.type === 'dir' ? '' : formatBytes(item.size);
      const modStr = item.mtime ? new Date(item.mtime).toLocaleDateString() : '';
      const actionCell = item.type === 'file' && rec.allowDownload !== false
        ? `<a class="btn btn-small" href="${dlHref}">Download</a>`
        : '';
      return `<tr>
        <td><a class="item" href="${href}"><span>${catIcon(name, item.type === 'dir')}</span><span>${escHtml(name)}</span></a></td>
        <td class="hide-sm num">${escHtml(sizeStr)}</td>
        <td class="hide-sm num">${escHtml(modStr)}</td>
        <td class="act">${actionCell}</td>
      </tr>`;
    }).join('');

    const emptyRow = items.length ? '' : `<tr><td colspan="4" class="num">This folder is empty.</td></tr>`;

    this._html(res, 200, layoutPage(baseOf(dirNode.path) || rootName, `
      <div class="card">
        <div class="card-head">
          <div>
            <div class="title">${catIcon('', true)} ${escHtml(baseOf(dirNode.path) || rootName)}</div>
            <div class="crumbs">${crumbs.join(' ')}</div>
          </div>
          <div class="meta">${items.length} item${items.length === 1 ? '' : 's'}</div>
        </div>
        <table>
          <thead><tr><th>Name</th><th class="hide-sm">Size</th><th class="hide-sm">Modified</th><th></th></tr></thead>
          <tbody>${rows}${emptyRow}</tbody>
        </table>
      </div>
    `));
  }

  async _renderFilePage(res, rec, fileNode, relPath) {
    const name = baseOf(fileNode.path);
    const q = relPath ? `?p=${encodeURIComponent(relPath)}` : '';
    const rawUrl = `/s/${encodeURIComponent(rec.token)}/raw${q}`;
    const dlUrl = `/s/${encodeURIComponent(rec.token)}/raw${q ? q + '&download=1' : '?download=1'}`;
    const cat = fileCategory(name);
    const canPreview = isPreviewable(name);

    let previewHtml = '';
    if (cat === 'image') {
      previewHtml = `<div class="preview"><img src="${rawUrl}" alt="${escHtml(name)}"></div>`;
    } else if (cat === 'video') {
      previewHtml = `<div class="preview"><video controls preload="metadata" src="${rawUrl}"></video></div>`;
    } else if (cat === 'audio') {
      previewHtml = `<div class="preview"><audio controls src="${rawUrl}"></audio></div>`;
    } else if (cat === 'pdf') {
      previewHtml = `<div class="preview"><iframe src="${rawUrl}"></iframe></div>`;
    } else if (cat === 'text' && (Number(fileNode.size) || 0) <= 512 * 1024) {
      let text = '';
      try {
        const chunks = [];
        for await (const c of this.engine.readFileRange(fileNode, 0, 512 * 1024 - 1)) chunks.push(c);
        text = Buffer.concat(chunks).toString('utf8');
      } catch (e) {
        text = 'Preview unavailable: ' + e.message;
      }
      previewHtml = `<div class="preview"><pre>${escHtml(text)}</pre></div>`;
    } else {
      previewHtml = `<div class="preview"><div class="placeholder">`
        + `<p>${canPreview ? 'This file is too large to show here.' : 'This file type cannot be shown in the browser.'}</p>`
        + (rec.allowDownload !== false ? `<a class="btn btn-primary" href="${dlUrl}">Download file</a>` : '')
        + `</div></div>`;
    }

    const backBtn = relPath
      ? `<a class="btn" href="/s/${encodeURIComponent(rec.token)}${path.posix.dirname(relPath) !== '.' ? '?p=' + encodeURIComponent(path.posix.dirname(relPath)) : ''}">&larr; Folder</a>`
      : '';
    const dlBtn = rec.allowDownload !== false
      ? `<a class="btn btn-primary" href="${dlUrl}">Download</a>`
      : '';

    this._html(res, 200, layoutPage(name, `
      <div class="card">
        <div class="card-head">
          <div>
            <div class="title">${catIcon(name, false)} ${escHtml(name)}</div>
            <div class="meta">${escHtml(formatBytes(fileNode.size))} &bull; ${escHtml(mimeOf(name).split(';')[0])} &bull; Modified ${escHtml(new Date(fileNode.mtime || Date.now()).toLocaleString())}</div>
          </div>
          <div class="actions">${backBtn}</div>
        </div>
        ${previewHtml}
      </div>
    `, dlBtn));
  }

  async _streamFile(req, res, fileNode, rec, forceDownload) {
    const name = baseOf(fileNode.path);
    const total = Number(fileNode.size) || 0;
    const headers = {
      'Content-Type': fileNode.mime || mimeOf(name),
      'Content-Disposition': contentDisposition(name, !forceDownload && isPreviewable(name)),
      'Accept-Ranges': 'bytes',
      'X-Content-Type-Options': 'nosniff',
    };

    let start = 0;
    let end = total - 1;
    let status = 200;

    const range = req.headers.range;
    if (range && total > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (m) {
        if (m[1] === '' && m[2] !== '') {
          start = Math.max(0, total - Number(m[2]));
          end = total - 1;
        } else {
          start = m[1] ? Number(m[1]) : 0;
          end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
        }
        if (start >= total || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` });
          return res.end();
        }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      }
    }

    if (forceDownload && rec) this.engine.shares.recordDownload(rec.token);

    headers['Content-Length'] = total === 0 ? 0 : (end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || total === 0) return res.end();

    for await (const chunk of this.engine.readFileRange(fileNode, start, end)) {
      if (res.destroyed) break;
      if (!res.write(chunk)) {
        await new Promise((r) => {
          const done = () => { res.off('drain', done); res.off('close', done); r(); };
          res.on('drain', done);
          res.on('close', done);
        });
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

module.exports = { ShareServer };
