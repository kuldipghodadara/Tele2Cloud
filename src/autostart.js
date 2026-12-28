'use strict';
// Zero-admin Windows startup registration (HKCU\Software\Microsoft\Windows\CurrentVersion\Run).
// Launches Tele2Cloud silently (--hidden) in the system tray so the drive letter
// (e.g. T:\) is automatically mounted in Windows Explorer every time you sign in to Windows.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const VALUE_NAME = 'Tele2Cloud';
const LEGACY_VALUE_NAME = 'TelegramDrive'; // before the rename

function reg(args) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout) + String(stderr) });
    });
  });
}

function startupCommand(projectDir, isPackaged, execPath) {
  if (isPackaged) {
    return `"${execPath}" --hidden`;
  }
  const hiddenVbs = path.join(projectDir, 'Start Tele2Cloud Hidden.vbs');
  if (fs.existsSync(hiddenVbs)) {
    return `wscript.exe //B //NoLogo "${hiddenVbs}"`;
  }
  return `"${execPath}" "${projectDir}" --hidden`;
}

async function setAutoStart({ enabled, projectDir, isPackaged, execPath }) {
  if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
  await reg(['delete', RUN_KEY, '/v', LEGACY_VALUE_NAME, '/f']);
  if (enabled) {
    const cmd = startupCommand(projectDir, isPackaged, execPath);
    const r = await reg(['add', RUN_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', cmd, '/f']);
    return { ok: r.ok, command: cmd, out: r.out };
  }
  const r = await reg(['delete', RUN_KEY, '/v', VALUE_NAME, '/f']);
  return { ok: true, out: r.out };
}

async function isAutoStartEnabled() {
  if (process.platform !== 'win32') return false;
  const r = await reg(['query', RUN_KEY, '/v', VALUE_NAME]);
  return r.ok;
}

module.exports = { setAutoStart, isAutoStartEnabled };
