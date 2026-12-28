'use strict';
// Telegram MTProto storage client using GramJS.
// Uses a private Telegram channel (or Saved Messages) to store files of any type,
// automatically splitting large files into <= 1.9 GB parts with Range streaming support.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const bigInt = require('big-integer');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const { computeCheck } = require('telegram/Password');
const { applyCTR, newNonce } = require('./crypto');

const CHANNEL_TITLE = 'Tele2Cloud Storage';
const LEGACY_CHANNEL_TITLE = 'Telegram Drive Storage';
// The tag and index file name are on-disk/on-Telegram identifiers from before the Tele2Cloud rename.
// They must never change: they are how the app finds an existing drive again.
const CHANNEL_TAG = '#telegram-drive-v1';
const INDEX_FILENAME = 'telegram-drive-index.json';

const GET_CHUNK = 512 * 1024;           // 512 KiB (fast click/thumbnail response in Explorer)
const UP_CHUNK = 512 * 1024;            // 512 KiB (max upload chunk)
const UP_BIG_THRESHOLD = 10 * 1024 * 1024;
const UP_WORKERS = 8;
const READ_AHEAD_MAX = 6;             // parallel chunk downloads for sequential reads
const CHUNK_CACHE_MAX = 160;          // 80 MB of recently read chunks kept in memory
const MAX_PART_SIZE = 1900 * 1024 * 1024; // 1.9 GB (safely under 2 GB standard limit)
const READ_TIMEOUT_MS = 15000;          // Fast-fail offline reads so Explorer never freezes

function withTimeout(promise, ms, label = 'Telegram request timed out') {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const e = new Error(label);
      e.code = 'ETIMEDOUT';
      reject(e);
    }, ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

function lockedError() {
  const e = new Error('This drive is encrypted. Unlock it in Tele2Cloud > Settings > Encryption.');
  e.code = 'EACCES';
  return e;
}

function isNetworkErr(e) {
  const msg = String((e && (e.message || e.errorMessage || e.code)) || '');
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|TIMEOUT|NOT_CONNECTED|CONNECTION|DISCONNECT/i.test(msg);
}

