import { del, get, h, post, toast } from './ui.js';
import { imprintView, loginView, setupView, privacyView } from './views/auth.js';
import * as student from './views/student.js';
import { basicsView } from './views/basics.js';
import * as teacher from './views/teacher.js';
import * as admin from './views/admin.js';
import { updateView } from './views/update.js';
import { plnSheetNtaView, plnSheetView, plnView, studentPlnView } from './views/pln.js';
import * as operator from './views/operator.js';
import { gameView, gamesView } from './views/games.js';

export const state = { me: null, setup: null, cleanup: null };

const ROUTES = {
  student: [
    ['/', student.homeView],
    ['/ueben/:kind', student.practiceView],
    ['/ueben/text/:id', student.practiceTextView],
    ['/ueben/fokus/:chars', student.focusView],
    ['/ueben/verwechslung/:pair', student.contrastView],
    ['/ueben/fehlerwoerter', student.errorWordsView],
    ['/kurs', student.courseView],
    ['/kurs/:id', student.lessonView],
    ['/fehler', student.errorsView],
    ['/aufgabe/:id', student.assignmentView],
    ['/pln/:id', studentPlnView],
    ['/grundstellung', basicsView],
    ['/spiele', gamesView],
    ['/spiele/:id', gameView],
    ['/rangliste', student.leaderboardView],
    ['/verlauf', student.historyView],
    ['/einstellungen', student.settingsView],
  ],
  teacher: [
    ['/', teacher.classesView],
    ['/klasse/:id', teacher.classView],
    ['/aufgabe/:id', teacher.assignmentResultsView],
    ['/pln/:id', plnView],
    ['/pln/:id/vorlage', plnSheetView],
    ['/pln/:id/vorlage-nta', plnSheetNtaView],
    ['/schueler/:id', teacher.studentView],
    ['/texte', teacher.textsView],
    ['/notenschluessel', teacher.schemesView],
    ['/konto', teacher.accountView],
  ],
  admin: [
    ['/', admin.teachersView],
    ['/einstellungen', admin.settingsView],
    ['/update', updateView],
    ['/konto', teacher.accountView],
  ],
  operator: [
    ['/', operator.schoolsView],
    ['/schule/:id', operator.schoolView],
    ['/einstellungen', operator.operatorSettingsView],
    ['/update', updateView],
    ['/konto', teacher.accountView],
  ],
};

const NAV = {
  student: [
    ['#/', 'Start'],
    ['#/kurs', 'Kurs'],
    ['#/fehler', 'Fehler'],
    ['#/verlauf', 'Verlauf'],
    ['#/spiele', 'Spiele'],
    ['#/rangliste', 'Rangliste'],
    ['#/einstellungen', 'Einstellungen'],
  ],
  teacher: [
    ['#/', 'Klassen'],
    ['#/texte', 'Texte'],
    ['#/notenschluessel', 'Notenschlüssel'],
    ['#/konto', 'Konto'],
  ],
  admin: [
    ['#/', 'Lehrkräfte'],
    ['#/einstellungen', 'Einstellungen'],
    ['#/update', 'Update'],
    ['#/konto', 'Konto'],
  ],
  operator: [
    ['#/', 'Schulen'],
    ['#/einstellungen', 'Einstellungen'],
    ['#/update', 'Update'],
    ['#/konto', 'Konto'],
  ],
};

function match(pattern, path) {
  const p = pattern.split('/');
  const a = path.split('/');
  if (p.length !== a.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(a[i]);
    else if (p[i] !== a[i]) return null;
  }
  return params;
}

export async function refreshMe() {
  try {
    state.me = await get('/api/me');
  } catch (e) {
    if (e.status !== 401) throw e;
    state.me = null;
  }
}

