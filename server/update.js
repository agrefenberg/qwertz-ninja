// Update aus dem Admin-Bereich: ZIP-Paket hochladen oder den neuesten Stand von GitHub holen.
// Die App bereitet die neue Version vor (entpacken, prüfen, Pakete, Probestart) und bittet dann den
// Update-Dienst (server/supervisor.js), auf sie umzuschalten. Der sichert die Datenbank, startet neu
// und springt zurück, wenn die neue Version nicht antwortet.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { isMulti } from './db.js';
import { verifyPasswordAsync } from './auth.js';
import { IMAGE, addHistory, clearRunning, paths, readHistory, readJson, readRunning, readState, readVersion, writeJson } from './update-state.js';
import { ZipError, readZip } from './zip.js';
import { PLN_DURATION_MS, PLN_GRACE_MS } from './pln.js';

const CODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const GITHUB_REPO = 'agrefenberg/qwertz-ninja';
const GITHUB_BRANCH = 'main';
const MAX_UPLOAD = '60mb';
const TEST_GRACE_MS = 5000;

// Pflichtdateien eines Programmpakets.
const REQUIRED = ['package.json', 'package-lock.json', 'server/index.js', 'server/app.js', 'server/db.js', 'public/index.html'];
// Diese Ordner und Dateien gehören nicht in ein Programmpaket (Daten und Zugangsdaten bleiben auf dem Server).
const FORBIDDEN = /^(data|updates|node_modules|\.git)\/|^\.env/;

export class UpdateError extends Error {}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Gemeinsamen obersten Ordner entfernen (GitHub-ZIPs und manche Packprogramme legen einen an).
function stripPrefix(entries) {
  const first = entries[0]?.name.split('/')[0];
  if (first && entries.every((e) => e.name.startsWith(`${first}/`)) && !entries.some((e) => e.name === 'package.json')) {
    return entries.map((e) => ({ ...e, name: e.name.slice(first.length + 1) })).filter((e) => e.name);
  }
  return entries;
}

// Prüft ein entpacktes Paket. Mit requireManifest muss server/VERSION.json alle Dateien mit Prüfsumme aufführen.
export function checkPackage(rawEntries, { requireManifest }) {
  const entries = stripPrefix(rawEntries).filter((e) => !/(^|\/)(\.DS_Store|__MACOSX\/.*)$/.test(e.name) && !e.name.startsWith('__MACOSX/'));
  const files = new Map(entries.map((e) => [e.name, e.data]));
  const bad = entries.find((e) => FORBIDDEN.test(e.name));
  if (bad) throw new UpdateError(`Das Paket enthält „${bad.name.split('/')[0]}“. Bitte nur das Programmpaket hochladen, keine Daten oder Zugangsdaten.`);
  const missing = REQUIRED.filter((f) => !files.has(f));
  if (missing.length) throw new UpdateError(`Das ist kein QWERTZ-Ninja-Paket: Es fehlt ${missing.join(', ')}.`);
  let pkg;
  try {
    pkg = JSON.parse(files.get('package.json').toString('utf8'));
  } catch {
    throw new UpdateError('package.json im Paket ist beschädigt.');
  }
  if (pkg.name !== 'qwertz-ninja') throw new UpdateError('Das Paket gehört nicht zu QWERTZ Ninja.');
  // Ohne Update-Funktion käme man aus der Oberfläche nicht mehr zurück: solche (alten) Pakete ablehnen.
  if (!files.has('server/update.js') || !files.has('server/supervisor.js')) {
    throw new UpdateError('Dieses Paket ist zu alt: Es enthält die Update-Funktion noch nicht. Danach ginge kein Update mehr über den Admin-Bereich.');
  }

  let manifest = null;
  if (files.has('server/VERSION.json')) {
    try {
      manifest = JSON.parse(files.get('server/VERSION.json').toString('utf8'));
    } catch {
      throw new UpdateError('Die Versionsangabe im Paket (server/VERSION.json) ist beschädigt.');
    }
  }
  if (requireManifest) {
    if (!manifest?.dateien || typeof manifest.dateien !== 'object') {
      throw new UpdateError('Dem Paket fehlt die Versionsangabe mit Prüfsummen (server/VERSION.json). Bitte ein mit scripts/pakete.sh gebautes Paket verwenden.');
    }
    for (const [name, sum] of Object.entries(manifest.dateien)) {
      if (!files.has(name)) throw new UpdateError(`Das Paket ist unvollständig: ${name} fehlt.`);
      if (sha256(files.get(name)) !== sum) throw new UpdateError(`Prüfsumme stimmt nicht: ${name} ist verändert oder beschädigt.`);
    }
    const extra = [...files.keys()].filter((f) => f !== 'server/VERSION.json' && !(f in manifest.dateien));
    if (extra.length) throw new UpdateError(`Das Paket enthält Dateien, die nicht zur Version gehören: ${extra.slice(0, 3).join(', ')}${extra.length > 3 ? ' …' : ''}`);
  }
  return { files, version: manifest ? { commit: manifest.commit || null, datum: manifest.datum || null, betreff: manifest.betreff || null } : null };
}

