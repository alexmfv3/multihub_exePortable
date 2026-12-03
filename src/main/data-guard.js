// ─────────────────────────────────────────────────────────────────────────────
// Protecció de la carpeta de dades.
//
// Les sessions de WhatsApp Web (i d'altres xats) són la identitat d'un "dispositiu
// vinculat". Si la carpeta de dades es copia i s'obren DUES còpies (portable + instal·lat,
// dos ordinadors, una còpia de seguretat oberta per error, OneDrive que la sincronitza
// entre PCs...), totes dues són el mateix dispositiu: WhatsApp lliura cada missatge a la
// primera que es connecta, i a l'altra hi falten trossos de conversa sense cap avís.
// A més, OneDrive/Dropbox poden tornar enrere o corrompre les bases de dades del navegador.
//
// Aquí detectem aquests casos i n'avisem l'usuari. També hi ha un registre senzill
// (logs/multihub.log) per poder diagnosticar problemes de sincronització.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, dialog } = require('electron');

function logFile() { return path.join(app.getPath('userData'), 'logs', 'multihub.log'); }

function log(msg) {
  try {
    const f = logFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    try { if (fs.statSync(f).size > 1_000_000) fs.renameSync(f, f + '.old'); } catch { /* encara no existeix */ }
    fs.appendFileSync(f, `${new Date().toISOString()}  ${msg}\n`);
  } catch { /* el registre mai no ha de fer petar l'app */ }
}

function syncedFolder(dir) {
  const low = dir.toLowerCase() + path.sep;
  for (const r of [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial].filter(Boolean)) {
    if (low.startsWith(r.toLowerCase() + path.sep)) return 'OneDrive';
  }
  const m = /[\\/](onedrive[^\\/]*|dropbox|google ?drive|my drive|la meva unitat|mi unidad|icloud ?drive|pcloud drive|mega)[\\/]/i.exec(dir + path.sep);
  return m ? m[1] : null;
}

const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

async function checkDataFolder(store, win) {
  const dir = app.getPath('userData');
  const host = os.hostname();
  const prev = store.data.dataGuard || {};
  log(`Inici v${app.getVersion()} · dades: ${dir} · equip: ${host}`);

  const show = (opts) => (win && !win.isDestroyed()
    ? dialog.showMessageBox(win, { type: 'warning', noLink: true, title: 'MultiHub', ...opts })
    : Promise.resolve({ response: 0 }));

  // 1. Les dades s'han obert abans en una altra carpeta o en un altre ordinador
  if (prev.dir && (!same(prev.dir, dir) || !same(prev.host, host))) {
    log(`AVÍS: dades obertes abans a ${prev.dir} (${prev.host})`);
    await show({
      message: 'Aquestes dades de MultiHub s\'han fet servir en un altre lloc',
      detail: `L'última vegada es van obrir a:\n${prev.dir}\n(equip «${prev.host}»)\n\n`
        + 'Si només les has mogut, no passa res. Però si l\'altra còpia encara existeix i l\'obres, '
        + 'WhatsApp i els altres xats es repartiran els missatges entre les dues còpies: a cadascuna '
        + 'hi faltaran trossos de conversa.\n\nFes servir NOMÉS una còpia. Si dubtes, a la que no facis servir '
        + 'tanca la sessió de WhatsApp (o esborra-la) i vincula-la de nou des del mòbil.',
      buttons: ['Entesos']
    });
  }

  // 2. La carpeta de dades és dins d'una carpeta sincronitzada al núvol
  const cloud = syncedFolder(dir);
  if (cloud && !prev.ackCloud) {
    log(`AVÍS: dades dins de ${cloud}`);
    const r = await show({
      message: `Les dades de MultiHub són dins de ${cloud}`,
      detail: `${dir}\n\n${cloud} sincronitza aquesta carpeta entre ordinadors i en pot tornar enrere fitxers. `
        + 'Això pot fer que WhatsApp perdi missatges o que la sessió es tanqui.\n\n'
        + 'Mou la carpeta de MultiHub fora de ' + cloud + ' (p. ex. a C:\\MultiHub) o fes servir l\'instal·lador.',
      buttons: ['Entesos', 'No m\'ho tornis a dir']
    });
    if (r.response === 1) prev.ackCloud = true;
  }

  store.data.dataGuard = { ...prev, dir, host };
  store.save();
}

module.exports = { checkDataFolder, log };
