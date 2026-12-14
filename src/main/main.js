const path = require('path');
const crypto = require('crypto');
const {
  app, BrowserWindow, WebContentsView, ipcMain, session, shell, Menu, Tray, nativeImage, dialog, clipboard, Notification, powerMonitor
} = require('electron');
const Store = require('./store');
const CATALOG = require('./catalog');
const { ExtensionManager } = require('./extensions');
const { Icons } = require('./icons');
const Lock = require('./lock');
const Downloads = require('./downloads');
const { enableScreenShare } = require('./screen-picker');
const adblock = require('./adblock');
const watchResume = require('./resume');
const { checkDataFolder, log: mhLog } = require('./data-guard');

const DEV = process.argv.includes('--dev');
const SIDEBAR = 72;
const TOOLBAR = 44;
const ASSETS = path.join(__dirname, '..', '..', 'assets');

// ── Identitat del navegador (User-Agent) ─────────────────────────────────────
// Sense "Electron/x": WhatsApp Web, Discord i d'altres rebutgen navegadors que no semblen Chrome.
// Per als inicis de sessió de Google ens presentem com a Firefox (vegeu identity.js).
const identity = require('./identity')({ isEnabled: () => store?.data.settings.googleLoginCompat !== false });
const { CHROME_UA } = identity;
app.userAgentFallback = CHROME_UA;

// Perquè les trucades i les notificacions funcionin encara que el servei no estigui a la vista:
// sense "adormir" la pàgina en segon pla i amb so automàtic (to de trucada entrant).
const CALL_PREFS = { backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' };

const AI_TYPES = new Set(['claude', 'chatgpt']);

const ALLOWED_PERMISSIONS = new Set([
  'notifications', 'media', 'clipboard-read', 'clipboard-sanitized-write',
  'fullscreen', 'pointerLock', 'mediaKeySystem', 'speaker-selection', 'display-capture'
]);

// Dominis on s'obren finestres emergents DINS l'app (inicis de sessió, OAuth...)
const AUTH_HOSTS = [
  'accounts.google.com', 'login.live.com', 'login.microsoftonline.com', 'login.yahoo.com',
  'appleid.apple.com', 'discord.com', 'auth.openai.com', 'www.facebook.com', 'm.facebook.com'
];

// ── Mode portable ───────────────────────────────────────────────────────────
// Totes les dades (comptes, sessions, cookies, extensions) es desen a la carpeta
// "MultiHub-dades" que hi ha al costat de l'executable. Així es pot portar en un USB.
//  · .exe portable  → electron-builder defineix PORTABLE_EXECUTABLE_DIR
//  · versió .zip    → carpeta de l'executable
//  · npm start      → només si es crea un fitxer "portable.txt" a l'arrel del projecte
(function setupPortable() {
  const fs = require('fs');
  let base = process.env.PORTABLE_EXECUTABLE_DIR || null;
  // Versió instal·lada (instal·lador NSIS): té un desinstal·lador al costat de l'executable.
  // Llavors fem servir la carpeta d'usuari (%APPDATA%\MultiHub), perquè les dades no es
  // perdin en actualitzar o desinstal·lar el programa.
  const installed = !base && app.isPackaged &&
    fs.readdirSync(path.dirname(process.execPath)).some(f => /^Uninstall .*\.exe$/i.test(f));
  if (installed) return;
  if (!base && app.isPackaged) base = path.dirname(process.execPath);
  if (!base && fs.existsSync(path.join(__dirname, '..', '..', 'portable.txt'))) base = path.join(__dirname, '..', '..');
  if (!base) return;
  const dataDir = path.join(base, 'MultiHub-dades');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.W_OK);
  } catch {
    console.warn('No es pot escriure al costat de l\'executable; s\'usarà la carpeta d\'usuari.');
    return;
  }
  app.setPath('userData', dataDir);
  app.setPath('sessionData', dataDir);
  app.setPath('crashDumps', path.join(dataDir, 'crashes'));
  app.setAppLogsPath(path.join(dataDir, 'logs'));
})();

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let store, extensions, icons, lock, downloads, win, tray;
let servicesStarted = false;
const views = new Map(); // serviceId -> { view, badge, favicon, title, loading, crashed }
let overlay = false;
let quitting = false;

// ── Utilitats ───────────────────────────────────────────────────────────────
const baseDomain = (host) => {
  const parts = host.split('.');
  const two = parts.slice(-2).join('.');
  return /^(co|com|org|net|gov|edu)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join('.') : two;
};
const safeUrl = (u) => { try { return new URL(u); } catch { return null; } };
const service = (id) => store.data.services.find(s => s.id === id);

function state() {
  if (lock.locked) return { lock: lock.publicState(), services: [], groups: [], extensions: [], catalog: [], downloads: [], settings: store.data.settings, activeId: null };
  return {
    services: store.data.services.map(s => {
      const v = views.get(s.id) || {};
      const cat = CATALOG.find(c => c.type === s.type) || {};
      return { ...s, color: cat.color, badge: (v.badge || 0) + (v.aiPending ? 1 : 0), icon: icons.get(icons.keyFor(s)),
        loading: !!v.loading, crashed: !!v.crashed, mainTitle: v.title || '',
        tabs: (v.tabs || []).map(t => ({ id: t.id, title: t.title || t.url || '', loading: !!t.loading })),
        activeTab: v.activeTab || null };
    }),
    groups: store.data.groups,
    lock: lock.publicState(),
    downloads: downloads.view(),
    activeId: store.data.activeId,
    catalog: CATALOG.map(c => ({ ...c, icon: icons.get(icons.keyFor({ type: c.type, url: c.url })) })),
    extensions: extensions.describe(),
    settings: store.data.settings
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send('state', state());
  updateBadge();
}

function updateBadge() {
  const total = [...views.values()].reduce((a, v) => a + (v.badge || 0) + (v.aiPending ? 1 : 0), 0);
  if (!win || win.isDestroyed()) return;
  const act = !lock.locked && service(store.data.activeId);
  win.setTitle(`${total ? `(${total}) ` : ''}${act ? `${act.name} — ` : ''}MultiHub`);
  // Número a la icona de la barra de tasques i de la safata: 1…9 o "+9"
  const label = total > 9 ? '9plus' : String(total);
  const desc = total ? `${total} missatge${total > 1 ? 's' : ''} sense llegir` : '';
  if (process.platform !== 'win32') app.setBadgeCount(total);
  else win.setOverlayIcon(total ? nativeImage.createFromPath(path.join(ASSETS, 'badges', `badge-${label}.png`)) : null, desc);
  if (tray && tray.__mhBadge !== label) {
    tray.__mhBadge = label;
    tray.setImage(nativeImage.createFromPath(path.join(ASSETS, total ? path.join('badges', `tray-${label}.png`) : 'tray.png')));
  }
  tray?.setToolTip(total ? `MultiHub — ${desc}` : 'MultiHub');
}

function parseBadge(title) {
  // "(3) WhatsApp", "Safata d'entrada (12) - x@gmail.com", "• Discord" ...
  const m = /\((\d+)\+?\)/.exec(title || '');
  if (m) return parseInt(m[1], 10);
  if (/^[•●]\s/.test(title || '')) return 1;
  return 0;
}

// ── Sessions de servei ──────────────────────────────────────────────────────
function prepareSession(ses) {
  if (ses.__multihub) return;
  ses.__multihub = true;
  ses.setUserAgent(CHROME_UA);
  // "Mostra notificacions" desactivat → es denega el permís a nivell de sessió. És l'única
  // manera de bloquejar també les notificacions que llança el service worker de la web
  // (WhatsApp Web), que no passen pel preload de la pàgina. La pàgina continua creient
  // que té permís (vegeu service-preload.js) i no mostra avisos per activar-lo.
  const allowed = (perm) => {
    if (perm === 'notifications') return service(ses.__mhServiceId)?.notifications !== false;
    return ALLOWED_PERMISSIONS.has(perm);
  };
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(allowed(perm)));
  ses.setPermissionCheckHandler((_wc, perm) => allowed(perm));
  enableScreenShare(ses, () => win); // compartir pantalla a les trucades
  downloads.attach(ses);
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    identity.rewriteHeaders(d, ses);
    cb({ requestHeaders: d.requestHeaders });
  });
  const preload = path.join(__dirname, '..', 'preload', 'service-preload.js');
  if (typeof ses.registerPreloadScript === 'function') {
    ses.registerPreloadScript({ type: 'frame', filePath: preload });
    // Electron 35+: preload també dins dels service workers (notificacions de WhatsApp Web)
    try {
      ses.registerPreloadScript({ type: 'service-worker', filePath: path.join(__dirname, '..', 'preload', 'sw-preload.js') });
      hookServiceWorkers(ses);
    } catch (err) { console.warn('Sense preload de service worker:', err.message); }
  } else ses.setPreloads([...ses.getPreloads(), preload]);
}

