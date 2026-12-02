// Preload dels SERVICE WORKERS de cada servei (Electron 35 o posterior).
//
// Algunes webs (p. ex. WhatsApp Web) no mostren les notificacions des de la pàgina sinó
// des del seu service worker (self.registration.showNotification). El preload de la
// pàgina (service-preload.js) no hi arriba, i per això aquestes notificacions sonaven
// encara que el servei estigués silenciat. Aquí apliquem les mateixes regles:
//  · "Silencia"                       → la notificació surt sense so.
//  · "Mostra notificacions" desactivat → no surt cap notificació.
//  · Clicar-la obre MultiHub en aquell servei.
const { ipcRenderer, contextBridge } = require('electron');

let flags = null;
ipcRenderer.on('mh:flags', (_e, f) => { flags = f || {}; });

// El main pot tardar un instant a registrar el canal d'aquest worker: ho reintentem uns cops
const ready = (async () => {
  for (let i = 0; i < 15 && !flags; i++) {
    try { flags = (await ipcRenderer.invoke('mh:flags')) || {}; }
    catch { await new Promise(r => setTimeout(r, 200)); }
  }
})();

try {
  contextBridge.exposeInMainWorld('__multihubSW', {
    flags: () => ready.then(() => flags || {}),
    clicked: () => ipcRenderer.send('mh:notification-click')
  });

  contextBridge.executeInMainWorld({
    func: () => {
      const api = globalThis.__multihubSW;
      const R = globalThis.ServiceWorkerRegistration;
      if (!api || !R || !R.prototype.showNotification || R.prototype.showNotification.__mh) return;
      const orig = R.prototype.showNotification;
      const patched = async function showNotification(title, opts) {
        const f = await api.flags();
        if (f.notify === false) return undefined;
        // "silent" i "renotify" no poden anar junts (llançaria un error)
        const o = f.silent ? { ...(opts || {}), silent: true, renotify: false } : opts;
        return orig.call(this, title, o);
      };
      patched.__mh = true;
      R.prototype.showNotification = patched;
      globalThis.addEventListener('notificationclick', () => { try { api.clicked(); } catch { /* ignora */ } });
    }
  });
} catch { /* versió d'Electron sense suport: es queda com abans */ }
