// Rote Unterschlängelung falsch geschriebener Wörter in einem Textfeld, wie in einer Textverarbeitung.
// Ein Textfeld kann einzelne Wörter nicht einfärben. Deshalb liegt über dem Feld eine durchsichtige
// Ebene mit demselben Text in derselben Schrift, Größe, Zeilenhöhe und Breite. Ihre Buchstaben sind
// unsichtbar, nur die Wellenlinien unter falschen Wörtern sind zu sehen. Die Ebene nimmt keine Klicks
// an und ändert am Feld nichts, Umbruch und Darstellung des Feldes bleiben also genau gleich.
// Die Rechtschreibung des Browsers bleibt aus (spellcheck=false am Feld): Geprüft wird auf dem eigenen
// Server mit dem eigenen Wörterbuch, damit es auf iPad und PC gleich aussieht.
import { finishedWords } from './spelling.js';

const COPY = [
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'wordSpacing', 'lineHeight', 'textIndent', 'tabSize',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'whiteSpace', 'overflowWrap', 'wordBreak', 'textTransform', 'direction',
];

// check(words) → Promise<{ enabled, wrong }>
export function spellOverlay(area, check, { enabled = false } = {}) {
  const layer = document.createElement('div');
  layer.className = 'spell-layer';
  layer.setAttribute('aria-hidden', 'true');
  area.after(layer);

  const known = new Map(); // Wort → richtig?
  const pending = new Set();
  let on = enabled;
  let busy = false;
  let renderSoon = null;
  let checkSoon = null;
  let lastHtmlKey = '';

  const sync = () => {
    const cs = getComputedStyle(area);
    for (const k of COPY) layer.style[k] = cs[k];
    layer.style.left = `${area.offsetLeft + area.clientLeft}px`;
    layer.style.top = `${area.offsetTop + area.clientTop}px`;
    layer.style.width = `${area.clientWidth}px`;
    layer.style.height = `${area.clientHeight}px`;
    layer.scrollTop = area.scrollTop;
    layer.scrollLeft = area.scrollLeft;
  };

  const render = () => {
    renderSoon = null;
    if (!on) {
      layer.replaceChildren();
      lastHtmlKey = '';
      return;
    }
    const text = area.value;
    const caret = document.activeElement === area ? area.selectionEnd : text.length;
    const done = finishedWords(text, caret);
    for (const w of done) if (!known.has(w.word)) pending.add(w.word);
    if (pending.size) scheduleCheck();
    const bad = done.filter((w) => known.get(w.word) === false);
    const key = `${text}\u0000${bad.map((w) => w.start).join(',')}`;
    sync();
    if (key === lastHtmlKey) return;
    lastHtmlKey = key;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const w of bad) {
      if (w.start > pos) frag.append(text.slice(pos, w.start));
      const span = document.createElement('span');
      span.className = 'spell-bad';
      // Den Satzpunkt nicht mit unterstreichen, nur bei Abkürzungen (z.B.) gehört er zum Wort.
      const end = w.word.endsWith('.') && !w.word.slice(0, -1).includes('.') ? w.end - 1 : w.end;
      span.textContent = text.slice(w.start, end);
      frag.append(span);
      pos = end;
    }
    // Ein unsichtbares Zeichen am Ende, damit eine leere letzte Zeile genauso hoch ist wie im Feld.
    frag.append(text.slice(pos), '​');
    layer.replaceChildren(frag);
    layer.scrollTop = area.scrollTop;
  };
  const scheduleRender = (ms = 0) => {
    clearTimeout(renderSoon);
    renderSoon = setTimeout(render, ms);
  };

  const runCheck = async () => {
    checkSoon = null;
    if (busy || !pending.size || !on) return;
    busy = true;
    const batch = [...pending].slice(0, 200);
    try {
      const r = await check(batch);
      if (r && r.enabled === false) setEnabled(false);
      else if (r) {
        const wrong = new Set(r.wrong || []);
        for (const w of batch) known.set(w, !wrong.has(w));
      }
      for (const w of batch) pending.delete(w);
    } catch {
      // Keine Verbindung: später erneut versuchen, die Unterschlängelung ist nur ein Hinweis.
      busy = false;
      checkSoon = setTimeout(runCheck, 5000);
      return;
    }
    busy = false;
    if (pending.size) scheduleCheck();
    scheduleRender();
  };
  function scheduleCheck() {
    if (!checkSoon && !busy) checkSoon = setTimeout(runCheck, 400);
  }

  function setEnabled(value) {
    if (on === !!value) return;
    on = !!value;
    if (!on) pending.clear();
    scheduleRender();
  }

  const onInput = () => scheduleRender(120);
  const onCaret = () => scheduleRender(120);
  const onScroll = () => {
    layer.scrollTop = area.scrollTop;
    layer.scrollLeft = area.scrollLeft;
  };
  area.addEventListener('input', onInput);
  area.addEventListener('keyup', onCaret);
  area.addEventListener('click', onCaret);
  area.addEventListener('blur', onCaret);
  area.addEventListener('scroll', onScroll);
  // Ändert sich die Größe (Drehen des iPads, Schriftgröße per fitColumns), neu ausrichten.
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => requestAnimationFrame(() => on && sync())) : null;
  ro?.observe(area);
  scheduleRender();

  return {
    setEnabled,
    refresh: () => scheduleRender(),
    destroy() {
      clearTimeout(renderSoon);
      clearTimeout(checkSoon);
      ro?.disconnect();
      area.removeEventListener('input', onInput);
      area.removeEventListener('keyup', onCaret);
      area.removeEventListener('click', onCaret);
      area.removeEventListener('blur', onCaret);
      area.removeEventListener('scroll', onScroll);
      layer.remove();
    },
  };
}
