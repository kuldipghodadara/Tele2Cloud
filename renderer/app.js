'use strict';

const api = window.t2c;
const $ = (id) => document.getElementById(id);
const PAGE = 150; // items added to the list per scroll step, so huge folders open instantly

const state = {
  authorized: false,
  online: false,
  user: null,
  channel: null,
  settings: {},
  mount: {},
  mounting: false,
  tunnel: {},
  stats: {},
  logs: [],
  transfers: [],
  view: 'files',
  dir: '/',
  query: '',
  mode: localStorage.getItem('viewMode') || 'list',
  items: [],
  shown: 0,
  selected: null,
  share: null,
  preview: null,
};

// ---------- Helpers ----------
function fmtBytes(b) {
  let v = Number(b) || 0;
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const fmtDate = (t) => (t ? dateFmt.format(t) : '');
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const joinPath = (dir, name) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
const parentPath = (p) => p.slice(0, p.lastIndexOf('/')) || '/';

/** Build an element: el('button', { className, onclick, ... }, child, 'text'). */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function icon(id, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  if (className) svg.setAttribute('class', className);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

const errText = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, '');

function toast(msg, bad = false) {
  const t = el('div', { className: bad ? 'toast bad' : 'toast', textContent: msg });
  $('toasts').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 3500);
}

/** Run an action with its button disabled, showing any error. Returns undefined on failure. */
async function attempt(fn, { button, onError } = {}) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    (onError || ((m) => toast(m, true)))(errText(e));
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

/** Ask for a text value or a confirmation. Resolves to the text, true, or null when cancelled. */
function ask({ title, text = '', value, ok = 'OK', danger = false }) {
  const dlg = $('dlg-ask');
  const input = $('ask-input');
  const wantsText = value !== undefined;
  $('ask-title').textContent = title;
  $('ask-text').textContent = text;
  $('ask-text').classList.toggle('hidden', !text);
  input.classList.toggle('hidden', !wantsText);
  input.required = wantsText;
  input.value = value || '';
  $('ask-ok').textContent = ok;
  $('ask-ok').className = danger ? 'btn danger' : 'btn primary';
  dlg.returnValue = '';
  dlg.showModal();
  if (wantsText) {
    input.focus();
    const dot = input.value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      if (dlg.returnValue !== 'ok') return resolve(null);
      resolve(wantsText ? input.value.trim() || null : true);
    }, { once: true });
  });
}

function openMenu(entries, x, y) {
  const menu = $('menu');
  menu.replaceChildren(...entries.filter(Boolean).map((e) => (e === '-' ? el('hr') : el('button', {
    textContent: e.label,
    className: e.danger ? 'danger' : '',
    role: 'menuitem',
    onclick: () => { closeMenu(); e.run(); },
  }))));
  menu.classList.remove('hidden');
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
  menu.querySelector('button').focus();
}

const closeMenu = () => $('menu').classList.add('hidden');

