'use strict';
// In-memory stand-in for the Telegram client, so tests can run the real engine without an account.
const { Api } = require('telegram');
const { TelegramStorage } = require('../src/telegram');

// A well-formed session string: format version, data center, address length, address, port, key.
const address = Buffer.from('149.154.167.51');
const SESSION = '1' + Buffer.concat([
  Buffer.from([2, 0, address.length]), address, Buffer.from([1, 187]), Buffer.alloc(256, 7),
]).toString('base64');

class FakeTelegram {
  constructor({ latency = 0, title = 'Telegram Drive Storage' } = {}) {
    this.latency = latency;
    this.online = true;
    this.channels = title ? [{ id: '100', accessHash: '1', title }] : [];
    this.messages = new Map();
    this.uploads = new Map();
    this.nextId = 1;
    this.calls = [];
    this.inFlight = 0;
    this.maxInFlight = 0;
  }

  /** Point every TelegramStorage created from now on at this fake. */
  install() {
    const fake = this;
    const original = TelegramStorage.prototype.connect;
    TelegramStorage.prototype.connect = async function connect() { this.client = fake.client(); };
    return () => { TelegramStorage.prototype.connect = original; };
  }

  document(m) {
    return {
      id: m.id, document: { id: m.id, accessHash: 0, fileReference: Buffer.alloc(0), thumbs: [],
        attributes: [{ className: 'DocumentAttributeFilename', fileName: m.name }] }, caption: m.caption,
    };
  }

  client() {
    const fake = this;
    const wait = async () => {
      if (fake.latency) await new Promise((r) => setTimeout(r, fake.latency));
      if (!fake.online) throw new Error('CONNECTION lost');
    };
    return {
      connected: true,
      session: { save: () => SESSION },
      async destroy() {},
      async getMe() { return { id: 7, firstName: 'Test', lastName: 'User', phone: '911234567890' }; },
      async getDialogs() {
        return fake.channels.map((c) => ({ entity: { ...c, className: 'Channel', broadcast: true, creator: true } }));
      },
      async getMessages(_peer, { ids, search, limit }) {
        fake.calls.push('getMessages');
        await wait();
        if (ids) return ids.map((id) => (fake.messages.has(id) ? fake.document(fake.messages.get(id)) : undefined));
        return [...fake.messages.values()].filter((m) => m.caption.includes(search)).reverse().slice(0, limit).map((m) => fake.document(m));
      },
      async deleteMessages(_peer, ids) { for (const id of ids) fake.messages.delete(id); },
      async downloadMedia(m) { return fake.messages.get(m.id).data; },
      async sendFile(_peer, { file, caption }) {
        await wait();
        const data = file.buffer || Buffer.concat(fake.uploads.get(String(file.id)));
        const m = { id: fake.nextId++, name: file.name, caption, data };
        fake.messages.set(m.id, m);
        return fake.document(m);
      },
      async invoke(req) {
        fake.calls.push(req.className);
        fake.inFlight++;
        fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
        try { await wait(); } finally { fake.inFlight--; }
        if (req instanceof Api.upload.SaveFilePart || req instanceof Api.upload.SaveBigFilePart) {
          const k = String(req.fileId);
          if (!fake.uploads.has(k)) fake.uploads.set(k, []);
          fake.uploads.get(k)[req.filePart] = Buffer.from(req.bytes);
          return true;
        }
        if (req instanceof Api.upload.GetFile) {
          const { data } = fake.messages.get(Number(req.location.id));
          return { bytes: data.subarray(Number(req.offset), Number(req.offset) + req.limit) };
        }
        if (req instanceof Api.channels.GetChannels) return { chats: fake.channels.filter((c) => c.id === String(req.id[0].channelId)) };
        if (req instanceof Api.channels.EditTitle) { fake.channels[0].title = req.title; return true; }
        if (req instanceof Api.channels.CreateChannel) {
          const c = { id: String(100 + fake.channels.length), accessHash: '1', title: req.title };
          fake.channels.push(c);
          return { chats: [c] };
        }
        return true;
      },
    };
  }
}

module.exports = { FakeTelegram, SESSION };