// Canal IPC amb els service workers de la sessió (els seus missatges no arriben a ipcMain)
function hookServiceWorkers(ses) {
  const sw = ses.serviceWorkers;
  if (!sw || typeof sw.getWorkerFromVersionID !== 'function') return;
  const hooked = new Set();
  const hook = (versionId) => {
    if (hooked.has(versionId)) return;
    let w; try { w = sw.getWorkerFromVersionID(versionId); } catch { return; }
    if (!w || !w.ipc) return;
    hooked.add(versionId);
    try { w.ipc.handle('mh:flags', () => soundFlags(service(ses.__mhServiceId))); } catch { /* ja registrat */ }
    w.ipc.on('mh:notification-click', () => focusService(ses.__mhServiceId));
  };
  sw.on('running-status-changed', ({ versionId, runningStatus }) => {
    if (runningStatus === 'starting' || runningStatus === 'running') hook(versionId);
    else if (runningStatus === 'stopped') hooked.delete(versionId);
  });
  try { for (const id of Object.keys(sw.getAllRunning?.() || {})) hook(Number(id)); } catch { /* ignora */ }
}

// Envia l'estat de so/notificacions a tots els service workers en marxa d'una sessió
function pushFlagsToWorkers(ses, flags) {
  const sw = ses.serviceWorkers;
  if (!sw || typeof sw.getWorkerFromVersionID !== 'function') return;
  try {
    for (const id of Object.keys(sw.getAllRunning?.() || {})) {
      try { sw.getWorkerFromVersionID(Number(id))?.send('mh:flags', flags); } catch { /* ignora */ }
    }
  } catch { /* ignora */ }
}

// Mostra MultiHub i obre un servei (clic en una notificació)
function focusService(id) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (id && !lock.locked) activate(id);
}

function layout() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  const bounds = { x: SIDEBAR, y: TOOLBAR, width: Math.max(0, w - SIDEBAR), height: Math.max(0, h - TOOLBAR) };
  for (const [id, v] of views) {
    if (!v.view) continue; // encara s'està creant
    const show = !overlay && !lock.locked && id === store.data.activeId;
    v.view.setBounds(bounds);
    v.view.setVisible(show && !v.activeTab);
    for (const t of v.tabs || []) { t.view.setBounds(bounds); t.view.setVisible(show && v.activeTab === t.id); }
  }
}

async function createView(svc) {
  if (views.has(svc.id) || !svc.enabled) return;
  const entry = { view: null, badge: 0, loading: true, crashed: false, tabs: [], activeTab: null };
  views.set(svc.id, entry);

  const ses = session.fromPartition(`persist:service-${svc.id}`);
  ses.__mhServiceId = svc.id;
  ses.__mhPartition = `persist:service-${svc.id}`;
  prepareSession(ses);
  ses.__mhWantsAdblock = wantsAdblock(svc);
  if (ses.__mhWantsAdblock) await adblock.enable(ses); // abans de carregar la web
  await extensions.registerSession(svc.id, ses); // ⟵ extensions abans de carregar la web

  const view = new WebContentsView({
    webPreferences: { session: ses, contextIsolation: true, sandbox: true, spellcheck: true, ...CALL_PREFS }
  });
  entry.view = view;
  const wc = view.webContents;
  identity.forService(wc, ses, svc.url); // abans de carregar res
  wc.setAudioMuted(!!svc.muted);
  win.contentView.addChildView(view);
  layout();

  wc.on('page-title-updated', (_e, title) => {
    entry.title = title; const b = parseBadge(title);
    if (b !== entry.badge) { entry.badge = b; broadcast(); }
  });
  wc.on('did-start-loading', () => { entry.loading = true; broadcast(); });
  wc.on('did-stop-loading', () => { entry.loading = false; broadcast(); });
  wc.on('did-finish-load', () => wc.setZoomFactor(service(svc.id)?.zoom || 1));
  wc.on('render-process-gone', (_e, d) => { entry.crashed = true; mhLog(`Procés del servei aturat (${d?.reason}): ${svc.name}`); broadcast(); });

  wc.setWindowOpenHandler(openHandler(svc.id, wc));

  attachContextMenu(wc);

  wc.loadURL(svc.url);
}

