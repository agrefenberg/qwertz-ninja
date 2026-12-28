import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { createApp } from '../server/app.js';
import { parseTextFile, readFileText, stripMarkdown } from '../public/js/textimport.js';

let server;
let base;
let db;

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
    const type = res.headers.get('content-type') || '';
    return { status: res.status, data: type.includes('json') ? await res.json() : await res.text() };
  };
  return { get: (u) => call('GET', u), post: (u, b = {}) => call('POST', u, b), put: (u, b = {}) => call('PUT', u, b), del: (u) => call('DELETE', u) };
}

async function login(username, password) {
  const c = client();
  assert.equal((await c.post('/api/login', { username, password })).status, 200);
  return c;
}

before(async () => {
  db = openDb(':memory:');
  server = createApp(db).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const satz = 'Am Morgen fährt der Bus pünktlich zur Schule, und alle steigen ruhig ein. ';
const lang = (n) => satz.repeat(Math.ceil(n / satz.length)).slice(0, n);

test('Dateien lesen: Titel aus Markdown-Überschrift oder Dateiname, Markdown wird entfernt', async () => {
  const md = parseTextFile('ausflug.md', '---\nautor: x\n---\n# Unser **Ausflug**\n\nWir gehen *heute* in den [Wald](https://example.de).\n\n- Brotzeit\n- Wasser\r\n');
  assert.equal(md.title, 'Unser Ausflug');
  assert.equal(md.content, 'Wir gehen heute in den Wald. Brotzeit Wasser');
  assert.equal(md.hint, 'short');
  const txt = parseTextFile('Der_Igel.txt', '\uFEFF# keine Überschrift in txt\nZeile zwei „mit“ Anführungszeichen');
  assert.equal(txt.title, 'Der Igel');
  assert.ok(txt.content.startsWith('# keine'));
  assert.ok(txt.content.includes('"mit"'));
  assert.equal(parseTextFile('a.txt', lang(800)).hint, null);
  assert.equal(parseTextFile('a.txt', lang(1600)).hint, 'long');
  assert.equal(parseTextFile('a.txt', 'kurz').hint, 'empty');
  assert.equal(stripMarkdown('snake_case bleibt'), 'snake_case bleibt');

  // ANSI-Datei aus dem Windows-Editor: Umlaute bleiben erhalten.
  const ansi = new Blob([Uint8Array.from([0x47, 0x72, 0xfc, 0xdf, 0x65])]);
  assert.equal(await readFileText(ansi), 'Grüße');
  assert.equal(await readFileText(new Blob(['Grüße'])), 'Grüße');
});

test('Import mehrerer Texte, Längenhinweis, Schulpool und Schutz fremder Aufgaben', async () => {
  const admin = client();
  assert.equal((await admin.post('/api/setup', { username: 'admin', password: 'sehrgeheim123', schoolName: 'Testschule' })).status, 200);
  assert.equal((await admin.post('/api/login', { username: 'admin', password: 'sehrgeheim123' })).status, 200);
  const pw = {};
  for (const u of ['huber', 'maier', 'berg']) pw[u] = (await admin.post('/api/admin/teachers', { username: u, displayName: `Frau ${u}` })).data.password;
  const huber = await login('huber', pw.huber);
  const maier = await login('maier', pw.maier);

  // Leere Liste und ungültiger Text: nichts wird gespeichert.
  assert.equal((await huber.post('/api/texts/import', { texts: [] })).status, 400);
  const before = db.prepare('SELECT COUNT(*) AS n FROM texts').get().n;
  const broken = await huber.post('/api/texts/import', { texts: [{ title: 'Gut', content: lang(500) }, { title: 'Leer', content: 'zu kurz' }] });
  assert.equal(broken.status, 400);
  assert.match(broken.data.error, /Text 2/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM texts').get().n, before);

  // Drei Texte auf einmal (zusammen über 200 KB nicht nötig, aber mehr als ein Text).
  const imp = await huber.post('/api/texts/import', {
    texts: [
      { title: 'Passt', content: lang(900) },
      { title: 'Kurz', content: lang(100) },
      { title: 'Lang', content: lang(3000) },
    ],
  });
  assert.equal(imp.status, 200);
  assert.deepEqual(imp.data.imported.map((t) => t.lengthHint), [null, 'short', 'long']);
  const [passt, kurz, langT] = imp.data.imported;

  // Große Importe gehen durch, obwohl sonst nur 200 KB erlaubt sind.
  const big = await huber.post('/api/texts/import', { texts: Array.from({ length: 15 }, (_, i) => ({ title: `Groß ${i}`, content: lang(19000) })), shared: false });
  assert.equal(big.status, 200);
  assert.equal(big.data.imported.length, 15);

  // Importierte Texte sind standardmäßig im Schulpool, andere Lehrkräfte sehen sie, ändern aber nicht.
  const seen = (await maier.get('/api/texts')).data;
  const p = seen.find((t) => t.id === passt.id);
  assert.ok(p && p.shared && p.own && !p.mine);
  assert.equal(p.ownerName, 'Frau huber');
  assert.ok(!seen.some((t) => t.title.startsWith('Groß')));
  assert.equal(seen.find((t) => t.id === kurz.id).lengthHint, 'short');
  assert.equal((await maier.put(`/api/texts/${passt.id}`, { title: 'X', content: lang(500) })).status, 404);
  assert.equal((await maier.del(`/api/texts/${passt.id}`)).status, 404);
  const mine = (await huber.get('/api/texts')).data.find((t) => t.id === passt.id);
  assert.ok(mine.mine && mine.ownerName === null);

  // Von Hand angelegte Texte bleiben privat, außer man gibt sie frei.
  const privat = await huber.post('/api/texts', { title: 'Privat', content: lang(500) });
  assert.ok(!(await maier.get('/api/texts')).data.some((t) => t.id === privat.data.id));
  assert.equal((await huber.put(`/api/texts/${privat.data.id}`, { title: 'Privat', content: lang(500), shared: true })).status, 200);
  assert.ok((await maier.get('/api/texts')).data.some((t) => t.id === privat.data.id));

  // Frau Maier nutzt den Pooltext in einer Aufgabe; ihre Klasse sieht ihn.
  const cls = (await maier.post('/api/classes', { name: '7a' })).data.id;
  const aufgabe = await maier.post(`/api/classes/${cls}/assignments`, { type: 'exercise', title: 'Üben', textId: passt.id });
  assert.equal(aufgabe.status, 200);
  const [cred] = (await maier.post(`/api/classes/${cls}/students`, { count: 1 })).data.credentials;
  const student = await login(cred.username, cred.password);
  const st = (await student.get('/api/texts')).data.find((t) => t.id === passt.id);
  assert.ok(st && !st.mine && !('ownerName' in st));
  assert.equal((await student.get(`/api/texts/${passt.id}`)).status, 200);

  // Jetzt darf Frau Huber den Text weder löschen noch inhaltlich ändern noch aus dem Pool nehmen.
  assert.equal((await huber.del(`/api/texts/${passt.id}`)).status, 400);
  assert.equal((await huber.put(`/api/texts/${passt.id}`, { title: 'Passt', content: lang(700) })).status, 400);
  assert.equal((await huber.put(`/api/texts/${passt.id}`, { title: 'Passt', content: lang(900), shared: false })).status, 400);
  assert.equal((await huber.put(`/api/texts/${passt.id}`, { title: 'Neuer Titel', content: lang(900) })).status, 200);
  // Unbenutzte eigene Texte darf sie löschen.
  assert.equal((await huber.del(`/api/texts/${langT.id}`)).status, 200);

  // PLN mit einem Pooltext als Starttext funktioniert.
  const scheme = await maier.post('/api/grading-schemes', { name: 'Standard', thresholds: [240, 200, 160, 120, 80] });
  const pln = await maier.post(`/api/classes/${cls}/plns`, { title: 'PLN', gradingSchemeId: scheme.data.id, textId: passt.id });
  assert.equal(pln.status, 200, JSON.stringify(pln.data));

  // Wird Frau Huber gelöscht, geht der benutzte Pooltext an Frau Maier über, die Aufgabe bleibt.
  const huberId = db.prepare("SELECT id FROM users WHERE username = 'huber'").get().id;
  assert.equal((await admin.del(`/api/admin/teachers/${huberId}`)).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE id = ?').get(aufgabe.data.id).n, 1);
  assert.ok((await maier.get('/api/texts')).data.find((t) => t.id === passt.id).mine);
  assert.ok(!(await maier.get('/api/texts')).data.some((t) => t.id === kurz.id));
});

test('Mehrschulbetrieb: Der Schulpool endet an der Schulgrenze', async () => {
  const db2 = openDb(':memory:');
  const srv = createApp(db2).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const oldBase = base;
  base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const op = client();
    assert.equal((await op.post('/api/setup', { mode: 'multi', username: 'betreiber', password: 'sehrgeheim123', schoolName: 'Ninja' })).status, 200);
    assert.equal((await op.post('/api/login', { username: 'betreiber', password: 'sehrgeheim123' })).status, 200);
    const teachers = [];
    for (const [name, code] of [['A', 'DE-BY-1111'], ['B', 'DE-BY-2222']]) {
      const s = (await op.post('/api/operator/schools', { name: `Schule ${name}`, schoolCode: code, adminUsername: `admin-${name}` })).data;
      await op.post(`/api/operator/schools/${s.id}/avv`, { signedAt: '2026-10-01' });
      const adm = await login(`admin-${name}`, s.admin.password);
      for (const n of [1, 2]) {
        const t = (await adm.post('/api/admin/teachers', { username: `l${name}${n}`, displayName: `L ${name}${n}` })).data;
        teachers.push(await login(`l${name}${n}`, t.password));
      }
    }
    const [a1, a2, b1] = teachers;
    const id = (await a1.post('/api/texts/import', { texts: [{ title: 'Pool A', content: lang(600) }] })).data.imported[0].id;
    assert.ok((await a2.get('/api/texts')).data.some((t) => t.id === id));
    assert.ok(!(await b1.get('/api/texts')).data.some((t) => t.id === id));
    assert.equal((await b1.get(`/api/texts/${id}`)).status, 404);
  } finally {
    base = oldBase;
    srv.close();
  }
});
