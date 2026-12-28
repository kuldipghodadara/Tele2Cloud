'use strict';
// Smoke tests verifying IndexStore, ShareStore, Crypto, WebDAV, and ShareServer (including Range streaming & shell auth).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { IndexStore } = require('../src/index-store');
const { ShareStore } = require('../src/share-store');
const { deriveKey, newNonce, applyCTR, keyVerifier } = require('../src/crypto');
const { WebDAVServer } = require('../src/webdav');
const { ShareServer } = require('../src/share-server');
const { winToVirtual, virtualToWin, telegramMessageLink } = require('../src/utils');

function req(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tgdrive-test-'));
  try {
    // 1. Utils
    assert.strictEqual(winToVirtual('T:\\Docs\\Report.pdf', 'T'), '/Docs/Report.pdf');
    assert.strictEqual(virtualToWin('/Docs/Report.pdf', 'T'), 'T:\\Docs\\Report.pdf');
    assert.strictEqual(telegramMessageLink({ type: 'channel', id: '1234567890' }, 42), 'https://t.me/c/1234567890/42');
    console.log('[PASS] utils path & Telegram link helpers');

    // 2. Crypto CTR + Range seeking
    const { key, saltHex } = deriveKey('secret-pass');
    const nonce = newNonce();
    const plain = Buffer.from('Hello Tele2Cloud streaming encryption test 0123456789!');
    const enc = applyCTR(key, nonce, 0, plain);
    assert.notDeepStrictEqual(enc, plain);
    const decFull = applyCTR(key, nonce, 0, enc);
    assert.deepStrictEqual(decFull, plain);
    // Mid-stream Range decrypt (offset 17, unaligned!)
    const decSlice = applyCTR(key, nonce, 17, enc.subarray(17, 35));
    assert.deepStrictEqual(decSlice, plain.subarray(17, 35));
    assert.strictEqual(keyVerifier(deriveKey('secret-pass', saltHex).key), keyVerifier(key));
    console.log('[PASS] AES-256-CTR streaming encryption & unaligned Range seeking');

    // 3. IndexStore
    const idx = new IndexStore(path.join(tmp, 'index.json'));
    idx.mkdirp('/Videos');
    idx.mkdirp('/Docs');
    const sampleBuf = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    idx.putFile('/Docs/hello.txt', { size: sampleBuf.length, parts: [{ msgId: 1, size: sampleBuf.length }], mime: 'text/plain; charset=utf-8' });
    idx.move('/Docs/hello.txt', '/Docs/renamed.txt');
    assert.strictEqual(idx.get('/Docs/hello.txt'), null);
    assert.ok(idx.get('/Docs/renamed.txt'));
    assert.strictEqual(idx.search('renamed').length, 1);
    idx.saveNow();
    const idx2 = new IndexStore(path.join(tmp, 'index.json'));
    assert.strictEqual(idx2.load(), true);
    assert.ok(idx2.get('/Docs/renamed.txt'));
    console.log('[PASS] IndexStore CRUD, move, search, and persistence');

    // 4. ShareStore
    const shares = new ShareStore(path.join(tmp, 'shares.json'));
    const s1 = shares.ensureShare('/Docs/renamed.txt', 'file');
    const s2 = shares.ensureShare('/Docs/renamed.txt', 'file');
    assert.strictEqual(s1.token, s2.token, 'ensureShare should be idempotent');
    shares.handleMove('/Docs/renamed.txt', '/Docs/moved.txt');
    assert.strictEqual(shares.getByToken(s1.token).path, '/Docs/moved.txt');
    shares.update(s1.token, { password: 'mypassword' });
    assert.strictEqual(shares.verifyPassword(shares.getByToken(s1.token), 'wrong'), false);
    assert.strictEqual(shares.verifyPassword(shares.getByToken(s1.token), 'mypassword'), true);
    // Clear password for HTTP test below
    shares.update(s1.token, { password: '' });
    console.log('[PASS] ShareStore token persistence, move tracking, and password hashing');

    // Move back for server tests
    idx.move('/Docs/renamed.txt', '/Docs/moved.txt');

    // 5. Mock Engine + WebDAV + ShareServer
    const mockEngine = {
      settings: { driveLetter: 'T', volumeLabel: 'Tele2Cloud', defaultLinkType: 'web' },
      index: idx,
      shares,
      async *readFileRange(_node, start, end) {
        yield sampleBuf.subarray(start, end + 1);
      },
      async isPending() { return false; },
      async linkFromOsPath(osPath) {
        const vp = winToVirtual(osPath, 'T');
        const rec = shares.ensureShare(vp, 'file');
        return { name: path.posix.basename(vp), url: `http://127.0.0.1:${shareSrv.port}/s/${rec.token}`, token: rec.token };
      },
    };

    const dav = new WebDAVServer({ engine: mockEngine, token: 'dav-secret' });
    const davInfo = await dav.start(0);
    // Unauthorized WebDAV rejected
    const unauthDav = await req(`http://127.0.0.1:${davInfo.port}/`, { method: 'PROPFIND' });
    assert.strictEqual(unauthDav.status, 401);
    // Authorized PROPFIND
    const propRes = await req(`http://127.0.0.1:${davInfo.port}/`, {
      method: 'PROPFIND',
      headers: { Authorization: 'Bearer dav-secret', Depth: '1' },
    });
    assert.strictEqual(propRes.status, 207);
    assert.ok(propRes.body.toString().includes('Docs'));
    // Range GET on WebDAV
    const rangeRes = await req(`http://127.0.0.1:${davInfo.port}/Docs/moved.txt`, {
      headers: { Authorization: 'Bearer dav-secret', Range: 'bytes=10-15' },
    });
    assert.strictEqual(rangeRes.status, 206);
    assert.strictEqual(rangeRes.body.toString(), 'ABCDEF');
    console.log('[PASS] WebDAV server auth, PROPFIND, and HTTP 206 Range streaming');

    const shareSrv = new ShareServer({ engine: mockEngine, shellToken: 'shell-secret' });
    const sInfo = await shareSrv.start({ port: 0, host: '127.0.0.1' });

    // Folder share page
    const folderShare = shares.ensureShare('/Docs', 'dir');
    const fPage = await req(`http://127.0.0.1:${sInfo.port}/s/${folderShare.token}`);
    assert.strictEqual(fPage.status, 200);
    assert.ok(fPage.body.toString().includes('moved.txt'));

    // File preview page & Range raw stream
    const filePage = await req(`http://127.0.0.1:${sInfo.port}/s/${s1.token}`);
    assert.strictEqual(filePage.status, 200);
    assert.ok(filePage.body.toString().includes('0123456789'));
    const rawRange = await req(`http://127.0.0.1:${sInfo.port}/s/${s1.token}/raw`, {
      headers: { Range: 'bytes=0-9' },
    });
    assert.strictEqual(rawRange.status, 206);
    assert.strictEqual(rawRange.body.toString(), '0123456789');

    // Shell API security & copy-link flow
    const badShell = await req(`http://127.0.0.1:${sInfo.port}/api/shell/copy-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'T:\\Docs\\moved.txt' }),
    });
    assert.strictEqual(badShell.status, 401);

    const okShell = await req(`http://127.0.0.1:${sInfo.port}/api/shell/copy-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tele2Cloud-Token': 'shell-secret' },
      body: JSON.stringify({ path: 'T:\\Docs\\moved.txt' }),
    });
    assert.strictEqual(okShell.status, 200);
    const parsed = JSON.parse(okShell.body.toString());
    assert.strictEqual(parsed.ok, true);
    assert.strictEqual(parsed.token, s1.token);
    console.log('[PASS] ShareServer folder/file previews, Range streaming, and Explorer shell API');

    await shareSrv.close();
    await dav.close();
    console.log('\nALL SMOKE TESTS PASSED!');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