// ── Finestres que obre un servei: pestanyes o finestres emergents ───────────
//  · Enllaços del mateix lloc (target=_blank, "obre en una pestanya nova"...) → PESTANYA
//    dins de MultiHub, al costat del nom del servei.
//  · window.open amb mida (finestres "emergents" de veritat: redactar a part de Gmail...),
//    trucades de WhatsApp (about:blank) i inicis de sessió (Google, Microsoft...) → finestra,
//    perquè necessiten comunicar-se amb la pàgina que les ha obert i tancar-se soles.
//  · Enllaços a altres webs → navegador del sistema.
function openHandler(svcId, wc) {
  return ({ url, disposition }) => {
    const ses = wc.session;
    const u = safeUrl(url);
    const cur = safeUrl(wc.getURL());
    const prefs = { session: ses, contextIsolation: true, sandbox: true, spellcheck: true, ...CALL_PREFS };
    const popupWin = (extra = {}) => ({ action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, ...extra, webPreferences: prefs } });
    // Les trucades de WhatsApp Web s'obren en una finestra a part (about:blank o del mateix domini)
    if (!u || url === 'about:blank') return popupWin({ width: 900, height: 650 });
    if (!/^https?:$/.test(u.protocol)) return { action: 'deny' };
    const auth = AUTH_HOSTS.includes(u.hostname);
    const sameSite = cur && baseDomain(u.hostname) === baseDomain(cur.hostname);
    if (auth || sameSite) identity.notePopup(url);
    if (auth) return popupWin({ width: 1000, height: 750 });
    if (sameSite) {
      if (disposition === 'new-window' || store.data.settings.openInTabs === false) return popupWin({ width: 1000, height: 750 });
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: prefs },
        createWindow: (options) => {
          const view = new WebContentsView(options); // adopta el WebContents que ha creat la pàgina (conserva window.opener)
          addTab(svcId, view, { url, background: disposition === 'background-tab' });
          return view.webContents;
        } };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  };
}

// ── Pestanyes d'un servei ───────────────────────────────────────────────────
// La vista principal del servei és la pestanya "Inici" (entry.view). Les altres viuen a
// entry.tabs i comparteixen la mateixa sessió (mateix compte). No es desen en tancar.
let tabSeq = 0;
const cleanTitle = (t) => String(t || '').replace(/^\(\d+\+?\)\s*/, '').trim();

function addTab(svcId, view, { url = '', background = false, load = null } = {}) {
  const entry = views.get(svcId);
  const svc = service(svcId);
  const wc = view.webContents;
  if (!entry || !svc || !win || win.isDestroyed()) { setImmediate(() => { if (!wc.isDestroyed()) wc.close(); }); return; }
  const tab = { id: `t${++tabSeq}`, view, title: '', url, loading: true };
  entry.tabs.push(tab);
  wc.setAudioMuted(!!svc.muted);
  win.contentView.addChildView(view);
  wc.on('page-title-updated', (_e, t) => { tab.title = cleanTitle(t); broadcast(); });
  wc.on('did-navigate', (_e, u) => { tab.url = u; });
  wc.on('did-start-loading', () => { tab.loading = true; broadcast(); });
  wc.on('did-stop-loading', () => { tab.loading = false; if (!tab.title) tab.title = cleanTitle(wc.getTitle()); broadcast(); });
  wc.on('did-finish-load', () => wc.setZoomFactor(service(svcId)?.zoom || 1));
  wc.setWindowOpenHandler(openHandler(svcId, wc));
  attachContextMenu(wc);
  wc.once('destroyed', () => closeTab(svcId, tab.id, false)); // p. ex. la pàgina fa window.close()
  if (!background) entry.activeTab = tab.id;
  layout(); broadcast();
  if (!background && store.data.activeId === svcId) wc.focus();
  if (load) wc.loadURL(load);
  return tab;
}

function newTab(svcId, url) {
  const svc = service(svcId); const entry = views.get(svcId);
  if (!svc || !entry?.view || lock.locked) return;
  const view = new WebContentsView({ webPreferences: { session: entry.view.webContents.session, contextIsolation: true,
    sandbox: true, spellcheck: true, ...CALL_PREFS } });
  addTab(svcId, view, { url: url || svc.url, load: url || svc.url });
  if (store.data.activeId !== svcId) activate(svcId);
}

function closeTab(svcId, tabId, closeContents = true) {
  const entry = views.get(svcId); if (!entry) return;
  const i = entry.tabs.findIndex(t => t.id === tabId); if (i < 0) return;
  const [tab] = entry.tabs.splice(i, 1);
  try { win.contentView.removeChildView(tab.view); } catch { /* ja no hi és */ }
  if (closeContents && !tab.view.webContents.isDestroyed()) tab.view.webContents.close();
  if (entry.activeTab === tabId) entry.activeTab = entry.tabs[i - 1]?.id || entry.tabs[i]?.id || null;
  layout(); broadcast();
  if (store.data.activeId === svcId) currentWC(svcId)?.focus();
}

function selectTab(svcId, tabId) {
  const entry = views.get(svcId); if (!entry) return;
  entry.activeTab = tabId && entry.tabs.some(t => t.id === tabId) ? tabId : null;
  if (store.data.activeId !== svcId) activate(svcId);
  else { layout(); currentWC(svcId)?.focus(); broadcast(); }
}

function cycleTab(dir) {
  const entry = views.get(store.data.activeId); if (!entry?.tabs.length) return;
  const ids = [null, ...entry.tabs.map(t => t.id)];
  const i = ids.indexOf(entry.activeTab);
  selectTab(store.data.activeId, ids[(i + dir + ids.length) % ids.length]);
}

// WebContents de la pestanya que es veu d'un servei
function currentWC(svcId) {
  const v = views.get(svcId); if (!v) return null;
  const t = v.activeTab && v.tabs.find(x => x.id === v.activeTab);
  return (t ? t.view : v.view)?.webContents || null;
}
const allWCs = (v) => [v?.view, ...(v?.tabs || []).map(t => t.view)].filter(Boolean).map(x => x.webContents).filter(w => !w.isDestroyed());

function tabContextMenu(svcId, tabId) {
  const entry = views.get(svcId); if (!entry) return;
  const tab = entry.tabs.find(t => t.id === tabId);
  const wc = tab ? tab.view.webContents : entry.view?.webContents;
  if (!wc) return;
  Menu.buildFromTemplate([
    { label: 'Pestanya nova', accelerator: 'CmdOrCtrl+T', click: () => newTab(svcId) },
    { label: 'Duplica', click: () => newTab(svcId, wc.getURL()) },
    { label: 'Recarrega', click: () => wc.reload() },
    { label: 'Copia l\'enllaç', click: () => clipboard.writeText(wc.getURL()) },
    { label: 'Obre al navegador', click: () => shell.openExternal(wc.getURL()) },
    { type: 'separator' },
    { label: 'Tanca', accelerator: 'CmdOrCtrl+W', enabled: !!tab, click: () => closeTab(svcId, tabId) },
    { label: 'Tanca les altres pestanyes', enabled: entry.tabs.length > (tab ? 1 : 0),
      click: () => { for (const t of [...entry.tabs]) if (t.id !== tabId) closeTab(svcId, t.id); } }
  ]).popup({ window: win });
}

