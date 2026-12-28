// Update aus dem Admin-Bereich (Einzelschule) bzw. für den Betreiber (Mehrschulbetrieb).
import { OFFLINE_MESSAGE, append, del, fmtDate, get, h, passwordInput, post, swapView, toast } from '../ui.js';

const STEPS = {
  vorbereiten: 'Paket wird vorbereitet',
  kopieren: 'Programmpakete werden übernommen',
  pakete: 'Programmpakete werden installiert (braucht Internet, kann einige Minuten dauern)',
  probe: 'Neue Version wird probeweise geladen',
  neustart: 'App startet neu, danach folgt die Gesundheitsprüfung (etwa eine Minute)',
};
const KINDS = { update: 'Update', zurueck: 'Zurück zur vorherigen Version', start: 'Start nach Neustart', terminal: 'Update per Terminal' };
const SOURCES = { zip: 'ZIP-Datei', github: 'GitHub' };

// Vor dem Installieren noch einmal das eigene Passwort, weil ein Update neuen Code auf dem Server ausführt.
function passwordField() {
  const input = passwordInput({ autocomplete: 'current-password', required: true });
  return { el: h('label', 'Passwort zur Bestätigung', input), value: () => input.querySelector?.('input')?.value ?? input.value };
}

const shortVersion = (v) => (v?.commit ? `${v.commit.slice(0, 7)}${v.datum ? ` vom ${fmtDate(Date.parse(v.datum))}` : ''}` : 'unbekannt');
const versionLine = (v) => [h('b.mono', shortVersion(v)), v?.betreff ? h('span.muted', ` · ${v.betreff}`) : null];

// Bei laufenden Tests: ausdrücklich bestätigen, dass die App trotzdem neu starten darf.
function testsCheckbox(n) {
  if (!n) return { el: null, ok: () => true };
  const box = h('input', { type: 'checkbox' });
  return {
    el: h(
      'div.notice',
      h('p', h('b', `Gerade ${n === 1 ? 'läuft ein Test' : `laufen ${n} Tests`} oder PLN.`), ' Beim Neustart ist die App etwa eine Minute nicht erreichbar. Der Zwischenstand bleibt gespeichert, die Zeit läuft aber weiter.'),
      h('label.inline', box, 'Trotzdem jetzt aktualisieren')
    ),
    ok: () => box.checked,
  };
}

function resultCard(entry) {
  if (!entry) return null;
  const when = fmtDate(entry.zeit);
  const what = KINDS[entry.art] || 'Update';
  if (entry.ergebnis === 'ok') {
    return h(
      'section.card',
      h('h2', 'Letztes Ergebnis'),
      h('p', h('span.tag.tag-ok', 'Erfolgreich'), ` ${what} am ${when}`, entry.version ? [' auf ', ...versionLine(entry.version)] : null, '.'),
      entry.meldung ? h('p.muted.small', entry.meldung) : null
    );
  }
  return h(
    'section.card.highlight-card',
    h('h2', 'Letztes Update fehlgeschlagen'),
    h('p', h('span.tag.tag-test', 'Fehler'), ` ${what} am ${when}`, entry.version ? [' auf ', ...versionLine(entry.version)] : null, '.'),
    h('p.form-error', entry.meldung || 'Unbekannter Fehler.'),
    entry.sicherung ? h('p.muted.small', `Sicherung der Datenbank vor dem Update: data/sicherung/${entry.sicherung}`) : null,
    entry.log?.length ? h('details', h('summary', 'Technische Details'), h('pre.update-log', entry.log.join('\n'))) : null
  );
}

