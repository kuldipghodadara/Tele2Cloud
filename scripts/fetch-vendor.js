'use strict';
// Downloads the two programs the drive needs into vendor/: rclone and the WinFsp installer.
// Versions and checksums are fixed, so every build contains exactly the same files.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VENDOR = path.join(__dirname, '..', 'vendor');
const RCLONE = 'rclone-v1.76.1-windows-amd64';
const FILES = [
  {
    name: 'rclone.exe',
    sha256: 'a85e45ea173c71fba29698c784a2af6173a3baafc522e67b409c3de6c4ad80c7',
    url: `https://github.com/rclone/rclone/releases/download/v1.76.1/${RCLONE}.zip`,
    inZip: `${RCLONE}/rclone.exe`,
  },
  {
    name: 'winfsp.msi',
    sha256: '073a70e00f77423e34bed98b86e600def93393ba5822204fac57a29324db9f7a',
    url: 'https://github.com/winfsp/winfsp/releases/download/v2.1/winfsp-2.1.25156.msi',
  },
];

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function download(url, to) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  fs.writeFileSync(to, Buffer.from(await res.arrayBuffer()));
}

function unzip(zip, dir) {
  // Windows has a tar that reads zip files; the one from Git does not, so use the full path.
  if (process.platform === 'win32') {
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', dir]);
  } else {
    execFileSync('unzip', ['-q', zip, '-d', dir]);
  }
}

async function main() {
  fs.mkdirSync(VENDOR, { recursive: true });
  for (const f of FILES) {
    const target = path.join(VENDOR, f.name);
    if (fs.existsSync(target) && sha256(target) === f.sha256) {
      console.log(`${f.name}: ready`);
      continue;
    }
    console.log(`${f.name}: downloading...`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tele2cloud-'));
    try {
      let file = path.join(tmp, 'download');
      await download(f.url, file);
      if (f.inZip) {
        unzip(file, tmp);
        file = path.join(tmp, f.inZip);
      }
      if (sha256(file) !== f.sha256) throw new Error(`${f.name}: the checksum does not match`);
      fs.copyFileSync(file, target);
      console.log(`${f.name}: ready`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