// ── Menú del botó dret (vistes de servei i finestres que obren) ─────────────
function attachContextMenu(wc) {
  if (wc.__mhMenu) return;
  wc.__mhMenu = true;
  wc.on('context-menu', (_e, p) => {
    const items = [];
    const sep = () => { if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' }); };
    const isWeb = (u) => /^https?:/i.test(u || '');

    if (p.misspelledWord) {
      for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      items.push({ label: 'Afegeix al diccionari', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      sep();
    }
    if (p.linkURL) {
      const sid = wc.session?.__mhServiceId;
      if (sid && views.has(sid) && isWeb(p.linkURL)) items.push({ label: 'Obre l\'enllaç en una pestanya nova', click: () => newTab(sid, p.linkURL) });
      items.push(
        { label: 'Obre l\'enllaç al navegador', click: () => shell.openExternal(p.linkURL) },
        { label: 'Copia l\'enllaç', click: () => clipboard.writeText(p.linkURL) });
      sep();
    }
    // Imatges: copiar-les, copiar-ne l'adreça, desar-les o obrir-les
    if (p.mediaType === 'image' && p.hasImageContents !== false) {
      items.push({ label: 'Copia la imatge', click: () => wc.copyImageAt(p.x, p.y) });
      if (isWeb(p.srcURL)) items.push({ label: 'Copia l\'adreça de la imatge', click: () => clipboard.writeText(p.srcURL) });
      if (p.srcURL) items.push({ label: 'Desa la imatge…', click: () => wc.downloadURL(p.srcURL) });
      if (isWeb(p.srcURL)) items.push({ label: 'Obre la imatge al navegador', click: () => shell.openExternal(p.srcURL) });
      sep();
    }
    if ((p.mediaType === 'video' || p.mediaType === 'audio') && isWeb(p.srcURL)) {
      items.push({ label: p.mediaType === 'video' ? 'Copia l\'adreça del vídeo' : 'Copia l\'adreça de l\'àudio', click: () => clipboard.writeText(p.srcURL) },
        { label: 'Desa…', click: () => wc.downloadURL(p.srcURL) });
      sep();
    }
    if (p.isEditable) {
      items.push({ role: 'undo', label: 'Desfés' }, { role: 'redo', label: 'Refés' }, { type: 'separator' },
        { role: 'cut', label: 'Retalla' }, { role: 'copy', label: 'Copia' }, { role: 'paste', label: 'Enganxa' },
        { role: 'pasteAndMatchStyle', label: 'Enganxa com a text sense format' }, { role: 'selectAll', label: 'Selecciona-ho tot' });
      sep();
    } else if (p.selectionText) {
      const t = p.selectionText.trim();
      items.push({ role: 'copy', label: 'Copia' },
        { label: `Cerca «${t.length > 25 ? t.slice(0, 25) + '…' : t}» a Google`, click: () => shell.openExternal('https://www.google.com/search?q=' + encodeURIComponent(t)) });
      sep();
    }
    const canBack = wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack();
    items.push({ label: 'Enrere', enabled: canBack, click: () => goBack(wc) },
      { label: 'Recarrega', click: () => wc.reload() },
      { label: 'Inspecciona', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(wc) || win });
  });
}

function destroyView(id) {
  const v = views.get(id);
  if (!v) return;
  for (const t of [...(v.tabs || [])]) closeTab(id, t.id);
  if (v.view) {
    win.contentView.removeChildView(v.view);
    v.view.webContents.close();
  }
  extensions.unregisterSession(id);
  views.delete(id);
}

const goBack = (wc) => (wc.navigationHistory ? wc.navigationHistory.goBack() : wc.goBack());
const goForward = (wc) => (wc.navigationHistory ? wc.navigationHistory.goForward() : wc.goForward());

function activate(id) {
  if (!service(id)) return;
  store.data.activeId = id; store.save();
  const v = views.get(id); if (v) v.aiPending = false; // resposta vista
  layout();
  views.get(id)?.view?.webContents.focus();
  broadcast();
}

function activeWC() { return currentWC(store.data.activeId); }

function serviceAction(id, action) {
  const svc = service(id); const wc = currentWC(id);
  if (!svc || lock.locked) return;
  switch (action) {
    case 'reload': if (views.get(id)?.crashed) { destroyView(id); createView(svc).then(broadcast); } else wc?.reload(); break;
    case 'back': wc && goBack(wc); break;
    case 'forward': wc && goForward(wc); break;
    case 'home': { const v = views.get(id); if (v?.activeTab) selectTab(id, null); v?.view?.webContents.loadURL(svc.url); break; }
    case 'newTab': newTab(id); break;
    case 'closeTab': { const v = views.get(id); if (v?.activeTab) closeTab(id, v.activeTab); break; }
    case 'devtools': wc?.openDevTools({ mode: 'detach' }); break;
    case 'zoomIn': case 'zoomOut': case 'zoomReset': {
      const z = action === 'zoomReset' ? 1 : Math.min(3, Math.max(0.3, (svc.zoom || 1) + (action === 'zoomIn' ? 0.1 : -0.1)));
      svc.zoom = Math.round(z * 10) / 10; for (const w of allWCs(views.get(id))) w.setZoomFactor(svc.zoom); store.save(); break;
    }
    case 'mute': setSound(svc, { muted: !svc.muted }); break;
    case 'adblock': svc.adblock = !adblockChoice(svc); store.save(); applyAdblock(svc).then(() => wc?.reload()); broadcast(); break;
    case 'notifications': setSound(svc, { notifications: svc.notifications === false }); break;
    case 'clearCache': session.fromPartition(`persist:service-${id}`).clearCache().then(() => wc?.reload()); break;
  }
}

function cycle(dir) {
  const list = store.data.services.filter(s => s.enabled);
  if (!list.length) return;
  const i = list.findIndex(s => s.id === store.data.activeId);
  activate(list[(i + dir + list.length) % list.length].id);
}

// ── Finestra principal ──────────────────────────────────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width: 1300, height: 850, minWidth: 700, minHeight: 450,
    title: 'MultiHub', backgroundColor: '#1e1f26', autoHideMenuBar: true,
    icon: path.join(ASSETS, 'icon.png'), show: !store.data.settings.startMinimized,
    webPreferences: { preload: path.join(__dirname, '..', 'preload', 'app-preload.js'), contextIsolation: true, sandbox: true }
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('resize', layout);
  win.on('close', (e) => {
    if (!quitting && store.data.settings.closeToTray && tray) { e.preventDefault(); win.hide(); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  if (DEV) win.webContents.openDevTools({ mode: 'detach' });
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(ASSETS, 'tray.png')));
  tray.setToolTip('MultiHub');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Mostra MultiHub', click: () => { win.show(); win.focus(); } },
    { label: 'Bloqueja', click: () => lock.lock() },
    { type: 'separator' },
    { label: 'Surt', click: () => { quitting = true; app.quit(); } }
  ]));
  tray.on('click', () => (win.isVisible() && win.isFocused() ? win.hide() : (win.show(), win.focus())));
}

