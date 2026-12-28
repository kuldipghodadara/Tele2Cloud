'use strict';
// Virtual filesystem index mapping folders & files to Telegram message parts.
// Stored locally in JSON with atomic writes and backed up to the Telegram storage channel.
const fs = require('fs');
const path = require('path');
const { norm, keyOf, parentOf, baseOf, fileCategory } = require('./utils');

// One shared collator: localeCompare() with options builds a new one on every comparison.
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
function byTypeThenName(a, b) {
  if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
  return collator.compare(baseOf(a.path), baseOf(b.path));
}

class IndexStore {
  constructor(filePath) {
    this.file = filePath;
    this.nodes = new Map();     // lowercase key -> node
    this.children = new Map();  // lowercase dir key -> Set(child lowercase keys)
    this.rev = 0;
    this.meta = {};
    this.onChange = null;
    this.onSaveError = null;
    this._saveTimer = null;
    this._saveSeq = 0;
    this._stats = null;
    this._reset();
  }

  _reset() {
    this._stats = null;
    this.nodes.clear();
    this.children.clear();
    this.meta = {};
    const now = Date.now();
    this.nodes.set('/', { path: '/', type: 'dir', mtime: now, ctime: now });
    this.children.set('/', new Set());
  }

  load() {
    // Fall back to the previous copy if the main file was damaged (power cut, full disk).
    for (const file of [this.file, this.file + '.bak']) {
      try {
        this.fromJSON(JSON.parse(fs.readFileSync(file, 'utf8')));
        return true;
      } catch {}
    }
    return false;
  }

  fromJSON(data) {
    this._reset();
    this.rev = Number(data && data.rev) || 0;
    this.meta = data && data.meta && typeof data.meta === 'object' ? { ...data.meta } : {};
    const list = ((data && data.nodes) || []).slice().sort((a, b) => a.path.length - b.path.length);
    for (const n of list) {
      if (!n || !n.path || n.path === '/') continue;
      this._insert({ ...n, path: norm(n.path) });
    }
  }

  toJSON() {
    return {
      app: 'telegram-drive', // format id, unchanged by the Tele2Cloud rename
      version: 1,
      rev: this.rev,
      savedAt: Date.now(),
      nodes: [...this.nodes.values()],
      meta: this.meta,
    };
  }

  _insert(node) {
    const k = keyOf(node.path);
    const pk = keyOf(parentOf(node.path));
    if (!this.nodes.has(pk)) this.mkdirp(parentOf(node.path), true);
    this.nodes.set(k, node);
    this.children.get(pk).add(k);
    if (node.type === 'dir' && !this.children.has(k)) this.children.set(k, new Set());
  }

  changed() {
    this.rev++;
    this._stats = null;
    if (!this._saveTimer) this._saveTimer = setTimeout(() => this._saveAsync(), 400);
    if (this.onChange) this.onChange();
  }

