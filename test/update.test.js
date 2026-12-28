import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { readZip, writeZip, ZipError } from '../server/zip.js';
import { checkPackage, compareTree, copyTree, createUpdater, runningTests, UpdateError } from '../server/update.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Ein Update-Paket wie aus scripts/pakete.sh: alle Dateien aus git plus server/VERSION.json mit Prüfsummen.
function buildPackage({ commit = 'a'.repeat(40), datum = '2030-01-01T10:00:00+01:00', change = null, prefix = '' } = {}) {
  const names = execFileSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' }).split('\n').filter((n) => n && fs.existsSync(path.join(ROOT, n)));
  const files = new Map(names.map((n) => [n, fs.readFileSync(path.join(ROOT, n))]));
  // Neue Dateien, die noch nicht in git sind (dieser Zweig), ebenfalls mitnehmen.
  for (const n of ['server/supervisor.js', 'server/update.js', 'server/update-state.js', 'server/zip.js', 'public/js/views/update.js']) files.set(n, fs.readFileSync(path.join(ROOT, n)));
  if (change) change(files);
  const dateien = Object.fromEntries([...files].map(([n, d]) => [n, sha(d)]));
  files.set('server/VERSION.json', Buffer.from(JSON.stringify({ commit, datum, betreff: 'Testversion', dateien })));
  return writeZip([...files].map(([name, data]) => ({ name: prefix + name, data })));
}

test('ZIP: lesen, schreiben und gefährliche Namen ablehnen', () => {
  const zip = writeZip([
    { name: 'a.txt', data: 'Hallo' },
    { name: 'ordner/b.txt', data: 'Ä'.repeat(1000) },
  ]);
  const out = readZip(zip);
  assert.deepEqual(out.map((e) => e.name), ['a.txt', 'ordner/b.txt']);
  assert.equal(out[1].data.toString(), 'Ä'.repeat(1000));
  assert.throws(() => readZip(writeZip([{ name: '../boese.js', data: 'x' }])), ZipError);
  assert.throws(() => readZip(writeZip([{ name: '/etc/passwd', data: 'x' }])), ZipError);
  assert.throws(() => readZip(Buffer.from('kein zip')), ZipError);
  // Beschädigte Daten fallen über die Prüfsumme auf.
  const broken = Buffer.from(zip);
  broken[40] ^= 0xff;
  assert.throws(() => readZip(broken), ZipError);
});

test('Paketprüfung: Prüfsummen, Pflichtdateien, keine Daten', () => {
  const ok = checkPackage(readZip(buildPackage()), { requireManifest: true });
  assert.equal(ok.version.commit, 'a'.repeat(40));
  assert.ok(ok.files.has('server/index.js'));
  // Gemeinsamer oberster Ordner wird entfernt.
  assert.ok(checkPackage(readZip(buildPackage({ prefix: 'qwertz-ninja-main/' })), { requireManifest: true }).files.has('package.json'));

  // Nachträglich veränderte Datei
  const entries = readZip(buildPackage()).map((e) => (e.name === 'server/app.js' ? { ...e, data: Buffer.concat([e.data, Buffer.from('\n// x')]) } : e));
  assert.throws(() => checkPackage(entries, { requireManifest: true }), /Prüfsumme stimmt nicht: server\/app.js/);
  // Ohne Prüfsummen (z. B. selbst gepackt)
  const plain = readZip(buildPackage()).filter((e) => e.name !== 'server/VERSION.json');
  assert.throws(() => checkPackage(plain, { requireManifest: true }), /Prüfsummen/);
  // Daten oder .env im Paket
  assert.throws(() => checkPackage([...plain, { name: 'data/qwertz-ninja.sqlite', data: Buffer.from('x') }], { requireManifest: false }), /keine Daten/);
  assert.throws(() => checkPackage([...plain, { name: '.env', data: Buffer.from('x') }], { requireManifest: false }), /keine Daten/);
  // Fremdes Paket
  assert.throws(() => checkPackage([{ name: 'package.json', data: Buffer.from('{}') }], { requireManifest: false }), UpdateError);
});