export async function updateView(app) {
  const s = await get('/api/admin/update');
  const reload = () => swapView(app, (c) => updateView(c));

  // Während eines Updates alle 3 Sekunden nachsehen; dass der Server kurz weg ist, ist dabei normal.
  const waitForEnd = () => {
    const timer = setInterval(async () => {
      if (!document.body.contains(app)) return clearInterval(timer);
      try {
        const now = await get('/api/admin/update');
        if (!now.laufend) {
          clearInterval(timer);
          const last = now.verlauf[0];
          toast(last?.ergebnis === 'ok' ? 'Update abgeschlossen' : 'Update fehlgeschlagen, die vorherige Version läuft', last?.ergebnis === 'ok' ? 'info' : 'error');
          // Neue Version: Seite komplett neu laden, damit auch die Oberfläche aktuell ist.
          setTimeout(() => location.reload(), 800);
        } else if (stepText) stepText.textContent = STEPS[now.laufend.schritt] || now.laufend.schritt;
      } catch (e) {
        if (!e.offline && e.status !== 502 && e.status !== 503) {
          clearInterval(timer);
          toast(e.message, 'error');
        }
      }
    }, 3000);
  };

  let stepText = null;
  const parts = [h('h1', 'Update')];
  parts.push(
    h(
      'section.card',
      h('h2', 'Installierte Version'),
      h('p', ...versionLine(s.installiert)),
      s.ausAbbild ? h('p.muted.small', 'Diese Version wurde per Terminal installiert.') : h('p.muted.small', 'Diese Version wurde über den Admin-Bereich installiert.'),
      s.grund ? h('p.notice', s.grund) : null
    )
  );

  if (s.laufend) {
    stepText = h('span', STEPS[s.laufend.schritt] || s.laufend.schritt);
    parts.push(
      h(
        'section.card.highlight-card',
        h('h2', s.laufend.art === 'zurueck' ? 'Zurück zur vorherigen Version …' : 'Update läuft …'),
        h('p', h('b', stepText)),
        h('p.muted.small', 'Diese Seite aktualisiert sich von selbst. Klappt der Start der neuen Version nicht, springt QWERTZ Ninja automatisch auf die vorherige Version und die Datenbank auf den Stand vor dem Update zurück.')
      )
    );
    append(app, parts);
    waitForEnd();
    return;
  }

  parts.push(resultCard(s.verlauf[0]));
  if (s.verfuegbar && s.hinweis?.neu && !s.eingang) {
    parts.push(h('p.notice', 'Auf GitHub liegt eine neue Version bereit: ', ...versionLine(s.hinweis.version), '. Unten unter „Update von GitHub“ installieren.'));
  }

  if (s.verfuegbar && s.eingang) {
    const e = s.eingang;
    const tests = testsCheckbox(s.laufendeTests);
    const pw = passwordField();
    const install = async (ev) => {
      if (!tests.ok()) return toast('Bitte bestätigen, dass die App trotz laufender Tests neu starten darf.', 'error');
      if (!pw.value()) return toast('Bitte zur Bestätigung das Passwort eingeben.', 'error');
      ev.target.disabled = true;
      try {
        await post('/api/admin/update/start', { bestaetigt: s.laufendeTests > 0, passwort: pw.value() });
        reload();
      } catch (err) {
        toast(err.message, 'error');
        ev.target.disabled = false;
      }
    };
    parts.push(
      h(
        'section.card.highlight-card',
        h('h2', 'Bereit zur Installation'),
        h('p', 'Neue Version: ', ...versionLine(e.version), h('span.muted', ` (${SOURCES[e.quelle] || e.quelle})`)),
        e.quelle === 'zip' ? h('p.muted.small', 'Paket geprüft: alle Dateien vollständig, Prüfsummen stimmen.') : null,
        e.gleich ? h('p.notice', 'Diese Version ist bereits installiert.') : null,
        e.aelter ? h('p.notice', 'Achtung: Diese Version ist älter als die installierte.') : null,
        e.neuePakete ? h('p.muted.small', 'Die Version braucht neue Programmpakete. Der Server lädt sie aus dem Internet, das dauert einige Minuten länger.') : null,
        e.dienstGeaendert
          ? h('p.muted.small', 'Die Version ändert auch den Update-Dienst selbst. Diese Änderung wirkt erst nach dem nächsten Update per Terminal, die App selbst wird sofort aktualisiert.')
          : null,
        h('p.muted.small', 'Vor dem Neustart wird die Datenbank gesichert. Die App ist etwa eine Minute nicht erreichbar.'),
        tests.el,
        pw.el,
        h(
          'div.toolbar',
          h('button.primary', { onclick: install }, 'Jetzt installieren'),
          h('button', { onclick: async () => { await del('/api/admin/update/eingang'); reload(); } }, 'Verwerfen')
        )
      )
    );
  } else if (s.verfuegbar) {
    parts.push(githubCard(s, reload), zipCard(reload));
  }

  if (s.verfuegbar && s.vorher) {
    const tests = testsCheckbox(s.laufendeTests);
    const pw = passwordField();
    parts.push(
      h(
        'section.card',
        h('h2', 'Zurück zur vorherigen Version'),
        h('p', 'Vorherige Version: ', ...versionLine(s.vorher)),
        h('p.muted.small', 'Hilft, wenn die neue Version zwar startet, aber etwas nicht richtig funktioniert. Die Daten bleiben erhalten.'),
        tests.el,
        pw.el,
        h(
          'button',
          {
            onclick: async (ev) => {
              if (!tests.ok()) return toast('Bitte bestätigen, dass die App trotz laufender Tests neu starten darf.', 'error');
              if (!pw.value()) return toast('Bitte zur Bestätigung das Passwort eingeben.', 'error');
              if (!confirm('Zur vorherigen Version zurückkehren? Die App startet dabei neu.')) return;
              ev.target.disabled = true;
              try {
                await post('/api/admin/update/zurueck', { bestaetigt: s.laufendeTests > 0, passwort: pw.value() });
                reload();
              } catch (err) {
                toast(err.message, 'error');
                ev.target.disabled = false;
              }
            },
          },
          'Zurück zur vorherigen Version'
        )
      )
    );
  }

  if (s.verlauf.length) {
    parts.push(
      h(
        'section.card',
        h('h2', 'Verlauf'),
        h(
          'div.table-wrap',
          h(
            'table.table',
            h('thead', h('tr', h('th', 'Zeitpunkt'), h('th', 'Vorgang'), h('th', 'Version'), h('th', 'Ergebnis'))),
            h(
              'tbody',
              s.verlauf.map((v) =>
                h(
                  'tr',
                  h('td', fmtDate(v.zeit)),
                  h('td', KINDS[v.art] || v.art, v.quelle ? h('span.muted', ` (${SOURCES[v.quelle] || v.quelle})`) : null),
                  h('td.mono', v.version ? shortVersion(v.version) : '–'),
                  h('td', v.ergebnis === 'ok' ? h('span.tag.tag-ok', 'OK') : h('span.tag.tag-test', { title: v.meldung || '' }, 'Fehler'))
                )
              )
            )
          )
        )
      )
    );
  }
  parts.push(await backupCard());
  append(app, parts);
}

