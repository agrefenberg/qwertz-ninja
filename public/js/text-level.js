// Schwierigkeitsstufe eines Übungstextes, gemeinsam für Server und Oberfläche.
// Die Stufe wird nur aus dem Inhalt berechnet und dient als Kennzeichnung; gesperrt wird nichts.
//   1 Buchstaben:     nur Buchstaben, Umlaute, ß und einfache Satzzeichen
//   2 Zahlen:         zusätzlich Ziffern aus der Zahlenreihe
//   3 Sonderzeichen:  zusätzlich Zeichen wie @ € § % & / ( ) = + *
// Einfache Satzzeichen kommen in fast jedem Text vor und zählen deshalb noch nicht als Sonderzeichen.

const SIMPLE = /[A-Za-zÄÖÜäöüß\s.,]/;
const DIGIT = /[0-9]/;

export const TEXT_LEVELS = [
  { level: 1, name: 'Buchstaben', hint: 'Nur Buchstaben, Umlaute, ß und einfache Satzzeichen (. , ; : ? ! - ")' },
  { level: 2, name: 'Zahlen', hint: 'Mit Ziffern aus der Zahlenreihe' },
  { level: 3, name: 'Sonderzeichen', hint: 'Mit Sonderzeichen wie @ € § % & / ( ) = + *' },
];

export function textLevel(content) {
  let level = 1;
  for (const ch of String(content ?? '')) {
    if (DIGIT.test(ch)) level = Math.max(level, 2);
    else if (!SIMPLE.test(ch)) return 3;
  }
  return level;
}

export function levelInfo(level) {
  return TEXT_LEVELS.find((l) => l.level === level) ?? TEXT_LEVELS[0];
}