// Laufende Tests und PLN auf dem ganzen Server (alle Schulen).
export function runningTests(db, now = Date.now()) {
  const tests = db
    .prepare(
      `SELECT COUNT(*) AS n FROM test_attempts ta JOIN assignments a ON a.id = ta.assignment_id
       WHERE ta.submitted_at IS NULL AND ta.started_at + COALESCE(a.duration_sec, 0) * 1000 + ? > ?`
    )
    .get(TEST_GRACE_MS, now).n;
  const plns = db
    .prepare('SELECT COUNT(*) AS n FROM pln_attempts WHERE submitted_at IS NULL AND started_at + COALESCE(duration_ms, ?) + ? > ?')
    .get(PLN_DURATION_MS, PLN_GRACE_MS, now).n;
  return tests + plns;
}

const sameFile = (a, b) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

// Ordner Datei für Datei kopieren, jeden Eintrag per lstat prüfen. Bewusst nicht fs.cpSync: Dessen schneller
// Weg in Node 22 übergeht Einträge ohne Fehlermeldung, deren Typ er nicht erkennt. Beim Update auf 88f094b
// entstand so ein node_modules mit Paketordnern ohne Dateien (express/ ohne index.js).
export function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const from = path.join(src, name);
    const to = path.join(dest, name);
    const st = fs.lstatSync(from);
    if (st.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else if (st.isDirectory()) copyTree(from, to);
    else if (st.isFile()) fs.copyFileSync(from, to);
    else throw new Error(`${from} ist weder Datei noch Ordner.`);
  }
}

// Alle Einträge unter einem Ordner: Dateien mit Größe, Verknüpfungen mit Ziel, Ordner.
function listTree(dir, rel = '', out = new Map()) {
  for (const name of fs.readdirSync(path.join(dir, rel))) {
    const r = path.join(rel, name);
    const st = fs.lstatSync(path.join(dir, r));
    if (st.isSymbolicLink()) out.set(r, `-> ${fs.readlinkSync(path.join(dir, r))}`);
    else if (st.isDirectory()) {
      out.set(r, 'ordner');
      listTree(dir, r, out);
    } else out.set(r, st.size);
  }
  return out;
}

// Stimmt die Kopie mit dem Original überein? Gibt die erste Abweichung zurück, sonst ''.
export function compareTree(src, dest) {
  let a, b;
  try {
    a = listTree(src);
    b = listTree(dest);
  } catch (e) {
    return e.message;
  }
  for (const [r, v] of a) {
    if (!b.has(r)) return `${r} fehlt.`;
    if (b.get(r) !== v) return `${r} weicht ab.`;
  }
  if (b.size !== a.size) return 'Die Kopie enthält zusätzliche Dateien.';
  return '';
}

function run(cmd, args, { cwd, timeout }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const add = (d) => {
      out = (out + d.toString()).slice(-6000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, out: e.message });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out });
    });
  });
}

