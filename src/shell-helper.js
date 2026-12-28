'use strict';
// Silent Windows Explorer right-click helper.
// Triggered via shell-launch.vbs so NO console window ever flashes.
// Calls Telegram Drive's loopback API, copies the share link to Windows clipboard, and shows a toast.
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const action = process.argv[2] || 'copy-link';
const targetPath = process.argv[3] || '';
const runtimeFile = process.argv[4] || path.join(process.env.APPDATA || '', 'TelegramDrive', 'runtime.json');

function readRuntime() {
  try {
    return JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
  } catch {
    return null;
  }
}

function showBalloon(title, message, isError = false) {
  const esc = (s) => String(s || '').replace(/'/g, "''");
  const icon = isError ? 'Error' : 'Info';
  const ps = `
    Add-Type -AssemblyName System.Windows.Forms;
    Add-Type -AssemblyName System.Drawing;
    $n = New-Object System.Windows.Forms.NotifyIcon;
    $n.Icon = [System.Drawing.SystemIcons]::${icon === 'Error' ? 'Warning' : 'Information'};
    $n.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::${icon};
    $n.BalloonTipTitle = '${esc(title)}';
    $n.BalloonTipText = '${esc(message)}';
    $n.Visible = $true;
    $n.ShowBalloonTip(3500);
    Start-Sleep -Milliseconds 3800;
    $n.Dispose();
  `.replace(/\r?\n\s*/g, ' ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
      windowsHide: true,
      timeout: 8000,
      stdio: 'ignore',
    });
  } catch {}
}

function copyToClipboard(text) {
  try {
    execFileSync('clip.exe', [], {
      input: Buffer.from(String(text || ''), 'utf16le'),
      windowsHide: true,
      timeout: 4000,
    });
    return true;
  } catch {
    try {
      const esc = String(text || '').replace(/'/g, "''");
      execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', `Set-Clipboard -Value '${esc}'`], {
        windowsHide: true,
        timeout: 4000,
        stdio: 'ignore',
      });
      return true;
    } catch {
      return false;
    }
  }
}

function postJson(port, token, apiPath, payload) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: apiPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'X-Telegram-Drive-Token': token,
      },
      timeout: 5000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(data || '{}') });
        } catch {
          resolve({ status: res.statusCode, json: { error: data } });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    req.write(body);
    req.end();
  });
}

(async () => {
  const rt = readRuntime();
  if (!rt || !rt.port || !rt.shellToken) {
    showBalloon('Telegram Drive', 'Telegram Drive is not running. Start the app to copy share links.', true);
    process.exit(1);
  }
  const routeMap = {
    'copy-link': '/api/shell/copy-link',
    open: '/api/shell/open',
    share: '/api/shell/share',
  };
  const route = routeMap[action] || '/api/shell/copy-link';
  try {
    const { status, json } = await postJson(rt.port, rt.shellToken, route, { path: targetPath });
    if (status >= 200 && status < 300 && json.ok) {
      if (action === 'copy-link' && json.url) {
        copyToClipboard(json.url);
        const label = json.name ? `"${json.name}"` : 'Item';
        showBalloon('Telegram Drive — Link Copied!', `${label} link copied to clipboard:\n${json.url}`);
      }
      process.exit(0);
    }
    showBalloon('Telegram Drive', json.error || 'Could not create share link for this item.', true);
    process.exit(1);
  } catch (e) {
    showBalloon('Telegram Drive', 'Could not reach Telegram Drive. Make sure the app is running.', true);
    process.exit(1);
  }
})();
