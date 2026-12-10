import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { misspelled } from '../server/rechtschreibung.js';
import { finishedWords, templateWords, words } from '../public/js/spelling.js';
import { normalizeSettings, presetSettings } from '../public/js/pln-rules.js';

let server;
let base;

function client() {
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  return { get: (u) => call('GET', u), post: (u, b = {}) => call('POST', u, b), patch: (u, b = {}) => call('PATCH', u, b), put: (u, b = {}) => call('PUT', u, b) };
}

before(async () => {
  server = createApp(openDb(':memory:')).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('Rechtschreibung: Wörter zerlegen, nur fertig getippte Wörter prüfen', () => {
  assert.deepEqual(words('Die E-Mail, z.B. heute; geht’s 3D a 10er-Pack.').map((w) => w.word), ['Die', 'E-Mail', 'z.B.', 'heute', 'geht’s']);
  // Bindestrich am Wortende (Haus- und Gartenarbeit) gehört nicht zum Wort.
  assert.deepEqual(words('Haus- und').map((w) => w.word), ['Haus', 'und']);
  const fin = (text, caret) => finishedWords(text, caret).map((w) => w.word);
  // Das letzte Wort entsteht gerade: noch nicht prüfen.
  assert.deepEqual(fin('Der Hnud bel'), ['Der', 'Hnud']);
  // Nach Leer- oder Satzzeichen ist es fertig.
  assert.deepEqual(fin('Der Hnud bel '), ['Der', 'Hnud', 'bel']);
  assert.deepEqual(fin('Der Hnud bel,'), ['Der', 'Hnud', 'bel']);
  assert.deepEqual(fin('Der Hnud bellt.'), ['Der', 'Hnud', 'bellt.']);
  // Abkürzung mit Punkt im Wort: erst nach dem nächsten Zeichen.
  assert.deepEqual(fin('Das ist z.B.'), ['Das', 'ist']);
  // Wird ein Wort in der Mitte geändert (Schreibmarke im Wort), bleibt es ohne Anstrich.
  assert.deepEqual(fin('Der Hnud bellt ', 6), ['Der', 'bellt']);
  assert.ok(templateWords('Familie Huber-Kulmbach.').has('Kulmbach'));
});

test('Rechtschreibung: deutsches Wörterbuch mit Zusammensetzungen, Vorlage gilt als richtig', async () => {
  const wrong = await misspelled(['Fahrradschloss', 'Hausaufgabe', 'Hausafgabe', 'warscheinlich', 'Straße', 'Strasse', 'daß', 'dass', 'E-Mail', 'geht’s', "gibt's", 'usw.', 'Lehrkräfte', 'Zehn-Finger-System', 'Kulmbach']);
  assert.deepEqual(wrong, ['Hausafgabe', 'warscheinlich', 'Strasse', 'daß', 'Kulmbach']);
  assert.deepEqual(await misspelled(['Kulmbach', 'Kulmbach.', 'Kulmbac'], templateWords('Wir fahren nach Kulmbach.')), ['Kulmbac']);
  // Groß- und Kleinschreibung zählt.
  assert.deepEqual(await misspelled(['Mittwoch', 'mittwoch']), ['mittwoch']);
});

test('Rechtschreibung im PLN: Schalter in den Einstellungen, Standard aus, jederzeit änderbar', async () => {
  assert.equal(normalizeSettings({}).spellcheck, false);
  assert.equal(normalizeSettings({ spellcheck: 'on' }).spellcheck, true);

  const admin = client();
  await admin.post('/api/setup', { username: 'admin', password: 'sehrgeheim123', schoolName: 'Testschule' });
  await admin.post('/api/login', { username: 'admin', password: 'sehrgeheim123' });
  const t = await admin.post('/api/admin/teachers', { username: 'huber', displayName: 'Frau Huber' });
  const teacher = client();
  await teacher.post('/api/login', { username: 'huber', password: t.data.password });
  const classId = (await teacher.post('/api/classes', { name: '8a' })).data.id;
  const [c1] = (await teacher.post(`/api/classes/${classId}/students`, { count: 1 })).data.credentials;
  const textId = (await teacher.get('/api/texts')).data.find((x) => x.title === 'Von der Schreibmaschine zum Computer').id;
  const plnId = (await teacher.post(`/api/classes/${classId}/plns`, { title: 'PLN', settings: { ...presetSettings('8-1'), textId } })).data.id;
  const detail = (await teacher.get(`/api/plns/${plnId}`)).data;
  assert.equal(detail.pln.settings.spellcheck, false, 'Standard: aus');
  await teacher.patch(`/api/plns/${plnId}`, { status: 'open' });

  const s1 = client();
  await s1.post('/api/login', { username: c1.username, password: c1.password });
  assert.equal((await s1.post(`/api/me/plns/${plnId}/spell`, { words: ['Hnud'] })).status, 400, 'erst nach dem Start');
  const started = (await s1.post(`/api/me/plns/${plnId}/start`)).data;
  assert.equal(started.spellcheck, false);
  assert.deepEqual((await s1.post(`/api/me/plns/${plnId}/spell`, { words: ['Hnud'] })).data, { enabled: false, wrong: [] });

  // Die Lehrkraft schaltet die Prüfung während des PLN ein. Die Wertung bleibt gleich.
  const put = await teacher.put(`/api/plns/${plnId}/settings`, { ...detail.pln.settings, spellcheck: true });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  assert.equal(put.data.textChanged, false);
  assert.equal((await s1.post(`/api/me/plns/${plnId}/save`, { typed: 'Der Hnud' })).data.spellcheck, true);
  // Ein Wort aus der Vorlage, das nicht im Wörterbuch steht, gilt als richtig.
  const unknownInText = (await misspelled(words(detail.pln.text).map((w) => w.word))) || [];
  const r = await s1.post(`/api/me/plns/${plnId}/spell`, { words: ['Hnud', 'Hund', ...unknownInText] });
  assert.deepEqual(r.data, { enabled: true, wrong: ['Hnud'] });
  // Die Lehrkraft sieht, dass die Prüfung bei dieser Person lief.
  const row = (await teacher.get(`/api/plns/${plnId}`)).data.rows.find((x) => x.username === c1.username);
  assert.ok(row.spell_at, 'Rechtschreibprüfung für die Lehrkraft vermerkt');

  // Ausschalten wirkt sofort.
  await teacher.put(`/api/plns/${plnId}/settings`, { ...detail.pln.settings, spellcheck: false });
  assert.equal((await s1.post(`/api/me/plns/${plnId}/spell`, { words: ['Hnud'] })).data.enabled, false);

  // Nach der Abgabe wird nicht mehr geprüft.
  await teacher.put(`/api/plns/${plnId}/settings`, { ...detail.pln.settings, spellcheck: true });
  await s1.post(`/api/me/plns/${plnId}/save`, { typed: 'Der Hnud', final: true });
  assert.equal((await s1.post(`/api/me/plns/${plnId}/spell`, { words: ['Hnud'] })).data.enabled, false);
});
