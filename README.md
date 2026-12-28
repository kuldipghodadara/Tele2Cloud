<p align="center">
  <img src="assets/icon.png" width="120" alt="Tele2Cloud icon">
</p>

<h1 align="center">Tele2Cloud</h1>

<p align="center">
  <b>Use your own Telegram account as a cloud drive on Windows.</b><br>
  A drive in File Explorer, stored in one private Telegram channel, with share links from the right-click menu.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-2.1.0-1f8fff?style=for-the-badge" alt="Version 2.1.0">
  <img src="https://img.shields.io/badge/Windows-10%20%7C%2011-2b2b2b?style=for-the-badge" alt="Windows 10 and 11">
  <a href="../../releases/latest"><img src="https://img.shields.io/badge/download-setup-22a06b?style=for-the-badge" alt="Download the setup"></a>
</p>

![The Tele2Cloud window with folders and files](docs/images/files.png)

> [!WARNING]
> **This is a new program, so keep a second copy of anything you cannot replace.** Telegram can also limit or close accounts.

## Download

| File | What it is |
| --- | --- |
| [**Tele2Cloud-Setup.exe**](../../releases/latest/download/Tele2Cloud-Setup.exe) | Installs Tele2Cloud, adds a desktop shortcut and installs the WinFsp drive driver if it is missing |

You need Windows 10 or 11 (64-bit) and a Telegram account.

The setup has no paid code-signing certificate, so Windows may show "Windows protected your PC". Choose **More info > Run anyway**.

## First start

1. Name your drive and pick a letter.
2. Enter your own [Telegram API ID and hash](#telegram-api-id-and-hash).
3. Sign in with a QR code or your phone number. Two-step verification works too.

The drive then appears under **This PC**. To update later, run the newer setup.

## Features

- **A normal drive.** Copy, open, rename, move and delete files in File Explorer.
- **One private channel.** Every folder and file is kept in a single private channel in your own account.
- **Your own drive name and letter.** Choose them at setup and change them any time in Settings.
- **Fast pasting.** Files are copied at disk speed and uploaded in the background. An upload that was not finished continues at the next start.
- **Fast opening.** Files you have opened stay on the PC (up to 10 GB by default, and you can change it).
- **Right-click links.** Copy a link to any file or folder in File Explorer. On Windows 11 it is under **Show more options**.
- **Link options.** Password, end date, downloads on or off, and a QR code.
- **Large files.** Anything above 1.9 GB is split into parts automatically.
- **Move and rename without uploading again.**
- **Optional encryption.** Files are encrypted with AES-256 on your PC before upload.
- **Runs quietly.** Starts with Windows and stays next to the clock. Light and dark appearance.

| Share a file | Settings |
| --- | --- |
| ![Link options with password, end date and QR code](docs/images/share.png) | ![Drive name, letter and app settings](docs/images/settings.png) |

## How it works

```
File Explorer  ->  drive J:  (rclone + WinFsp, with a disk cache)
                      |
                      v
               local server on 127.0.0.1  (src/webdav.js)
                      |
                      v
               file list  (src/index-store.js)
                      |
                      v
               one private Telegram channel  (src/telegram.js)
```

- Every file is a message in the channel, with its folder written under the file name.
- Folder lists come from your PC, so browsing does not wait for Telegram.
- The file list is backed up to the same channel. Sign in on another PC and it is restored.
- Tele2Cloud has no server of its own. Share links are served from your PC, so they work while the app is running. Public links go through a Cloudflare tunnel.

## Telegram API ID and hash

Telegram asks every program that uses its API to have an ID and a hash. They are free:

1. Sign in at [my.telegram.org](https://my.telegram.org/apps) and open **API development tools**.
2. Create an application. Any name works.
3. Copy the `api_id` and `api_hash` into Tele2Cloud.

They stay on your PC and are not part of this repository. Do not share your `api_hash`.

## FAQ

**Is it free?** Yes. It uses the space of your own Telegram account, and Premium is not needed.

**Is it an official Telegram app?** No. It uses the official Telegram API but is not made by or affiliated with Telegram.

**Can other people see my files?** The channel is private. Only files and folders you create a link for can be opened by others, by anyone who has the link.

**Do I lose my files if I uninstall?** No. They stay in your Telegram channel. Install it again and sign in with the same account.

**Why did my old public link stop working?** The free Cloudflare address changes whenever the app restarts. For permanent links, use your own domain in **Settings > Links**.

**What if I forget the encryption passphrase?** Encrypted files cannot be recovered by anyone. Write it down somewhere safe.

**What is it not good for?** Files that change all the time, such as databases or installed games.

**Can I use it on two PCs at once?** This is not recommended. The file list is restored on a new PC, but changes made on two PCs at the same time are not merged.

## Build from source

You need Windows and [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/kuldipghodadara/Tele2Cloud.git
cd Tele2Cloud
npm install
npm run vendor   # downloads rclone and WinFsp into vendor/
npm start        # runs the app
npm test         # tests, no Telegram account needed
npm run dist     # builds dist\Tele2Cloud-Setup.exe
```

To run from source with the drive, install [WinFsp](https://winfsp.dev/rel/) too. **Install Tele2Cloud.cmd** does the steps above and adds a desktop shortcut.

To publish a release from GitHub, raise `version` in `package.json`, push it, then open **Actions > Release > Run workflow**.

| Path | Purpose |
| --- | --- |
| `main.js`, `preload.js` | Electron window, tray, notifications |
| `renderer/` | App window |
| `src/engine.js` | Connects everything below |
| `src/telegram.js` | Telegram login, upload, download, channel, index backup |
| `src/index-store.js` | Folder and file list |
| `src/webdav.js`, `src/mount.js` | The Windows drive |
| `src/share-store.js`, `src/share-server.js`, `src/tunnel.js` | Links and their public address |
| `build/installer.nsh`, `scripts/fetch-vendor.js` | Setup exe |
| `src/context-menu.js`, `src/shell-launch.vbs` | Explorer right-click menu |

Some identifiers keep the old name on purpose (`TelegramDrive` data folder, `#telegram-drive-v1` channel tag, `telegram-drive-index.json`). Changing them would disconnect existing drives.

## Credits

- The idea and parts of the drive design come from [Tele2Drive](https://github.com/dimzfrantic/Tele2Drive), an English fork of [Xerife TeleDisco](https://github.com/XerifeTech-code/xerife-teledisco) by Xerife Tech. Tele2Cloud is a separate program and is not affiliated with either.
- [rclone](https://rclone.org) (MIT), [WinFsp](https://github.com/winfsp/winfsp) - Windows File System Proxy, Copyright (C) Bill Zissimopoulos (GPLv3 with FLOSS exception), [GramJS](https://github.com/gram-js/gramjs) (MIT) and [Electron](https://www.electronjs.org) (MIT). See [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