function buildMenu() {
  const ui = (what) => () => win.webContents.send('ui:open', what);
  const act = (a) => () => store.data.activeId && serviceAction(store.data.activeId, a);
  const numbers = Array.from({ length: 9 }, (_, i) => ({
    label: `Servei ${i + 1}`, accelerator: `CmdOrCtrl+${i + 1}`, visible: false,
    click: () => { const l = store.data.services.filter(s => s.enabled); if (l[i]) activate(l[i].id); }
  }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'MultiHub', submenu: [
      { label: 'Afegeix un servei…', accelerator: 'CmdOrCtrl+N', click: ui('add') },
      { label: 'Extensions…', accelerator: 'CmdOrCtrl+E', click: ui('extensions') },
      { label: 'Descàrregues…', accelerator: 'CmdOrCtrl+J', click: ui('downloads') },
      { label: 'Bloqueja', accelerator: 'CmdOrCtrl+L', click: () => { if (lock.enabled) lock.lock(); else win.webContents.send('ui:open', 'settings'); } },
      { label: 'Configuració…', accelerator: 'CmdOrCtrl+,', click: ui('settings') },
      { type: 'separator' },
      { label: 'Surt', accelerator: 'CmdOrCtrl+Q', click: () => { quitting = true; app.quit(); } }
    ] },
    { label: 'Edita', submenu: [
      { role: 'undo', label: 'Desfés' }, { role: 'redo', label: 'Refés' }, { type: 'separator' },
      { role: 'cut', label: 'Retalla' }, { role: 'copy', label: 'Copia' }, { role: 'paste', label: 'Enganxa' },
      { role: 'selectAll', label: 'Selecciona-ho tot' }
    ] },
    { label: 'Servei', submenu: [
      { label: 'Recarrega', accelerator: 'CmdOrCtrl+R', click: act('reload') },
      { label: 'Recarrega (F5)', accelerator: 'F5', visible: false, click: act('reload') },
      { label: 'Enrere', accelerator: 'Alt+Left', click: act('back') },
      { label: 'Endavant', accelerator: 'Alt+Right', click: act('forward') },
      { label: 'Pàgina inicial', accelerator: 'Alt+Home', click: act('home') },
      { type: 'separator' },
      { label: 'Amplia', accelerator: 'CmdOrCtrl+=', click: act('zoomIn') },
      { label: 'Amplia (+)', accelerator: 'CmdOrCtrl+Plus', visible: false, click: act('zoomIn') },
      { label: 'Redueix', accelerator: 'CmdOrCtrl+-', click: act('zoomOut') },
      { label: 'Mida real', accelerator: 'CmdOrCtrl+0', click: act('zoomReset') },
      { type: 'separator' },
      { label: 'Recarrega tots els serveis', accelerator: 'CmdOrCtrl+Shift+R', click: () => !lock.locked && reloadAllServices('manual') },
      { type: 'separator' },
      { label: 'Silencia / activa el so', accelerator: 'CmdOrCtrl+Shift+M', click: act('mute') },
      { label: 'Eines de desenvolupament del servei', accelerator: 'CmdOrCtrl+Shift+I', click: act('devtools') },
      { label: 'Eines de desenvolupament de MultiHub', accelerator: 'CmdOrCtrl+Alt+I', click: () => win.webContents.openDevTools({ mode: 'detach' }) }
    ] },
    { label: 'Finestra', submenu: [
      { label: 'Pestanya nova del servei', accelerator: 'CmdOrCtrl+T', click: act('newTab') },
      { label: 'Tanca la pestanya', accelerator: 'CmdOrCtrl+W', click: act('closeTab') },
      { label: 'Pestanya següent', accelerator: 'Ctrl+PageDown', click: () => !lock.locked && cycleTab(1) },
      { label: 'Pestanya anterior', accelerator: 'Ctrl+PageUp', click: () => !lock.locked && cycleTab(-1) },
      { type: 'separator' },
      { label: 'Servei següent', accelerator: 'Ctrl+Tab', click: () => cycle(1) },
      { label: 'Servei anterior', accelerator: 'Ctrl+Shift+Tab', click: () => cycle(-1) },
      ...numbers
    ] }
  ]));
}

// ── Bloquejador d'anuncis ───────────────────────────────────────────────────
// Serveis sense anuncis: el bloquejador hi va desactivat per defecte. Les llistes de rastrejadors
// poden tallar connexions internes (p. ex. WhatsApp Web deixa de desxifrar missatges).
const NO_ADS_BY_DEFAULT = new Set(['whatsapp', 'discord', 'claude', 'chatgpt', 'cpanel', 'roundcube', 'gdrive', 'gmail', 'outlook']);
function adblockChoice(svc) { return typeof svc.adblock === 'boolean' ? svc.adblock : !NO_ADS_BY_DEFAULT.has(svc.type); }
function wantsAdblock(svc) { return store.data.settings.adblock !== false && adblockChoice(svc); }
async function applyAdblock(svc) {
  const ses = session.fromPartition(`persist:service-${svc.id}`);
  ses.__mhWantsAdblock = wantsAdblock(svc);
  if (ses.__mhWantsAdblock) await adblock.enable(ses, 30000); else await adblock.disable(ses);
}

// ── So i notificacions per servei ────────────────────────────────────────────
// "Silencia": cap so de la pàgina (missatges, to de trucada...) i notificacions de Windows mudes.
//   Les finestres de trucada ja obertes continuen tenint so.
// "Mostra notificacions" desactivat: no surt cap notificació d'aquell servei.
function soundFlags(svc) {
  return { silent: !!svc?.muted, notify: svc ? svc.notifications !== false : true, adblock: svc ? wantsAdblock(svc) : false,
    aiNotify: svc ? svc.aiNotify !== false : false };
}
function setSound(svc, patch) {
  if ('muted' in patch) svc.muted = !!patch.muted;
  if ('notifications' in patch) svc.notifications = !!patch.notifications;
  for (const w of allWCs(views.get(svc.id))) w.setAudioMuted(!!svc.muted);
  const ses = session.fromPartition(`persist:service-${svc.id}`);
  const flags = soundFlags(svc);
  for (const wc of require('electron').webContents.getAllWebContents()) {
    if (wc.session === ses && !wc.isDestroyed()) wc.send('mh:flags', flags);
  }
  pushFlagsToWorkers(ses, flags);
  store.save(); broadcast();
}

