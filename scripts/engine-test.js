'use strict';
// Runs the real engine against an in-memory Telegram: upgrade from the old version, uploads, reads,
// shared messages, encryption, restore on a new PC, and going offline.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { Engine } = require('../src/engine');
const { FakeTelegram, SESSION } = require('./fake-telegram');
const { menuReg, driveIconReg } = require('../src/context-menu');
const { cleanDriveName } = require('../src/utils');

const read = async (engine, p, a = 0, b = null) => {
  const node = engine.index.get(p);
  const out = [];
  for await (const c of engine.readFileRange(node, a, b === null ? node.size - 1 : b)) out.push(c);
  return Buffer.concat(out);
};
const base = {
  apiId: 1, apiHash: 'x', session: SESSION, autoMount: false, tunnelAutoStart: false, contextMenuEnabled: false,
  sharePort: 0, shareLanAccess: false, perfDefaultsV2: true, autoStartDefaultsV3: true,
};
const dirs = [];
function dataDir(files = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 't2c-engine-'));
  dirs.push(d);
  for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(d, name), JSON.stringify(data));
  return d;
}
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('Timed out: ' + fn); await new Promise((r) => setTimeout(r, 10)); }
};

(async () => {
  const tg = new FakeTelegram({ latency: 5 });
  const restore = tg.install();
  const engines = [];
  const start = async (dir, opts = {}) => {
    const e = new Engine({ dataDir: dir, ...opts });
    engines.push(e);
    await e.start();
    return e;
  };
  try {
    // 1. Upgrade: data written by version 1.x
    const oldFile = Buffer.from('file from the old version');
    tg.messages.set(50, { id: 50, name: 'old.txt', caption: 'old.txt', data: oldFile });
    tg.nextId = 51;
    const channelRef = { type: 'channel', id: '100', accessHash: '1', title: 'Telegram Drive Storage' };
    const chat = { type: 'channel', id: '100', accessHash: '1', username: '' };
    const dir = dataDir({
      'settings.json': { ...base, driveLetter: 'J', volumeLabel: 'Telegram Drive', channelRef },
      'index.json': { app: 'telegram-drive', rev: 3, nodes: [
        { path: '/Work', type: 'dir', mtime: 1 },
        { path: '/Work/old.txt', type: 'file', size: oldFile.length, parts: [{ msgId: 50, size: oldFile.length, chat }], mtime: 1 }] },
      'shares.json': { shares: [{ token: 'oldtoken', path: '/Work/old.txt', type: 'file' }] },
    });
    const e = await start(dir);
    await until(() => e.settings.user);
    assert.strictEqual(e.settings.volumeLabel, 'Tele2Cloud');
    assert.strictEqual(e.settings.driveLetter, 'J');
    assert.strictEqual(e.settings.channelRef.id, '100', 'keeps using the existing channel');
    assert.strictEqual(tg.channels.length, 1, 'no second channel');
    assert.strictEqual(tg.channels[0].title, 'Tele2Cloud Storage');
    assert.deepStrictEqual(await read(e, '/Work/old.txt'), oldFile);
    assert.ok(e.shares.getByToken('oldtoken'));
    console.log('[PASS] upgrade keeps channel, files, letter and links');

    // 2. Upload and parallel read, whole and by range
    const big = crypto.randomBytes(12 * 1024 * 1024 + 123);
    await e.uploadStream('/Work/Sub/big.bin', Readable.from([big.subarray(0, 700000), big.subarray(700000)]), big.length);
    assert.ok([...tg.messages.values()].some((m) => m.caption.includes('/Work/Sub')), 'folder is written in the channel');
    tg.maxInFlight = 0;
    assert.ok((await read(e, '/Work/Sub/big.bin')).equals(big));
    assert.ok(tg.maxInFlight >= 4, 'reads several chunks at once');
    assert.ok((await read(e, '/Work/Sub/big.bin', 524000, 3000001)).equals(big.subarray(524000, 3000002)));
    await assert.rejects(e.uploadStream('/cut.bin', Readable.from([big.subarray(0, 1000)]), 5000), /interrupted/);
    assert.strictEqual(e.index.get('/cut.bin'), null);
    await e.uploadStream('/unknown.bin', Readable.from([big.subarray(0, 1000)]), null);
    assert.ok((await read(e, '/unknown.bin')).equals(big.subarray(0, 1000)));
    await e.uploadStream('/empty.txt', Readable.from([]), 0);
    assert.strictEqual(e.index.get('/empty.txt').size, 0);
    console.log('[PASS] uploads, empty files, interrupted uploads and parallel range reads');

    // 3. A folder from disk, one item failing
    const src = dataDir();
    fs.mkdirSync(path.join(src, 'Trip', 'Day 1'), { recursive: true });
    for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(src, 'Trip', 'Day 1', `p${i}.txt`), `photo ${i}`);
    const r = await e.uploadPaths([path.join(src, 'Trip'), path.join(src, 'missing.txt')], '/');
    assert.strictEqual(r.uploaded, 7);
    assert.strictEqual(r.failed.length, 1);
    assert.strictEqual((await read(e, '/Trip/Day 1/p6.txt')).toString(), 'photo 6');
    console.log('[PASS] folder upload continues past a failing file');

    // 4. Deleting one of two files that share a message keeps the message
    const n = e.index.get('/Work/old.txt');
    e.index.putFile('/copy.txt', { size: n.size, parts: n.parts });
    await e.deletePath('/copy.txt');
    await e._flushDeadParts();
    assert.deepStrictEqual(tg.messages.get(50).data, oldFile);
    const gone = e.index.get('/unknown.bin').parts[0].msgId;
    await e.deletePath('/unknown.bin');
    await e._flushDeadParts();
    assert.ok(!tg.messages.has(gone));
    console.log('[PASS] delete removes messages from Telegram only when unused');

    // 5. Links: move with the folder, never escape the drive
    const link = await e.linkFromOsPath('J:\\Trip\\Day 1\\p1.txt');
    await e.movePath('/Trip', '/Holiday');
    assert.strictEqual(e.shares.getByToken(link.token).path, '/Holiday/Day 1/p1.txt');
    await assert.rejects(e.linkFromOsPath('C:\\Windows\\win.ini'), /not inside/);
    e.mounter.pendingUploads = async () => [{ id: 1, name: '/Just Pasted.mp4', size: 5, uploading: true }];
    const early = await e.linkFromOsPath('J:\\Just Pasted.mp4');
    const page = await fetch(`http://127.0.0.1:${e.shareServer.port}/s/${early.token}`).then((x) => x.text());
    assert.match(page, /Still uploading/);
    e.mounter.pendingUploads = async () => [];
    console.log('[PASS] links follow moves and work while a file is still uploading');

    // 6. Local previews: signed, no share created, not reachable through the public address
    const before = e.shares.list().length;
    const url = e.shareServer.localUrl('/Holiday/Day 1/p2.txt', 'raw');
    assert.strictEqual(await fetch(url).then((x) => x.text()), 'photo 2');
    assert.strictEqual((await fetch(url.replace('p2', 'p3'))).status, 403);
    assert.strictEqual((await fetch(url, { headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 403);
    assert.strictEqual(e.shares.list().length, before);
    console.log('[PASS] previews stay private');

    // 7. Encryption: key survives a restart, old files stay readable after turning it off
    const vault = { seal: (b) => b.toString('base64'), open: (s) => Buffer.from(s, 'base64') };
    e.keyVault = vault;
    e.setupEncryption('correct horse');
    const secret = Buffer.from('very secret text');
    await e.uploadStream('/secret.txt', Readable.from([secret]), secret.length);
    assert.ok(![...tg.messages.values()].some((m) => m.data.equals(secret)), 'plain text never reaches Telegram');
    await e.backupNow();
    await e.shutdown();
    const e2 = await start(dir, { keyVault: vault });
    await until(() => e2.isTelegramOnline());
    assert.deepStrictEqual(await read(e2, '/secret.txt'), secret);
    e2.disableEncryption();
    assert.deepStrictEqual(await read(e2, '/secret.txt'), secret);
    await e2.shutdown();
    console.log('[PASS] encryption');

    // 8. New PC: finds the channel, restores folders, asks for the passphrase instead of returning noise
    const pc2 = await start(dataDir({ 'settings.json': { ...base, volumeLabel: 'Mine' } }));
    await until(() => pc2.isTelegramOnline() && pc2.index.has('/Holiday/Day 1'));
    assert.strictEqual(tg.channels.length, 1);
    assert.strictEqual(pc2.settings.volumeLabel, 'Mine');
    await assert.rejects(read(pc2, '/secret.txt'), /encrypted/);
    await assert.rejects(pc2.uploadStream('/x', Readable.from([secret]), secret.length), /encrypted/);
    assert.throws(() => pc2.unlockEncryption('wrong'), /Incorrect/);
    pc2.unlockEncryption('correct horse');
    assert.deepStrictEqual(await read(pc2, '/secret.txt'), secret);
    console.log('[PASS] second PC restores everything');

    // 9. Offline start keeps the user signed in
    tg.online = false;
    const off = await start(dir);
    await new Promise((x) => setTimeout(x, 200));
    assert.strictEqual(off.settings.session, SESSION);
    assert.strictEqual(off.user.name, 'Test User');
    assert.strictEqual(off.isTelegramOnline(), false);
    tg.online = true;
    await off._checkConnection();
    assert.strictEqual(off.isTelegramOnline(), true);
    console.log('[PASS] offline start and reconnect');

    // 10. Old cache folders: only fully uploaded ones are removed
    const cache = off.mounter.cacheDir;
    const put = (d, dirty) => {
      for (const k of ['vfs', 'vfsMeta']) fs.mkdirSync(path.join(cache, k, d), { recursive: true });
      fs.writeFileSync(path.join(cache, 'vfs', d, 'a.bin'), 'x');
      if (dirty !== null) fs.writeFileSync(path.join(cache, 'vfsMeta', d, 'a.bin'), JSON.stringify({ Dirty: dirty }));
    };
    put('clean', false); put('dirty', true); put('nometa', null); put('tele2cloud', false);
    const cleaned = await off.mounter.cleanOldCaches();
    assert.strictEqual(cleaned.removed, 1);
    assert.deepStrictEqual(fs.readdirSync(path.join(cache, 'vfs')).sort(), ['dirty', 'nometa', 'tele2cloud']);
    console.log('[PASS] old cache cleanup keeps anything not uploaded');

    // 11. Names and registry text
    assert.strictEqual(cleanDriveName('  My: Drive/2 '), 'My Drive 2');
    assert.strictEqual(cleanDriveName('???'), 'Tele2Cloud');
    assert.strictEqual(cleanDriveName('x'.repeat(50)).length, 32);
    const reg = menuReg({ letter: 'J', icon: 'C:\\a\\i.ico', launcher: 'C:\\a b\\l.vbs', runtimeFile: 'C:\\r.json', startScript: 'C:\\s.vbs' }).join('\n');
    assert.ok(reg.includes('"AppliesTo"="System.ItemPathDisplay:~< \\"J:\\\\\\""'));
    assert.ok(reg.includes('@="wscript.exe //B //NoLogo \\"C:\\\\a b\\\\l.vbs\\" copy-link \\"%1\\"'));
    assert.ok(reg.includes('[-HKEY_CURRENT_USER\\Software\\Classes\\*\\shell\\TelegramDrive01CopyLink]'));
    const iconReg = driveIconReg({ letter: 'J', previousLetter: 'T', icon: 'C:\\Windows\\System32\\shell32.dll,8' });
    assert.ok(iconReg[0].startsWith('[-') && iconReg[0].endsWith('Drives\\T]'));
    assert.ok(iconReg.includes('@="C:\\\\Windows\\\\System32\\\\shell32.dll,8"'));
    assert.ok(!driveIconReg({ letter: 'J', previousLetter: 'J', icon: 'i' }).some((l) => l.startsWith('[-')));
    console.log('[PASS] drive names and Explorer registry entries');
    console.log('\nALL ENGINE TESTS PASSED!');
  } finally {
    restore();
    for (const x of engines) await x.shutdown().catch(() => {});
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((err) => { console.error('TEST FAILED:', err); process.exit(1); });
