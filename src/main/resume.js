// ─────────────────────────────────────────────────────────────────────────────
// Detecta quan els serveis poden haver quedat "desfasats" i cal recarregar-los.
//
// Problema: després d'unes hores sense fer servir l'ordinador (suspensió, Modern
// Standby, Wi-Fi que s'apaga per estalvi d'energia...), la connexió de WhatsApp Web
// i d'altres xats queda en un estat inconsistent. En tornar, la web es reconnecta a
// mitges i els missatges enviats/rebuts des del mòbil mentrestant no surten, o surten
// desordenats. Ferdium ho resol igual: recarrega els serveis en tornar de la suspensió,
// i així la web es torna a sincronitzar sencera amb el telèfon.
//
// Tres maneres de detectar-ho (qualsevol d'elles n'hi ha prou):
//  1. powerMonitor 'suspend' / 'resume'.
//  2. Salt de rellotge: un temporitzador de 30 s que de sobte triga minuts vol dir que
//     l'ordinador ha estat aturat. Cal perquè amb Modern Standby (portàtils moderns)
//     Windows sovint NO envia 'suspend'/'resume'.
//  3. Xarxa: si l'ordinador ha estat sense connexió una bona estona.
//
// Abans de recarregar s'espera que torni a haver-hi xarxa, perquè la recàrrega no
// acabi en una pàgina d'error.
// ─────────────────────────────────────────────────────────────────────────────
const { powerMonitor, net } = require('electron');

const TICK = 30_000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports = function watchResume({ isEnabled, thresholdMinutes, onStale }) {
  let suspendedAt = null;
  let offlineSince = null;
  let busy = false;
  let lastRun = 0;

  async function check(since, reason) {
    if (since == null || !isEnabled()) return;
    const away = Date.now() - since;
    if (away < Math.max(1, thresholdMinutes()) * 60_000) return;
    if (busy || Date.now() - lastRun < 60_000) return; // el mateix "despertar" es pot detectar per diverses vies
    busy = true;
    try {
      // Esperem la xarxa (fins a 3 minuts) i uns segons més perquè el DNS/proxy estiguin a punt
      for (let i = 0; i < 90 && !net.isOnline(); i++) await sleep(2000);
      await sleep(4000);
      lastRun = Date.now();
      onStale({ reason, minutes: Math.round(away / 60_000) });
    } finally { busy = false; }
  }

  powerMonitor.on('suspend', () => { suspendedAt = Date.now(); });
  powerMonitor.on('resume', () => { const s = suspendedAt; suspendedAt = null; check(s, 'resume'); });

  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    // Salt de rellotge: l'ordinador ha estat aturat aproximadament (gap - TICK)
    if (gap > TICK + 90_000) check(now - (gap - TICK), 'clock-gap');

    // Xarxa
    let online = true;
    try { online = net.isOnline(); } catch { /* ignora */ }
    if (!online && offlineSince == null) offlineSince = now;
    else if (online && offlineSince != null) { const s = offlineSince; offlineSince = null; check(s, 'network'); }
  }, TICK).unref?.();
};