// ── Grups ───────────────────────────────────────────────────────────────────
function createGroup(name) {
  const g = { id: crypto.randomUUID(), name: String(name || 'Grup').trim().slice(0, 40) || 'Grup', collapsed: false };
  store.data.groups.push(g); store.save();
  return g;
}
function setGroup(serviceId, groupId) {
  const svc = service(serviceId); if (!svc) return;
  if (groupId && store.data.groups.some(g => g.id === groupId)) {
    svc.groupId = groupId;
    // El servei es col·loca just després de l'últim membre del grup, perquè quedin junts
    const list = store.data.services;
    list.splice(list.indexOf(svc), 1);
    const lastIdx = list.map(s => s.groupId).lastIndexOf(groupId);
    list.splice(lastIdx >= 0 ? lastIdx + 1 : list.length, 0, svc);
  } else delete svc.groupId;
  pruneGroups(); store.save(); broadcast();
}
// Mou un servei o un grup sencer (bloc de serveis) a una nova posició de la barra lateral.
// target: { kind: 'service'|'group'|'end', id, position: 'before'|'after'|'into' }
function moveInSidebar(drag, target) {
  const list = store.data.services;
  const block = drag.kind === 'group' ? list.filter(s => s.groupId === drag.id) : list.filter(s => s.id === drag.id);
  if (!block.length) return;
  const rest = list.filter(s => !block.includes(s));
  const groupBlock = (gid) => rest.filter(s => s.groupId === gid);
  let idx, newGroup = null;

  if (target.kind === 'end') {
    idx = rest.length;
  } else if (target.kind === 'group') {
    const members = groupBlock(target.id);
    if (!members.length) return;
    if (target.position === 'into' && drag.kind === 'service') {
      idx = rest.indexOf(members[members.length - 1]) + 1; newGroup = target.id;
    } else {
      idx = target.position === 'after' ? rest.indexOf(members[members.length - 1]) + 1 : rest.indexOf(members[0]);
    }
  } else {
    const t = rest.find(s => s.id === target.id);
    if (!t) return;
    if (drag.kind === 'group' && t.groupId) {
      // Un grup no pot anar dins d'un altre: es col·loca abans/després del grup on és el destí
      const members = groupBlock(t.groupId);
      idx = target.position === 'after' ? rest.indexOf(members[members.length - 1]) + 1 : rest.indexOf(members[0]);
    } else {
      idx = rest.indexOf(t) + (target.position === 'after' ? 1 : 0);
      newGroup = t.groupId || null; // posar-lo entre membres d'un grup el fica al grup
    }
  }

  rest.splice(idx, 0, ...block);
  if (drag.kind === 'service') { if (newGroup) block[0].groupId = newGroup; else delete block[0].groupId; }
  store.data.services = rest;
  pruneGroups(); store.save(); broadcast();
}

function pruneGroups() {
  const used = new Set(store.data.services.map(s => s.groupId).filter(Boolean));
  store.data.groups = store.data.groups.filter(g => used.has(g.id));
}

async function startServices() {
  if (servicesStarted) return;
  servicesStarted = true;
  for (const svc of store.data.services) if (svc.enabled) await createView(svc);
  if (!service(store.data.activeId)) store.data.activeId = store.data.services.find(s => s.enabled)?.id || null;
  layout(); broadcast();
}

// ── Recàrrega de tots els serveis (en tornar de la suspensió o a mà) ────────
// Es recarreguen d'un en un per no saturar la CPU ni la xarxa. Si un servei té una
// finestra pròpia oberta (p. ex. una trucada de WhatsApp), no es toca.
let reloadingAll = false;
async function reloadAllServices(reason = 'manual') {
  if (reloadingAll || !servicesStarted) return;
  reloadingAll = true;
  try {
    const all = require('electron').webContents.getAllWebContents();
    for (const svc of store.data.services) {
      const v = views.get(svc.id);
      if (!v?.view) continue;
      const wc = v.view.webContents;
      if (wc.isDestroyed()) continue;
      const busy = all.some(o => o !== wc && !o.isDestroyed() && o.getType() === 'window' && o.session === wc.session);
      if (busy && reason !== 'manual') { mhLog(`Recàrrega (${reason}) omesa, finestra oberta: ${svc.name}`); continue; }
      mhLog(`Recàrrega (${reason}): ${svc.name}`);
      if (v.crashed) { destroyView(svc.id); await createView(svc); }
      else for (const w of allWCs(v)) w.reload();
      await new Promise(r => setTimeout(r, 800));
    }
    layout(); broadcast();
  } finally { reloadingAll = false; }
}

async function chooseIcon(id) {
  const svc = service(id); if (!svc) return;
  const r = await dialog.showOpenDialog(win, { title: 'Tria una imatge per a la icona', properties: ['openFile'],
    filters: [{ name: 'Imatges', extensions: ['png', 'jpg', 'jpeg', 'svg', 'ico', 'webp', 'gif'] }] });
  if (r.canceled || !r.filePaths[0]) return;
  try { icons.setCustom(svc, r.filePaths[0]); svc.customIcon = true; store.save(); broadcast(); }
  catch (err) { dialog.showErrorBox('Icona', err.message); }
}

// ── IPC ─────────────────────────────────────────────────────────────────────
const ALLOWED_WHILE_LOCKED = new Set(['state:get', 'lock:unlock']);
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    if (lock.locked && !ALLOWED_WHILE_LOCKED.has(channel)) return { ok: false, error: 'MultiHub està bloquejat' };
    try { return { ok: true, value: await fn(...args) }; }
    catch (err) { console.error(channel, err); return { ok: false, error: err.message || String(err) }; }
  });
}

