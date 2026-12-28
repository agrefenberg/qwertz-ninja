import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_TEXTS, MAX_TEXT_CHARS, MIN_TEXT_CHARS } from '../server/content.js';

test('mitgelieferte Texte sind zwischen 400 und 1500 Zeichen lang', () => {
  for (const t of BUILTIN_TEXTS) {
    const n = t.content.length;
    assert.ok(n >= MIN_TEXT_CHARS && n <= MAX_TEXT_CHARS, `${t.key}: ${n} Zeichen`);
  }
});

test('Schlüssel der mitgelieferten Texte sind eindeutig und vollständig', () => {
  const keys = BUILTIN_TEXTS.map((t) => t.key);
  assert.equal(new Set(keys).size, keys.length);
  // Aufgaben verweisen auf diese Texte, daher darf keiner wegfallen.
  for (const k of ['grundstellung-ruhe', 'bahnhof', 'fahrradtour', 'bewerbung', 'wetter', 'kochen', 'computer', 'bienen', 'email', 'fussball', 'mond', 'umzug', 'pln-schreibmaschine', 'pln-wald', 'pln-brot']) {
    assert.ok(keys.includes(k), k);
  }
});

test('Kennzeichnung wird aus dem Inhalt berechnet', async () => {
  const { textKinds } = await import('../public/js/text-level.js');
  assert.deepEqual(textKinds('Äpfel, Birnen und Öl. Straße'), ['letters']);
  assert.deepEqual(textKinds('Wir treffen uns um 8 Uhr.'), ['digits']);
  assert.deepEqual(textKinds('Ein Bindestrich-Wort.'), ['special']);
  assert.deepEqual(textKinds('Was kostet das? 5 €'), ['digits', 'special']);
  // Jede Art hat mitgelieferte Texte, reine Buchstabentexte mindestens zehn.
  const kinds = BUILTIN_TEXTS.map((t) => textKinds(t.content));
  assert.ok(kinds.filter((k) => k.includes('letters')).length >= 10);
  assert.ok(kinds.some((k) => k.includes('digits')) && kinds.some((k) => k.includes('special')));
});