test('Laufende Tests und PLN werden erkannt', () => {
  const db = openDb(':memory:');
  // Nur die für die Zählung nötigen Zeilen, ohne Fremdschlüssel-Kette.
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("INSERT INTO assignments (id, class_id, type, title, text_id, duration_sec, created_at) VALUES (1, 1, 'test', 'T', 1, 300, 0)").run();
  const now = Date.now();
  assert.equal(runningTests(db, now), 0);
  db.prepare('INSERT INTO test_attempts (user_id, assignment_id, started_at) VALUES (2, 1, ?)').run(now - 60e3);
  assert.equal(runningTests(db, now), 1);
  // Zeit abgelaufen: zählt nicht mehr
  assert.equal(runningTests(db, now + 10 * 60e3), 0);
  db.prepare('UPDATE test_attempts SET submitted_at = ?').run(now);
  assert.equal(runningTests(db, now), 0);
});

test('Update von GitHub: neueste Version holen, prüfen und an den Update-Dienst übergeben', { timeout: 120e3 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-github-'));
  const commit = 'e'.repeat(40);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/commits/main')) {
      return new Response(JSON.stringify({ sha: commit, commit: { message: 'Neue Funktion\n\nDetails', committer: { date: '2031-02-03T04:05:06Z' } } }), { status: 200 });
    }
    if (url.includes('codeload.github.com')) {
      // GitHub legt alles in einen Ordner „repo-sha/“ und liefert keine Prüfsummen.
      const entries = readZip(buildPackage()).filter((e) => e.name !== 'server/VERSION.json');
      return new Response(writeZip(entries.map((e) => ({ ...e, name: `qwertz-ninja-${commit}/${e.name}` }))), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  const sent = [];
  const u = createUpdater({ updatesDir: tmp, supervised: true, codeDir: ROOT, imageDir: ROOT, fetchImpl, send: (m) => sent.push(m) });
  try {
    assert.deepEqual((await u.checkGithub()).version, { commit, datum: '2031-02-03T04:05:06Z', betreff: 'Neue Funktion' });
    // Hinweis auf neue Version: aus dem Zwischenspeicher, höchstens einmal am Tag bei GitHub nachsehen.
    const before = calls.length;
    assert.deepEqual(await u.hint(), { neu: true, version: { commit, datum: '2031-02-03T04:05:06Z', betreff: 'Neue Funktion' } });
    assert.equal(calls.length, before);
    fs.rmSync(path.join(tmp, 'hinweis.json'));
    assert.equal((await u.hint()).neu, true);
    assert.equal(calls.length, before + 1);
    await u.hint();
    assert.equal(calls.length, before + 1);
    const e = await u.stageGithub();
    assert.equal(e.quelle, 'github');
    assert.equal(e.version.commit, commit);
    assert.equal(e.gleich, false);
    assert.ok(calls.some((c) => c === `https://codeload.github.com/agrefenberg/qwertz-ninja/zip/${commit}`));
    assert.equal(u.status().eingang.version.commit, commit);
    const { name } = u.start();
    assert.throws(() => u.start(), /läuft bereits/);
    for (let i = 0; i < 200 && !sent.length; i++) await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(sent, [{ typ: 'update', name, quelle: 'github' }], JSON.stringify(u.status().verlauf));
    const version = JSON.parse(fs.readFileSync(path.join(tmp, 'versionen', name, 'server', 'VERSION.json'), 'utf8'));
    assert.equal(version.commit, commit);
    assert.ok(fs.existsSync(path.join(tmp, 'versionen', name, 'node_modules', 'express')));

    // GitHub nicht erreichbar: verständliche Meldung
    const offline = createUpdater({ updatesDir: tmp, supervised: true, codeDir: ROOT, fetchImpl: async () => { throw new Error('offline'); } });
    await assert.rejects(offline.checkGithub(), /nicht erreichbar/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------- Rechte über die API ----------

let server;
let base;
function client() {
  let cookie = '';
  const call = async (method, url, body, type = 'application/json') => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': type } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text();
    return { status: res.status, data };
  };
  return { get: (u) => call('GET', u), post: (u, b = {}, t) => call('POST', u, b, t), del: (u) => call('DELETE', u), cookie: () => cookie };
}

const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-sicherung-'));
before(async () => {
  server = createApp(openDb(':memory:'), { backupDir }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(backupDir, { recursive: true, force: true });
});

test('Programmpakete kopieren: vollständig prüfen, bei Lücken neu installieren', { timeout: 120e3 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-pakete-'));
  try {
    // copyTree übernimmt alles, compareTree findet fehlende oder veränderte Dateien.
    const src = path.join(tmp, 'quelle');
    fs.mkdirSync(path.join(src, 'paket', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(src, 'paket', 'package.json'), '{}');
    fs.writeFileSync(path.join(src, 'paket', 'index.js'), 'export default 1;');
    fs.writeFileSync(path.join(src, 'paket', 'lib', 'a.js'), 'a');
    fs.symlinkSync('../paket/index.js', path.join(src, 'link.js'));
    const copy = path.join(tmp, 'kopie');
    copyTree(src, copy);
    assert.equal(compareTree(src, copy), '');
    assert.equal(fs.readlinkSync(path.join(copy, 'link.js')), '../paket/index.js');
    fs.rmSync(path.join(copy, 'paket', 'index.js'));
    assert.match(compareTree(src, copy), /index\.js fehlt/);
    fs.writeFileSync(path.join(copy, 'paket', 'index.js'), 'anders, länger');
    assert.match(compareTree(src, copy), /weicht ab/);

    // Fehler aus dem Feld: Paketordner werden angelegt, ihre Dateien fehlen (express/ ohne index.js).
    // Dann installiert das Update die Pakete neu (hier ein Ersatz für npm ci) statt abzubrechen.
    const lossy = (from, to) => {
      for (const name of fs.readdirSync(from)) fs.mkdirSync(path.join(to, name), { recursive: true });
    };
    const fakeNpm = path.join(tmp, 'npm');
    fs.writeFileSync(fakeNpm, `#!/bin/sh\necho "$@" >> "${path.join(tmp, 'npm-aufrufe')}"\ncp -R "${path.join(ROOT, 'node_modules')}" node_modules\n`, { mode: 0o755 });
    const updatesDir = path.join(tmp, 'updates');
    const sent = [];
    const u = createUpdater({ updatesDir, supervised: true, codeDir: ROOT, imageDir: ROOT, send: (m) => sent.push(m), npm: fakeNpm, copyModules: lossy });
    u.stageZip(buildPackage());
    const { name } = u.start();
    for (let i = 0; i < 300 && !sent.length && !u.status().verlauf.length; i++) await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(sent, [{ typ: 'update', name, quelle: 'zip' }], JSON.stringify(u.status().verlauf));
    assert.match(fs.readFileSync(path.join(tmp, 'npm-aufrufe'), 'utf8'), /^ci --omit=dev/);
    assert.ok(fs.existsSync(path.join(updatesDir, 'versionen', name, 'node_modules', 'express', 'index.js')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Update-Seite: nur Admin, ohne Update-Dienst mit Hinweis', async () => {
  const anon = client();
  assert.equal((await anon.get('/api/admin/update')).status, 401);
  const admin = client();
  assert.equal((await admin.post('/api/setup', { username: 'admin', password: 'sehrgeheim123', schoolName: 'Testschule' })).status, 200);
  assert.equal((await admin.post('/api/login', { username: 'admin', password: 'sehrgeheim123' })).status, 200);
  const s = (await admin.get('/api/admin/update')).data;
  assert.equal(s.verfuegbar, false);
  assert.match(s.grund, /Update-Dienst/);
  assert.equal(s.laufendeTests, 0);
  // ZIP-Upload ist erlaubt (Typ application/zip), scheitert hier aber am fehlenden Update-Dienst.
  const up = await admin.post('/api/admin/update/zip', buildPackage(), 'application/zip');
  assert.equal(up.status, 400);
  assert.match(up.data.error, /Update-Dienst/);
  // Andere Typen bleiben gesperrt (Schutz vor fremden Formularen).
  assert.equal((await admin.post('/api/admin/update/zip', Buffer.from('x'), 'text/plain')).status, 415);
  assert.equal((await admin.post('/api/admin/teachers', Buffer.from('x'), 'application/zip')).status, 415);
  // Sicherungen: anlegen, auflisten, herunterladen nur mit Passwort
  const made = await admin.post('/api/admin/sicherungen', {});
  assert.equal(made.status, 200);
  assert.match(made.data.datei, /^qwertz-ninja-\d{8}-\d{4}\.sqlite$/);
  assert.equal((await admin.get('/api/admin/sicherungen')).data.sicherungen.length, 1);
  assert.match((await admin.post('/api/admin/sicherungen/download', { datei: made.data.datei, passwort: 'falsch' })).data.error, /Passwort ist falsch/);
  assert.match((await admin.post('/api/admin/sicherungen/download', { datei: '../qwertz-ninja.sqlite', passwort: 'sehrgeheim123' })).data.error, /gibt es nicht/);
  const file = await fetch(`${base}/api/admin/sicherungen/download`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: admin.cookie() }, body: JSON.stringify({ datei: made.data.datei, passwort: 'sehrgeheim123' }) });
  assert.equal(file.status, 200);
  assert.equal(Buffer.from(await file.arrayBuffer()).subarray(0, 15).toString(), 'SQLite format 3');
  // Lehrkräfte dürfen nicht.
  const t = (await admin.post('/api/admin/teachers', { displayName: 'L', username: 'lehrer' })).data;
  const teacher = client();
  await teacher.post('/api/login', { username: t.username, password: t.password });
  assert.equal((await teacher.get('/api/admin/update')).status, 403);
  assert.equal((await teacher.get('/api/admin/sicherungen')).status, 403);
});

// ---------- Update-Dienst mit echtem Neustart ----------

const PW = 'sehrgeheim123';
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

test('Update-Dienst: Update, Rückfall bei Fehler, zurück zur vorherigen Version', { timeout: 240e3 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qn-update-'));
  const port = await freePort();
  const sup = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server/supervisor.js')], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST'))), PORT: String(port), DB_FILE: path.join(tmp, 'data', 'qn.sqlite'), QN_UPDATES_DIR: path.join(tmp, 'updates'), QN_HEALTH_TIMEOUT_MS: '30000', QN_CHILD_UID: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  sup.stdout.on('data', (d) => (output += d));
  sup.stderr.on('data', (d) => (output += d));
  fs.mkdirSync(path.join(tmp, 'data'));
  const oldBase = base;
  base = `http://127.0.0.1:${port}`;
  try {
    const admin = client();
    const until = async (fn, ms = 60e3) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try {
          const v = await fn();
          if (v) return v;
        } catch {
          // Server startet gerade neu
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`Zeitüberschreitung. Ausgabe:\n${output}\n${['laufend.json', 'verlauf.json'].map((f) => { try { return fs.readFileSync(path.join(tmp, 'updates', f), 'utf8'); } catch { return `${f} fehlt`; } }).join('\n')}`);
    };
    await until(async () => (await fetch(`${base}/api/setup`)).ok);
    assert.equal((await admin.post('/api/setup', { username: 'admin', password: 'sehrgeheim123', schoolName: 'Testschule' })).status, 200);
  assert.equal((await admin.post('/api/login', { username: 'admin', password: 'sehrgeheim123' })).status, 200);
    let s = (await admin.get('/api/admin/update')).data;
    assert.equal(s.verfuegbar, true, s.grund);
    assert.equal(s.ausAbbild, true);
    const finished = async (n) => until(async () => {
      const r = await admin.get('/api/admin/update');
      return r.status === 200 && !r.data.laufend && r.data.verlauf.length >= n && r.data;
    }, 90e3);

    // 1. Gültiges Update
    const up = await admin.post('/api/admin/update/zip', buildPackage({ commit: 'b'.repeat(40) }), 'application/zip');
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.eingang.version.commit, 'b'.repeat(40));
    assert.equal(up.data.eingang.neuePakete, false);
    // Ohne oder mit falschem Passwort wird nicht installiert.
    assert.match((await admin.post('/api/admin/update/start', {})).data.error, /Passwort eingeben/);
    assert.match((await admin.post('/api/admin/update/start', { passwort: 'falsch' })).data.error, /Passwort ist falsch/);
    assert.equal((await admin.post('/api/admin/update/start', { passwort: PW })).status, 202);
    s = await finished(1);
    assert.equal(s.verlauf[0].ergebnis, 'ok', JSON.stringify(s.verlauf[0]));
    assert.equal(s.installiert.commit, 'b'.repeat(40));
    assert.equal(s.ausAbbild, false);
    assert.ok(s.vorher);
    assert.ok(fs.readdirSync(path.join(tmp, 'data', 'sicherung')).some((f) => f.startsWith('qwertz-ninja-vor-update-')));

    // 2. Version, die beim Start abstürzt: automatisch zurück, Fehler mit Details
    const broken = buildPackage({
      commit: 'c'.repeat(40),
      change: (files) => files.set('server/index.js', Buffer.from("console.error('Absichtlich kaputt für den Test'); process.exit(3);\n")),
    });
    assert.equal((await admin.post('/api/admin/update/zip', broken, 'application/zip')).status, 200);
    assert.equal((await admin.post('/api/admin/update/start', { passwort: PW })).status, 202);
    s = await finished(2);
    assert.equal(s.verlauf[0].ergebnis, 'fehler');
    assert.match(s.verlauf[0].meldung, /beendet.*vorherige Version läuft wieder/);
    assert.ok(s.verlauf[0].log.some((l) => l.includes('Absichtlich kaputt')));
    assert.equal(s.installiert.commit, 'b'.repeat(40));
    // Die Anmeldung gilt weiter (Datenbank zurückgespielt, gleiche Sitzung).
    assert.equal((await admin.get('/api/me')).status, 200);

    // 3. Paket, das sich nicht laden lässt: wird vor dem Neustart abgefangen
    const syntax = buildPackage({ commit: 'd'.repeat(40), change: (files) => files.set('server/app.js', Buffer.from('export const = ;')) });
    assert.equal((await admin.post('/api/admin/update/zip', syntax, 'application/zip')).status, 200);
    assert.equal((await admin.post('/api/admin/update/start', { passwort: PW })).status, 202);
    s = await finished(3);
    assert.match(s.verlauf[0].meldung, /lässt sich nicht laden/);
    assert.equal(s.installiert.commit, 'b'.repeat(40));

    // 4. Zurück zur vorherigen Version (hier: die per Terminal installierte)
    assert.equal((await admin.post('/api/admin/update/zurueck', { passwort: PW })).status, 202);
    s = await finished(4);
    assert.equal(s.verlauf[0].ergebnis, 'ok');
    assert.equal(s.ausAbbild, true);
    assert.equal(fs.readdirSync(path.join(tmp, 'updates', 'versionen')).length, 1);
  } finally {
    base = oldBase;
    sup.kill('SIGTERM');
    await new Promise((r) => sup.once('exit', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