function registerIpc() {
  // Preload de servei: demana l'estat de so/notificacions de la seva pestanya
  ipcMain.on('mh:flags', (e) => { e.returnValue = soundFlags(service(e.sender.session?.__mhServiceId)); });
  // Clic en una notificació: mostra MultiHub i obre aquell servei
  // Claude / ChatGPT han acabat de respondre (detectat pel preload del servei)
  ipcMain.on('mh:ai-done', (e, info) => {
    const svc = service(e.sender.session?.__mhServiceId);
    const v = svc && views.get(svc.id);
    if (!svc || !v || svc.aiNotify === false) return;
    const watching = win && !win.isDestroyed() && win.isVisible() && win.isFocused() && store.data.activeId === svc.id && !lock.locked;
    if (watching) return; // ja la tens davant
    v.aiPending = true;
    broadcast();
    if (svc.notifications === false || !Notification.isSupported()) return;
    const iconUrl = icons.get(icons.keyFor(svc));
    const n = new Notification({
      title: `${svc.name}: resposta llesta ✅`,
      body: lock.locked ? 'Ha acabat de respondre' : (String(info?.title || '').slice(0, 120) || 'Ha acabat de respondre'),
      silent: !!svc.muted,
      icon: iconUrl ? nativeImage.createFromDataURL(iconUrl) : undefined
    });
    n.on('click', () => {
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      if (!lock.locked) activate(svc.id);
    });
    n.show();
  });
  // En tornar a la finestra amb el servei obert, la resposta ja compta com a vista
  win.on('focus', () => { const v = views.get(store.data.activeId); if (v?.aiPending) { v.aiPending = false; broadcast(); } });

  ipcMain.on('mh:notification-click', (e) => focusService(e.sender.session?.__mhServiceId));

  handle('state:get', () => state());

  handle('service:add', async ({ type, name, url, groupId, newGroup }) => {
    const cat = CATALOG.find(c => c.type === type);
    if (!cat) throw new Error('Tipus de servei desconegut');
    const finalUrl = (url || cat.url || '').trim();
    const u = safeUrl(finalUrl);
    if (!u || !/^https?:$/.test(u.protocol)) throw new Error('Cal una URL vàlida (https://...)');
    const count = store.data.services.filter(s => s.type === type).length;
    const svc = {
      id: crypto.randomUUID(), type, url: u.toString(), enabled: true, muted: false, zoom: 1,
      name: (name || '').trim() || (count ? `${cat.name} ${count + 1}` : cat.name)
    };
    if (newGroup && String(newGroup).trim()) groupId = createGroup(String(newGroup).trim()).id;
    if (groupId && store.data.groups.some(g => g.id === groupId)) svc.groupId = groupId;
    store.data.services.push(svc); store.save();
    await createView(svc);
    activate(svc.id);
    return svc;
  });

  handle('service:update', async (id, patch) => {
    const svc = service(id); if (!svc) return;
    const allowed = ['name', 'url', 'enabled', 'muted'];
    for (const k of allowed) if (k in patch) svc[k] = patch[k];
    if ('url' in patch) { const u = safeUrl(svc.url); if (!u) throw new Error('URL no vàlida'); svc.url = u.toString(); }
    store.save();
    if ('enabled' in patch) { if (svc.enabled) await createView(svc); else destroyView(id); }
    if ('muted' in patch) setSound(svc, {});
    if ('url' in patch) views.get(id)?.view?.webContents.loadURL(svc.url);
    layout(); broadcast();
  });

  handle('service:remove', async (id) => {
    destroyView(id);
    store.data.services = store.data.services.filter(s => s.id !== id);
    for (const e of store.data.extensions) e.excluded = (e.excluded || []).filter(x => x !== id);
    if (store.data.activeId === id) store.data.activeId = store.data.services.find(s => s.enabled)?.id || null;
    pruneGroups();
    store.save();
    // Esborra cookies i dades de la sessió eliminada
    session.fromPartition(`persist:service-${id}`).clearStorageData().catch(() => {});
    layout(); broadcast();
  });

  handle('service:reorder', (ids) => {
    const map = new Map(store.data.services.map(s => [s.id, s]));
    store.data.services = ids.map(i => map.get(i)).filter(Boolean)
      .concat(store.data.services.filter(s => !ids.includes(s.id)));
    store.save(); broadcast();
  });

  handle('service:activate', (id) => activate(id));
  handle('service:action', (id, action) => serviceAction(id, action));
  handle('tab:new', (id) => newTab(id));
  handle('tab:select', (id, tabId) => selectTab(id, tabId));
  handle('tab:close', (id, tabId) => closeTab(id, tabId));
  handle('tab:contextMenu', (id, tabId) => tabContextMenu(id, tabId));

  handle('service:contextMenu', (id) => {
    const svc = service(id); if (!svc) return;
    Menu.buildFromTemplate([
      { label: svc.name, enabled: false }, { type: 'separator' },
      { label: 'Recarrega', click: () => serviceAction(id, 'reload') },
      { label: 'Silencia (sense sons ni avisos sonors)', type: 'checkbox', checked: !!svc.muted, click: () => serviceAction(id, 'mute') },
      { label: 'Bloqueja anuncis', type: 'checkbox', enabled: store.data.settings.adblock !== false, checked: wantsAdblock(svc), click: () => serviceAction(id, 'adblock') },
      ...(AI_TYPES.has(svc.type) || /claude\.ai|chatgpt\.com|chat\.openai\.com/.test(svc.url) ? [{ label: 'Avisa quan acabi una resposta', type: 'checkbox',
        checked: svc.aiNotify !== false, click: () => { svc.aiNotify = svc.aiNotify === false; setSound(svc, {}); } }] : []),
      { label: 'Mostra notificacions', type: 'checkbox', checked: svc.notifications !== false, click: () => serviceAction(id, 'notifications') },
      { label: 'Edita…', click: () => win.webContents.send('ui:open', 'edit', id) },
      { label: 'Mou al grup', submenu: [
        ...store.data.groups.map(g => ({ label: g.name, type: 'radio', checked: svc.groupId === g.id, click: () => setGroup(id, g.id) })),
        ...(store.data.groups.length ? [{ type: 'separator' }] : []),
        { label: 'Nou grup…', click: () => win.webContents.send('ui:open', 'newGroup', id) },
        { label: 'Sense grup', enabled: !!svc.groupId, click: () => setGroup(id, null) }
      ] },
      { label: svc.enabled ? 'Desactiva (allibera memòria)' : 'Activa', click: async () => {
        svc.enabled = !svc.enabled; store.save();
        if (svc.enabled) await createView(svc); else destroyView(id);
        layout(); broadcast();
      } },
      { label: 'Canvia la icona…', click: () => chooseIcon(id) },
      ...(svc.customIcon ? [{ label: 'Restableix la icona original', click: () => { icons.removeCustom(svc); svc.customIcon = false; store.save(); broadcast(); } }]
        : [{ label: 'Torna a descarregar la icona', click: () => icons.refresh(svc) }]),
      { label: 'Buida la memòria cau', click: () => serviceAction(id, 'clearCache') },
      { label: 'Eines de desenvolupament', click: () => serviceAction(id, 'devtools') },
      { type: 'separator' },
      { label: 'Elimina…', click: () => win.webContents.send('ui:open', 'remove', id) }
    ]).popup({ window: win });
  });

  handle('ui:overlay', (on) => { overlay = !!on; layout(); });

  // Grups
  handle('group:create', (name, serviceId) => { const g = createGroup(name); if (serviceId) setGroup(serviceId, g.id); else broadcast(); return g; });
  handle('group:update', (id, patch) => {
    const g = store.data.groups.find(x => x.id === id); if (!g) return;
    if ('name' in patch && String(patch.name).trim()) g.name = String(patch.name).trim().slice(0, 40);
    if ('collapsed' in patch) g.collapsed = !!patch.collapsed;
    store.save(); broadcast();
  });
  handle('group:contextMenu', (id) => {
    const g = store.data.groups.find(x => x.id === id); if (!g) return;
    Menu.buildFromTemplate([
      { label: g.name, enabled: false }, { type: 'separator' },
      { label: g.collapsed ? 'Desplega' : 'Plega', click: () => { g.collapsed = !g.collapsed; store.save(); broadcast(); } },
      { label: 'Reanomena…', click: () => win.webContents.send('ui:open', 'renameGroup', id) },
      { label: 'Silencia tots els serveis del grup', click: () => {
        for (const s of store.data.services.filter(x => x.groupId === id)) setSound(s, { muted: true });
      } },
      { label: 'Treu el silenci a tots els serveis del grup', click: () => {
        for (const s of store.data.services.filter(x => x.groupId === id)) setSound(s, { muted: false });
      } },
      { type: 'separator' },
      { label: 'Desfés el grup (els serveis es mantenen)', click: () => {
        for (const s of store.data.services) if (s.groupId === id) delete s.groupId;
        store.data.groups = store.data.groups.filter(x => x.id !== id);
        store.save(); broadcast();
      } }
    ]).popup({ window: win });
  });
  handle('service:setGroup', (id, groupId) => setGroup(id, groupId));
  handle('sidebar:move', (drag, target) => moveInSidebar(drag, target));

  // Bloqueig
  handle('lock:unlock', async (pw) => {
    const ok = await lock.unlock(pw);
    if (ok) await startServices();
    return ok;
  });
  handle('lock:lock', () => lock.lock());
  handle('lock:setPassword', (newPw, currentPw) => lock.setPassword(newPw, currentPw));
  handle('lock:disable', (currentPw) => lock.disable(currentPw));
  handle('lock:options', (opts) => lock.setOptions(opts));

  // Descàrregues
  handle('downloads:action', (id, act) => downloads.action(id, act));
  handle('downloads:clear', () => downloads.clearFinished());
  handle('downloads:openDir', () => shell.openPath(downloads.dir));
  handle('downloads:chooseDir', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Carpeta de descàrregues', defaultPath: downloads.dir, properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    store.data.settings.downloadDir = r.filePaths[0]; store.save(); broadcast();
    return r.filePaths[0];
  });

  handle('settings:update', async (patch) => {
    Object.assign(store.data.settings, patch); store.save(); broadcast();
    if ('adblock' in patch) for (const svc of store.data.services) {
      if (!views.has(svc.id)) continue;
      await applyAdblock(svc); views.get(svc.id)?.view?.webContents.reload();
    }
  });

  // Extensions
  handle('ext:installStore', (input) => extensions.installFromWebStore(input));
  handle('ext:installCrx', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Tria un fitxer .crx o .zip', properties: ['openFile'],
      filters: [{ name: 'Extensions', extensions: ['crx', 'zip'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    return r.filePaths[0].toLowerCase().endsWith('.zip') ? extensions.installZipFile(r.filePaths[0]) : extensions.installCrxFile(r.filePaths[0]);
  });
  handle('ext:installUnpacked', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Tria la carpeta de l\'extensió (on hi ha manifest.json)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    return extensions.installUnpacked(r.filePaths[0]);
  });
  handle('ext:remove', (key) => extensions.remove(key));
  handle('ext:update', (key) => extensions.update(key));
  handle('ext:toggle', (key, on) => extensions.setEnabled(key, on));
  handle('ext:exclude', (key, serviceId, excluded) => extensions.setExcluded(key, serviceId, excluded));
  handle('ext:options', (key) => extensions.openOptions(key, win));
  handle('ext:popup', (key, rect) => {
    const cb = win.getContentBounds();
    extensions.openPopup(key, { x: cb.x + rect.right, y: cb.y + rect.bottom + 4 }, win);
  });
  handle('ext:openWebStore', () => shell.openExternal('https://chromewebstore.google.com/'));
}

