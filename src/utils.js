'use strict';
const os = require('os');
const path = require('path');

/** Normalize virtual drive path to forward-slash absolute form ("/foo/bar.txt"). */
function norm(p) {
  let s = String(p || '/').replace(/\\/g, '/');
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

/** Case-insensitive key matching Windows filesystem semantics. */
const keyOf = (p) => norm(p).toLowerCase();

/** Parent virtual directory path. */
function parentOf(p) {
  const n = norm(p);
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
}

/** Basename of virtual path. */
function baseOf(p) {
  const n = norm(p);
  return n === '/' ? '' : n.slice(n.lastIndexOf('/') + 1);
}

/** Join virtual path segments safely. */
function joinVirtual(dir, name) {
  return norm(norm(dir) + '/' + String(name || ''));
}

/** Convert a Windows path on the mounted drive (e.g. "T:\\Docs\\a.pdf") to a virtual path ("/Docs/a.pdf"). */
function winToVirtual(winPath, driveLetter) {
  const raw = String(winPath || '').trim().replace(/^"+|"+$/g, '');
  if (!raw) return null;
  const letter = String(driveLetter || '').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1);
  if (letter && new RegExp(`^${letter}:[\\\\/]?`, 'i').test(raw)) {
    const rest = raw.replace(new RegExp(`^${letter}:[\\\\/]?`, 'i'), '');
    return norm('/' + rest.replace(/\\/g, '/'));
  }
  if (raw.startsWith('/')) return norm(raw);
  return null;
}

/** Convert a virtual path ("/Docs/a.pdf") to a Windows path on the mounted drive ("T:\\Docs\\a.pdf"). */
function virtualToWin(vPath, driveLetter) {
  const letter = String(driveLetter || 'T').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1) || 'T';
  const n = norm(vPath);
  if (n === '/') return `${letter}:\\`;
  return `${letter}:\\` + n.slice(1).split('/').join('\\');
}

const DEFAULT_DRIVE_NAME = 'Tele2Cloud';

/** Make a user-typed drive name safe as a Windows volume label (max 32 characters). */
function cleanDriveName(name) {
  const s = String(name || '').replace(/[\\/:*?"<>|,;=+[\]\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, 32).trim() || DEFAULT_DRIVE_NAME;
}

const MIME_MAP = {
  // Images
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.heic': 'image/heic', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  // Video
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv', '.ts': 'video/mp2t', '.3gp': 'video/3gpp',
  // Audio
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
  '.flac': 'audio/flac', '.aac': 'audio/aac', '.opus': 'audio/opus', '.wma': 'audio/x-ms-wma',
  // Documents
  '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.py': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8', '.c': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.sql': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Archives
  '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar', '.gz': 'application/gzip',
};

function mimeOf(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function fileCategory(name) {
  const m = mimeOf(name);
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m === 'application/pdf') return 'pdf';
  if (m.startsWith('text/') || m === 'application/json; charset=utf-8' || m === 'application/xml; charset=utf-8') return 'text';
  if (/zip|rar|7z|tar|gzip/.test(m)) return 'archive';
  if (/word|excel|powerpoint|officedocument/.test(m)) return 'document';
  return 'file';
}

function isPreviewable(name) {
  const cat = fileCategory(name);
  return cat === 'image' || cat === 'video' || cat === 'audio' || cat === 'pdf' || cat === 'text';
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

/** Pick the most likely LAN IPv4 address so share links work across devices on Wi-Fi/LAN. */
function getLanIp() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (/vEthernet|VirtualBox|VMware|WSL|Loopback/i.test(name)) continue;
      candidates.push(ni.address);
    }
  }
  const preferred = candidates.find((ip) => ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip));
  return preferred || candidates[0] || '127.0.0.1';
}

/** RFC 5987 safe Content-Disposition header value. */
function contentDisposition(filename, inline = false) {
  const clean = String(filename || 'file').replace(/[\r\n"]/g, '_');
  const ascii = clean.replace(/[^\x20-\x7E]/g, '_');
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/** Escape HTML entities cleanly. */
function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escape XML entities cleanly. */
function escXml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Build a stable Telegram message link for a channel message (requires user to be in the channel). */
function telegramMessageLink(chatRef, msgId) {
  if (!chatRef || !msgId) return null;
  if (chatRef.username) {
    return `https://t.me/${chatRef.username}/${msgId}`;
  }
  if (chatRef.type === 'channel' && chatRef.id) {
    const cleanId = String(chatRef.id).replace(/^-100/, '');
    return `https://t.me/c/${cleanId}/${msgId}`;
  }
  return null;
}

module.exports = {
  DEFAULT_DRIVE_NAME,
  cleanDriveName,
  norm,
  keyOf,
  parentOf,
  baseOf,
  joinVirtual,
  winToVirtual,
  virtualToWin,
  mimeOf,
  fileCategory,
  isPreviewable,
  formatBytes,
  getLanIp,
  contentDisposition,
  escHtml,
  escXml,
  telegramMessageLink,
};