const fmtSize = (bytes) => `${(bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} MB`;

// Sicherungen der Datenbank herunterladen, ohne Zugang zum Server.
async function backupCard() {
  const card = h('section.card');
  const pw = passwordField();
  const download = async (ev, datei) => {
    if (!pw.value()) return toast('Bitte zur Bestätigung das Passwort eingeben.', 'error');
    ev.target.disabled = true;
    try {
      let res;
      try {
        res = await fetch('/api/admin/sicherungen/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ datei, passwort: pw.value() }),
          credentials: 'same-origin',
        });
      } catch {
        throw new Error(OFFLINE_MESSAGE);
      }
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Fehler ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      const a = h('a', { href: url, download: datei });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60e3);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      ev.target.disabled = false;
    }
  };
  const render = (list) => {
    card.replaceChildren(
      h('h2', 'Sicherungen der Datenbank'),
      h(
        'p.muted.small',
        'Sicherungen entstehen vor jedem Update, mit „Jetzt sichern“ und auf dem Raspberry Pi jede Nacht (Ordner data/sicherung auf dem Server). Hier lassen sie sich herunterladen, z. B. um sie außerhalb des Servers aufzubewahren. Die Datei enthält alle Konten und Ergebnisse: sicher und nur so lange wie nötig aufbewahren.'
      ),
      list.length
        ? h(
            'div.table-wrap',
            h(
              'table.table',
              h('thead', h('tr', h('th', 'Zeitpunkt'), h('th', 'Art'), h('th', 'Größe'), h('th', ''))),
              h(
                'tbody',
                list.slice(0, 20).map((b) =>
                  h(
                    'tr',
                    h('td', fmtDate(b.zeit)),
                    h('td', b.vorUpdate ? 'vor Update' : 'regelmäßig'),
                    h('td', fmtSize(b.groesse)),
                    h('td.actions', h('button.small', { onclick: (ev) => download(ev, b.datei) }, 'Herunterladen'))
                  )
                )
              )
            )
          )
        : h('p.muted', 'Noch keine Sicherung vorhanden.'),
      list.length ? pw.el : null,
      h(
        'div.toolbar',
        h(
          'button',
          {
            onclick: async (ev) => {
              ev.target.disabled = true;
              try {
                const r = await post('/api/admin/sicherungen');
                toast('Sicherung angelegt');
                render(r.sicherungen);
              } catch (err) {
                toast(err.message, 'error');
                ev.target.disabled = false;
              }
            },
          },
          'Jetzt sichern'
        )
      )
    );
  };
  try {
    render((await get('/api/admin/sicherungen')).sicherungen);
  } catch (err) {
    card.replaceChildren(h('h2', 'Sicherungen der Datenbank'), h('p.form-error', err.message));
  }
  return card;
}

