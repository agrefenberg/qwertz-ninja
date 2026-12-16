// Update-Dienst: startet QWERTZ Ninja als Kindprozess und tauscht bei einem Update aus der Oberfläche
// die Programmversion aus. Läuft im Docker-Container als Hauptprozess.
//
// Ablauf eines Updates (angestoßen von der App über den IPC-Kanal):
//   1. App anhalten, Datenbank sichern (data/sicherung/qwertz-ninja-vor-update-….sqlite)
//   2. neue Version starten und prüfen, ob sie antwortet (Gesundheitsprüfung)
//   3. klappt das nicht: neue Version beenden, Datenbank zurückspielen, vorherige Version starten
// Ergebnis und Fehlermeldung landen in /updates/verlauf.json und erscheinen im Admin-Bereich.
//
// Programmversionen liegen in /updates/versionen. Wird das Docker-Abbild per Terminal neu gebaut
// (start.sh, installieren.sh, docker compose up --build), läuft wieder das Programm aus dem Abbild.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { IMAGE, addHistory, clearRunning, paths, readRunning, readState, readVersion, writeJson } from './update-state.js';

const IMAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPDATES = path.resolve(process.env.QN_UPDATES_DIR || '/updates');
const PORT = Number(process.env.PORT || 3000);
const DB_FILE = path.resolve(process.env.DB_FILE || './data/qwertz-ninja.sqlite');
const HEALTH_MS = Number(process.env.QN_HEALTH_TIMEOUT_MS || 90000);
const KEEP_BACKUPS = 5;
// Läuft der Dienst als root (Docker), läuft die App selbst als Benutzer node (1000).
const OWNER = process.getuid?.() === 0 && process.env.QN_CHILD_UID ? { uid: Number(process.env.QN_CHILD_UID), gid: Number(process.env.QN_CHILD_GID || process.env.QN_CHILD_UID) } : null;
const P = paths(UPDATES);

let current = null; // { child, name, log }
let busy = false;
let stopping = false;
let problem = ''; // Grund, warum Updates aus der Oberfläche nicht gehen

