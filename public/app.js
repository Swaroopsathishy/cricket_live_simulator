(() => {
  'use strict';

  const REFRESH_MS = 30000;
  const { ROUTES, stateBox, renderList, renderMatch, getJson, getSections } = window.LiveCore;

  const $ = (id) => document.getElementById(id);
  const view = $('view');
  const state = { route: null, busy: false, timer: null, lastHtml: '', renderedKey: null, lastLoaded: 0, matchIndex: new Map() };

  function backHref() {
    return state.listRoute ? `#/${state.listRoute}` : '#/home';
  }

  // Replace the view only when the markup changed, keeping open/closed innings as the user left them.
  function setView(html, key) {
    if (html !== state.lastHtml || state.renderedKey !== key) {
      const openState = new Map([...view.querySelectorAll('details[data-inn]')].map((d) => [d.dataset.inn, d.open]));
      view.innerHTML = html;
      if (state.renderedKey === key) {
        view.querySelectorAll('details[data-inn]').forEach((d) => {
          if (openState.has(d.dataset.inn)) d.open = openState.get(d.dataset.inn);
        });
      }
      state.lastHtml = html;
    }
    state.renderedKey = key;
    view.setAttribute('aria-busy', 'false');
  }

  function showSkeleton() {
    view.setAttribute('aria-busy', 'true');
    view.innerHTML = `<div class="grid">${'<div class="skeleton" aria-hidden="true"><i></i><i></i><i></i><i></i></div>'.repeat(6)}</div><span class="skip">Loading…</span>`;
    state.lastHtml = '';
    state.renderedKey = null;
  }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 6000);
  }

  function setUpdated(body) {
    const at = body.updatedAt ? new Date(body.updatedAt) : new Date();
    $('updated').textContent = `Updated ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    const banner = $('banner');
    banner.hidden = !body.stale;
    banner.textContent = body.stale ? body.warning || 'Showing the last data we have.' : '';
  }

  function parseRoute() {
    const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
    if (name === 'match' && /^\d+$/.test(id || '')) return { name: 'match', id };
    return { name: ROUTES[name] ? name : 'home' };
  }
  const routeKey = (r) => (r.name === 'match' ? `match:${r.id}` : r.name);


  // A match opened from a link (not from a list) has no team or venue details yet: the scorecard feed
  // does not carry them. Load the cached lists once to fill them in.
  async function ensureMatchIndexed(id) {
    if (state.matchIndex.has(id) || state.indexTried) return;
    state.indexTried = true;
    const results = await Promise.allSettled(['live', 'recent', 'upcoming'].map((s) => getJson(`/api/matches/${s}`)));
    results.forEach((r) => r.status === 'fulfilled' && Array.isArray(r.value.matches) && r.value.matches.forEach((m) => state.matchIndex.set(String(m.id), m)));
  }

  async function load() {
    if (state.busy) return; // never overlap requests
    state.busy = true;
    clearTimeout(state.timer);
    const route = state.route;
    const key = routeKey(route);
    const btn = $('refreshBtn');
    btn.disabled = true;
    btn.classList.add('loading');
    if (state.renderedKey !== key) showSkeleton();
    try {
      let body;
      if (route.name === 'match') {
        await ensureMatchIndexed(route.id);
        body = await getJson(`/api/matches/${route.id}/scorecard`);
      } else if (ROUTES[route.name].sources) {
        body = await getSections(ROUTES[route.name].sources);
      } else {
        body = await getJson(`/api/matches/${ROUTES[route.name].source}`);
      }
      if (routeKey(state.route) !== key) return;
      setView(route.name === 'match' ? renderMatch(route, body, state.matchIndex.get(route.id), backHref()) : renderList(route, body, state.matchIndex), key);
      setUpdated(body);
      state.lastLoaded = Date.now();
    } catch (err) {
      if (routeKey(state.route) !== key) return;
      if (state.renderedKey === key) {
        toast(`Couldn't refresh: ${err.message}`); // keep the scores already on screen
      } else {
        setView(stateBox({ kind: 'error', icon: '⚠️', title: route.name === 'match' ? "Couldn't load this scorecard" : "Couldn't load matches", text: err.message, action: '<button class="btn" type="button" data-action="retry">Try again</button>' }), `error:${key}`);
        state.renderedKey = `error:${key}`;
      }
    } finally {
      state.busy = false;
      btn.disabled = false;
      btn.classList.remove('loading');
      if (routeKey(state.route) !== key) load(); // the user navigated while we were loading
      else state.timer = setTimeout(() => !document.hidden && load(), REFRESH_MS);
    }
  }

  function onRoute() {
    state.route = parseRoute();
    const r = state.route;
    if (r.name !== 'match') state.listRoute = r.name;
    const cfg = ROUTES[r.name];
    $('viewTitle').textContent = cfg ? cfg.title : 'Match centre';
    $('viewSub').textContent = cfg ? cfg.sub : 'Full scorecard';
    document.title = `${cfg ? cfg.title : 'Scorecard'} — Live Cricket`;
    document.querySelectorAll('#nav a').forEach((a) => {
      const active = a.dataset.route === r.name;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    setMenu(false);
    $('banner').hidden = true;
    $('updated').textContent = '';
    state.lastHtml = '';
    if (state.renderedKey !== routeKey(r)) window.scrollTo(0, 0);
    load();
  }

  function setMenu(open) {
    $('menuBtn').setAttribute('aria-expanded', String(open));
    $('menuBtn').setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    $('nav').classList.toggle('open', open);
  }

  $('menuBtn').addEventListener('click', () => setMenu($('menuBtn').getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', (e) => e.key === 'Escape' && setMenu(false));
  $('refreshBtn').addEventListener('click', () => load());
  view.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="retry"]')) {
      state.renderedKey = null;
      load();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - state.lastLoaded >= REFRESH_MS) load();
  });
  window.addEventListener('hashchange', onRoute);
  onRoute();
})();
