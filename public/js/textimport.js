// Texte aus .txt- und .md-Dateien übernehmen. Läuft im Browser (Datei-Upload) und in den Tests.
import { normalizeText } from './scoring.js';

export const TEXT_MIN = 400;
export const TEXT_MAX = 1500;
export const MAX_FILES = 30;
export const ACCEPT = '.txt,.md,.markdown,text/plain,text/markdown';

// Markdown-Zeichen entfernen, damit nur der lesbare Text übrig bleibt.
export function stripMarkdown(md) {
  return md
    .replace(/^---\n[\s\S]*?\n---\n/, '') // Front Matter
    .replace(/```[\s\S]*?```/g, ' ') // Codeblöcke
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // Bilder
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // Links: nur der Linktext
    .replace(/<[^>]+>/g, ' ') // HTML-Tags
    .replace(/^\s{0,3}#{1,6}\s+/gm, '') // Überschriften
    .replace(/^\s{0,3}>\s?/gm, '') // Zitate
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '') // Aufzählungen
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ') // Trennlinien
    .replace(/(\*\*|__)(.+?)\1/g, '$2') // fett
    .replace(/(^|[^\w*])[*_](\S(?:.*?\S)?)[*_](?=[^\w*]|$)/g, '$1$2') // kursiv
    .replace(/`([^`]*)`/g, '$1');
}

const baseName = (name) => name.replace(/\.(txt|md|markdown)$/i, '').replace(/[_]+/g, ' ').trim();

// Aus Dateiname und Inhalt einen Text machen: Titel, bereinigter Inhalt, Länge, Hinweis.
// Bei Markdown wird die erste Überschrift zum Titel, sonst der Dateiname.
export function parseTextFile(name, raw) {
  let text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const isMd = /\.(md|markdown)$/i.test(name);
  let title = baseName(name);
  if (isMd) {
    const m = text.replace(/^---\n[\s\S]*?\n---\n/, '').match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m);
    if (m) {
      title = stripMarkdown(m[1]).trim() || title;
      text = text.replace(m[0], '');
    }
    text = stripMarkdown(text);
  }
  const content = normalizeText(text);
  return { title: title.slice(0, 120) || 'Ohne Titel', content, length: content.length, hint: lengthHint(content.length) };
}

export function lengthHint(length) {
  if (length < 20) return 'empty';
  if (length < TEXT_MIN) return 'short';
  if (length > 20000) return 'toolong';
  if (length > TEXT_MAX) return 'long';
  return null;
}

export const HINT_TEXT = {
  empty: 'zu kurz zum Speichern (mindestens 20 Zeichen)',
  toolong: 'zu lang zum Speichern (höchstens 20 000 Zeichen)',
  short: `kürzer als ${TEXT_MIN} Zeichen`,
  long: `länger als ${TEXT_MAX} Zeichen`,
};

// Datei als Text lesen. Ohne gültiges UTF-8 (z. B. aus Windows-Editor als ANSI gespeichert)
// wird sie als Windows-1252 gelesen, damit Umlaute stimmen.
export async function readFileText(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}