const say = (msg) => console.log(`[Update-Dienst] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const codeDir = (name) => (name === IMAGE ? IMAGE_DIR : path.join(P.versions, name));
const label = (name) => {
  const v = readVersion(codeDir(name));
  return v?.commit ? `${v.commit.slice(0, 7)}${v.datum ? ` vom ${v.datum.slice(0, 10)}` : ''}` : name === IMAGE ? 'per Terminal installierte Version' : name;
};

function chown(file) {
  if (OWNER) fs.chownSync(file, OWNER.uid, OWNER.gid);
}

// Prüfsumme über den Programmcode im Docker-Abbild: ändert sich nur, wenn per Terminal neu gebaut wurde.
function imageHash() {
  const hash = crypto.createHash('sha256');
  const walk = (rel) => {
    const abs = path.join(IMAGE_DIR, rel);
    if (!fs.existsSync(abs)) return;
    if (fs.statSync(abs).isDirectory()) for (const f of fs.readdirSync(abs).sort()) walk(path.join(rel, f));
    else hash.update(`${rel}\0`).update(fs.readFileSync(abs));
  };
  for (const rel of ['package.json', 'package-lock.json', 'server', 'public']) walk(rel);
  return hash.digest('hex');
}

// Ist /updates eingebunden und beschreibbar? Sonst laufen Updates nur per Terminal.
function prepareUpdatesDir() {
  try {
    fs.mkdirSync(P.versions, { recursive: true });
    if (OWNER) {
      fs.chownSync(UPDATES, OWNER.uid, OWNER.gid);
      fs.chownSync(P.versions, OWNER.uid, OWNER.gid);
    }
    const probe = path.join(UPDATES, '.probe');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    return '';
  } catch (e) {
    return `Der Ordner für Updates (${UPDATES}) ist nicht beschreibbar: ${e.message}`;
  }
}

function startChild(name) {
  const log = [];
  const env = { ...process.env, QN_SUPERVISED: '1', QN_CODE_NAME: name, QN_UPDATES_DIR: UPDATES, QN_IMAGE_DIR: IMAGE_DIR, QN_UPDATES_PROBLEM: problem };
  if (OWNER) env.HOME = '/home/node';
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server/index.js'], {
    cwd: codeDir(name),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    ...(OWNER || {}),
  });
  const keep = (out) => (chunk) => {
    out.write(chunk);
    for (const line of chunk.toString().split('\n')) if (line.trim()) log.push(line);
    if (log.length > 200) log.splice(0, log.length - 200);
  };
  child.stdout.on('data', keep(process.stdout));
  child.stderr.on('data', keep(process.stderr));
  const entry = { child, name, log };
  child.on('message', (msg) => {
    if (current === entry) onMessage(msg).catch((e) => say(`Fehler: ${e.stack || e}`));
  });
  child.on('exit', (code, signal) => {
    entry.exited = true;
    if (current === entry && !busy && !stopping && entry.watched) {
      // Unerwartet beendet: Docker startet den Container neu (restart: unless-stopped).
      say(`App beendet (Code ${code ?? signal}). Neustart über Docker.`);
      process.exit(1);
    }
  });
  say(`Starte ${label(name)}`);
  return entry;
}

function probe() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/setup', timeout: 3000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitHealthy(entry) {
  const result = await checkHealth(entry);
  entry.watched = true;
  return result;
}

async function checkHealth(entry) {
  const deadline = Date.now() + HEALTH_MS;
  while (Date.now() < deadline) {
    if (entry.exited || entry.child.exitCode !== null) {
      return { ok: false, grund: `Das Programm hat sich beim Start beendet (Code ${entry.child.exitCode ?? entry.child.signalCode}).` };
    }
    if (await probe()) return { ok: true };
    await sleep(1000);
  }
  return { ok: false, grund: `Das Programm hat nach ${Math.round(HEALTH_MS / 1000)} Sekunden nicht geantwortet.` };
}

async function stopChild(entry) {
  if (!entry || entry.exited || entry.child.exitCode !== null) return;
  const done = new Promise((r) => entry.child.once('exit', r));
  entry.child.kill('SIGTERM');
  if (await Promise.race([done.then(() => true), sleep(10000).then(() => false)])) return;
  entry.child.kill('SIGKILL');
  await done;
}

function backupDb() {
  if (!fs.existsSync(DB_FILE)) return null;
  const dir = path.join(path.dirname(DB_FILE), 'sicherung');
  fs.mkdirSync(dir, { recursive: true });
  chown(dir);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const target = path.join(dir, `qwertz-ninja-vor-update-${stamp}.sqlite`);
  fs.rmSync(target, { force: true });
  const db = new DatabaseSync(DB_FILE, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
  chown(target);
  const old = fs.readdirSync(dir).filter((f) => /^qwertz-ninja-vor-update-[\d-]+\.sqlite$/.test(f)).sort().slice(0, -KEEP_BACKUPS);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return target;
}

function restoreDb(file) {
  if (!file || !fs.existsSync(file)) return false;
  for (const ext of ['', '-wal', '-shm']) fs.rmSync(DB_FILE + ext, { force: true });
  fs.copyFileSync(file, DB_FILE);
  chown(DB_FILE);
  return true;
}

function saveState(state) {
  writeJson(P.state, state, OWNER);
}

// Nur die aktive und die vorherige Version behalten.
function cleanupVersions(state) {
  const keep = new Set([state.aktiv, state.vorher]);
  for (const name of fs.existsSync(P.versions) ? fs.readdirSync(P.versions) : []) {
    if (!keep.has(name)) fs.rmSync(path.join(P.versions, name), { recursive: true, force: true });
  }
}

// Wechsel auf eine andere Programmversion mit Rückfall, falls sie nicht startet.
async function switchTo(target, info) {
  const state = readState(UPDATES);
  const before = state.aktiv;
  const running = { ...info, nach: target, schritt: 'neustart', seit: Date.now() };
  writeJson(P.running, running, OWNER);
  say(`Wechsel von ${label(before)} auf ${label(target)}`);
  await stopChild(current);

  let backup = null;
  try {
    backup = backupDb();
    writeJson(P.running, { ...running, sicherung: backup }, OWNER);
  } catch (e) {
    current = startChild(before);
    await waitHealthy(current);
    clearRunning(UPDATES);
    addHistory(UPDATES, { ...info, ergebnis: 'fehler', meldung: `Die Datenbank ließ sich vor dem Update nicht sichern: ${e.message}. Es wurde nichts verändert.` }, OWNER);
    return false;
  }

  current = startChild(target);
  const health = await waitHealthy(current);
  if (health.ok) {
    if (target !== before) Object.assign(state, { aktiv: target, vorher: before });
    saveState(state);
    cleanupVersions(state);
    clearRunning(UPDATES);
    addHistory(UPDATES, { ...info, ergebnis: 'ok', sicherung: backup ? path.basename(backup) : null }, OWNER);
    say(`${label(target)} läuft.`);
    return true;
  }

  const log = current.log.slice(-40);
  say(`${label(target)} startet nicht: ${health.grund} Zurück auf ${label(before)}.`);
  await stopChild(current);
  const restored = restoreDb(backup);
  current = startChild(before);
  const back = await waitHealthy(current);
  if (info.art === 'update') fs.rmSync(codeDir(target), { recursive: true, force: true });
  clearRunning(UPDATES);
  addHistory(
    UPDATES,
    {
      ...info,
      ergebnis: 'fehler',
      meldung: `${health.grund} ${back.ok ? 'Die vorherige Version läuft wieder' : 'Auch die vorherige Version startet nicht'}${restored ? ', die Datenbank wurde auf den Stand vor dem Update zurückgesetzt' : ''}.`,
      log,
      sicherung: backup ? path.basename(backup) : null,
    },
    OWNER
  );
  return false;
}

async function onMessage(msg) {
  if (problem || !msg || typeof msg !== 'object') return;
  // Kommt der Auftrag, während der Dienst noch startet, wartet er kurz.
  for (let i = 0; busy && i < 600; i++) await sleep(500);
  if (busy) return;
  const state = readState(UPDATES);
  let target;
  if (msg.typ === 'update') {
    if (typeof msg.name !== 'string' || !/^[\w.-]+$/.test(msg.name) || !fs.existsSync(codeDir(msg.name))) return;
    target = msg.name;
  } else if (msg.typ === 'zurueck') {
    if (!state.vorher || (state.vorher !== IMAGE && !fs.existsSync(codeDir(state.vorher)))) return;
    target = state.vorher;
  } else return;
  busy = true;
  try {
    const info = { art: msg.typ, quelle: msg.quelle || null, von: readVersion(codeDir(state.aktiv)), version: readVersion(codeDir(target)) };
    await switchTo(target, info);
  } finally {
    busy = false;
  }
}

async function boot() {
  busy = true;
  problem = prepareUpdatesDir();
  if (problem) say(problem);
  let state = problem ? { aktiv: IMAGE, vorher: null } : readState(UPDATES);

  if (!problem) {
    // Update wurde unterbrochen (z. B. Stromausfall): Datenbank zurück, vorherige Version weiter.
    const running = readRunning(UPDATES);
    if (running) {
      if (running.schritt === 'neustart' && running.sicherung) restoreDb(running.sicherung);
      if (running.art === 'update' && running.nach && running.nach !== state.aktiv && running.nach !== state.vorher) {
        fs.rmSync(codeDir(running.nach), { recursive: true, force: true });
      }
      clearRunning(UPDATES);
      addHistory(UPDATES, { art: running.art, quelle: running.quelle, ergebnis: 'fehler', meldung: 'Das Update wurde unterbrochen (z. B. durch einen Neustart des Geräts). Die vorherige Version läuft weiter.' }, OWNER);
    }
    const hash = imageHash();
    if (state.basis !== hash) {
      if (state.basis && state.aktiv !== IMAGE) {
        addHistory(UPDATES, { art: 'terminal', ergebnis: 'ok', meldung: 'Das Programm wurde per Terminal neu installiert und ersetzt die Version aus der Oberfläche.', version: readVersion(IMAGE_DIR) }, OWNER);
      }
      state = { aktiv: IMAGE, vorher: null, basis: hash };
      saveState(state);
      cleanupVersions(state);
    }
    if (state.aktiv !== IMAGE && !fs.existsSync(codeDir(state.aktiv))) state.aktiv = IMAGE;
  }

  current = startChild(state.aktiv);
  const health = await waitHealthy(current);
  if (!health.ok && state.aktiv !== IMAGE) {
    const failed = state.aktiv;
    const fallback = state.vorher && (state.vorher === IMAGE || fs.existsSync(codeDir(state.vorher))) ? state.vorher : IMAGE;
    const log = current.log.slice(-40);
    await stopChild(current);
    addHistory(UPDATES, { art: 'start', ergebnis: 'fehler', meldung: `${label(failed)} startete nicht (${health.grund}). Zurück auf ${label(fallback)}.`, log }, OWNER);
    Object.assign(state, { aktiv: fallback, vorher: null });
    saveState(state);
    current = startChild(fallback);
    await waitHealthy(current);
  } else if (!health.ok) {
    say(health.grund);
  }
  busy = false;
  if (current.exited) process.exit(1);
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  await stopChild(current);
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

boot().catch((e) => {
  console.error(e);
  process.exit(1);
});