  /** Background save: a big index must not freeze the drive while it is written. */
  async _saveAsync() {
    this._saveTimer = null;
    if (!this.file) return;
    const seq = ++this._saveSeq;
    const tmp = `${this.file}.${seq}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      await fs.promises.writeFile(tmp, JSON.stringify(this.toJSON()), 'utf8');
      if (seq === this._saveSeq) this._commit(tmp);
      else await fs.promises.unlink(tmp);
    } catch (e) {
      if (this.onSaveError) this.onSaveError(e);
    }
  }

  saveNow() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (!this.file) return;
    const seq = ++this._saveSeq;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${seq}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.toJSON()), 'utf8');
    this._commit(tmp);
  }

  _commit(tmp) {
    try { fs.renameSync(this.file, this.file + '.bak'); } catch {}
    fs.renameSync(tmp, this.file);
  }

  get(p) {
    return this.nodes.get(keyOf(p)) || null;
  }

  has(p) {
    return this.nodes.has(keyOf(p));
  }

  list(dirPath) {
    const k = keyOf(dirPath);
    const set = this.children.get(k);
    if (!set) return null;
    const items = [];
    for (const ck of set) {
      const n = this.nodes.get(ck);
      if (n) items.push(n);
    }
    return items.sort(byTypeThenName);
  }

  mkdirp(dirPath, silent = false) {
    const n = norm(dirPath);
    if (n === '/') return this.nodes.get('/');
    const parts = n.slice(1).split('/');
    let cur = '';
    let added = false;
    const now = Date.now();
    for (const seg of parts) {
      cur += '/' + seg;
      const ck = keyOf(cur);
      if (!this.nodes.has(ck)) {
        const pk = keyOf(parentOf(cur));
        const node = { path: cur, type: 'dir', mtime: now, ctime: now };
        this.nodes.set(ck, node);
        if (!this.children.has(pk)) this.children.set(pk, new Set());
        this.children.get(pk).add(ck);
        this.children.set(ck, new Set());
        added = true;
      }
    }
    if (added && !silent) this.changed();
    return this.nodes.get(keyOf(n));
  }

  putFile(filePath, { size, parts, mime, mtime, ctime, enc }) {
    const n = norm(filePath);
    const now = Date.now();
    const prev = this.get(n);
    const node = {
      path: n,
      type: 'file',
      size: Number(size) || 0,
      parts: Array.isArray(parts) ? parts : [],
      mime: mime || undefined,
      enc: enc || undefined,
      ctime: ctime || (prev ? prev.ctime : now),
      mtime: mtime || now,
    };
    this._insert(node);
    this.changed();
    return { node, replaced: prev && prev.type === 'file' ? prev : null };
  }

  /** Collect all descendant file nodes under a directory (or the node itself if file). */
  collectFiles(targetPath) {
    const node = this.get(targetPath);
    if (!node) return [];
    if (node.type === 'file') return [node];
    const out = [];
    const stack = [keyOf(node.path)];
    while (stack.length) {
      const k = stack.pop();
      const ch = this.children.get(k);
      if (!ch) continue;
      for (const ck of ch) {
        const cn = this.nodes.get(ck);
        if (!cn) continue;
        if (cn.type === 'file') out.push(cn);
        else stack.push(ck);
      }
    }
    return out;
  }

  /** Remove a file or directory recursively. Returns array of removed file nodes so Telegram messages can be cleaned up. */
  remove(targetPath) {
    const n = norm(targetPath);
    if (n === '/') throw new Error('Cannot delete root directory');
    const k = keyOf(n);
    const node = this.nodes.get(k);
    if (!node) return null;
    const removedFiles = [];
    const walk = (ck) => {
      const cn = this.nodes.get(ck);
      if (!cn) return;
      if (cn.type === 'dir') {
        const ch = this.children.get(ck);
        if (ch) for (const sub of [...ch]) walk(sub);
        this.children.delete(ck);
      } else {
        removedFiles.push(cn);
      }
      this.nodes.delete(ck);
    };
    const pk = keyOf(parentOf(n));
    if (this.children.has(pk)) this.children.get(pk).delete(k);
    walk(k);
    this.changed();
    return removedFiles;
  }

  /** Rename or move a file or folder. Returns { replacedFiles, movedPairs: [{from, to}] }. */
  move(fromPath, toPath, overwrite = true) {
    const from = norm(fromPath);
    const to = norm(toPath);
    if (from === '/') throw new Error('Cannot move root directory');
    const fk = keyOf(from);
    const node = this.nodes.get(fk);
    if (!node) {
      const e = new Error('Not found: ' + from);
      e.code = 'ENOENT';
      throw e;
    }
    if (fk === keyOf(to)) {
      // Case-only rename on Windows
      node.path = to;
      node.mtime = Date.now();
      this.changed();
      return { replacedFiles: [], movedPairs: [{ from, to }] };
    }
    if (node.type === 'dir' && keyOf(to).startsWith(fk + '/')) {
      const e = new Error('Cannot move a folder into itself');
      e.code = 'EINVAL';
      throw e;
    }
    const existing = this.get(to);
    let replacedFiles = [];
    if (existing) {
      if (!overwrite) {
        const e = new Error('Destination already exists');
        e.code = 'EEXIST';
        throw e;
      }
      if (existing.type === 'dir' && node.type === 'file') {
        const e = new Error('Cannot overwrite folder with file');
        e.code = 'EISDIR';
        throw e;
      }
      replacedFiles = this.remove(to) || [];
    }

    const movedPairs = [];
    const oldPrefix = fk;
    const updates = [];
    if (node.type === 'dir') {
      for (const [ck, cn] of this.nodes.entries()) {
        if (ck === oldPrefix || ck.startsWith(oldPrefix + '/')) {
          const suffix = cn.path.slice(from.length);
          const nextPath = norm(to + suffix);
          updates.push({ oldKey: ck, node: cn, newPath: nextPath, oldPath: cn.path });
        }
      }
    } else {
      updates.push({ oldKey: fk, node, newPath: to, oldPath: from });
    }

    // Remove old keys from parent and maps
    const oldPk = keyOf(parentOf(from));
    if (this.children.has(oldPk)) this.children.get(oldPk).delete(fk);
    for (const u of updates) {
      this.nodes.delete(u.oldKey);
      if (u.node.type === 'dir') this.children.delete(u.oldKey);
    }

    // Ensure destination parent exists
    this.mkdirp(parentOf(to), true);

    // Re-insert with new paths
    for (const u of updates) {
      u.node.path = u.newPath;
      const nk = keyOf(u.newPath);
      this.nodes.set(nk, u.node);
      if (u.node.type === 'dir' && !this.children.has(nk)) this.children.set(nk, new Set());
      movedPairs.push({ from: u.oldPath, to: u.newPath });
    }
    for (const u of updates) {
      const pk = keyOf(parentOf(u.newPath));
      if (!this.children.has(pk)) this.children.set(pk, new Set());
      this.children.get(pk).add(keyOf(u.newPath));
    }

    this.changed();
    return { replacedFiles, movedPairs };
  }

  /** Search nodes by substring (case-insensitive). */
  search(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const results = [];
    for (const node of this.nodes.values()) {
      if (node.path === '/') continue;
      if (baseOf(node.path).toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
        results.push(node);
      }
    }
    return results.sort(byTypeThenName);
  }

  /** Aggregate drive statistics (cached until the next change). */
  stats() {
    if (this._stats) return this._stats;
    let files = 0;
    let folders = 0;
    let totalBytes = 0;
    const byType = { image: 0, video: 0, audio: 0, document: 0, archive: 0, other: 0 };
    for (const n of this.nodes.values()) {
      if (n.path === '/') continue;
      if (n.type === 'dir') {
        folders++;
      } else {
        files++;
        totalBytes += Number(n.size) || 0;
        const cat = fileCategory(baseOf(n.path));
        if (cat === 'image') byType.image++;
        else if (cat === 'video') byType.video++;
        else if (cat === 'audio') byType.audio++;
        else if (cat === 'pdf' || cat === 'text' || cat === 'document') byType.document++;
        else if (cat === 'archive') byType.archive++;
        else byType.other++;
      }
    }
    this._stats = { files, folders, totalBytes, byType };
    return this._stats;
  }

  usedSize() {
    return this.stats().totalBytes;
  }

  /** Every Telegram message still used by a file. Copies share messages, so check before deleting any. */
  referencedParts() {
    const keys = new Set();
    for (const n of this.nodes.values()) {
      for (const p of n.parts || []) keys.add(partKey(p));
    }
    return keys;
  }
}

function partKey(part) {
  return `${part.chat ? `${part.chat.type}:${part.chat.id}` : 'default'}:${part.msgId}`;
}

module.exports = { IndexStore, partKey };
