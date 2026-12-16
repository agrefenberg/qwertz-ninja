// Gemeinsame Zustandsdateien von Update-Dienst (server/supervisor.js) und App im Ordner /updates:
//   zustand.json  welche Programmversion aktiv ist und welche davor lief
//   laufend.json  ein Update, das gerade läuft
//   verlauf.json  die letzten Updates mit Ergebnis und Fehlermeldung
//   versionen/    entpackte Programmversionen
//   eingang/      hochgeladenes oder von GitHub geholtes Paket, das noch nicht installiert ist
import fs from 'node:fs';
import path from 'node:path';

// Name für das Programm, das im Docker-Abbild steckt (per Terminal installiert).
export const IMAGE = '@abbild';
const KEEP_HISTORY = 30;

export const paths = (dir) => ({
  state: path.join(dir, 'zustand.json'),
  running: path.join(dir, 'laufend.json'),
  history: path.join(dir, 'verlauf.json'),
  versions: path.join(dir, 'versionen'),
  inbox: path.join(dir, 'eingang'),
  inboxMeta: path.join(dir, 'eingang.json'),
});

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Atomar schreiben, damit ein Stromausfall keine halbe Datei hinterlässt.
export function writeJson(file, data, owner = null) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  if (owner) fs.chownSync(tmp, owner.uid, owner.gid);
  fs.renameSync(tmp, file);
}

export function readState(dir) {
  return { aktiv: IMAGE, vorher: null, basis: null, ...readJson(paths(dir).state, {}) };
}

export const readRunning = (dir) => readJson(paths(dir).running);
export const readHistory = (dir) => readJson(paths(dir).history, []);

export function clearRunning(dir) {
  fs.rmSync(paths(dir).running, { force: true });
}

export function addHistory(dir, entry, owner = null) {
  const list = readHistory(dir);
  list.unshift({ zeit: Date.now(), ...entry });
  writeJson(paths(dir).history, list.slice(0, KEEP_HISTORY), owner);
}

// Versionsangabe einer Programmversion (server/VERSION.json), falls vorhanden.
export function readVersion(codeDir) {
  const v = readJson(path.join(codeDir, 'server', 'VERSION.json'));
  if (!v || typeof v !== 'object') return null;
  return { commit: v.commit || null, datum: v.datum || null, betreff: v.betreff || null };
}
