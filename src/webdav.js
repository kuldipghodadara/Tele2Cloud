'use strict';
// Local loopback WebDAV server (127.0.0.1) mounted as a Windows virtual drive by rclone + WinFsp.
// Hardened for Windows Explorer stability :
//   - DAV: 1,2 + MS-Author-Via: DAV headers on every response
//   - supportedlock on every resource
//   - PROPPATCH echoes requested Win32* properties cleanly
//   - LOCK pre-creates 0-byte placeholder files (required by Windows Explorer/Office)
//   - Instant abort on GET close (stops wasted Telegram downloads during thumbnail/preview browsing)
//   - MKCOL & PUT auto-create missing parent folders
const crypto = require('crypto');
const http = require('http');
const { norm, baseOf, parentOf, mimeOf, escXml } = require('./utils');

const FREE_SPACE_BYTES = 1024 * 1024 * 1024 * 1024 * 1024; // Report 1 PB capacity (Telegram cloud)

function safeEqualToken(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const actual = Buffer.from(authHeader.slice(7).trim(), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function encodeHref(vPath) {
  const n = norm(vPath);
  if (n === '/') return '/';
  return '/' + n.slice(1).split('/').map((s) => encodeURIComponent(s)).join('/');
}

function propXml(node, usedBytes, rootName) {
  const isDir = node.type === 'dir';
  const href = encodeHref(node.path) + (isDir && node.path !== '/' ? '/' : '');
  const mtime = new Date(node.mtime || Date.now()).toUTCString();
  const ctime = new Date(node.ctime || node.mtime || Date.now()).toISOString();
  const name = node.path === '/' ? rootName : baseOf(node.path);
  const etag = `"${node.mtime || 0}-${node.size || 0}"`;
  const lockCap = '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';

  if (isDir) {
    const quota = node.path === '/'
      ? `<D:quota-used-bytes>${usedBytes}</D:quota-used-bytes><D:quota-available-bytes>${Math.max(0, FREE_SPACE_BYTES - usedBytes)}</D:quota-available-bytes>`
      : '';
    return `<D:response><D:href>${escXml(href)}</D:href><D:propstat><D:prop>`
      + `<D:displayname>${escXml(name)}</D:displayname>`
      + `<D:resourcetype><D:collection/></D:resourcetype>`
      + `<D:getlastmodified>${mtime}</D:getlastmodified>`
      + `<D:creationdate>${ctime}</D:creationdate>`
      + quota
      + lockCap
      + `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
  }

  return `<D:response><D:href>${escXml(href)}</D:href><D:propstat><D:prop>`
    + `<D:displayname>${escXml(name)}</D:displayname>`
    + `<D:resourcetype/>`
    + `<D:getcontentlength>${Number(node.size) || 0}</D:getcontentlength>`
    + `<D:getcontenttype>${escXml(node.mime || mimeOf(name))}</D:getcontenttype>`
    + `<D:getlastmodified>${mtime}</D:getlastmodified>`
    + `<D:creationdate>${ctime}</D:creationdate>`
    + `<D:getetag>${escXml(etag)}</D:getetag>`
    + lockCap
    + `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

class WebDAVServer {
  constructor({ engine, token, log }) {
    this.engine = engine;
    this.token = token || crypto.randomBytes(24).toString('hex');
    this.log = log || (() => {});
    this.server = null;
    this.port = 0;
  }

  start(port = 0) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((e) => this._fail(res, e));
      });
      server.timeout = 0;
      server.requestTimeout = 0;
      server.headersTimeout = 60000;
      server.keepAliveTimeout = 65000;
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        this.log(`WebDAV server listening on http://127.0.0.1:${this.port}/`);
        resolve({ port: this.port, token: this.token });
      });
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

  _pathOf(urlStr) {
    const u = new URL(urlStr, 'http://127.0.0.1');
    let p;
    try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
    return norm(p);
  }

  _fail(res, e) {
    if (e && e.cancelled) {
      if (!res.destroyed && !res.writableEnded) {
        try { res.writeHead(499); res.end('Cancelled'); } catch {}
      }
      return;
    }
    const statusMap = {
      ENOENT: 404,
      EEXIST: 412,
      EISDIR: 405,
      ENOTDIR: 409,
      EINVAL: 400,
      EPERM: 403,
      EACCES: 403,
      OFFLINE: 503,
      EHOSTUNREACH: 503,
      ENETUNREACH: 503,
      ETIMEDOUT: 504,
    };
    const code = statusMap[e && e.code] || 500;
    if (code === 500) this.log('WebDAV error:', e && (e.stack || e.message));
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) {
      const hdrs = { 'Content-Type': 'text/plain; charset=utf-8' };
      if (code === 503) hdrs['Retry-After'] = '5';
      res.writeHead(code, hdrs);
    }
    res.end(String((e && e.message) || e || 'Error'));
  }

  _readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      let len = 0;
      req.on('data', (c) => {
        if (len < 256 * 1024) { chunks.push(c); len += c.length; }
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(''));
    });
  }

  async _handle(req, res) {
    if (!safeEqualToken(req.headers.authorization, this.token)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="Tele2Cloud"' });
      return res.end('Unauthorized');
    }

    res.setHeader('DAV', '1, 2');
    res.setHeader('MS-Author-Via', 'DAV');

    const method = (req.method || 'GET').toUpperCase();
    const vPath = this._pathOf(req.url);

    if (method === 'OPTIONS') {
      res.writeHead(200, {
        Allow: 'OPTIONS, HEAD, GET, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH, LOCK, UNLOCK',
      });
      return res.end();
    }

    if (method === 'LOCK') {
      await this._readBody(req);
      const token = `opaquelocktoken:${crypto.randomUUID()}`;
      // Windows Explorer & Office create a 0-byte file via LOCK before sending PUT.
      if (!this.engine.index.has(vPath)) {
        const parent = this.engine.index.get(parentOf(vPath));
        if (parent && parent.type === 'dir') {
          this.engine.index.putFile(vPath, { size: 0, parts: [], mime: mimeOf(baseOf(vPath)) });
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Lock-Token': `<${token}>`,
      });
      return res.end(`<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>`);
    }

    if (method === 'UNLOCK') {
      res.writeHead(204);
      return res.end();
    }

    if (method === 'PROPPATCH') {
      const body = await this._readBody(req);
      const node = this.engine.index.get(vPath);
      if (!node) { res.writeHead(404); return res.end(); }
      const names = [...body.matchAll(/<(?:[\w-]+:)?(Win32\w+|getlastmodified|creationdate|[\w-]+)\s*(?:xmlns[^>]*)?>/g)]
        .map((m) => m[1])
        .filter((n) => !['propertyupdate', 'set', 'prop', 'remove', 'D', 'Z'].includes(n));
      const props = [...new Set(names)].map((n) => `<Z:${n} xmlns:Z="urn:schemas-microsoft-com:"/>`).join('');
      const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${escXml(encodeHref(vPath))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
      res.writeHead(207, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(xml, 'utf8'),
      });
      return res.end(xml);
    }

    if (method === 'PROPFIND') {
      await this._readBody(req);
      const node = this.engine.index.get(vPath);
      if (!node) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const depth = String(req.headers.depth || '1').toLowerCase();
      const used = vPath === '/' ? this.engine.index.usedSize() : 0;
      const entries = [propXml(node, used, this.engine.settings.volumeLabel)];
      if (node.type === 'dir' && depth !== '0') {
        const children = this.engine.index.list(vPath) || [];
        for (const ch of children) entries.push(propXml(ch, 0));
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${entries.join('')}</D:multistatus>`;
      res.writeHead(207, {
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(xml, 'utf8'),
      });
      return res.end(xml);
    }

    if (method === 'MKCOL') {
      await this._readBody(req);
      if (this.engine.index.has(vPath)) {
        res.writeHead(405);
        return res.end('Already exists');
      }
      this.engine.mkdir(vPath, { fromDrive: true });
      res.writeHead(201);
      return res.end();
    }

    if (method === 'DELETE') {
      await this._readBody(req);
      if (!this.engine.index.has(vPath)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      await this.engine.deletePath(vPath, { fromDrive: true });
      res.writeHead(204);
      return res.end();
    }

    if (method === 'MOVE' || method === 'COPY') {
      await this._readBody(req);
      const destHeader = req.headers.destination;
      if (!destHeader) {
        res.writeHead(400);
        return res.end('Missing Destination header');
      }
      const destPath = this._pathOf(destHeader);
      const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
      const existed = this.engine.index.has(destPath);
      if (method === 'MOVE') {
        await this.engine.movePath(vPath, destPath, overwrite, { fromDrive: true });
      } else {
        const src = this.engine.index.get(vPath);
        if (!src) { res.writeHead(404); return res.end('Not found'); }
        if (src.type === 'dir') {
          this.engine.mkdir(destPath, { fromDrive: true });
        } else {
          this.engine.index.putFile(destPath, {
            size: src.size,
            parts: (src.parts || []).map((x) => ({ ...x })),
            mime: src.mime,
            enc: src.enc,
          });
        }
      }
      res.writeHead(existed ? 204 : 201);
      return res.end();
    }

    if (method === 'PUT') {
      if (vPath === '/') { res.writeHead(405); return res.end(); }
      const existing = this.engine.index.get(vPath);
      if (existing && existing.type === 'dir') {
        await this._readBody(req);
        res.writeHead(405);
        return res.end();
      }
      // Auto-create missing parent folders if rclone sends PUT before MKCOL lands
      const pDir = parentOf(vPath);
      if (!this.engine.index.has(pDir)) {
        this.engine.mkdir(pDir, { fromDrive: true });
      }
      const cl = req.headers['content-length'];
      const knownSize = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : null;
      await this.engine.uploadStream(vPath, req, knownSize);
      res.writeHead(existing ? 204 : 201);
      return res.end();
    }

    if (method === 'HEAD' || method === 'GET') {
      const node = this.engine.index.get(vPath);
      if (!node) {
        res.writeHead(404);
        return res.end('Not found');
      }
      if (node.type === 'dir') {
        if (method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end();
        }
        const items = (this.engine.index.list(vPath) || [])
          .map((c) => `<li><a href="${escXml(encodeHref(c.path))}">${escXml(baseOf(c.path))}</a></li>`)
          .join('');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<!doctype html><meta charset="utf-8"><ul>${items}</ul>`);
      }

      const total = Number(node.size) || 0;
      const headers = {
        'Content-Type': node.mime || mimeOf(baseOf(node.path)),
        'Accept-Ranges': 'bytes',
        'Last-Modified': new Date(node.mtime || Date.now()).toUTCString(),
        ETag: `"${node.mtime || 0}-${total}"`,
      };

      const range = req.headers.range;
      let start = 0;
      let end = total - 1;
      let status = 200;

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

      headers['Content-Length'] = total === 0 ? 0 : (end - start + 1);
      if (method === 'HEAD' || total === 0) {
        res.writeHead(status, headers);
        return res.end();
      }

      // Fast-fail BEFORE sending 200/206 headers when offline so rclone returns a clean 503
      // immediately instead of hanging Windows Explorer!
      if (typeof this.engine.isTelegramOnline === 'function' && !this.engine.isTelegramOnline()) {
        const err = new Error('Offline: this file is not on this PC and Telegram cannot be reached');
        err.code = 'OFFLINE';
        return this._fail(res, err);
      }

      let aborted = false;
      res.on('close', () => { aborted = true; });

      try {
        const gen = this.engine.readFileRange(node, start, end);
        const first = await gen.next();
        if (aborted || res.destroyed) return;
        res.writeHead(status, headers);
        if (!first.done && first.value) {
          if (!res.write(first.value)) {
            await new Promise((r) => {
              const done = () => { res.off('drain', done); res.off('close', done); r(); };
              res.on('drain', done);
              res.on('close', done);
            });
          }
        }
        if (!first.done) {
          for await (const chunk of gen) {
            if (aborted || res.destroyed) break;
            if (!res.write(chunk)) {
              await new Promise((r) => {
                const done = () => { res.off('drain', done); res.off('close', done); r(); };
                res.on('drain', done);
                res.on('close', done);
              });
            }
          }
        }
      } catch (e) {
        if (!aborted) {
          this.log('WebDAV read error:', vPath, e.message);
          if (!res.headersSent) return this._fail(res, e);
        }
        if (!res.destroyed) res.destroy(e);
        return;
      }
      if (!aborted && !res.destroyed && !res.writableEnded) res.end();
      return;
    }

    res.writeHead(405);
    res.end('Method not allowed');
  }
}

module.exports = { WebDAVServer };
