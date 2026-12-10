// Wörter für die Rechtschreibprüfung im PLN, gemeinsam für Browser und Server.
// Ein Wort beginnt mit einem Buchstaben und darf Bindestriche, Apostrophe und Punkte enthalten
// (E-Mail, geht’s, z.B.). Bindestriche und Apostrophe am Ende gehören nicht dazu, ein Punkt am Ende
// bleibt am Wort, damit Abkürzungen wie „usw.“ erkannt werden.
const WORD = /\p{L}[\p{L}\p{M}'’.\-]*/gu;
const TRAIL = /['’\-]+$/u;
const DIGIT = /\d/u;
export const MAX_WORD = 60;

// Alle Wörter eines Textes mit Position: { word, start, end, rawEnd }.
// rawEnd ist das Ende des Treffers vor dem Abschneiden von Bindestrichen und Apostrophen.
export function words(text) {
  const out = [];
  for (const m of text.matchAll(WORD)) {
    const start = m.index;
    const rawEnd = start + m[0].length;
    let word = m[0].replace(TRAIL, '');
    // Mehrere Punkte am Ende („Ende..“): nur einen behalten.
    word = word.replace(/\.{2,}$/u, '.');
    if (word.replace(/\.$/u, '').length < 2 || word.length > MAX_WORD) continue;
    // Wörter, die an Ziffern hängen (3D, 10er), werden nicht geprüft.
    if (DIGIT.test(text[start - 1] || '') || DIGIT.test(text[rawEnd] || '')) continue;
    out.push({ word, start, end: start + word.length, rawEnd });
  }
  return out;
}

// Fertig getippte Wörter: Danach folgt schon ein Leer- oder Satzzeichen, und die Schreibmarke
// steht nicht im Wort. Das Wort, das gerade entsteht oder geändert wird, wird nicht angestrichen.
// Ein Punkt direkt am Wortende beendet ein einfaches Wort („Haus.“), Abkürzungen mit Punkt im
// Wort („z.B.“) gelten erst nach dem nächsten Zeichen als fertig.
export function finishedWords(text, caret = text.length) {
  return words(text).filter((w) => {
    const atCaret = caret >= w.start && caret <= w.rawEnd;
    if (w.rawEnd < text.length && !atCaret) return true;
    return w.rawEnd === w.end && w.word.endsWith('.') && !w.word.slice(0, -1).includes('.') && caret === w.rawEnd;
  });
}

// Wörter der Vorlage: Sie gelten immer als richtig geschrieben, mit und ohne Punkt am Ende.
export function templateWords(text) {
  const set = new Set();
  for (const { word } of words(text || '')) {
    set.add(word);
    set.add(word.replace(/\.$/u, ''));
    // Bindestrichwörter: auch die Teile, falls am Zeilenende getrennt wird.
    for (const part of word.replace(/\.$/u, '').split('-')) if (part) set.add(part);
  }
  return set;
}
