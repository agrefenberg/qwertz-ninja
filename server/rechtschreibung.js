// Rechtschreibprüfung für das PLN-Schreibfeld. Läuft ganz auf dem eigenen Server, ohne fremde Dienste:
// Hunspell (als WebAssembly, Paket hunspell-asm) mit dem deutschen Wörterbuch igerman98 von Björn Jacke
// (Paket dictionary-de, GPL 2 oder 3), das auch LibreOffice und Firefox verwenden. Hunspell kennt die
// Regeln für zusammengesetzte Wörter (Fahrradschloss) und Beugungen.
// Das Wörterbuch wird erst bei der ersten Anfrage geladen (etwa 20 MB Arbeitsspeicher) und bleibt dann im Speicher.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { MAX_WORD } from '../public/js/spelling.js';

let loading = null;
const cache = new Map();
const CACHE_MAX = 50000;

async function load() {
  const mod = await import('hunspell-asm');
  const loadModule = mod.loadModule ?? mod.default?.loadModule;
  const factory = await loadModule();
  const dir = fileURLToPath(new URL('.', import.meta.resolve('dictionary-de')));
  const [aff, dic] = await Promise.all([readFile(`${dir}index.aff`), readFile(`${dir}index.dic`)]);
  return factory.create(factory.mountBuffer(aff, 'de_DE.aff'), factory.mountBuffer(dic, 'de_DE.dic'));
}

// Liefert die Prüffunktion oder null, wenn das Wörterbuch nicht geladen werden kann.
export function checker() {
  loading ??= load().catch((err) => {
    console.error('Rechtschreibprüfung nicht verfügbar:', err.message);
    return null;
  });
  return loading;
}

function correct(hs, word) {
  let ok = cache.get(word);
  if (ok !== undefined) return ok;
  ok = hs.spell(word) || (word.endsWith('.') && hs.spell(word.slice(0, -1)));
  // Ausgelassenes „es“ (geht's, gibt’s, wie's): richtig, wenn das Wort davor richtig ist.
  const m = !ok && /^(.+)['’]s$/u.exec(word);
  if (m) ok = hs.spell(m[1]);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(word, ok);
  return ok;
}

// Falsch geschriebene Wörter aus `list`. Wörter aus `allowed` (die Vorlage) gelten immer als richtig.
// Gibt null zurück, wenn die Prüfung nicht verfügbar ist.
export async function misspelled(list, allowed = new Set()) {
  const hs = await checker();
  if (!hs) return null;
  const wrong = [];
  for (const word of new Set(list)) {
    if (typeof word !== 'string' || !word || word.length > MAX_WORD) continue;
    if (allowed.has(word) || allowed.has(word.replace(/\.$/u, ''))) continue;
    if (!correct(hs, word)) wrong.push(word);
  }
  return wrong;
}