export function createUpdater({ updatesDir = process.env.QN_UPDATES_DIR, supervised = process.env.QN_SUPERVISED === '1', problem = process.env.QN_UPDATES_PROBLEM || '', imageDir = process.env.QN_IMAGE_DIR || CODE_DIR, codeDir = CODE_DIR, send = (m) => process.send?.(m), fetchImpl = globalThis.fetch, npm = 'npm', copyModules = copyTree } = {}) {
  const P = updatesDir ? paths(updatesDir) : null;
  let working = false;

  const unavailable = () => {
    if (!supervised || !updatesDir) return 'Updates über die Oberfläche brauchen den Update-Dienst. Er ist ab dieser Version dabei und startet nach dem nächsten Update per Terminal (start.sh, installieren.sh oder docker compose up -d --build).';
    if (problem) return `${problem}. Auf dem Server einmal im Programmordner ausführen: sudo chown -R 1000:1000 updates`;
    return '';
  };

  function inbox() {
    const meta = P && readJson(P.inboxMeta);
    return meta && fs.existsSync(P.inbox) ? meta : null;
  }

  function discardInbox() {
    if (!P) return;
    fs.rmSync(P.inbox, { recursive: true, force: true });
    fs.rmSync(P.inboxMeta, { force: true });
  }

  // Vergleich mit der installierten Version für die Vorschau.
  function describe(meta) {
    const installed = readVersion(codeDir);
    const newer = meta.version?.datum && installed?.datum ? Date.parse(meta.version.datum) - Date.parse(installed.datum) : null;
    return {
      ...meta,
      gleich: !!(meta.version?.commit && installed?.commit && meta.version.commit === installed.commit),
      aelter: newer != null && newer < 0,
      neuePakete: !sameFile(path.join(P.inbox, 'package-lock.json'), path.join(codeDir, 'package-lock.json')),
      dienstGeaendert: !sameFile(path.join(P.inbox, 'server', 'supervisor.js'), path.join(imageDir, 'server', 'supervisor.js')),
    };
  }

  function stage(files, version, quelle) {
    const why = unavailable();
    if (why) throw new UpdateError(why);
    if (working || readRunning(updatesDir)) throw new UpdateError('Es läuft bereits ein Update.');
    discardInbox();
    fs.mkdirSync(P.inbox, { recursive: true });
    for (const [name, data] of files) {
      const target = path.join(P.inbox, name);
      if (!target.startsWith(P.inbox + path.sep)) throw new UpdateError(`Unzulässiger Dateiname: ${name}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    const meta = { quelle, version, geladen: Date.now() };
    writeJson(P.inboxMeta, meta);
    return describe(meta);
  }

  function stageZip(buf) {
    let entries;
    try {
      entries = readZip(buf);
    } catch (e) {
      throw e instanceof ZipError ? new UpdateError(e.message) : e;
    }
    const { files, version } = checkPackage(entries, { requireManifest: true });
    return stage(files, version, 'zip');
  }

  async function githubLatest() {
    let res;
    try {
      res = await fetchImpl(`https://api.github.com/repos/${GITHUB_REPO}/commits/${GITHUB_BRANCH}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'qwertz-ninja-update' },
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new UpdateError('GitHub ist nicht erreichbar. Hat der Server Internetzugang?');
    }
    if (!res.ok) throw new UpdateError(`GitHub antwortet mit Fehler ${res.status}. Bitte später noch einmal versuchen.`);
    const c = await res.json();
    return { commit: c.sha, datum: c.commit?.committer?.date || null, betreff: String(c.commit?.message || '').split('\n')[0].slice(0, 200) };
  }

  async function checkGithub() {
    const latest = await githubLatest();
    const installed = readVersion(codeDir);
    if (P && !unavailable()) writeJson(path.join(updatesDir, 'hinweis.json'), { geprueft: Date.now(), version: latest });
    return { version: latest, aktuell: !!installed?.commit && installed.commit === latest.commit };
  }

  // Hinweis „neue Version auf GitHub“: höchstens einmal am Tag nachsehen (Wunsch von Flux).
  const HINT_MS = 24 * 3600e3;
  let hintRunning = null;
  function hintFrom(cached) {
    const installed = readVersion(codeDir);
    const v = cached?.version;
    if (!v?.commit || v.commit === installed?.commit) return { neu: false, version: v || null };
    // Ist die installierte Version neuer (z. B. ein Testpaket), gibt es nichts zu melden.
    const newer = !installed?.datum || !v.datum || Date.parse(v.datum) > Date.parse(installed.datum);
    return { neu: newer, version: v };
  }
  async function hint() {
    if (unavailable()) return { neu: false, version: null };
    const file = path.join(updatesDir, 'hinweis.json');
    const cached = readJson(file);
    if (cached && Date.now() - cached.geprueft < HINT_MS) return hintFrom(cached);
    hintRunning ??= githubLatest()
      .then((version) => writeJson(file, { geprueft: Date.now(), version }))
      .catch(() => writeJson(file, { ...(cached || {}), geprueft: Date.now() }))
      .finally(() => {
        hintRunning = null;
      });
    await hintRunning;
    return hintFrom(readJson(file));
  }

  async function stageGithub() {
    const why = unavailable();
    if (why) throw new UpdateError(why);
    const version = await githubLatest();
    let res;
    try {
      res = await fetchImpl(`https://codeload.github.com/${GITHUB_REPO}/zip/${version.commit}`, { headers: { 'User-Agent': 'qwertz-ninja-update' }, signal: AbortSignal.timeout(120000) });
    } catch {
      throw new UpdateError('Das Paket von GitHub ließ sich nicht herunterladen.');
    }
    if (!res.ok) throw new UpdateError(`GitHub antwortet beim Herunterladen mit Fehler ${res.status}.`);
    let entries;
    try {
      entries = readZip(Buffer.from(await res.arrayBuffer()));
    } catch (e) {
      throw e instanceof ZipError ? new UpdateError(e.message) : e;
    }
    const { files } = checkPackage(entries, { requireManifest: false });
    files.set('server/VERSION.json', Buffer.from(JSON.stringify({ ...version, quelle: 'github' }, null, 2)));
    return stage(files, version, 'github');
  }

  // Neue Version vorbereiten und an den Update-Dienst übergeben. Läuft im Hintergrund weiter.
  function start() {
    const why = unavailable();
    if (why) throw new UpdateError(why);
    if (working || readRunning(updatesDir)) throw new UpdateError('Es läuft bereits ein Update.');
    const meta = inbox();
    if (!meta) throw new UpdateError('Es liegt kein Update-Paket bereit. Bitte zuerst hochladen oder von GitHub holen.');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const name = `${stamp}-${(meta.version?.commit || 'ohne-version').slice(0, 7)}`;
    const target = path.join(P.versions, name);
    const info = { art: 'update', quelle: meta.quelle, von: readVersion(codeDir), version: meta.version };
    const progress = (schritt) => writeJson(P.running, { ...info, nach: name, schritt, seit: Date.now() });
    working = true;
    progress('vorbereiten');
    fs.mkdirSync(P.versions, { recursive: true });
    fs.renameSync(P.inbox, target);
    fs.rmSync(P.inboxMeta, { force: true });

    (async () => {
      const modules = path.join(target, 'node_modules');
      const installPackages = async () => {
        progress('pakete');
        fs.rmSync(modules, { recursive: true, force: true });
        const r = await run(npm, ['ci', '--omit=dev', '--no-audit', '--no-fund'], { cwd: target, timeout: 10 * 60e3 });
        if (!r.ok) throw Object.assign(new UpdateError('Die benötigten Programmpakete ließen sich nicht installieren (npm ci). Hat der Server Internetzugang?'), { log: r.out });
      };
      // Probestart ohne Server: Lassen sich alle Programmteile laden?
      const probe = () => run(process.execPath, ['--no-warnings', '--input-type=module', '-e', "await import('./server/app.js'); await import('./server/db.js'); process.exit(0);"], { cwd: target, timeout: 60e3 });

      // Gleiche Pakete wie bisher: vorhandene übernehmen (geht ohne Internet) und die Kopie prüfen.
      let copied = false;
      const own = path.join(codeDir, 'node_modules');
      if (sameFile(path.join(target, 'package-lock.json'), path.join(codeDir, 'package-lock.json')) && fs.existsSync(own)) {
        progress('kopieren');
        try {
          copyModules(own, modules);
          copied = !compareTree(own, modules);
        } catch {
          copied = false;
        }
      }
      if (!copied) await installPackages();
      progress('probe');
      let r = await probe();
      // Lädt die Version mit den übernommenen Paketen nicht, einmal mit frisch installierten versuchen.
      if (!r.ok && copied) {
        await installPackages();
        progress('probe');
        r = await probe();
      }
      if (!r.ok) throw Object.assign(new UpdateError('Die neue Version lässt sich nicht laden. Es wurde nichts verändert.'), { log: r.out });
      progress('neustart');
      if (!send({ typ: 'update', name, quelle: meta.quelle })) throw new UpdateError('Der Update-Dienst ist nicht erreichbar.');
    })()
      .catch((e) => {
        fs.rmSync(target, { recursive: true, force: true });
        clearRunning(updatesDir);
        addHistory(updatesDir, { ...info, ergebnis: 'fehler', meldung: e instanceof UpdateError ? e.message : `Unerwarteter Fehler: ${e.message}`, log: e.log ? e.log.split('\n').slice(-40) : undefined });
      })
      .finally(() => {
        working = false;
      });
    return { name };
  }

  function rollback() {
    const why = unavailable();
    if (why) throw new UpdateError(why);
    if (working || readRunning(updatesDir)) throw new UpdateError('Es läuft bereits ein Update.');
    const state = readState(updatesDir);
    if (!state.vorher) throw new UpdateError('Es gibt keine vorherige Version.');
    writeJson(P.running, { art: 'zurueck', von: readVersion(codeDir), nach: state.vorher, schritt: 'neustart', seit: Date.now() });
    if (!send({ typ: 'zurueck' })) {
      clearRunning(updatesDir);
      throw new UpdateError('Der Update-Dienst ist nicht erreichbar.');
    }
  }

  function status() {
    const why = unavailable();
    const state = P && !why ? readState(updatesDir) : null;
    const prevDir = state?.vorher ? (state.vorher === IMAGE ? imageDir : path.join(P.versions, state.vorher)) : null;
    return {
      verfuegbar: !why,
      grund: why || null,
      installiert: readVersion(codeDir),
      ausAbbild: (process.env.QN_CODE_NAME || IMAGE) === IMAGE,
      vorher: prevDir && fs.existsSync(prevDir) ? readVersion(prevDir) || {} : null,
      laufend: P && !why ? readRunning(updatesDir) : null,
      eingang: P && !why && inbox() ? describe(inbox()) : null,
      verlauf: P && !why ? readHistory(updatesDir) : [],
      hinweis: P && !why ? hintFrom(readJson(path.join(updatesDir, 'hinweis.json'))) : null,
      repo: GITHUB_REPO,
    };
  }

  return { status, stageZip, stageGithub, checkGithub, hint, start, rollback, discard: discardInbox, unavailable };
}

export function updateRoutes(app, db, { auth, bad, forbidden, updater = createUpdater(), backupDir = path.join(path.dirname(path.resolve(process.env.DB_FILE || './data/qwertz-ninja.sqlite')), 'sicherung') }) {
  // Im Einzelschulbetrieb der Admin, im Mehrschulbetrieb nur der Betreiber (nicht die Schul-Admins).
  const may = [
    auth('admin', 'operator'),
    (req, res, next) => (req.user.role === 'admin' && isMulti(db) ? next(forbidden()) : next()),
  ];
  const wrap = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (e) {
      next(e instanceof UpdateError ? bad(e.message) : e);
    }
  };

  app.get('/api/admin/update', may, (req, res) => {
    res.json({ ...updater.status(), laufendeTests: runningTests(db) });
  });
  app.get('/api/admin/update/hinweis', may, wrap(async (req, res) => res.json(await updater.hint())));
  app.post('/api/admin/update/github/pruefen', may, wrap(async (req, res) => res.json(await updater.checkGithub())));
  app.post('/api/admin/update/github', may, wrap(async (req, res) => res.json({ eingang: await updater.stageGithub(), laufendeTests: runningTests(db) })));
  app.post(
    '/api/admin/update/zip',
    may,
    express.raw({ type: 'application/zip', limit: MAX_UPLOAD }),
    wrap(async (req, res) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new UpdateError('Keine ZIP-Datei empfangen.');
      res.json({ eingang: updater.stageZip(req.body), laufendeTests: runningTests(db) });
    })
  );
  app.delete('/api/admin/update/eingang', may, (req, res) => {
    updater.discard();
    res.json({ ok: true });
  });
  // Ein Update führt neuen Code aus: Vor dem Installieren noch einmal das eigene Passwort (Wunsch von Flux).
  // Nach 5 falschen Versuchen ist die Bestätigung 15 Minuten gesperrt.
  const failed = new Map();
  const confirmPassword = async (req) => {
    const now = Date.now();
    const f = failed.get(req.user.id);
    if (f && f.until > now) throw new UpdateError('Zu viele falsche Passwörter. Bitte in 15 Minuten noch einmal versuchen.');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (typeof req.body?.passwort !== 'string' || !req.body.passwort) throw new UpdateError('Bitte zur Bestätigung das Passwort eingeben.');
    if (!row || !(await verifyPasswordAsync(req.body.passwort, row.password_hash))) {
      const count = (f && f.until <= now && f.count >= 5 ? 0 : f?.count || 0) + 1;
      failed.set(req.user.id, { count, until: count >= 5 ? now + 15 * 60e3 : 0 });
      throw new UpdateError('Das Passwort ist falsch.');
    }
    failed.delete(req.user.id);
  };
  const confirmTests = (req) => {
    const n = runningTests(db);
    if (n > 0 && req.body?.bestaetigt !== true) throw new UpdateError(`Gerade laufen ${n} Tests oder PLN. Bitte bestätigen, dass die App trotzdem neu starten darf.`);
  };
  // ---------- Sicherungen der Datenbank (Wunsch von Flux: ohne Terminal erreichbar) ----------
  // Enthalten alle personenbezogenen Daten: Download nur nach erneuter Passworteingabe.
  const BACKUP_NAME = /^qwertz-ninja-[\w-]+\.sqlite$/;
  const listBackups = () =>
    (fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [])
      .filter((f) => BACKUP_NAME.test(f))
      .map((f) => {
        const st = fs.statSync(path.join(backupDir, f));
        return { datei: f, groesse: st.size, zeit: st.mtimeMs, vorUpdate: f.includes('-vor-update-') };
      })
      .sort((a, b) => b.zeit - a.zeit);

  app.get('/api/admin/sicherungen', may, (req, res) => res.json({ sicherungen: listBackups(), ordner: 'data/sicherung' }));

  app.post('/api/admin/sicherungen', may, (req, res) => {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const target = path.join(backupDir, `qwertz-ninja-${stamp}.sqlite`);
    fs.rmSync(target, { force: true });
    db.prepare('VACUUM INTO ?').run(target);
    res.json({ datei: path.basename(target), sicherungen: listBackups() });
  });

  app.post('/api/admin/sicherungen/download', may, wrap(async (req, res) => {
    const name = String(req.body?.datei || '');
    if (!BACKUP_NAME.test(name) || !fs.existsSync(path.join(backupDir, name))) throw new UpdateError('Diese Sicherung gibt es nicht.');
    await confirmPassword(req);
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
    res.sendFile(path.join(backupDir, name));
  }));

  app.post('/api/admin/update/start', may, wrap(async (req, res) => {
    confirmTests(req);
    await confirmPassword(req);
    res.status(202).json(updater.start());
  }));
  app.post('/api/admin/update/zurueck', may, wrap(async (req, res) => {
    confirmTests(req);
    await confirmPassword(req);
    updater.rollback();
    res.status(202).json({ ok: true });
  }));
}
