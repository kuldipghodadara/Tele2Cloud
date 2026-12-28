'use strict';
// Persistent share link store: maps virtual paths <-> unguessable share tokens.
// Supports optional expiration, password protection (scrypt hash), download counts, and instant revocation.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { norm, keyOf } = require('./utils');

function hashPassword(password) {
  if (!password) return null;
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored) return true;
  if (!password) return false;
  const [salt, expectedHex] = String(stored).split(':');
  if (!salt || !expectedHex) return false;
  const actual = crypto.scryptSync(String(password), salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

class ShareStore {
  constructor(filePath) {
    this.file = filePath;
    this.shares = new Map(); // token -> share record
    this.byPath = new Map(); // lowercase path -> token
    this.onChange = null;
  }

  load() {
    this.shares.clear();
    this.byPath.clear();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const list = Array.isArray(raw.shares) ? raw.shares : [];
      for (const s of list) {
        if (!s || !s.token || !s.path) continue;
        const rec = { ...s, path: norm(s.path) };
        this.shares.set(rec.token, rec);
        this.byPath.set(keyOf(rec.path), rec.token);
      }
      return true;
    } catch {
      return false;
    }
  }

  saveNow() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, shares: [...this.shares.values()] }, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  _changed() {
    this.saveNow();
    if (this.onChange) this.onChange();
  }

  _newToken() {
    // URL-safe 16-byte token (22 base64url chars) — clean like Dropbox/Drive links
    return crypto.randomBytes(16).toString('base64url');
  }

  isExpired(rec) {
    return !!(rec && rec.expiresAt && Date.now() > rec.expiresAt);
  }

  /** Get active (non-expired) share for a virtual path, or null. */
  getByPath(vPath) {
    const token = this.byPath.get(keyOf(vPath));
    if (!token) return null;
    const rec = this.shares.get(token);
    if (!rec) { this.byPath.delete(keyOf(vPath)); return null; }
    if (this.isExpired(rec)) return null;
    return rec;
  }

  /** Get share record by token (constant-time safe lookup over active map size). */
  getByToken(token) {
    if (!token || typeof token !== 'string') return null;
    const rec = this.shares.get(token);
    if (!rec) return null;
    return rec;
  }

  /** Return existing valid share for path, or create a new persistent share token. */
  ensureShare(vPath, type, opts = {}) {
    const n = norm(vPath);
    const existing = this.getByPath(n);
    if (existing && !opts.forceNew) {
      let dirty = false;
      if (type && existing.type !== type) { existing.type = type; dirty = true; }
      if (dirty) this._changed();
      return existing;
    }
    if (existing && opts.forceNew) {
      this.shares.delete(existing.token);
      this.byPath.delete(keyOf(n));
    }
    let token = this._newToken();
    while (this.shares.has(token)) token = this._newToken();
    const rec = {
      token,
      path: n,
      type: type || 'file',
      createdAt: Date.now(),
      expiresAt: opts.expiresAt || null,
      allowDownload: opts.allowDownload !== false,
      passwordHash: opts.password ? hashPassword(opts.password) : null,
      views: 0,
      downloads: 0,
    };
    this.shares.set(token, rec);
    this.byPath.set(keyOf(n), token);
    this._changed();
    return rec;
  }

  /** Update options on an existing share link. */
  update(token, opts = {}) {
    const rec = this.shares.get(token);
    if (!rec) return null;
    if ('expiresAt' in opts) rec.expiresAt = opts.expiresAt || null;
    if ('allowDownload' in opts) rec.allowDownload = !!opts.allowDownload;
    if ('password' in opts) {
      rec.passwordHash = opts.password ? hashPassword(opts.password) : null;
    }
    this._changed();
    return rec;
  }

  verifyPassword(rec, password) {
    return verifyPassword(password, rec && rec.passwordHash);
  }

  recordView(token) {
    const rec = this.shares.get(token);
    if (!rec) return;
    rec.views = (rec.views || 0) + 1;
    rec.lastAccessAt = Date.now();
    this._changed();
  }

  recordDownload(token) {
    const rec = this.shares.get(token);
    if (!rec) return;
    rec.downloads = (rec.downloads || 0) + 1;
    rec.lastAccessAt = Date.now();
    this._changed();
  }

  revoke(token) {
    const rec = this.shares.get(token);
    if (!rec) return false;
    this.shares.delete(token);
    if (this.byPath.get(keyOf(rec.path)) === token) this.byPath.delete(keyOf(rec.path));
    this._changed();
    return true;
  }

  revokeByPath(vPath) {
    const k = keyOf(vPath);
    const token = this.byPath.get(k);
    if (!token) return false;
    this.byPath.delete(k);
    this.shares.delete(token);
    this._changed();
    return true;
  }

  /** Keep share links pointing to the right path when files/folders are renamed or moved. */
  handleMove(oldPath, newPath) {
    const oldNorm = norm(oldPath);
    const newNorm = norm(newPath);
    const ok = keyOf(oldNorm);
    let dirty = false;
    for (const rec of this.shares.values()) {
      const rk = keyOf(rec.path);
      if (rk === ok || rk.startsWith(ok + '/')) {
        this.byPath.delete(rk);
        const suffix = rec.path.slice(oldNorm.length);
        rec.path = norm(newNorm + suffix);
        this.byPath.set(keyOf(rec.path), rec.token);
        dirty = true;
      }
    }
    if (dirty) this._changed();
  }

  /** Remove shares for deleted paths (and descendants if folder). */
  handleDelete(vPath) {
    const ok = keyOf(vPath);
    let dirty = false;
    for (const [token, rec] of [...this.shares.entries()]) {
      const rk = keyOf(rec.path);
      if (rk === ok || rk.startsWith(ok + '/')) {
        this.shares.delete(token);
        this.byPath.delete(rk);
        dirty = true;
      }
    }
    if (dirty) this._changed();
  }

  list() {
    return [...this.shares.values()]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((r) => ({
        token: r.token,
        path: r.path,
        type: r.type,
        createdAt: r.createdAt,
        expiresAt: r.expiresAt,
        expired: this.isExpired(r),
        allowDownload: r.allowDownload !== false,
        hasPassword: !!r.passwordHash,
        views: r.views || 0,
        downloads: r.downloads || 0,
        lastAccessAt: r.lastAccessAt || null,
      }));
  }

  /** Return public-safe copy of a share record (never exposes passwordHash). */
  toPublic(rec) {
    if (!rec) return null;
    return {
      token: rec.token,
      path: rec.path,
      type: rec.type,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      expired: this.isExpired(rec),
      allowDownload: rec.allowDownload !== false,
      hasPassword: !!rec.passwordHash,
      views: rec.views || 0,
      downloads: rec.downloads || 0,
      lastAccessAt: rec.lastAccessAt || null,
    };
  }
}

module.exports = { ShareStore };