// Lehrkraft wechselt in die Schüleransicht einer eigenen Klasse (ohne Ab- und Anmelden).
export async function enterStudentView(classId) {
  if (classId == null) {
    const classes = await get('/api/classes');
    if (!classes.length) return toast('Lege zuerst eine Klasse an.', 'error');
    let last = null;
    try {
      last = Number(localStorage.getItem('qn-preview-class'));
    } catch {}
    classId = (classes.find((c) => c.id === last) || classes[0]).id;
  }
  await post('/api/me/student-view', { classId });
  try {
    localStorage.setItem('qn-preview-class', String(classId));
  } catch {}
  state.me = null;
  location.hash = '#/';
  route();
}

async function leaveStudentView() {
  await del('/api/me/student-view');
  state.me = null;
  location.hash = '#/';
  route();
}

// Hinweisleiste in der Schüleransicht: Klasse wechseln oder zurück zur Lehreransicht.
function renderPreviewBar() {
  document.querySelector('.preview-bar')?.remove();
  const p = state.me?.preview;
  if (!p) return;
  const select = h(
    'select',
    { 'aria-label': 'Klasse', onchange: (e) => enterStudentView(Number(e.target.value)).catch((err) => toast(err.message, 'error')) },
    p.classes.map((c) => h('option', { value: c.id, selected: c.id === p.classId }, c.name))
  );
  document.querySelector('.topbar').after(
    h(
      'div.preview-bar',
      h('span', h('b', 'Schüleransicht'), ` So sieht QWERTZ Ninja für die Klasse ${p.className} aus. Deine Übungen zählen nicht in den Klassenergebnissen.`),
      p.classes.length > 1 ? h('label.inline', 'Klasse', select) : null,
      h('button.small.primary', { onclick: () => leaveStudentView().catch((err) => toast(err.message, 'error')) }, 'Zurück zur Lehreransicht')
    )
  );
}

// Auf dem Handy klappt das Menü hinter einem Knopf auf, statt die Kopfzeile auf mehrere Zeilen zu verteilen.
function setMenuOpen(open) {
  document.querySelector('.topbar').classList.toggle('menu-open', open);
  document.querySelector('.nav-toggle').setAttribute('aria-expanded', String(open));
}
document.querySelector('.nav-toggle').addEventListener('click', () => setMenuOpen(!document.querySelector('.topbar').classList.contains('menu-open')));

function renderNav() {
  const nav = document.getElementById('nav');
  nav.replaceChildren();
  setMenuOpen(false);
  document.querySelector('.nav-toggle').hidden = !state.me;
  const name = state.me?.schoolName || state.setup?.schoolName || '';
  document.querySelector('.brand-name').textContent = !name || name.includes('QWERTZ Ninja') ? name || 'QWERTZ Ninja' : `QWERTZ Ninja · ${name}`;
  renderPreviewBar();
  if (!state.me) return;
  const current = location.hash || '#/';
  const section = NAV[state.me.role].filter(([href]) => href !== '#/' && current.startsWith(href)).at(-1)?.[0] || (current === '#/' ? '#/' : null);
  // Admin (Einzelschule) und Betreiber: einmal je Seitenaufruf nachsehen, ob ein Update bereitliegt.
  const mayUpdate = state.me.role === 'operator' || (state.me.role === 'admin' && state.me.mode === 'single');
  if (mayUpdate && state.updateHint === undefined) {
    state.updateHint = null;
    get('/api/admin/update/hinweis')
      .then((r) => {
        state.updateHint = r;
        if (r.neu) renderNav();
      })
      .catch(() => {});
  }
  // Schüler ohne Klasse sehen nur die Beitrittsseite, also kein Menü.
  const showMenu = !(state.me.role === 'student' && !state.me.class);
  nav.append(
    showMenu
      ? h(
          'span.nav-pill',
          NAV[state.me.role]
            .filter(([href]) => (href !== '#/spiele' || state.me.class?.games) && (href !== '#/update' || mayUpdate))
            .map(([href, label]) =>
              h(
                'a',
                { href, class: section === href ? 'active' : null, title: href === '#/update' && state.updateHint?.neu ? 'Auf GitHub liegt eine neue Version bereit' : null },
                label,
                href === '#/update' && state.updateHint?.neu ? h('span.nav-dot', { 'aria-hidden': 'true' }) : null
              )
            )
        )
      : '',
    state.me.role === 'teacher'
      ? h('button.small', { onclick: () => enterStudentView().catch((err) => toast(err.message, 'error')), title: 'QWERTZ Ninja so sehen, wie Schüler es sehen' }, 'Schüleransicht')
      : '',
    h('span.nav-user', h('span.avatar', state.me.displayName.slice(0, 1)), state.me.displayName),
    h('button.link', {
      onclick: async () => {
        const res = await post('/api/logout');
        state.me = null;
        // Nach einer Anmeldung über VIDIS auch dort abmelden.
        if (res.redirect) return location.assign(res.redirect);
        location.hash = '#/';
        route();
      },
    }, 'Abmelden')
  );
}