// ── Arrencada ───────────────────────────────────────────────────────────────
app.on('second-instance', () => { if (win) { win.show(); if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('before-quit', () => { quitting = true; store?.flush(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => win?.show());

// Qualsevol finestra que no sigui un servei ni un popup: enllaços externs al navegador
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (e) => e.preventDefault()); // no permetem <webview> arbitraris
  // S'aplica a les vistes de servei i també a les finestres emergents que obren
  // (p. ex. "Continua amb Google" de Claude), que comparteixen la mateixa sessió.
  if (wc.session?.__multihub && wc.getType() !== 'backgroundPage') identity.attach(wc);
  // Les finestres que obren els serveis (trucades, inicis de sessió, gestor de fitxers de cPanel...) també tenen menú
  if (wc.session?.__mhServiceId && wc.getType() === 'window') attachContextMenu(wc);
});

if (process.platform === 'win32') app.setAppUserModelId('cat.alexmf.multihub'); // necessari per a les notificacions de Windows

app.whenReady().then(async () => {
  store = new Store();
  if (!Array.isArray(store.data.groups)) store.data.groups = [];
  icons = new Icons(() => broadcast());
  lock = new Lock(store, () => {
    if (lock.locked) overlay = false; // en desbloquejar, el servei actiu torna a ser visible
    layout(); broadcast();
    if (lock.locked) { extensions?.popup?.isDestroyed?.() === false && extensions.popup.close(); }
  });
  downloads = new Downloads(store, {
    serviceName: (ses) => service(ses.__mhServiceId)?.name || 'MultiHub',
    onChange: () => broadcast(),
    onProgress: (list) => { if (!lock.locked && win && !win.isDestroyed()) win.webContents.send('downloads', list); },
    isLocked: () => lock.locked
  });
  extensions = new ExtensionManager(store, () => broadcast());
  prepareSession(extensions.host);
  await extensions.init();

  createWindow();
  buildMenu();
  try { createTray(); } catch (err) { console.warn('Sense safata del sistema:', err.message); }
  registerIpc();
  powerMonitor.on('suspend', () => mhLog('Suspensió'));
  powerMonitor.on('resume', () => mhLog('Represa'));
  win.webContents.once('did-finish-load', () => checkDataFolder(store, win).catch(err => mhLog('dataGuard: ' + err.message)));

  // En tornar d'una suspensió llarga (o d'una estona sense xarxa), recarrega els serveis
  // perquè es tornin a sincronitzar sencers (missatges que falten o desordenats).
  watchResume({
    isEnabled: () => store.data.settings.reloadAfterResume !== false,
    thresholdMinutes: () => Number(store.data.settings.reloadAfterResumeMinutes) || 10,
    onStale: ({ reason, minutes }) => {
      mhLog(`${minutes} min aturat (${reason}): es recarreguen els serveis`);
      reloadAllServices(reason);
    }
  });

  // Amb contrasenya mestra, els serveis no es carreguen fins que es desbloqueja
  if (!lock.locked) await startServices();
  else { layout(); broadcast(); }
});