// ---------- Navigation ----------
function show(view) {
  state.view = view;
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${view}`));
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
  if (view === 'files') loadFiles();
  if (view === 'shares') { renderTunnel(); loadShares(); }
  if (view === 'transfers') { renderTransfers(); pollPending(); }
  if (view === 'settings') loadSettings();
}

function openDir(dir) {
  state.dir = dir;
  state.query = '';
  state.selected = null;
  $('search').value = '';
  $('files').scrollTop = 0;
  if (state.view === 'files') loadFiles();
  else show('files');
}

// ---------- Drive panel ----------
function renderDrive() {
  const { mount, settings, stats } = state;
  const letter = mount.letter || settings.driveLetter;
  const missing = !mount.hasWinFsp || !mount.hasRclone;
  $('drive-name').textContent = `${settings.volumeLabel} (${letter}:)`;
  $('drive-dot').className = `dot ${mount.mounted ? 'ok' : state.mounting ? 'busy' : ''}`;
  $('drive-state').textContent = mount.mounted ? 'Connected' : state.mounting ? 'Connecting...' : 'Not connected';
  $('drive-usage').textContent = `${fmtBytes(stats.totalBytes)} in ${plural(stats.files || 0, 'file')}`;
  const btn = $('btn-drive');
  btn.textContent = mount.mounted ? 'Open in Explorer' : missing ? 'Install WinFsp' : 'Connect drive';
  btn.disabled = state.mounting;
  btn.onclick = () => {
    if (mount.mounted) return attempt(() => api.openInExplorer('/'));
    if (missing && !mount.hasWinFsp) return api.openExternal('https://winfsp.dev/rel/');
    return connectDrive();
  };
  btn.oncontextmenu = (e) => {
    e.preventDefault();
    if (mount.mounted) openMenu([{ label: 'Disconnect drive', run: () => attempt(() => api.unmountDrive()) }], e.clientX, e.clientY);
  };
}

async function connectDrive() {
  state.mounting = true;
  renderDrive();
  await attempt(async () => { state.mount = await api.mountDrive(); });
  state.mounting = false;
  renderDrive();
}

const renderOnline = () => $('offline').classList.toggle('hidden', state.online);

// ---------- Files ----------
let loadSeq = 0;
async function loadFiles() {
  const seq = ++loadSeq;
  const items = state.query ? await api.searchFiles(state.query) : await api.listFiles(state.dir);
  if (seq !== loadSeq) return; // a newer request has started
  state.items = items;
  renderFiles();
}

function renderCrumbs() {
  const crumbs = $('crumbs');
  if (state.query) {
    crumbs.replaceChildren(el('button', { textContent: `Results for "${state.query}"` }));
    return;
  }
  const nodes = [el('button', { textContent: 'My drive', onclick: () => openDir('/') })];
  let acc = '';
  for (const seg of state.dir.split('/').filter(Boolean)) {
    acc += `/${seg}`;
    const target = acc;
    nodes.push(el('span', { textContent: '/' }), el('button', { textContent: seg, onclick: () => openDir(target) }));
  }
  crumbs.replaceChildren(...nodes);
}

const GLYPHS = { image: 'g-image', video: 'g-video', audio: 'g-audio', pdf: 'g-text', document: 'g-text', text: 'g-text', archive: 'g-archive' };

function picture(item) {
  const pic = el('span', { className: `pic c-${item.category}` });
  if (item.type === 'dir') pic.append(icon('f-folder'));
  else {
    pic.append(icon('f-page'));
    if (GLYPHS[item.category]) pic.append(icon(GLYPHS[item.category]));
  }
  if (item.thumb) {
    const img = el('img', { alt: '', loading: 'lazy', decoding: 'async', src: item.thumb });
    img.addEventListener('error', () => img.remove());
    pic.append(img);
  }
  return pic;
}

function fileRow(item) {
  const name = el('div', { className: 'nm' }, picture(item), el('b', { textContent: item.name, title: state.query ? item.path : item.name }));
  if (item.hasShare) name.append(icon('i-link', 'shared'));
  const row = el('div', { className: 'item', tabIndex: 0 },
    name,
    el('span', { className: 'dt', textContent: fmtDate(item.mtime) }),
    el('span', { className: 'sz', textContent: item.type === 'dir' ? '' : fmtBytes(item.size) }),
    el('span', { className: 'ac' },
      el('button', { className: 'icon-btn', title: 'Copy link', ariaLabel: `Copy link to ${item.name}`, onclick: () => copyLink(item.path) }, icon('i-link')),
      el('button', {
        className: 'icon-btn', title: 'More', ariaLabel: `More for ${item.name}`,
        onclick: (e) => { const r = e.currentTarget.getBoundingClientRect(); itemMenu(item, r.left, r.bottom + 4); },
      }, icon('i-more', 'dots'))));
  row.setAttribute('role', 'listitem');
  row.dataset.path = item.path;
  row.classList.toggle('sel', item.path === state.selected);
  return row;
}

function renderFiles() {
  renderCrumbs();
  $('files').classList.toggle('grid', state.mode === 'grid');
  document.querySelectorAll('#view-mode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));
  const keep = Math.max(PAGE, state.shown); // a refresh must not lose the scroll position
  state.shown = 0;
  $('items').replaceChildren();
  showMore(keep);

  const none = state.items.length === 0;
  $('empty').classList.toggle('hidden', !none);
  $('list-head').classList.toggle('hidden', none);
  $('empty-title').textContent = state.query ? 'Nothing found' : 'This folder is empty';
  $('empty-text').textContent = state.query
    ? 'Check the spelling or try a shorter word.'
    : 'Drop files here, or paste them into the drive in Windows Explorer.';
}

function showMore(count = PAGE) {
  const next = state.items.slice(state.shown, state.shown + count);
  if (!next.length) return;
  const frag = document.createDocumentFragment();
  for (const item of next) frag.append(fileRow(item));
  $('items').append(frag);
  state.shown += next.length;
}

const itemAt = (target) => {
  const row = target.closest && target.closest('.item');
  return row ? state.items.find((i) => i.path === row.dataset.path) : null;
};

function select(path) {
  state.selected = path;
  document.querySelectorAll('.item').forEach((r) => r.classList.toggle('sel', r.dataset.path === path));
}

function openItem(item) {
  if (item.type === 'dir') openDir(item.path);
  else openPreview(item.path);
}

function itemMenu(item, x, y) {
  select(item.path);
  const file = item.type === 'file';
  openMenu([
    { label: 'Open', run: () => openItem(item) },
    { label: 'Copy link', run: () => copyLink(item.path) },
    { label: 'Link options...', run: () => openShare(item.path) },
    '-',
    file && { label: 'Download...', run: () => download(item.path) },
    state.mount.mounted && { label: 'Show in Windows Explorer', run: () => attempt(() => api.openInExplorer(item.path)) },
    { label: 'Rename...', run: () => renameItem(item) },
    '-',
    { label: 'Delete...', danger: true, run: () => deleteItem(item) },
  ], x, y);
}

async function renameItem(item) {
  const name = await ask({ title: `Rename ${item.type === 'dir' ? 'folder' : 'file'}`, value: item.name, ok: 'Rename' });
  if (!name || name === item.name) return;
  if (/[\\/:*?"<>|]/.test(name)) return toast('A name cannot contain \\ / : * ? " < > |', true);
  const target = joinPath(parentPath(item.path), name);
  const clash = target.toLowerCase() !== item.path.toLowerCase() && state.items.some((i) => i.path.toLowerCase() === target.toLowerCase());
  if (clash) return toast(`"${name}" already exists here.`, true);
  await attempt(() => api.movePath(item.path, target));
}

async function deleteItem(item) {
  const yes = await ask({
    title: `Delete "${item.name}"?`,
    text: item.type === 'dir'
      ? 'The folder and everything in it will also be deleted from Telegram. This cannot be undone.'
      : 'The file will also be deleted from Telegram. This cannot be undone.',
    ok: 'Delete',
    danger: true,
  });
  if (yes) await attempt(() => api.deletePath(item.path));
}

async function download(path) {
  const r = await attempt(() => api.downloadDialog(path));
  if (r && !r.cancelled) toast('Download finished');
}

function reportUpload(r) {
  if (!r) return;
  if (r.failed.length) toast(`${plural(r.failed.length, 'file')} could not be uploaded. ${r.failed[0].name}: ${r.failed[0].error}`, true);
  else if (r.uploaded) toast(`${plural(r.uploaded, 'file')} uploaded`);
}

async function newFolder() {
  const name = await ask({ title: 'New folder', value: '', ok: 'Create' });
  if (!name) return;
  if (/[\\/:*?"<>|]/.test(name)) return toast('A name cannot contain \\ / : * ? " < > |', true);
  await attempt(() => api.mkdir(joinPath(state.dir, name)));
}

// ---------- Links ----------
async function copyLink(path) {
  const info = await attempt(() => api.copyShareLink(path));
  if (info) toast(info.isPublic ? 'Link copied' : 'Link copied. It works only on your own network until public links are on.');
}

async function openShare(path, forceNew = false) {
  const info = await attempt(() => api.getOrCreateShare(path, forceNew));
  if (!info) return;
  state.share = info;
  $('share-title').textContent = `Link to ${info.name}`;
  $('share-url').value = info.webUrl;
  $('share-local').classList.toggle('hidden', info.isPublic);
  $('btn-share-tg').classList.toggle('hidden', !info.telegramUrl);
  $('share-dl').checked = info.allowDownload;
  $('share-password').value = '';
  $('share-password').placeholder = info.hasPassword ? 'Set. Type to change it' : 'None';
  $('share-nopass').checked = false;
  $('share-nopass-wrap').classList.toggle('hidden', !info.hasPassword);
  $('share-expiry-keep').classList.toggle('hidden', !info.expiresAt);
  $('share-expiry-keep').textContent = info.expiresAt ? `On ${new Date(info.expiresAt).toLocaleString()}` : '';
  $('share-expiry').value = info.expiresAt ? 'keep' : '0';
  if (!$('dlg-share').open) $('dlg-share').showModal();
  $('share-qr').src = await api.renderQr(info.webUrl);
}

async function loadShares() {
  const shares = await api.listShares();
  $('count-shares').textContent = shares.length || '';
  if (state.view !== 'shares') return;
  $('shares-empty').classList.toggle('hidden', shares.length > 0);
  $('shares').replaceChildren(...shares.map((s) => {
    const facts = [
      plural(s.views, 'view'),
      plural(s.downloads, 'download'),
      s.hasPassword ? 'password' : null,
      s.expired ? 'expired' : s.expiresAt ? `until ${fmtDate(s.expiresAt)}` : null,
      s.exists ? null : 'not uploaded yet or deleted',
    ].filter(Boolean).join(', ');
    return el('div', {},
      el('div', { className: 'grow' }, el('b', { textContent: s.name, title: s.path }), el('p', { textContent: facts })),
      el('button', { className: 'btn', textContent: 'Copy link', onclick: async () => { await api.copyText(s.url); toast('Link copied'); } }),
      s.exists ? el('button', { className: 'btn', textContent: 'Options', onclick: () => openShare(s.path) }) : null,
      el('button', { className: 'btn danger', textContent: 'Remove', onclick: () => attempt(() => api.revokeShare(s.token)) }));
  }));
}

function renderTunnel() {
  const t = state.tunnel;
  const busy = t.state === 'starting' || t.state === 'downloading';
  $('tunnel-dot').className = `dot ${t.running ? 'ok' : busy ? 'busy' : t.state === 'error' ? 'bad' : ''}`;
  $('tunnel-title').textContent = t.running ? 'Links work everywhere' : busy ? 'Turning on public links...' : 'Links work only on your network';
  $('tunnel-text').textContent = t.running
    ? (t.provider === 'cloudflare'
      ? 'While Tele2Cloud is running. The free address changes after a restart, so copy links again then.'
      : 'While Tele2Cloud is running.')
    : t.state === 'downloading' ? `Downloading the Cloudflare helper, ${t.downloadProgress || 0}%`
      : t.state === 'error' ? t.error : busy ? 'This takes a few seconds.' : 'Turn on public links to share with anyone.';
  const btn = $('btn-tunnel');
  btn.textContent = t.running ? 'Turn off' : 'Turn on';
  btn.disabled = busy;
  btn.onclick = () => attempt(async () => { state.tunnel = await (t.running ? api.stopTunnel() : api.startTunnel()); renderTunnel(); });
}

// ---------- Preview ----------
async function openPreview(path) {
  const r = await attempt(() => api.previewUrl(path));
  if (!r) return;
  const { url, item } = r;
  state.preview = path;
  $('preview-title').textContent = item.name;
  const note = (text) => el('p', { className: 'muted', textContent: text });
  let body;
  if (item.category === 'image') body = el('img', { src: url, alt: item.name });
  else if (item.category === 'video') body = el('video', { src: url, controls: true, autoplay: true });
  else if (item.category === 'audio') body = el('audio', { src: url, controls: true, autoplay: true });
  else if (item.category === 'pdf') body = el('iframe', { src: url, title: item.name });
  else if (item.category === 'text' && item.size < 2 * 1024 * 1024) body = note('Loading...');
  else body = note(item.category === 'text' ? 'This file is too large to preview.' : 'No preview for this type of file. Download it or open it from the drive.');
  body.onerror = () => $('preview-body').replaceChildren(note('This file could not be opened. Check your connection and try again.'));
  $('preview-body').replaceChildren(body);
  if (!$('dlg-preview').open) $('dlg-preview').showModal();
  if (item.category === 'text' && item.size < 2 * 1024 * 1024) {
    const text = await attempt(() => fetch(url).then((res) => { if (!res.ok) throw new Error('Could not load the file'); return res.text(); }));
    if (state.preview === path) $('preview-body').replaceChildren(text === undefined ? note('Could not load the file.') : el('pre', { textContent: text }));
  }
}

// ---------- Transfers ----------
function renderTransfers() {
  const active = state.transfers.filter((t) => t.status === 'active').length;
  $('count-transfers').textContent = active || '';
  if (state.view !== 'transfers') return;
  $('transfers').replaceChildren(...state.transfers.map((t) => {
    const verb = t.type === 'upload' ? 'Uploading' : 'Downloading';
    const done = t.type === 'upload' ? 'Uploaded' : 'Downloaded';
    const text = {
      active: `${verb}, ${fmtBytes(t.done)} of ${fmtBytes(t.total)}`,
      done: `${done}, ${fmtBytes(t.total)}`,
      cancelled: 'Cancelled',
      error: t.error,
    }[t.status];
    return el('div', {},
      el('div', { className: 'grow' },
        el('b', { textContent: t.name, title: t.path }),
        el('p', { textContent: text, className: t.status === 'error' ? 'bad' : '' }),
        t.status === 'active' ? el('progress', { max: t.total || 1, value: t.done }) : null),
      t.status === 'active' && t.cancellable ? el('button', { className: 'btn', textContent: 'Cancel', onclick: () => api.cancelTransfer(t.id) }) : null);
  }));
  $('transfers-empty').classList.toggle('hidden', state.transfers.length > 0 || !$('pending').classList.contains('hidden'));
}

/** Files pasted in Explorer upload in the background; show what is still waiting. */
let pendingTimer = null;
async function pollPending() {
  clearTimeout(pendingTimer);
  if (state.view !== 'transfers' || document.hidden) return;
  const waiting = (await api.pendingUploads().catch(() => [])).filter((q) => !q.uploading);
  $('pending').classList.toggle('hidden', !waiting.length);
  $('pending-rows').replaceChildren(...waiting.slice(0, 50).map((q) => el('div', {},
    el('div', { className: 'grow' }, el('b', { textContent: q.name.split('/').pop(), title: q.name }), el('p', { textContent: fmtBytes(q.size) })))));
  $('transfers-empty').classList.toggle('hidden', state.transfers.length > 0 || waiting.length > 0);
  pendingTimer = setTimeout(pollPending, 2000);
}

// ---------- Settings ----------
async function fillLetters(select, current) {
  select.replaceChildren(el('option', { value: current, textContent: `${current}:` }));
  const free = await api.freeLetters();
  const value = select.value;
  select.replaceChildren(...[...new Set([current, ...free])].sort().map((L) => el('option', { value: L, textContent: `${L}:` })));
  select.value = value;
}

function loadSettings() {
  const s = state.settings;
  $('set-name').value = s.volumeLabel;
  fillLetters($('set-letter'), state.mount.letter || s.driveLetter);
  $('set-cache').checked = s.useCache;
  $('set-cache-gb').value = s.cacheSizeGB;
  $('set-rclone').value = s.rclonePath;
  document.querySelectorAll('[data-setting]').forEach((c) => { c.checked = !!s[c.dataset.setting]; });
  document.querySelectorAll('#theme button').forEach((b) => b.classList.toggle('on', b.dataset.theme === s.theme));
  $('set-ctx').checked = s.contextMenuEnabled;
  $('set-tunnel-auto').checked = s.tunnelAutoStart;
  $('set-provider').value = s.tunnelProvider;
  $('named-fields').classList.toggle('hidden', s.tunnelProvider !== 'cloudflare-named');
  $('set-url').value = s.publicBaseUrl;
  $('set-cf-token').value = s.cloudflareToken;
  $('set-link-type').value = s.defaultLinkType;
  $('set-lan').checked = s.shareLanAccess;
  $('set-port').value = s.sharePort;
  $('account-text').textContent = state.user
    ? `Signed in as ${state.user.name}${state.user.phone ? ` (+${state.user.phone})` : ''}.`
    : 'Signed in.';
  $('log').textContent = state.logs.join('\n');
  renderEncryption();
  loadChannels();
}

async function loadChannels() {
  const sel = $('set-channel');
  const cur = state.channel;
  if (cur) sel.replaceChildren(el('option', { textContent: cur.title, value: cur.id }));
  const list = await api.listChannels().catch(() => []);
  if (!list.length) return;
  sel.replaceChildren(...list.map((c) => el('option', { textContent: c.title, value: c.id })));
  if (cur) sel.value = cur.id;
  sel.onchange = () => attempt(async () => {
    state.channel = await api.selectChannel(list.find((c) => c.id === sel.value));
    toast(`New uploads go to ${state.channel.title}`);
  });
}

function renderEncryption() {
  const { encryptionEnabled: on, encryptionUnlocked: open, hasEncryptedFiles: configured } = state.settings;
  $('enc-text').textContent = configured && !open
    ? 'Encrypted files are locked. Enter your passphrase to open them.'
    : on ? 'New files are encrypted on this PC before they go to Telegram.'
      : configured ? 'New files are not encrypted. Files encrypted earlier still open.'
        : 'Encrypt files on this PC before they go to Telegram. If you forget the passphrase, nobody can recover those files.';
  $('enc-field').classList.toggle('hidden', open);
  $('set-enc-pass').required = !open;
  $('btn-enc').textContent = configured && !open ? 'Unlock' : on ? 'Turn off for new files' : 'Turn on encryption';
}

// ---------- Setup ----------
function setupStep(name) {
  ['name', 'key', 'login'].forEach((s, i) => {
    $(`step-${s}`).classList.toggle('hidden', s !== name);
    if (s === name) $('setup-step-label').textContent = `Step ${i + 1} of 3`;
  });
  setupError('');
  const first = $(`step-${name}`).querySelector('input:not([type=checkbox])');
  if (first) first.focus();
}

function setupError(msg) {
  $('setup-error').textContent = msg;
  $('setup-error').classList.toggle('hidden', !msg);
}

function showSetup() {
  const s = state.settings;
  $('shell').classList.add('hidden');
  $('setup').classList.remove('hidden');
  $('setup-name').value = s.volumeLabel;
  $('auth-api-id').value = s.apiId || '';
  $('auth-api-hash').value = s.apiHash || '';
  $('form-phone').classList.remove('hidden');
  $('form-code').classList.add('hidden');
  loginTab('phone');
  previewName();
  fillLetters($('setup-letter'), s.driveLetter).then(previewName);
  setupStep('name');
}

function previewName() {
  $('setup-preview').textContent = `${$('setup-name').value.trim() || 'Tele2Cloud'} (${$('setup-letter').value}:)`;
}

function loginTab(tab) {
  document.querySelectorAll('#login-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.login === tab));
  $('login-tabs').classList.remove('hidden');
  $('login-phone').classList.toggle('hidden', tab !== 'phone');
  $('login-qr').classList.toggle('hidden', tab !== 'qr');
  $('form-2fa').classList.add('hidden');
  if (tab !== 'qr') api.cancelQr();
}

function afterLogin(r) {
  if (!r) return;
  if (r.needPassword) {
    $('login-tabs').classList.add('hidden');
    $('login-phone').classList.add('hidden');
    $('login-qr').classList.add('hidden');
    $('form-2fa').classList.remove('hidden');
    $('auth-2fa').focus();
  } else if (r.authorized) bootstrap();
}

const appKey = () => ({ apiId: $('auth-api-id').value.trim(), apiHash: $('auth-api-hash').value.trim() });

function wireSetup() {
  const submit = (id, fn) => {
    $(id).onsubmit = (e) => {
      e.preventDefault();
      setupError('');
      attempt(fn, { button: e.submitter, onError: setupError });
    };
  };
  $('setup-name').oninput = previewName;
  $('setup-letter').onchange = previewName;
  document.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => setupStep(b.dataset.step); });
  document.querySelectorAll('#login-tabs button').forEach((b) => { b.onclick = () => { setupError(''); loginTab(b.dataset.login); }; });
  $('link-my-tg').onclick = (e) => { e.preventDefault(); api.openExternal('https://my.telegram.org/apps'); };

  submit('step-name', async () => {
    state.settings = await api.saveDrive({ volumeLabel: $('setup-name').value, driveLetter: $('setup-letter').value });
    $('setup-name').value = state.settings.volumeLabel;
    setupStep('key');
  });
  submit('step-key', async () => {
    const { apiId, apiHash } = appKey();
    if (!/^\d+$/.test(apiId)) throw new Error('The API ID is a number, for example 12345678.');
    if (!/^[0-9a-f]{32}$/i.test(apiHash)) throw new Error('The API hash has 32 letters and digits. Copy it again from my.telegram.org.');
    setupStep('login');
  });
  submit('form-phone', async () => {
    await api.sendCode({ ...appKey(), phone: $('auth-phone').value.replace(/[^\d+]/g, '') });
    $('form-phone').classList.add('hidden');
    $('form-code').classList.remove('hidden');
    $('auth-code').focus();
  });
  submit('form-code', async () => afterLogin(await api.verifyCode($('auth-code').value.trim())));
  submit('form-2fa', async () => afterLogin(await api.verifyPassword($('auth-2fa').value)));
  $('btn-start-qr').onclick = (e) => {
    setupError('');
    attempt(async () => afterLogin(await api.startQr(appKey())), { button: e.currentTarget, onError: setupError });
  };
}

// ---------- Wiring ----------
function wire() {
  document.querySelectorAll('#nav button').forEach((b) => { b.onclick = () => show(b.dataset.view); });
  $('btn-add').onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (state.view !== 'files') show('files');
    openMenu([
      { label: 'Upload files...', run: async () => reportUpload(await attempt(() => api.uploadDialog(state.dir))) },
      { label: 'Upload a folder...', run: async () => reportUpload(await attempt(() => api.uploadFolderDialog(state.dir))) },
      '-',
      { label: 'New folder...', run: newFolder },
    ], r.left, r.bottom + 6);
  };

  // Files
  $('search').oninput = (e) => {
    state.query = e.target.value.trim();
    state.shown = 0;
    loadFiles();
  };
  document.querySelectorAll('#view-mode button').forEach((b) => {
    b.onclick = () => { state.mode = b.dataset.mode; localStorage.setItem('viewMode', state.mode); renderFiles(); };
  });
  new IntersectionObserver((entries) => { if (entries[0].isIntersecting) showMore(); }, { root: $('files'), rootMargin: '600px' }).observe($('more'));

  const items = $('items');
  items.onclick = (e) => { const it = itemAt(e.target); if (it) select(it.path); };
  items.ondblclick = (e) => { const it = itemAt(e.target); if (it && !e.target.closest('button')) openItem(it); };
  $('files').oncontextmenu = (e) => {
    e.preventDefault();
    const it = itemAt(e.target);
    if (it) return itemMenu(it, e.clientX, e.clientY);
    if (!state.query) {
      openMenu([
        { label: 'New folder...', run: newFolder },
        { label: 'Copy link to this folder', run: () => copyLink(state.dir) },
      ], e.clientX, e.clientY);
    }
  };
  $('files').onkeydown = (e) => {
    if (e.target.closest('button')) return;
    if (e.key === 'Backspace' && state.dir !== '/' && !state.query) return openDir(parentPath(state.dir));
    const it = itemAt(e.target);
    if (!it) return;
    if (e.key === 'Enter') openItem(it);
    else if (e.key === 'Delete') deleteItem(it);
    else if (e.key === 'F2') renameItem(it);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const row = e.target.closest('.item');
      const next = e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling;
      if (next) { next.focus(); select(next.dataset.path); }
    }
  };

  const zone = $('view-files');
  let depth = 0; // dragenter/dragleave also fire for every child element
  const dragging = (on) => { depth = on ? depth : 0; $('drop').classList.toggle('hidden', !on); };
  zone.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; dragging(true); });
  zone.addEventListener('dragover', (e) => e.preventDefault());
  zone.addEventListener('dragleave', () => { if (--depth <= 0) dragging(false); });
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragging(false);
    const paths = [...e.dataTransfer.files].map((f) => api.getPathForFile(f)).filter(Boolean);
    if (!paths.length) return;
    toast('Uploading. See Transfers for progress.');
    reportUpload(await attempt(() => api.uploadPaths(paths, state.dir)));
  });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => e.preventDefault());

  // Menu
  addEventListener('pointerdown', (e) => { if (!e.target.closest('#menu')) closeMenu(); });
  addEventListener('blur', closeMenu);
  $('menu').onkeydown = (e) => {
    const list = [...$('menu').querySelectorAll('button')];
    const i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') closeMenu();
    if (e.key === 'ArrowDown') list[(i + 1) % list.length].focus();
    if (e.key === 'ArrowUp') list[(i - 1 + list.length) % list.length].focus();
  };

  // Dialogs
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  $('dlg-preview').addEventListener('close', () => { state.preview = null; $('preview-body').replaceChildren(); });
  $('btn-preview-link').onclick = () => copyLink(state.preview);
  $('btn-preview-save').onclick = () => download(state.preview);

  $('btn-share-copy').onclick = async () => { await api.copyText($('share-url').value); toast('Link copied'); };
  $('btn-share-tg').onclick = async () => { await api.copyText(state.share.telegramUrl); toast('Telegram link copied'); };
  $('btn-share-open').onclick = () => api.openExternal($('share-url').value);
  $('btn-share-new').onclick = async () => {
    if (await ask({ title: 'Replace this link?', text: 'The old link stops working for everyone who has it.', ok: 'Replace' })) openShare(state.share.path, true);
  };
  $('btn-share-remove').onclick = () => attempt(async () => { await api.revokeShare(state.share.token); $('dlg-share').close(); toast('Link removed'); });
  $('form-share').onsubmit = (e) => {
    e.preventDefault();
    attempt(async () => {
      const opts = { allowDownload: $('share-dl').checked };
      const expiry = $('share-expiry').value;
      if (expiry !== 'keep') opts.expiresAt = Number(expiry) ? Date.now() + Number(expiry) : null;
      if ($('share-nopass').checked) opts.password = '';
      else if ($('share-password').value) opts.password = $('share-password').value;
      await api.updateShare(state.share.token, opts);
      toast('Link options saved');
      openShare(state.share.path);
    }, { button: e.submitter });
  };

  // Settings
  $('form-drive').onsubmit = (e) => {
    e.preventDefault();
    attempt(async () => {
      state.settings = await api.saveDrive({
        volumeLabel: $('set-name').value,
        driveLetter: $('set-letter').value,
        useCache: $('set-cache').checked,
        cacheSizeGB: Number($('set-cache-gb').value),
        rclonePath: $('set-rclone').value.trim(),
      });
      $('set-name').value = state.settings.volumeLabel;
      renderDrive();
      toast('Drive saved');
    }, { button: e.submitter });
  };
  $('btn-rclone').onclick = async () => { const p = await api.pickRclone(); if (p) $('set-rclone').value = p; };
  document.querySelectorAll('[data-setting]').forEach((c) => {
    c.onchange = () => attempt(async () => { state.settings = (await api.saveSettings({ [c.dataset.setting]: c.checked })).settings; });
  });
  document.querySelectorAll('#theme button').forEach((b) => {
    b.onclick = async () => {
      state.settings = await api.setTheme(b.dataset.theme);
      document.querySelectorAll('#theme button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  $('set-provider').onchange = (e) => $('named-fields').classList.toggle('hidden', e.target.value !== 'cloudflare-named');
  $('form-links').onsubmit = (e) => {
    e.preventDefault();
    attempt(async () => {
      const before = state.settings;
      const r = await api.saveSettings({
        tunnelAutoStart: $('set-tunnel-auto').checked,
        tunnelProvider: $('set-provider').value,
        publicBaseUrl: $('set-url').value.trim(),
        cloudflareToken: $('set-cf-token').value.trim(),
        defaultLinkType: $('set-link-type').value,
        shareLanAccess: $('set-lan').checked,
        sharePort: Number($('set-port').value),
      });
      state.settings = r.settings;
      if ($('set-ctx').checked !== before.contextMenuEnabled) {
        const c = await api.setContextMenu({ enabled: $('set-ctx').checked, scopeAll: before.contextMenuScopeAll });
        if (!c.ok) throw new Error(c.error || 'The right-click menu could not be changed.');
      }
      const tunnelKeys = ['tunnelAutoStart', 'tunnelProvider', 'publicBaseUrl', 'cloudflareToken', 'sharePort', 'shareLanAccess'];
      if (tunnelKeys.some((k) => before[k] !== r.settings[k])) {
        await (r.settings.tunnelAutoStart ? api.startTunnel() : api.stopTunnel());
      }
      toast('Link settings saved');
    }, { button: e.submitter });
  };
  $('btn-new-channel').onclick = async () => {
    const title = await ask({ title: 'New private channel', text: 'New uploads will go to this channel.', value: 'Tele2Cloud Storage', ok: 'Create' });
    if (!title) return;
    await attempt(async () => { state.channel = await api.createChannel(title); await loadChannels(); toast(`New uploads go to ${title}`); });
  };
  $('btn-backup').onclick = (e) => attempt(async () => { await api.backupNow(); toast('File list saved to Telegram'); }, { button: e.currentTarget });
  $('form-enc').onsubmit = (e) => {
    e.preventDefault();
    const { encryptionEnabled: on, encryptionUnlocked: open, hasEncryptedFiles: configured } = state.settings;
    const pass = $('set-enc-pass').value;
    attempt(async () => {
      if (configured && !open) await api.unlockEncryption(pass);
      else if (on) await api.disableEncryption();
      else await api.setupEncryption(pass);
      $('set-enc-pass').value = '';
      state.settings = (await api.bootstrap()).settings;
      renderEncryption();
    }, { button: e.submitter });
  };
  $('btn-logout').onclick = async () => {
    if (await ask({ title: 'Sign out?', text: 'The drive disconnects. Your files stay in Telegram.', ok: 'Sign out' })) await attempt(() => api.logout());
  };
  document.addEventListener('visibilitychange', pollPending);

  // Live updates
  api.on('auth-changed', bootstrap);
  api.on('online-changed', ({ online }) => { state.online = online; renderOnline(); });
  api.on('settings-changed', (s) => { state.settings = s; renderDrive(); });
  api.on('mount-changed', (m) => { state.mount = m; state.mounting = false; renderDrive(); });
  api.on('tunnel-changed', (t) => { state.tunnel = t; renderTunnel(); if (state.view === 'shares') loadShares(); });
  api.on('index-changed', ({ stats }) => {
    state.stats = stats;
    renderDrive();
    if (state.view === 'files') loadFiles();
  });
  api.on('shares-changed', () => { loadShares(); if (state.view === 'files') loadFiles(); });
  api.on('transfers-changed', (list) => { state.transfers = list; renderTransfers(); });
  api.on('log', (line) => {
    state.logs.push(line);
    if (state.logs.length > 300) state.logs.shift();
    if (state.view === 'settings' && $('log-group').open) $('log').textContent = state.logs.join('\n');
  });
  api.on('qr-code', async ({ url }) => {
    $('auth-qr-img').src = await api.renderQr(url);
    $('auth-qr-img').classList.remove('hidden');
  });
  api.on('shell-action', shellAction);
}

async function shellAction({ action, path }) {
  if (!state.authorized) return;
  const parentItems = await api.listFiles(parentPath(path));
  const item = parentItems.find((i) => i.path.toLowerCase() === path.toLowerCase());
  if (action === 'share') {
    openDir(parentPath(path));
    return openShare(path);
  }
  if (!item) return openDir(path === '/' ? '/' : parentPath(path));
  openDir(item.type === 'dir' ? item.path : parentPath(item.path));
  if (item.type === 'file') openPreview(item.path);
}

async function bootstrap() {
  const b = await api.bootstrap();
  const wasIn = state.authorized && !$('shell').classList.contains('hidden');
  Object.assign(state, {
    authorized: b.authorized, online: b.online, user: b.user, channel: b.channel, settings: b.settings,
    mount: b.mount, tunnel: b.tunnel, stats: b.stats, logs: b.logs, transfers: b.transfers,
  });
  state.mounting = b.authorized && b.settings.autoMount && !b.mount.mounted && b.mount.hasRclone && b.mount.hasWinFsp && !wasIn;
  $('version').textContent = `Tele2Cloud ${b.version}`;
  if (!b.authorized) return showSetup();
  $('setup').classList.add('hidden');
  $('shell').classList.remove('hidden');
  renderDrive();
  renderTunnel();
  renderTransfers();
  loadShares();
  // Right after opening, "offline" only means Telegram has not answered yet.
  if (wasIn || b.online) renderOnline();
  else setTimeout(() => renderOnline(), 8000);
  if (!wasIn) show('files');
  if (b.shellAction) shellAction(b.shellAction);
}

wireSetup();
wire();
bootstrap();
