'use strict';
// Per-user Windows Explorer integration (HKCU, no admin rights):
//   - right-click items on files and folders inside the drive: Copy link / Share / Open
//   - the drive itself shows the standard Windows drive icon in "This PC"
// Everything is written as one .reg import, so it takes a single process instead of dozens.
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLASSES = 'HKEY_CURRENT_USER\\Software\\Classes';
const TARGETS = [`${CLASSES}\\*\\shell`, `${CLASSES}\\Directory\\shell`];
const ITEMS = [
  { name: 'Tele2Cloud01CopyLink', label: 'Copy Tele2Cloud link', action: 'copy-link' },
  { name: 'Tele2Cloud02Share', label: 'Share with Tele2Cloud...', action: 'share' },
  { name: 'Tele2Cloud03Open', label: 'Open in Tele2Cloud', action: 'open' },
];
// Names used before the Tele2Cloud rename; removed on install so items do not show twice.
const LEGACY_NAMES = ['TelegramDrive01CopyLink', 'TelegramDrive02Share', 'TelegramDrive03Open'];

const driveKey = (letter) => `${CLASSES}\\Applications\\Explorer.exe\\Drives\\${letter}`;
const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function runReg(args) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout) + String(stderr) });
    });
  });
}

function menuReg({ letter, scopeAll, icon, launcher, runtimeFile, startScript }) {
  const lines = removeMenuReg();
  for (const root of TARGETS) {
    for (const item of ITEMS) {
      const key = `${root}\\${item.name}`;
      const cmd = `wscript.exe //B //NoLogo "${launcher}" ${item.action} "%1" "${runtimeFile}" "${startScript}"`;
      lines.push(`[${key}]`, `@=${quote(item.label)}`, `"Icon"=${quote(icon)}`);
      // Explorer query syntax: only show on items whose path starts with our drive letter.
      if (!scopeAll) lines.push(`"AppliesTo"=${quote(`System.ItemPathDisplay:~< "${letter}:\\"`)}`);
      lines.push('', `[${key}\\command]`, `@=${quote(cmd)}`, '');
    }
  }
  return lines;
}

function removeMenuReg() {
  const lines = [];
  for (const root of TARGETS) {
    for (const name of [...LEGACY_NAMES, ...ITEMS.map((i) => i.name)]) lines.push(`[-${root}\\${name}]`);
  }
  lines.push('');
  return lines;
}

/** The standard Windows drive icon, set by name because Explorer can keep showing an older icon otherwise. */
function driveIconReg({ letter, previousLetter, icon }) {
  const lines = [];
  if (previousLetter && previousLetter !== letter) lines.push(`[-${driveKey(previousLetter)}]`, '');
  lines.push(`[${driveKey(letter)}\\DefaultIcon]`, `@=${quote(icon)}`, '');
  return lines;
}

async function importReg(lines) {
  if (process.platform !== 'win32') return { ok: false, error: 'Windows only' };
  const file = path.join(os.tmpdir(), `tele2cloud-${process.pid}-${Date.now()}.reg`);
  const text = ['Windows Registry Editor Version 5.00', '', ...lines, ''].join('\r\n');
  try {
    await fs.promises.writeFile(file, '\ufeff' + text, 'utf16le');
    const r = await runReg(['import', file]);
    return r.ok ? { ok: true } : { ok: false, error: r.out.trim() };
  } finally {
    await fs.promises.unlink(file).catch(() => {});
  }
}

// Windows cannot read files inside the installed app's app.asar archive, so electron-builder also keeps
// the files that Explorer needs next to it (see "asarUnpack" in package.json).
const isInstalled = __dirname.includes('app.asar');
const appDir = path.join(__dirname, '..').replace('app.asar', 'app.asar.unpacked');
const iconFile = path.join(appDir, 'assets', 'icon.ico');

async function installContextMenu({ driveLetter = 'T', runtimeFile, scopeAll = false }) {
  return await importReg(menuReg({
    letter: driveLetter,
    scopeAll,
    icon: iconFile,
    launcher: path.join(appDir, 'src', 'shell-launch.vbs'),
    runtimeFile,
    startScript: isInstalled ? process.execPath : path.join(appDir, 'Start Tele2Cloud Hidden.vbs'),
  }));
}

async function uninstallContextMenu() {
  return await importReg(removeMenuReg());
}

/** Returns { ok, changed }; after a change, Explorer needs refreshExplorerIcons() to drop the old icon. */
async function setStandardDriveIcon({ letter, previousLetter }) {
  const icon = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\shell32.dll,8`; // 8 = hard disk
  const before = await runReg(['query', `${driveKey(letter)}\\DefaultIcon`, '/ve']);
  if (before.ok && before.out.toLowerCase().includes(icon.toLowerCase())) return { ok: true, changed: false };
  const r = await importReg(driveIconReg({ letter, previousLetter, icon }));
  return { ...r, changed: r.ok };
}

function refreshExplorerIcons() {
  if (process.platform !== 'win32') return Promise.resolve();
  // SHCNE_ASSOCCHANGED: Explorer reloads its icons without a restart.
  const script = "Add-Type -Namespace T2C -Name Shell -MemberDefinition '[DllImport(\"shell32.dll\")] "
    + "public static extern void SHChangeNotify(int e, uint f, IntPtr a, IntPtr b);'; "
    + '[T2C.Shell]::SHChangeNotify(0x08000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true }, () => resolve());
  });
}

async function isContextMenuInstalled() {
  if (process.platform !== 'win32') return false;
  return (await runReg(['query', `${TARGETS[0]}\\${ITEMS[0].name}`])).ok;
}

module.exports = {
  installContextMenu, uninstallContextMenu, isContextMenuInstalled, menuReg,
  setStandardDriveIcon, refreshExplorerIcons, driveIconReg,
};