function githubCard(s, reload) {
  const out = h('div');
  const card = h(
    'section.card',
    h('h2', 'Update von GitHub'),
    h('p.muted.small', `Holt den neuesten Stand von github.com/${s.repo} (Zweig main). Der Server braucht dafür Internetzugang.`),
    out
  );
  const fetchIt = async (ev) => {
    ev.target.disabled = true;
    ev.target.textContent = 'Wird heruntergeladen und geprüft …';
    try {
      await post('/api/admin/update/github');
      reload();
    } catch (err) {
      toast(err.message, 'error');
      ev.target.disabled = false;
      ev.target.textContent = 'Herunterladen und prüfen';
    }
  };
  const check = async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await post('/api/admin/update/github/pruefen');
      out.replaceChildren(
        h('p', 'Neueste Version: ', ...versionLine(r.version)),
        r.aktuell ? h('p', h('span.tag.tag-ok', 'Aktuell'), ' Diese Version ist bereits installiert.') : null,
        h('button' + (r.aktuell ? '' : '.primary'), { onclick: fetchIt }, r.aktuell ? 'Trotzdem neu installieren' : 'Herunterladen und prüfen')
      );
    } catch (err) {
      toast(err.message, 'error');
      ev.target.disabled = false;
    }
  };
  out.append(h('button.primary', { onclick: check }, 'Nach neuer Version suchen'));
  return card;
}

function zipCard(reload) {
  const input = h('input', { type: 'file', accept: '.zip,application/zip' });
  const button = h('button.primary', { type: 'submit' }, 'Hochladen und prüfen');
  const form = h(
    'form.card',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const file = input.files[0];
        if (!file) return toast('Bitte zuerst eine ZIP-Datei auswählen.', 'error');
        button.disabled = true;
        button.textContent = 'Wird hochgeladen und geprüft …';
        try {
          let res;
          try {
            res = await fetch('/api/admin/update/zip', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file, credentials: 'same-origin' });
          } catch {
            throw new Error(OFFLINE_MESSAGE);
          }
          const data = await res.json().catch(() => null);
          if (!res.ok) throw new Error(data?.error || `Fehler ${res.status}`);
          reload();
        } catch (err) {
          toast(err.message, 'error');
          button.disabled = false;
          button.textContent = 'Hochladen und prüfen';
        }
      },
    },
    h('h2', 'Update-Datei hochladen'),
    h('p.muted.small', 'Die Datei qwertz-ninja.zip oder qwertz-ninja-raspi.zip. Beide enthalten Prüfsummen; nur unveränderte, vollständige Pakete werden angenommen. Daten und Einstellungen bleiben erhalten.'),
    h('label', 'ZIP-Datei', input),
    button
  );
  return form;
}