class TelegramStorage {
  constructor({ apiId, apiHash, session, log }) {
    this.apiId = Number(apiId);
    this.apiHash = String(apiHash || '').trim();
    this.log = log || (() => {});
    this.client = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, {
      connectionRetries: 10,
      autoReconnect: true,
      deviceModel: 'Tele2Cloud Desktop',
      appVersion: '2.0.0',
      systemVersion: 'Windows',
    });
    this.client.setLogLevel('error');
    this.channelRef = null;  // { type: 'channel' | 'self', id, accessHash?, title, username? }
    this.peer = null;
    this._msgCache = new Map();
    this._loginState = null;
    this.encKey = null;           // 32-byte key for AES-256-CTR; needed to read any encrypted file
    this.encryptUploads = false;  // encrypt new files with that key
    this._chunkCache = new Map(); // LRU (Map keeps insertion order)
    this._msgBatches = new Map(); // peer key -> message lookups waiting to be sent as one request
    this._inFlightChunks = new Map(); // dedup concurrent Explorer reads of the same chunk
    this._offlineUntil = 0; // circuit breaker: avoids hanging Explorer when internet drops
  }

  isOnline() {
    if (Date.now() < this._offlineUntil) return false;
    return !!(this.client && this.client.connected !== false);
  }

  markOffline(ms = 8000) {
    this._offlineUntil = Date.now() + ms;
  }

  markOnline() {
    this._offlineUntil = 0;
  }

  sessionString() {
    return this.client.session.save();
  }

  async connect() {
    await this.client.connect();
  }

  async disconnect() {
    // destroy() also stops GramJS' background update loop; disconnect() alone leaves it running.
    try { await this.client.destroy(); } catch {}
  }

  /** True/false when Telegram answered; throws on network problems so offline is never mistaken for signed out. */
  async isAuthorized() {
    try {
      await withTimeout(this.client.invoke(new Api.updates.GetState()), READ_TIMEOUT_MS);
      return true;
    } catch (e) {
      const code = String((e && e.errorMessage) || '');
      if (/AUTH_KEY|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/.test(code)) return false;
      throw e;
    }
  }

  /** Cheap round trip used to tell a slow moment apart from a dead connection. */
  async ping() {
    await withTimeout(this.client.invoke(new Api.updates.GetState()), 10000, 'Telegram ping timed out');
    this.markOnline();
  }

  async me() {
    const u = await this.client.getMe();
    return {
      id: String(u.id),
      name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username || 'Telegram User',
      username: u.username || '',
      phone: u.phone || '',
    };
  }

  // ---------- Authentication (Phone + OTP + 2FA, or QR Code) ----------
  async sendCode(phone) {
    const cleanPhone = String(phone || '').trim();
    const res = await this.client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, cleanPhone);
    this._loginState = { phone: cleanPhone, hash: res.phoneCodeHash };
    return { viaApp: !!res.isCodeViaApp };
  }

  async signIn(code) {
    if (!this._loginState) throw new Error('Request the login code first');
    try {
      await this.client.invoke(new Api.auth.SignIn({
        phoneNumber: this._loginState.phone,
        phoneCodeHash: this._loginState.hash,
        phoneCode: String(code || '').trim(),
      }));
      this._loginState = null;
      return { needPassword: false };
    } catch (e) {
      if (e && e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        return { needPassword: true };
      }
      throw e;
    }
  }

  async checkPassword(password) {
    const pwdInfo = await this.client.invoke(new Api.account.GetPassword());
    const srp = await computeCheck(pwdInfo, String(password || ''));
    await this.client.invoke(new Api.auth.CheckPassword({ password: srp }));
    this._loginState = null;
    return { ok: true };
  }

  async qrLogin(onQr, shouldCancel) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    while (!shouldCancel()) {
      const exported = await this.client.invoke(new Api.auth.ExportLoginToken({
        apiId: this.apiId,
        apiHash: this.apiHash,
        exceptIds: [],
      }));
      if (exported instanceof Api.auth.LoginTokenSuccess) {
        return { needPassword: false };
      }
      if (exported instanceof Api.auth.LoginTokenMigrateTo) {
        await this.client._switchDC(exported.dcId);
        const migrated = await this.client.invoke(new Api.auth.ImportLoginToken({ token: exported.token }));
        if (migrated instanceof Api.auth.LoginTokenSuccess) return { needPassword: false };
        throw new Error('Unexpected response during QR DC migration');
      }
      const b64 = Buffer.from(exported.token).toString('base64url');
      onQr(`tg://login?token=${b64}`);

      const expiresAt = (exported.expires || Math.floor(Date.now() / 1000) + 30) * 1000;
      while (Date.now() < expiresAt - 1000) {
        if (shouldCancel()) return { cancelled: true };
        await sleep(1500);
        try {
          const check = await this.client.invoke(new Api.auth.ExportLoginToken({
            apiId: this.apiId,
            apiHash: this.apiHash,
            exceptIds: [],
          }));
          if (check instanceof Api.auth.LoginTokenSuccess) return { needPassword: false };
          if (check instanceof Api.auth.LoginTokenMigrateTo) {
            await this.client._switchDC(check.dcId);
            const migrated = await this.client.invoke(new Api.auth.ImportLoginToken({ token: check.token }));
            if (migrated instanceof Api.auth.LoginTokenSuccess) return { needPassword: false };
          }
        } catch (e) {
          if (e && e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
            return { needPassword: true };
          }
          if (e && /AUTH_TOKEN_EXPIRED/.test(e.errorMessage || '')) break;
          throw e;
        }
      }
    }
    return { cancelled: true };
  }

  async logout() {
    try { await this.client.invoke(new Api.auth.LogOut()); } catch {}
    this.peer = null;
    this.channelRef = null;
    this._msgCache.clear();
  }

  // ---------- Storage Channel Management ----------
  _refToPeer(ref) {
    if (!ref || ref.type === 'self') return new Api.InputPeerSelf();
    if (ref.type === 'channel') {
      return new Api.InputPeerChannel({
        channelId: bigInt(ref.id),
        accessHash: bigInt(ref.accessHash || '0'),
      });
    }
    if (ref.type === 'chat') {
      return new Api.InputPeerChat({ chatId: bigInt(ref.id) });
    }
    return new Api.InputPeerSelf();
  }

  async listChannels() {
    const channels = [
      { type: 'self', id: 'self', title: 'Saved Messages', username: '', isSelf: true },
    ];
    try {
      const dialogs = await this.client.getDialogs({ limit: 100 });
      for (const d of dialogs) {
        const ent = d.entity;
        if (ent && ent.className === 'Channel' && ent.broadcast && (ent.creator || ent.adminRights)) {
          channels.push({
            type: 'channel',
            id: String(ent.id),
            accessHash: String(ent.accessHash || '0'),
            title: ent.title || 'Untitled Channel',
            username: ent.username || '',
            isSelf: false,
            isPrivate: !ent.username,
            isDrive: Boolean(ent.creator && !ent.username && /tele2cloud|telegram drive/i.test(ent.title || '')),
          });
        }
      }
    } catch (e) {
      this.log('Failed to list channels:', e.message);
    }
    return channels;
  }

  async createStorageChannel(title = CHANNEL_TITLE) {
    const res = await this.client.invoke(new Api.channels.CreateChannel({
      title: String(title || CHANNEL_TITLE).trim(),
      about: `Private storage for Tele2Cloud. Do not delete. ${CHANNEL_TAG}`,
      broadcast: true,
      megagroup: false,
    }));
    const ch = res.chats[0];
    const ref = {
      type: 'channel',
      id: String(ch.id),
      accessHash: String(ch.accessHash),
      title: ch.title,
      username: ch.username || '',
    };
    this.channelRef = ref;
    this.peer = this._refToPeer(ref);
    this.log(`Created storage channel: ${ref.title} (${ref.id})`);
    return ref;
  }

  async setStorageChannel(ref) {
    if (!ref || ref.type === 'self') {
      this.channelRef = { type: 'self', id: 'self', title: 'Saved Messages', username: '' };
      this.peer = new Api.InputPeerSelf();
      return this.channelRef;
    }
    this.channelRef = { ...ref };
    this.peer = this._refToPeer(ref);
    // Verify channel is reachable
    try {
      const info = await this.client.invoke(new Api.channels.GetChannels({
        id: [new Api.InputChannel({
          channelId: bigInt(ref.id),
          accessHash: bigInt(ref.accessHash || '0'),
        })],
      }));
      const ch = info.chats && info.chats[0];
      if (ch) {
        this.channelRef.title = ch.title || ref.title;
        this.channelRef.username = ch.username || '';
        this.channelRef.accessHash = String(ch.accessHash || ref.accessHash);
        this.peer = this._refToPeer(this.channelRef);
      }
    } catch (e) {
      this.log('Channel verification warning:', e.message);
    }
    return this.channelRef;
  }

  async ensureStorageChannel(savedRef) {
    if (savedRef && (savedRef.type === 'self' || savedRef.id)) {
      try {
        return await this.setStorageChannel(savedRef);
      } catch (e) {
        this.log('Saved channel unreachable, creating new:', e.message);
      }
    }
    // Look for an existing drive channel first (either name), preferring one that holds a saved index.
    const existing = (await this.listChannels()).filter((c) => c.type === 'channel' && c.isDrive);
    for (const c of existing) {
      await this.setStorageChannel(c);
      if ((await this._findIndexMessages(1)).length) return this.channelRef;
    }
    if (existing.length) return await this.setStorageChannel(existing[0]);
    return await this.createStorageChannel(CHANNEL_TITLE);
  }

  /** Give a channel this app created under its old default name the new one. Custom names are left alone. */
  async renameLegacyChannel() {
    const ref = this.channelRef;
    if (!ref || ref.type !== 'channel' || ref.title !== LEGACY_CHANNEL_TITLE) return ref;
    try {
      await this.client.invoke(new Api.channels.EditTitle({
        channel: new Api.InputChannel({ channelId: bigInt(ref.id), accessHash: bigInt(ref.accessHash || '0') }),
        title: CHANNEL_TITLE,
      }));
      ref.title = CHANNEL_TITLE;
    } catch (e) {
      this.log('Channel rename skipped:', e.message);
    }
    return ref;
  }

  // ---------- Streaming Upload (supports arbitrarily large files via parts) ----------
  async _uploadStreamPart({ stream, size, fileName, caption, onChunkProgress, signal }) {
    if (this.encryptUploads && !this.encKey) throw lockedError();
    const encKey = this.encryptUploads ? this.encKey : null; // one key for the whole part, even if settings change mid-upload
    const isBig = size > UP_BIG_THRESHOLD;
    const fileId = bigInt.randBetween(bigInt('1000000000'), bigInt('9000000000000000000'));
    const totalParts = Math.max(1, Math.ceil(size / UP_CHUNK));
    const nonceHex = encKey ? newNonce() : null;
    const md5 = isBig ? null : crypto.createHash('md5');

    let sentBytes = 0;
    let partIndex = 0;
    let pending = Buffer.alloc(0);
    const inFlight = new Set();

    const uploadChunk = async (idx, buf, byteOffset) => {
      if (signal && signal.aborted) {
        const err = new Error('Upload cancelled');
        err.cancelled = true;
        throw err;
      }
      const payload = nonceHex ? applyCTR(encKey, nonceHex, byteOffset, buf) : buf;
      if (md5) md5.update(payload);
      if (isBig) {
        await this.client.invoke(new Api.upload.SaveBigFilePart({
          fileId,
          filePart: idx,
          fileTotalParts: totalParts,
          bytes: payload,
        }));
      } else {
        await this.client.invoke(new Api.upload.SaveFilePart({
          fileId,
          filePart: idx,
          bytes: payload,
        }));
      }
      sentBytes += buf.length;
      if (onChunkProgress) onChunkProgress(sentBytes);
    };

    const flushBuf = async (buf) => {
      const idx = partIndex++;
      const byteOffset = idx * UP_CHUNK;
      const p = uploadChunk(idx, buf, byteOffset);
      inFlight.add(p);
      const settled = () => inFlight.delete(p);
      p.then(settled, settled);
      if (inFlight.size >= UP_WORKERS) {
        await Promise.race(inFlight);
      }
    };

    try {
      for await (const data of stream) {
        if (signal && signal.aborted) {
          const err = new Error('Upload cancelled');
          err.cancelled = true;
          throw err;
        }
        pending = pending.length ? Buffer.concat([pending, data]) : Buffer.from(data);
        while (pending.length >= UP_CHUNK) {
          const piece = pending.subarray(0, UP_CHUNK);
          pending = pending.subarray(UP_CHUNK);
          await flushBuf(piece);
        }
      }
      if (pending.length > 0 || partIndex === 0) {
        await flushBuf(pending);
      }
      await Promise.all(inFlight);
      if (sentBytes !== size) {
        const err = new Error(`Upload interrupted: received ${sentBytes} of ${size} bytes`);
        err.code = 'EINCOMPLETE';
        throw err;
      }
    } catch (e) {
      await Promise.allSettled(inFlight);
      throw e;
    }

    const inputFile = isBig
      ? new Api.InputFileBig({ id: fileId, parts: partIndex, name: fileName })
      : new Api.InputFile({ id: fileId, parts: partIndex, name: fileName, md5Checksum: md5 ? md5.digest('hex') : '' });

    const sent = await this.client.sendFile(this.peer, {
      file: inputFile,
      caption: String(caption || fileName).slice(0, 1000),
      parseMode: false,
      forceDocument: true,
      attributes: [new Api.DocumentAttributeFilename({ fileName })],
    });

    const msgId = sent.id;
    const part = {
      msgId,
      size,
      chat: this.channelRef ? {
        type: this.channelRef.type,
        id: this.channelRef.id,
        accessHash: this.channelRef.accessHash,
        username: this.channelRef.username || '',
      } : { type: 'self', id: 'self' },
    };
    if (nonceHex) part.nonce = nonceHex;
    this._msgCache.set(this._msgKey(part), { msg: sent, at: Date.now() });
    return part;
  }

  /** Upload a local file (automatically splits if larger than MAX_PART_SIZE). */
  async uploadLocalFile(localPath, displayName, onProgress, signal, folder) {
    if (!this.peer) throw new Error('No storage channel selected');
    const stat = await fs.promises.stat(localPath);
    const total = stat.size;
    const parts = [];
    const baseName = displayName || path.basename(localPath);

    // Telegram rejects empty files, so they live in the index only.
    if (total === 0) return { size: 0, parts: [], encrypted: false };

    const numParts = Math.ceil(total / MAX_PART_SIZE);
    let cumulative = 0;
    for (let i = 0; i < numParts; i++) {
      const start = i * MAX_PART_SIZE;
      const end = Math.min(total - 1, start + MAX_PART_SIZE - 1);
      const partSize = end - start + 1;
      const partName = numParts === 1 ? baseName : `${baseName}.part${String(i + 1).padStart(3, '0')}`;
      const stream = fs.createReadStream(localPath, { start, end, highWaterMark: UP_CHUNK });
      const part = await this._uploadStreamPart({
        stream,
        size: partSize,
        fileName: partName,
        caption: this._caption(baseName, folder, i + 1, numParts),
        onChunkProgress: (d) => onProgress && onProgress(cumulative + d, total),
        signal,
      });
      cumulative += partSize;
      parts.push(part);
    }
    return { size: total, parts, encrypted: parts.some((p) => p.nonce) };
  }

  /** File name plus the drive folder, so the channel is readable on its own in Telegram. */
  _caption(name, folder, part, total) {
    const title = total > 1 ? `${name} (part ${part}/${total})` : name;
    // With encryption on, do not reveal the folder structure to Telegram.
    if (!folder || this.encryptUploads) return title;
    return `${title}\n\u{1F4C1} ${folder}`;
  }

  /** Upload from an incoming readable stream of known size, split into parts without buffering them. */
  async uploadDirectStream(readable, displayName, total, onProgress, signal, folder) {
    if (!this.peer) throw new Error('No storage channel selected');
    if (total === 0) {
      readable.resume();
      return { size: 0, parts: [], encrypted: false };
    }
    const numParts = Math.ceil(total / MAX_PART_SIZE);
    const source = readable[Symbol.asyncIterator]();
    let leftover = null;
    const take = async function* (want) {
      let left = want;
      while (left > 0) {
        let buf = leftover;
        leftover = null;
        if (!buf) {
          const next = await source.next();
          if (next.done) return;
          buf = next.value;
        }
        if (buf.length > left) {
          leftover = buf.subarray(left);
          buf = buf.subarray(0, left);
        }
        left -= buf.length;
        yield buf;
      }
    };

    const parts = [];
    try {
      for (let i = 0; i < numParts; i++) {
        const base = i * MAX_PART_SIZE;
        const size = Math.min(MAX_PART_SIZE, total - base);
        parts.push(await this._uploadStreamPart({
          stream: take(size),
          size,
          fileName: numParts === 1 ? displayName : `${displayName}.part${String(i + 1).padStart(3, '0')}`,
          caption: this._caption(displayName, folder, i + 1, numParts),
          onChunkProgress: (done) => onProgress && onProgress(base + done, total),
          signal,
        }));
      }
    } catch (e) {
      if (parts.length) this.deleteMessages(parts).catch(() => {}); // do not leave half a file behind
      throw e;
    }
    return { size: total, parts, encrypted: parts.some((p) => p.nonce) };
  }

  /** Upload a stream; when its size is unknown it is spooled to disk first. */
  async uploadFromStream(readable, displayName, knownSize, tempDir, onProgress, signal, folder) {
    if (typeof knownSize === 'number' && knownSize >= 0) {
      return await this.uploadDirectStream(readable, displayName, knownSize, onProgress, signal, folder);
    }
    fs.mkdirSync(tempDir, { recursive: true });
    const tmpFile = path.join(tempDir, `up-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await pipeline(readable, fs.createWriteStream(tmpFile), { signal });
      return await this.uploadLocalFile(tmpFile, displayName, onProgress, signal, folder);
    } finally {
      await fs.promises.unlink(tmpFile).catch(() => {});
    }
  }

  // ---------- Download & HTTP Range Streaming ----------
  _msgKey(part) {
    const cid = part.chat ? `${part.chat.type}:${part.chat.id}` : 'default';
    return `${cid}:${part.msgId}`;
  }

  async _getMessage(part, fresh = false) {
    const k = this._msgKey(part);
    const cached = this._msgCache.get(k);
    if (!fresh && cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.msg;

    if (!this.isOnline()) {
      const e = new Error('Offline — Telegram not reachable');
      e.code = 'OFFLINE';
      throw e;
    }

    const peer = part.chat ? this._refToPeer(part.chat) : this.peer;
    let msgs;
    try {
      msgs = [await this._lookupMessage(part, peer)];
      this.markOnline();
    } catch (e) {
      if (isNetworkErr(e)) {
        this.markOffline(8000);
        e.code = 'OFFLINE';
      }
      throw e;
    }
    const msg = msgs && msgs[0];
    if (!msg || !msg.document) {
      const e = new Error(`Telegram message ${part.msgId} missing or deleted`);
      e.code = 'ENOENT';
      throw e;
    }
    this._msgCache.set(k, { msg, at: Date.now() });
    return msg;
  }

  /** Opening a folder asks for many messages at once; send them to Telegram as one request. */
  _lookupMessage(part, peer) {
    const key = part.chat ? `${part.chat.type}:${part.chat.id}` : 'default';
    let batch = this._msgBatches.get(key);
    if (!batch) {
      const ids = new Set();
      const result = new Promise((resolve) => setTimeout(resolve, 15)).then(async () => {
        if (this._msgBatches.get(key) === batch) this._msgBatches.delete(key);
        const list = await withTimeout(
          this.client.getMessages(peer, { ids: [...ids] }), READ_TIMEOUT_MS, 'Telegram message lookup timed out'
        );
        return new Map((list || []).filter(Boolean).map((m) => [m.id, m]));
      });
      batch = { ids, result };
      this._msgBatches.set(key, batch);
    }
    batch.ids.add(part.msgId);
    if (batch.ids.size >= 100) this._msgBatches.delete(key);
    return batch.result.then((map) => map.get(part.msgId));
  }

  _cacheGet(key) {
    const buf = this._chunkCache.get(key);
    if (!buf) return null;
    this._chunkCache.delete(key); // move to the "recently used" end
    this._chunkCache.set(key, buf);
    return buf;
  }

  _cacheSet(key, buf) {
    this._chunkCache.set(key, buf);
    while (this._chunkCache.size > CHUNK_CACHE_MAX) {
      this._chunkCache.delete(this._chunkCache.keys().next().value);
    }
  }

  async _getChunk(part, alignedOffset) {
    if (part.nonce && !this.encKey) throw lockedError(); // never hand out scrambled bytes
    const ck = `${this._msgKey(part)}@${alignedOffset}`;
    const hit = this._cacheGet(ck);
    if (hit) return hit;
    if (!this.isOnline()) {
      const e = new Error('Offline — Telegram not reachable');
      e.code = 'OFFLINE';
      throw e;
    }
    if (this._inFlightChunks.has(ck)) return await this._inFlightChunks.get(ck);

    const promise = (async () => {
      const load = async (fresh) => {
        const msg = await this._getMessage(part, fresh);
        const doc = msg.document;
        const loc = new Api.InputDocumentFileLocation({
          id: doc.id,
          accessHash: doc.accessHash,
          fileReference: doc.fileReference,
          thumbSize: '',
        });
        const res = await withTimeout(
          this.client.invoke(new Api.upload.GetFile({
            location: loc,
            offset: bigInt(alignedOffset),
            limit: GET_CHUNK,
            precise: true,
          })),
          READ_TIMEOUT_MS,
          'Telegram chunk download timed out'
        );
        this.markOnline();
        return Buffer.from(res.bytes || []);
      };

      let buf;
      try {
        buf = await load(false);
      } catch (e) {
        if (e && /FILE_REFERENCE_/.test(e.errorMessage || '')) {
          buf = await load(true);
        } else {
          if (isNetworkErr(e)) {
            this.markOffline(8000);
            e.code = 'OFFLINE';
          }
          throw e;
        }
      }
      if (part.nonce && this.encKey) {
        buf = applyCTR(this.encKey, part.nonce, alignedOffset, buf);
      }
      this._cacheSet(ck, buf);
      return buf;
    })();

    this._inFlightChunks.set(ck, promise);
    try {
      return await promise;
    } finally {
      this._inFlightChunks.delete(ck);
    }
  }

  /** Stream bytes [start, end] inclusive across one or more Telegram message parts. */
  async *readFileRange(node, start = 0, end = null) {
    const total = Number(node.size) || 0;
    if (total === 0) return;
    const s = Math.max(0, start);
    const e = end === null || end >= total ? total - 1 : end;
    if (s > e) return;

    let partStart = 0;
    for (const part of node.parts || []) {
      const pSize = Number(part.size) || 0;
      const partEnd = partStart + pSize - 1;
      if (partEnd >= s && partStart <= e) {
        const localStart = Math.max(0, s - partStart);
        const localEnd = Math.min(pSize - 1, e - partStart);
        yield* this._readPart(part, localStart, localEnd);
      }
      partStart += pSize;
      if (partStart > e) break;
    }
  }

  /**
   * Read one message sequentially, downloading several chunks at a time. The window starts at one
   * chunk (thumbnails and headers read very little), doubles while the connection keeps up, and
   * shrinks on slow links so parallel requests do not time each other out.
   */
  async *_readPart(part, start, end) {
    let next = Math.floor(start / GET_CHUNK) * GET_CHUNK;
    let cursor = start;
    let window = 1;
    const queue = [];
    const fill = () => {
      while (queue.length < window && next <= end) {
        const offset = next;
        const startedAt = Date.now();
        const load = this._getChunk(part, offset).then((buf) => ({ buf, ms: Date.now() - startedAt }));
        load.catch(() => {}); // reported when it is awaited; may be abandoned if the reader stops
        queue.push({ offset, load });
        next += GET_CHUNK;
      }
    };
    fill();
    while (queue.length) {
      const { offset, load } = queue.shift();
      const { buf, ms } = await load;
      if (ms > 4000) window = Math.max(1, window >> 1);
      else window = Math.min(READ_AHEAD_MAX, window * 2);
      const slice = buf.subarray(cursor - offset, end - offset + 1);
      if (!slice.length) {
        const e = new Error('Telegram returned less data than expected');
        e.code = 'EIO';
        throw e;
      }
      cursor += slice.length;
      if (cursor <= end) fill();
      yield slice;
    }
  }

  /** Small preview Telegram already made for photos/videos/PDFs. Null when there is none. */
  async getThumbnail(node) {
    const part = node.parts && node.parts[0];
    if (!part || part.nonce) return null;
    const load = async (fresh) => this._loadThumbnail((await this._getMessage(part, fresh)).document);
    try {
      return await load(false);
    } catch (e) {
      if (/FILE_REFERENCE_/.test((e && e.errorMessage) || '')) return await load(true);
      throw e;
    }
  }

  async _loadThumbnail(doc) {
    const sizes = (doc.thumbs || []).filter((t) => t.className === 'PhotoSize' && t.type);
    const best = sizes.find((t) => t.type === 'm') || sizes[sizes.length - 1];
    if (!best) return null;
    const res = await withTimeout(this.client.invoke(new Api.upload.GetFile({
      location: new Api.InputDocumentFileLocation({
        id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: best.type,
      }),
      offset: bigInt(0),
      limit: GET_CHUNK,
    })), READ_TIMEOUT_MS);
    return Buffer.from(res.bytes || []);
  }

  /** Delete messages belonging to removed files from Telegram. */
  async deleteMessages(parts) {
    if (!parts || !parts.length) return;
    const groups = new Map();
    for (const pt of parts) {
      if (!pt || !pt.msgId) continue;
      const ref = pt.chat || this.channelRef || { type: 'self', id: 'self' };
      const k = `${ref.type}:${ref.id}`;
      if (!groups.has(k)) groups.set(k, { ref, ids: [] });
      groups.get(k).ids.push(pt.msgId);
    }
    for (const { ref, ids } of groups.values()) {
      try {
        const peer = this._refToPeer(ref);
        await this.client.deleteMessages(peer, ids, { revoke: true });
      } catch (e) {
        this.log('Delete message warning:', e.message);
      }
    }
  }

  // ---------- Index Backup to Telegram Channel ----------
  async backupIndex(jsonObj) {
    if (!this.peer) throw new Error('No storage channel selected');
    const data = Buffer.from(JSON.stringify(jsonObj), 'utf8');
    const file = new CustomFile(INDEX_FILENAME, data.length, '', data);
    const sent = await this.client.sendFile(this.peer, {
      file,
      caption: `${CHANNEL_TAG} index rev:${jsonObj.rev || 0}`,
      parseMode: false,
      forceDocument: true,
    });
    return sent.id;
  }

  async _findIndexMessages(max) {
    const msgs = await this.client.getMessages(this.peer, { limit: 10, search: CHANNEL_TAG });
    return (msgs || []).filter((m) => m && m.document && (m.document.attributes || [])
      .some((a) => a.className === 'DocumentAttributeFilename' && a.fileName === INDEX_FILENAME)).slice(0, max);
  }

  async restoreLatestIndex() {
    if (!this.peer) return null;
    try {
      for (const m of await this._findIndexMessages(10)) {
        try {
          const buf = await this.client.downloadMedia(m);
          if (buf) return JSON.parse(buf.toString('utf8'));
        } catch (e) {
          this.log('Skipping unreadable index backup:', e.message);
        }
      }
    } catch (e) {
      this.log('Index restore warning:', e.message);
    }
    return null;
  }
}

module.exports = { TelegramStorage, CHANNEL_TITLE, LEGACY_CHANNEL_TITLE, MAX_PART_SIZE };
