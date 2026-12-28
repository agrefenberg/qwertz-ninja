// Kennzeichnung eines Übungstextes nach seinem Inhalt, gemeinsam für Server und Oberfläche.
// Sie steuert die Pills, den Filter und die Sortierung (leicht nach schwer); gesperrt wird nichts.
//   Nur Buchstaben:  Buchstaben, Umlaute, ß, Punkt und Komma
//   Zahlen:          enthält Ziffern aus der Zahlenreihe
//   Sonderzeichen:   enthält jedes andere Zeichen (auch - : " ? !)
// Ein Text kann Zahlen und Sonderzeichen zugleich haben und trägt dann beide Pills.

const SIMPLE = /[A-Za-zÄÖÜäöüß\s.,]/;
const DIGIT = /[0-9]/;

export const TEXT_KINDS = [
  { kind: 'letters', name: 'Nur Buchstaben', hint: 'Buchstaben, Umlaute, ß, Punkt und Komma' },
  { kind: 'digits', name: 'Zahlen', hint: 'Mit Ziffern aus der Zahlenreihe' },
  { kind: 'special', name: 'Sonderzeichen', hint: 'Mit Zeichen wie - : " ? ! @ € % & ( )' },
];

export function textKinds(content) {
  let digits = false;
  let special = false;
  for (const ch of String(content ?? '')) {
    if (DIGIT.test(ch)) digits = true;
    else if (!SIMPLE.test(ch)) special = true;
  }
  return digits || special ? [...(digits ? ['digits'] : []), ...(special ? ['special'] : [])] : ['letters'];
}

// Rang für die Sortierung: 1 nur Buchstaben, 2 mit Zahlen, 3 mit Sonderzeichen
export function textRank(kinds) {
  return kinds.includes('special') ? 3 : kinds.includes('digits') ? 2 : 1;
}