const finish = () => setTitle(document.getElementById('app'));

export async function route() {
  state.cleanup?.();
  state.cleanup = null;
  const app = document.getElementById('app');
  const path = (location.hash || '#/').slice(1) || '/';
  try {
    if (!state.setup) state.setup = await get('/api/setup');
    renderNav();
    if (path === '/datenschutz') return finish(await privacyView(app));
    if (path === '/impressum') return finish(await imprintView(app));
    if (state.setup.needsSetup) return finish(await setupView(app));
    if (!state.me) await refreshMe();
    renderNav();
    if (!state.me) return finish(await loginView(app));
    // Über VIDIS angemeldete Schüler treten zuerst mit dem Code ihrer Lehrkraft einer Klasse bei.
    if (state.me.role === 'student' && !state.me.class) return student.joinClassView(app);
    // Lernende wiederholen beim ersten Anmelden die Grundstellung.
    if (state.me.role === 'student' && !state.me.onboardingDone && !state.me.preview && path !== '/grundstellung') {
      location.hash = '#/grundstellung';
      return;
    }
    for (const [pattern, view] of ROUTES[state.me.role]) {
      const params = match(pattern, path);
      if (params) {
        // Jede Ansicht bekommt einen eigenen Container. Startet währenddessen eine neuere
        // Navigation, hängt die alte Ansicht nur noch in einem abgelösten Container.
        const container = h('div');
        app.replaceChildren(container);
        window.scrollTo(0, 0);
        // Dauert das Laden länger, steht statt einer leeren Seite eine Ladeanzeige da.
        const loading = h('p.muted.loading', { role: 'status' }, 'Wird geladen …');
        const timer = setTimeout(() => !container.childNodes.length && container.isConnected && app.append(loading), 250);
        try {
          return await view(container, params);
        } finally {
          clearTimeout(timer);
          loading.remove();
          if (container.isConnected) setTitle(container);
        }
      }
    }
    app.replaceChildren(h('h1', 'Seite nicht gefunden'), h('p', h('a', { href: '#/' }, 'Zur Startseite')));
    setTitle(app);
  } catch (e) {
    if (e.status === 401) {
      state.me = null;
      return route();
    }
    console.error(e);
    app.replaceChildren(
      h('h1', e.offline ? 'Keine Verbindung' : 'Da ist etwas schiefgelaufen'),
      h('p.form-error', e.message),
      h('div.toolbar', h('button.primary', { onclick: () => route() }, 'Erneut versuchen'), h('a.button', { href: '#/' }, 'Zur Startseite'))
    );
    setTitle(app);
  }
}

// Jede Seite bekommt einen eigenen Titel (Browser-Tab, Verlauf, Screenreader).
function setTitle(root) {
  const h1 = root.querySelector('h1')?.textContent.trim();
  document.title = h1 && h1 !== 'QWERTZ Ninja' ? `${h1} · QWERTZ Ninja` : 'QWERTZ Ninja';
}

window.addEventListener('hashchange', () => {
  // Während eines PLN ist keine Navigation möglich: Die Adresse springt zurück.
  if (state.examLock) {
    if (location.hash !== state.examLock) history.replaceState(null, '', state.examLock);
    return;
  }
  route();
});
route();
