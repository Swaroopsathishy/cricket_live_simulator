// Cricket auction front end. The server decides everything (roles, bids, budgets, the countdown);
// this page only shows the views it receives and sends requests. Every value from the server goes
// through esc() before it reaches innerHTML.
(() => {
  'use strict';

  // ---------- helpers ----------
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const app = $('#app');
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const has = (v) => v !== null && v !== undefined && v !== '';
  // Indian notation: 1.25 Cr, 12.5 L, otherwise grouped digits.
  const money = (n) => {
    if (!has(n)) return '–';
    const x = Number(n);
    const trim = (v) => String(Number(v.toFixed(2)));
    if (x >= 1e7) return `₹${trim(x / 1e7)} Cr`;
    if (x >= 1e5) return `₹${trim(x / 1e5)} L`;
    return `₹${x.toLocaleString('en-IN')}`;
  };
  const fmtTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const safeImg = (url) => (typeof url === 'string' && (/^https:\/\//i.test(url) || /^\/api\/auction\/files\/[a-f0-9-]+\.(png|jpg|webp)$/.test(url)) ? url : null);
  const initials = (name) => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  const photo = (url, name, cls = '') => {
    const src = safeImg(url);
    return src
      ? `<img class="ph ${cls}" src="${esc(src)}" alt="${esc(name)}" loading="lazy" referrerpolicy="no-referrer" data-fallback="${esc(initials(name))}">`
      : `<span class="ph ph-empty ${cls}" role="img" aria-label="${esc(name)}: no photo">${esc(initials(name))}</span>`;
  };
  // Broken photo links fall back to the initials placeholder.
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName === 'IMG' && img.dataset.fallback !== undefined) {
      const span = document.createElement('span');
      span.className = `${img.className} ph-empty`;
      span.textContent = img.dataset.fallback;
      img.replaceWith(span);
    }
  }, true);

  // The CSP forbids inline style attributes, so bar widths travel as data-w and are set through CSSOM.
  new MutationObserver(() => $$('[data-w]').forEach((el) => { el.style.width = `${el.dataset.w}%`; el.removeAttribute('data-w'); }))
    .observe(app, { childList: true, subtree: true });

  let toastTimer;
  function toast(msg, kind = 'error') {
    const t = $('#toast');
    t.textContent = msg;
    t.className = `toast ${kind}`;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 5000);
  }

  async function api(method, path, body) {
    let res;
    try {
      res = await fetch(`/api/auction${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
      });
    } catch {
      throw new Error("Can't reach the server. Check your connection.");
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `The server responded with HTTP ${res.status}.`);
      err.status = res.status;
      err.details = data && data.details;
      throw err;
    }
    return data;
  }

  const fileToBase64 = async (file) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };

  // A small modal form. fields: [{ name, label, type, value, options, required }]. Resolves with the values, or null.
  function dialog(title, fields, { submit = 'Save', note = '' } = {}) {
    const dlg = $('#dlg');
    dlg.innerHTML = `<form method="dialog" class="dlg-form">
      <h2>${esc(title)}</h2>${note ? `<p class="muted">${esc(note)}</p>` : ''}
      ${fields.map((f) => `<label>${esc(f.label)}${f.type === 'select'
        ? `<select name="${esc(f.name)}">${f.options.map((o) => `<option value="${esc(o.value)}"${String(o.value) === String(f.value) ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
        : f.type === 'textarea' ? `<textarea name="${esc(f.name)}" rows="3"${f.required ? ' required' : ''}>${esc(f.value ?? '')}</textarea>`
          : `<input name="${esc(f.name)}" type="${esc(f.type || 'text')}" value="${esc(f.value ?? '')}"${f.required ? ' required' : ''}${f.accept ? ` accept="${esc(f.accept)}"` : ''}>`}</label>`).join('')}
      <div class="row end"><button value="cancel" class="btn ghost" formnovalidate>Cancel</button><button value="ok" class="btn">${esc(submit)}</button></div>
    </form>`;
    return new Promise((resolve) => {
      dlg.addEventListener('close', () => {
        if (dlg.returnValue !== 'ok') return resolve(null);
        const out = {};
        for (const f of fields) {
          const el = dlg.querySelector(`[name="${f.name}"]`);
          out[f.name] = f.type === 'file' ? el.files[0] : el.value;
        }
        resolve(out);
      }, { once: true });
      dlg.showModal();
    });
  }
  const askReason = async (title, note) => {
    const r = await dialog(title, [{ name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true }], { submit: 'Confirm', note });
    return r && r.reason.trim() ? r.reason.trim() : null;
  };

  // ---------- state ----------
  const S = {
    me: null, tournaments: [], socket: null,
    tid: null, tab: null, view: null, offset: 0, players: null, regs: null, preview: null, historyFilter: 'all',
  };
  const TABS = {
    organizer: [['auction', 'Auction'], ['players', 'Players'], ['setup', 'Setup'], ['registrations', 'Registrations'], ['history', 'History'], ['audit', 'Audit log']],
    owner: [['auction', 'Auction'], ['teams', 'Teams'], ['players', 'Players'], ['history', 'History']],
    viewer: [['auction', 'Auction'], ['teams', 'Teams'], ['players', 'Players'], ['history', 'History']],
  };
  const STATUS = { setup: 'Setting up', live: 'Live', paused: 'Paused', ended: 'Ended' };
  const ROLE_LABEL = { organizer: 'Organizer', owner: 'Team owner', viewer: 'Viewer' };

  // ---------- sockets ----------
  function connectSocket() {
    if (S.socket || typeof io !== 'function') return;
    S.socket = io({ transports: ['websocket', 'polling'] });
    S.socket.on('connect', () => { if (S.tid) joinRoom(); });
    S.socket.on('update', ({ event, view }) => {
      if (!S.view || view.tournament.id !== S.tid) return;
      applyView(view, event);
    });
    S.socket.on('membership', () => loadMe().then(() => { if (!S.tid) renderHome(); }));
    S.socket.on('disconnect', () => { if (S.tid) setConn(false); });
  }
  function joinRoom() {
    S.socket.emit('join', { tournamentId: S.tid }, (res) => {
      if (res && res.ok) {
        setConn(true);
        applyView(res.view);
      } else if (res) toast(res.error);
    });
  }
  const setConn = (ok) => { const el = $('#conn'); if (el) { el.className = `conn ${ok ? 'on' : 'off'}`; el.textContent = ok ? 'Live' : 'Reconnecting…'; } };

  // ---------- routing ----------
  async function loadMe() {
    try {
      const r = await api('GET', '/me');
      S.me = r.user;
      S.tournaments = r.tournaments;
    } catch (err) {
      if (err.status !== 401) throw err;
      S.me = null;
    }
    $('#who').innerHTML = S.me ? `${esc(S.me.name)} · ${esc(ROLE_LABEL[S.me.role])} <button class="link" id="logout" type="button">Log out</button>` : '';
  }

  async function route() {
    const [, a, id, tab] = location.hash.replace(/^#/, '').split('/');
    if (!S.me) return renderAuth();
    if (a === 't' && id) {
      if (S.tid !== id) {
        S.tid = id; S.view = null; S.players = null; S.regs = null; S.preview = null; S.historyFilter = 'all';
      }
      S.tab = tab || 'auction';
      connectSocket();
      try {
        applyView(await api('GET', `/tournaments/${encodeURIComponent(id)}/state`));
        if (S.socket && S.socket.connected) joinRoom();
      } catch (err) {
        app.innerHTML = `<div class="card center"><h1>Can't open this tournament</h1><p>${esc(err.message)}</p><a class="btn" href="#/">Back</a></div>`;
      }
      return;
    }
    S.tid = null; S.view = null;
    document.body.classList.remove('presenting');
    renderHome();
  }

  // ---------- auth ----------
  function renderAuth() {
    document.title = 'Cricket Auction — Sign in';
    app.innerHTML = `<section class="auth">
      <div class="auth-intro">
        <h1>Run your cricket auction live</h1>
        <p>For clubs, colleges, academies and local tournaments: import your own players, approve team owners, and run real-time bidding that everyone can follow on their phones and on the big screen.</p>
        <ul class="roles">
          <li><b>Organizer</b> creates a tournament, imports players, approves owners and runs the auction.</li>
          <li><b>Team owner</b> registers for a tournament and bids for their team once approved.</li>
          <li><b>Viewer</b> watches the auction live. Read-only.</li>
        </ul>
      </div>
      <div class="card auth-card">
        <div class="seg" role="tablist" aria-label="Login type">
          ${['organizer', 'owner', 'viewer'].map((r, i) => `<button type="button" role="tab" data-login-role="${r}" aria-selected="${i === 0}">${ROLE_LABEL[r]} login</button>`).join('')}
        </div>
        <form id="loginForm" class="stack">
          <input type="hidden" name="role" value="organizer">
          <label>Email<input name="email" type="email" autocomplete="username" required></label>
          <label>Password<input name="password" type="password" autocomplete="current-password" required minlength="8"></label>
          <button class="btn wide" id="loginBtn">Log in as organizer</button>
        </form>
        <details class="register">
          <summary>New here? Create an account</summary>
          <form id="registerForm" class="stack">
            <label>I am a
              <select name="role"><option value="organizer">Tournament organizer</option><option value="owner">Team owner</option><option value="viewer">Viewer</option></select>
            </label>
            <label>Name<input name="name" required minlength="2" maxlength="60" autocomplete="name"></label>
            <label>Email<input name="email" type="email" required autocomplete="email"></label>
            <label>Password (8+ characters)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
            <button class="btn wide">Create account</button>
            <p class="muted small">The account type is fixed: use a separate account for each role.</p>
          </form>
        </details>
      </div>
    </section>`;
  }

  // ---------- home ----------
  function renderHome() {
    document.title = 'Cricket Auction';
    const list = S.tournaments.length
      ? `<div class="tlist">${S.tournaments.map((t) => `<a class="tcard${t.membership !== 'approved' ? ' disabled' : ''}" ${t.membership === 'approved' ? `href="#/t/${esc(t.id)}"` : 'aria-disabled="true"'}>
          ${photo(t.logo, t.name, 'logo')}
          <span class="tinfo"><b>${esc(t.name)}</b><span class="muted small">${esc(ROLE_LABEL[t.role])}${t.teamName ? ` · ${esc(t.teamName)}` : ''}${t.joinCode ? ` · code ${esc(t.joinCode)}` : ''}</span></span>
          <span class="pill ${esc(t.membership === 'approved' ? t.status : t.membership)}">${esc(t.membership === 'approved' ? STATUS[t.status] : t.membership === 'pending' ? 'Awaiting approval' : 'Rejected')}</span>
        </a>`).join('')}</div>`
      : '<p class="muted">No tournaments yet.</p>';
    if (S.me.role === 'organizer') {
      app.innerHTML = `<div class="grid2">
        <section class="card"><h1>My tournaments</h1>${list}</section>
        <section class="card"><h2>Create a tournament</h2>${settingsForm(null)}</section>
      </div>`;
    } else {
      app.innerHTML = `<div class="grid2">
        <section class="card"><h1>My tournaments</h1>${list}</section>
        <section class="card"><h2>Join a tournament</h2>
          <p class="muted">Ask the organizer for the tournament's 8-character code.</p>
          <form id="joinForm" class="stack">
            <label>Tournament code<input name="code" required maxlength="8" autocapitalize="characters" pattern="[A-Za-z0-9]{8}"></label>
            ${S.me.role === 'owner' ? `<label>Your team name<input name="teamName" required minlength="2" maxlength="60"></label>
            <label>Details for the organizer (optional)<textarea name="details" rows="3" maxlength="300" placeholder="Phone, club, anything the organizer asked for"></textarea></label>` : ''}
            <button class="btn">${S.me.role === 'owner' ? 'Register my team' : 'Request access'}</button>
          </form>
        </section>
      </div>`;
    }
  }

  // Tournament settings form, for creating (t = null) or editing.
  function settingsForm(t) {
    const s = t ? t.settings : { initialBudget: 5000000, defaultBasePrice: 20000, minIncrement: 5000, maxIncrement: null, minSquad: 11, maxSquad: 15, maxOverseas: null, homeCountry: '', categoryLimits: {}, countdownSeconds: 15, ownerRegistrationOpen: true, viewerAccess: 'approval', ownersSeeTeams: true, viewersSeeTeams: true, name: '', description: '' };
    const locked = t && t.status !== 'setup';
    const dis = locked ? ' disabled' : '';
    const limits = Object.entries(s.categoryLimits || {}).map(([k, v]) => `${k}=${v}`).join(', ');
    return `<form id="settingsForm" class="form-grid" data-mode="${t ? 'edit' : 'create'}">
      <label class="span2">Tournament name<input name="name" required minlength="3" maxlength="80" value="${esc(s.name)}"></label>
      <label class="span2">Description<textarea name="description" rows="2" maxlength="500">${esc(s.description)}</textarea></label>
      ${t ? '' : `<label>Number of teams<input name="teamCount" type="number" min="2" max="20" value="8" required></label>
      <label>Team names (one per line, optional)<textarea name="teamNames" rows="3" placeholder="Team 1&#10;Team 2"></textarea></label>`}
      <fieldset class="span2"${dis}><legend>Money (amounts like 50 lakh, 1 crore or 500000)</legend>
        <label>Budget per team<input name="initialBudget" required value="${esc(s.initialBudget)}"></label>
        <label>Default base price<input name="defaultBasePrice" required value="${esc(s.defaultBasePrice)}"></label>
        <label>Minimum bid increment<input name="minIncrement" required value="${esc(s.minIncrement)}"></label>
        <label>Maximum bid increment (optional)<input name="maxIncrement" value="${esc(s.maxIncrement ?? '')}"></label>
      </fieldset>
      <fieldset class="span2"${dis}><legend>Squad rules</legend>
        <label>Minimum squad size<input name="minSquad" type="number" min="0" max="50" value="${esc(s.minSquad)}" required></label>
        <label>Maximum squad size<input name="maxSquad" type="number" min="1" max="50" value="${esc(s.maxSquad)}" required></label>
        <label>Home country (for overseas limit)<input name="homeCountry" maxlength="60" value="${esc(s.homeCountry ?? '')}"></label>
        <label>Maximum overseas players (optional)<input name="maxOverseas" type="number" min="0" max="50" value="${esc(s.maxOverseas ?? '')}"></label>
        <label class="span2">Maximum players per category (optional, e.g. A=2, B=4)<input name="categoryLimits" value="${esc(limits)}"></label>
        <label>Bid countdown (seconds)<input name="countdownSeconds" type="number" min="5" max="120" value="${esc(s.countdownSeconds)}" required></label>
      </fieldset>
      <fieldset class="span2"><legend>Registration and visibility</legend>
        <label class="check"><input type="checkbox" name="ownerRegistrationOpen"${s.ownerRegistrationOpen ? ' checked' : ''}> Owners can register</label>
        <label>Viewer access<select name="viewerAccess"><option value="approval"${s.viewerAccess === 'approval' ? ' selected' : ''}>Organizer approves each viewer</option><option value="open"${s.viewerAccess === 'open' ? ' selected' : ''}>Anyone with the code</option></select></label>
        <label class="check"><input type="checkbox" name="ownersSeeTeams"${s.ownersSeeTeams ? ' checked' : ''}> Owners see other teams' budgets and squads</label>
        <label class="check"><input type="checkbox" name="viewersSeeTeams"${s.viewersSeeTeams ? ' checked' : ''}> Viewers see team budgets and squads</label>
      </fieldset>
      ${locked ? '<p class="span2 muted small">Money and squad rules are locked because the auction has started.</p>' : ''}
      <div class="span2 row end"><button class="btn">${t ? 'Save settings' : 'Create tournament'}</button></div>
    </form>`;
  }

  function readSettingsForm(form) {
    const f = new FormData(form);
    const out = {};
    const locked = form.querySelector('fieldset[disabled]');
    for (const k of ['name', 'description']) out[k] = f.get(k);
    if (!locked) {
      for (const k of ['initialBudget', 'defaultBasePrice', 'minIncrement', 'maxIncrement', 'minSquad', 'maxSquad', 'maxOverseas', 'homeCountry', 'countdownSeconds']) out[k] = f.get(k) ?? '';
      out.maxIncrement = out.maxIncrement || null;
      out.maxOverseas = out.maxOverseas === '' ? null : out.maxOverseas;
      out.homeCountry = out.homeCountry || null;
      const limits = {};
      for (const part of String(f.get('categoryLimits') || '').split(',')) {
        const [k, v] = part.split('=').map((x) => x && x.trim());
        if (k) limits[k] = Number(v);
      }
      out.categoryLimits = limits;
    }
    out.ownerRegistrationOpen = f.get('ownerRegistrationOpen') === 'on';
    out.viewerAccess = f.get('viewerAccess');
    out.ownersSeeTeams = f.get('ownersSeeTeams') === 'on';
    out.viewersSeeTeams = f.get('viewersSeeTeams') === 'on';
    if (form.dataset.mode === 'create') {
      out.teamCount = Number(f.get('teamCount'));
      out.teamNames = String(f.get('teamNames') || '').split('\n').map((x) => x.trim()).filter(Boolean);
    }
    return out;
  }

  // ---------- tournament shell ----------
  function applyView(view, event) {
    S.view = view;
    S.offset = view.serverNow - Date.now();
    if (event && ['sold', 'unsold'].includes(event.type)) showStamp(event);
    if (event && ['players', 'sold', 'unsold', 'reversed', 'withdrawn', 'lot', 'requeued'].includes(event.type)) S.players = null;
    if (event && event.type === 'registrations') S.regs = null;
    render();
  }

  function render() {
    const v = S.view;
    if (!v) return;
    if (S.tab === 'present') return renderPresent();
    document.body.classList.remove('presenting');
    const tabs = TABS[v.role];
    if (!tabs.some(([k]) => k === S.tab)) S.tab = 'auction';
    document.title = `${v.tournament.name} — Cricket Auction`;
    const shell = $('#tshell');
    if (!shell || shell.dataset.tid !== v.tournament.id || shell.dataset.tab !== S.tab) {
      app.innerHTML = `<div id="tshell" data-tid="${esc(v.tournament.id)}" data-tab="${esc(S.tab)}">
        <div class="thead">
          <a class="back" href="#/">← My tournaments</a>
          <div class="ttitle">${photo(v.tournament.logo, v.tournament.name, 'logo')}<div><h1>${esc(v.tournament.name)}</h1><p class="muted small" id="tsub"></p></div></div>
          <div class="row"><span id="conn" class="conn on">Live</span><a class="btn ghost" href="#/t/${esc(v.tournament.id)}/present">Presentation screen</a></div>
        </div>
        <nav class="tabs" aria-label="Tournament sections">${tabs.map(([k, label]) => `<a href="#/t/${esc(v.tournament.id)}/${k}" class="${k === S.tab ? 'active' : ''}"${k === S.tab ? ' aria-current="page"' : ''}>${esc(label)}${k === 'registrations' && v.pendingRegistrations ? ` <span class="count">${v.pendingRegistrations}</span>` : ''}</a>`).join('')}</nav>
        <div id="tbody"></div>
      </div>`;
      ({ auction: renderAuctionTab, players: renderPlayersTab, setup: renderSetupTab, registrations: renderRegistrationsTab, history: renderHistoryTab, audit: renderAuditTab, teams: renderTeamsTab })[S.tab]();
    } else {
      // Same tab: refresh only the live parts so forms and inputs keep what the user typed.
      ({ auction: refreshAuction, players: () => (S.players ? null : renderPlayersTab()), setup: refreshSetupTeams, registrations: () => (S.regs ? null : renderRegistrationsTab()), history: renderHistoryTab, audit: () => null, teams: renderTeamsTab })[S.tab]();
      const reg = $('.tabs a[href$="/registrations"]');
      if (reg) reg.innerHTML = `Registrations${v.pendingRegistrations ? ` <span class="count">${v.pendingRegistrations}</span>` : ''}`;
    }
    $('#tsub').innerHTML = `<span class="pill ${esc(v.tournament.status)}">${esc(STATUS[v.tournament.status])}</span> ${esc(ROLE_LABEL[v.role])}${v.tournament.joinCode ? ` · Join code <b class="code">${esc(v.tournament.joinCode)}</b>` : ''}`;
  }

  // ---------- auction tab ----------
  function renderAuctionTab() {
    const v = S.view;
    const side = v.role === 'organizer' ? `<section class="card" id="controls"></section>` : v.role === 'owner' ? `<section class="card" id="bidbox"></section>` : '';
    $('#tbody').innerHTML = `<div class="auction-grid">
      <section class="card lot-card" id="lot"></section>
      <div class="side">${side}<section class="card" id="mine"></section></div>
      <section class="card span-all" id="progress"></section>
      <section class="card" id="teamsBox"></section>
      <section class="card" id="bids"></section>
    </div>`;
    if (v.role === 'owner') {
      $('#bidbox').innerHTML = `<h2>Your bid</h2><div id="bidInfo"></div>
        <form id="bidForm" class="bid-form">
          <button type="button" class="btn big" id="quickBid">Bid</button>
          <div class="row"><input id="bidAmount" inputmode="numeric" placeholder="Or a custom amount" aria-label="Custom bid amount"><button class="btn ghost">Place</button></div>
        </form>`;
    }
    refreshAuction();
  }

  function refreshAuction() {
    const v = S.view;
    const a = v.auction;
    const p = a.player;
    const status = v.tournament.status;
    const lot = $('#lot');
    if (!lot) return;
    lot.innerHTML = p ? `${playerCard(p, true)}
      <div class="bidline">
        <div><span class="label">Current bid</span><b class="amount" id="curBid">${a.currentBid !== null ? money(a.currentBid) : 'No bids yet'}</b><span class="muted small">Base ${money(p.basePrice)}</span></div>
        <div><span class="label">Highest bidder</span><b class="leader">${a.leader ? `${photo(a.leader.logo, a.leader.name, 'logo xs')} ${esc(a.leader.name)}` : '—'}</b></div>
        <div class="cd-wrap"><span class="label">Time left</span><span class="countdown" id="countdown">–</span></div>
      </div>`
      : `<div class="empty"><div class="icon" aria-hidden="true">🏏</div><h2>${status === 'setup' ? 'The auction has not started yet' : status === 'ended' ? 'The auction has ended' : status === 'paused' ? 'The auction is paused' : 'Waiting for the next player'}</h2>
        <p class="muted">${status === 'setup' ? 'The organizer is preparing teams and players.' : status === 'live' ? 'The organizer will bring the next player up shortly.' : ''}</p></div>`;
    const pr = v.progress;
    const done = pr.total ? Math.round(((pr.sold + pr.unsold) / pr.total) * 100) : 0;
    $('#progress').innerHTML = `<div class="progress-row"><span><b>${pr.sold}</b> sold</span><span><b>${pr.unsold}</b> unsold</span><span><b>${pr.pending + pr.onBlock}</b> to go</span><span><b>${pr.total}</b> players</span><span class="muted">Lot ${a.lotNo}</span></div>
      <div class="bar" role="progressbar" aria-valuenow="${done}" aria-valuemin="0" aria-valuemax="100" aria-label="Auction progress"><span data-w="${done}"></span></div>`;
    $('#teamsBox').innerHTML = `<h2>Teams</h2>${teamsTable(v.teams)}`;
    $('#bids').innerHTML = `<h2>Recent bids</h2>${v.recentBids.length ? `<ol class="bidlist">${v.recentBids.map((b) => `<li class="${b.teamId === v.myTeamId ? 'mine' : ''}"><span>${esc(b.team)}</span><span class="muted small">${esc(b.player)}</span><b>${money(b.amount)}</b><time class="muted small">${fmtTime(b.at)}</time></li>`).join('')}</ol>` : '<p class="muted">No bids yet.</p>'}`;
    const mine = v.teams.find((x) => x.mine);
    $('#mine').innerHTML = v.role === 'owner' && mine ? `<h2>${photo(mine.logo, mine.name, 'logo xs')} ${esc(mine.name)}</h2>
      <div class="kv"><span>Budget left</span><b class="big-num">${money(mine.remainingBudget)}</b><span>Spent</span><b>${money(mine.spent)}</b><span>Players</span><b>${mine.count} / ${v.tournament.settings.maxSquad}</b></div>
      ${squadList(mine.squad)}` : v.role === 'organizer' ? organizerSummary() : `<h2>Auction</h2><p class="muted">${esc(v.tournament.description || 'You are watching this auction live.')}</p>`;
    if (v.role === 'organizer') {
      renderControls();
      if (!S.players) loadPlayers().then(() => $('#controls') && renderControls(), () => {}); // refresh the "choose a player" list
    }
    if (v.role === 'owner') refreshBidBox();
    tickCountdown();
  }

  function organizerSummary() {
    const v = S.view;
    return `<h2>Overview</h2><div class="kv">
      <span>Players imported</span><b>${v.progress.total}</b>
      <span>Teams with owners</span><b>${v.teams.filter((t) => t.owner).length} / ${v.teams.length}</b>
      <span>Pending registrations</span><b>${v.pendingRegistrations}</b>
      <span>Dataset</span><b>${esc(v.tournament.datasetSource === 'demo' ? 'International demo' : v.tournament.datasetSource === 'custom' ? 'Your own players' : 'Not chosen yet')}</b></div>`;
  }

  function renderControls() {
    const v = S.view;
    const st = v.tournament.status;
    const lotOpen = Boolean(v.auction.player);
    const pickable = (S.players || []).filter((p) => p.status === 'pending' || p.status === 'unsold');
    $('#controls').innerHTML = `<h2>Auction controls</h2>
      <div class="ctl">
        ${st === 'setup' ? '<button class="btn big" data-act="start">Start auction</button>' : ''}
        ${st === 'live' ? '<button class="btn warn" data-act="pause">Pause</button>' : ''}
        ${st === 'paused' ? '<button class="btn" data-act="resume">Resume</button>' : ''}
        ${st === 'live' || st === 'paused' ? '<button class="btn danger ghost" data-act="end">End auction</button>' : ''}
      </div>
      ${st === 'live' && !lotOpen ? `<div class="ctl"><button class="btn big" data-act="next">Next player</button></div>
        <div class="row"><select id="pick" aria-label="Choose a player"><option value="">Choose a player…</option>${pickable.map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(p.role)} · ${money(p.basePrice)}${p.status === 'unsold' ? ' (unsold)' : ''}</option>`).join('')}</select><button class="btn ghost" data-act="pick">Bring up</button></div>` : ''}
      ${lotOpen ? `<div class="ctl"><button class="btn ghost" data-act="sell-now">Sell now</button><button class="btn ghost" data-act="unsold-now">Mark unsold</button><button class="btn ghost" data-act="withdraw">Withdraw</button></div>` : ''}
      ${st === 'live' || st === 'paused' ? `<div class="ctl"><button class="btn ghost" data-act="reauction-unsold">Re-auction all unsold (${v.progress.unsold})</button></div>` : ''}
      <p class="muted small">${st === 'setup' ? 'Start needs players and at least two teams with approved owners.' : 'The server decides the winner when the countdown ends; every manual action is written to the audit log.'}</p>`;
  }

  function refreshBidBox() {
    const v = S.view;
    const a = v.auction;
    const mine = v.teams.find((x) => x.mine);
    const st = v.tournament.status;
    const leading = a.leader && mine && a.leader.id === mine.id;
    const can = st === 'live' && a.player && !leading;
    $('#bidInfo').innerHTML = `<p class="muted">${!a.player ? 'Waiting for a player.' : st !== 'live' ? 'Bidding is paused.' : leading ? 'You have the highest bid.' : `Next bid: <b>${money(a.nextMinBid)}</b> (increment ${money(v.tournament.settings.minIncrement)})`}</p>`;
    const q = $('#quickBid');
    q.disabled = !can;
    q.textContent = can ? `Bid ${money(a.nextMinBid)}` : leading ? 'You lead' : 'Bid';
    q.dataset.amount = a.nextMinBid || '';
    $('#bidForm button.ghost').disabled = !can;
  }

  function playerCard(p, big = false) {
    return `<div class="player${big ? ' big' : ''}">
      ${photo(p.photo, p.name, big ? 'xl' : '')}
      <div class="pinfo">
        <h2>${esc(p.name)}</h2>
        <div class="tags"><span class="tag role">${esc(p.role)}</span><span class="tag">${esc(p.country)}</span><span class="tag">Category ${esc(p.category)}</span></div>
        <dl class="facts"><dt>Age</dt><dd>${esc(p.age)}</dd><dt>Batting</dt><dd>${esc(p.battingStyle)}</dd><dt>Bowling</dt><dd>${esc(p.bowlingStyle)}</dd><dt>Base price</dt><dd>${money(p.basePrice)}</dd><dt>Player ID</dt><dd>${esc(p.playerId)}</dd></dl>
      </div>
    </div>`;
  }

  const squadList = (squad) => (squad && squad.length
    ? `<ul class="squad">${squad.map((p) => `<li>${photo(p.photo, p.name, 'xs')}<span>${esc(p.name)}<span class="muted small"> · ${esc(p.role)}</span></span><b>${money(p.price)}</b></li>`).join('')}</ul>`
    : '<p class="muted small">No players bought yet.</p>');

  function teamsTable(teams) {
    const v = S.view;
    const visible = teams.some((t) => t.remainingBudget !== undefined && !t.mine);
    return `<div class="table-wrap"><table><thead><tr><th scope="col">Team</th>${visible || v.role === 'owner' ? '<th scope="col">Left</th><th scope="col">Spent</th><th scope="col">Players</th><th scope="col">Roles</th>' : ''}${v.role === 'organizer' ? '<th scope="col">Owner</th>' : ''}</tr></thead><tbody>
      ${teams.map((t) => `<tr class="${t.mine ? 'mine' : ''}"><td>${photo(t.logo, t.name, 'logo xs')} ${esc(t.name)}</td>${visible || v.role === 'owner' ? (t.remainingBudget !== undefined
        ? `<td><b>${money(t.remainingBudget)}</b><span class="mini-bar"><span data-w="${Math.round((t.remainingBudget / t.initialBudget) * 100)}"></span></span></td><td>${money(t.spent)}</td><td>${t.count}</td><td class="small">${Object.entries(t.roles).map(([r, n]) => `${esc(r)} ${n}`).join(', ') || '–'}</td>`
        : '<td colspan="4" class="muted small">Hidden by the organizer</td>') : ''}${v.role === 'organizer' ? `<td class="small">${t.owner ? esc(t.owner.name) : '<span class="muted">No owner yet</span>'}</td>` : ''}</tr>`).join('')}
    </tbody></table></div>`;
  }

  // Countdown display. The server's clock decides; this only shows the time left on it.
  function tickCountdown() {
    const v = S.view;
    if (!v) return;
    const a = v.auction;
    const els = $$('#countdown, #pcountdown');
    if (!els.length) return;
    let text = '–';
    let frac = 0;
    let urgent = false;
    if (a.player && a.endsAt) {
      const left = Math.max(0, a.endsAt - (Date.now() + S.offset));
      text = String(Math.ceil(left / 1000));
      frac = left / (v.tournament.settings.countdownSeconds * 1000);
      urgent = left <= 5000;
    } else if (a.player && a.pausedRemainingMs !== null) {
      text = 'Paused';
      frac = a.pausedRemainingMs / (v.tournament.settings.countdownSeconds * 1000);
    }
    for (const el of els) {
      el.textContent = text;
      el.classList.toggle('urgent', urgent);
      el.style.setProperty('--frac', String(Math.min(1, frac)));
    }
  }
  setInterval(tickCountdown, 200);

  function showStamp(event) {
    const el = $('#stamp');
    el.className = `stamp ${event.type}`;
    el.innerHTML = event.type === 'sold'
      ? `<b>SOLD</b><span>${esc(event.player.name)}</span><span>to ${esc(event.team.name)} for ${money(event.price)}</span>`
      : `<b>UNSOLD</b><span>${esc(event.player.name)}</span>`;
    el.hidden = false;
    clearTimeout(showStamp.t);
    showStamp.t = setTimeout(() => (el.hidden = true), 3200);
  }

  // ---------- presentation ----------
  function renderPresent() {
    const v = S.view;
    document.body.classList.add('presenting');
    const a = v.auction;
    const p = a.player;
    const pr = v.progress;
    const done = pr.total ? Math.round(((pr.sold + pr.unsold) / pr.total) * 100) : 0;
    app.innerHTML = `<div class="present">
      <header class="p-head">${photo(v.tournament.logo, v.tournament.name, 'logo')}<h1>${esc(v.tournament.name)}</h1><span class="pill ${esc(v.tournament.status)}">${esc(STATUS[v.tournament.status])}</span><a class="btn ghost small" href="#/t/${esc(v.tournament.id)}">Exit</a></header>
      ${p ? `<div class="p-main">
        <div class="p-photo">${photo(p.photo, p.name, 'xxl')}</div>
        <div class="p-info">
          <p class="p-lot">Lot ${a.lotNo}</p>
          <h2 class="p-name">${esc(p.name)}</h2>
          <div class="tags"><span class="tag role">${esc(p.role)}</span><span class="tag">${esc(p.country)}</span><span class="tag">Category ${esc(p.category)}</span><span class="tag">Age ${esc(p.age)}</span></div>
          <p class="p-styles">${esc(p.battingStyle)} · ${esc(p.bowlingStyle)}</p>
          <div class="p-bid">
            <div><span class="label">Base price</span><b>${money(p.basePrice)}</b></div>
            <div><span class="label">Current bid</span><b class="p-amount">${a.currentBid !== null ? money(a.currentBid) : '—'}</b></div>
            <div><span class="label">Highest bidder</span><b>${a.leader ? `${photo(a.leader.logo, a.leader.name, 'logo xs')} ${esc(a.leader.name)}` : 'No bids yet'}</b></div>
          </div>
        </div>
        <div class="p-clock"><span class="countdown ring" id="pcountdown">–</span></div>
      </div>` : `<div class="p-wait"><div class="icon" aria-hidden="true">🏏</div><h2>${v.tournament.status === 'ended' ? 'Auction complete' : v.tournament.status === 'setup' ? 'Starting soon' : 'Next player coming up'}</h2></div>`}
      <footer class="p-foot">
        <div class="bar"><span data-w="${done}"></span></div>
        <div class="progress-row"><span><b>${pr.sold}</b> sold</span><span><b>${pr.unsold}</b> unsold</span><span><b>${pr.pending + pr.onBlock}</b> remaining</span></div>
        ${v.teams[0] && v.teams[0].remainingBudget !== undefined ? `<div class="p-teams">${v.teams.map((t) => `<div class="p-team${a.leader && a.leader.id === t.id ? ' lead' : ''}">${photo(t.logo, t.name, 'logo xs')}<span>${esc(t.name)}</span><b>${money(t.remainingBudget)}</b><span class="muted">${t.count} player${t.count === 1 ? "" : "s"}</span></div>`).join('')}</div>` : ''}
      </footer>
    </div>`;
    tickCountdown();
  }

  // ---------- teams tab ----------
  function renderTeamsTab() {
    const v = S.view;
    $('#tbody').innerHTML = `<div class="team-cards">${v.teams.map((t) => `<section class="card team-card${t.mine ? ' mine' : ''}">
      <h2>${photo(t.logo, t.name, 'logo')} ${esc(t.name)}${t.mine ? ' <span class="tag">Your team</span>' : ''}</h2>
      ${t.remainingBudget !== undefined ? `<div class="kv"><span>Budget left</span><b>${money(t.remainingBudget)}</b><span>Spent</span><b>${money(t.spent)}</b><span>Players</span><b>${t.count}</b>${t.overseas !== null ? `<span>Overseas</span><b>${t.overseas}</b>` : ''}<span>Roles</span><b class="small">${Object.entries(t.roles).map(([r, n]) => `${esc(r)} ${n}`).join(', ') || '–'}</b></div>${squadList(t.squad)}` : '<p class="muted">The organizer has hidden other teams\' budgets and squads.</p>'}
    </section>`).join('')}</div>`;
  }

  // ---------- players tab ----------
  async function loadPlayers() {
    S.players = (await api('GET', `/tournaments/${encodeURIComponent(S.tid)}/players`)).players;
  }

  async function renderPlayersTab() {
    const v = S.view;
    const body = $('#tbody');
    if (!S.players) {
      body.innerHTML = '<p class="muted">Loading players…</p>';
      try { await loadPlayers(); } catch (err) { body.innerHTML = `<p class="error">${esc(err.message)}</p>`; return; }
      if (!$('#tbody') || S.tab !== 'players') return;
    }
    const org = v.role === 'organizer';
    const st = v.tournament.status;
    const editable = org && (st === 'setup' || st === 'paused');
    const teamName = new Map(v.teams.map((t) => [t.id, t.name]));
    const groups = org ? [['All players', S.players]] : [
      ['Sold', S.players.filter((p) => p.status === 'sold')],
      ['Unsold', S.players.filter((p) => p.status === 'unsold')],
      ['Still to come', S.players.filter((p) => p.status === 'pending' || p.status === 'on_block')],
    ];
    $('#tbody').innerHTML = `${org ? importPanel() : ''}
      ${groups.map(([label, list]) => `<section class="card"><h2>${esc(label)} <span class="count">${list.length}</span></h2>
        ${list.length ? `<div class="table-wrap"><table class="players"><thead><tr><th scope="col">Player</th><th scope="col">Role</th><th scope="col">Country</th><th scope="col">Age</th><th scope="col">Batting</th><th scope="col">Bowling</th><th scope="col">Cat.</th><th scope="col">Base</th><th scope="col">Status</th>${editable ? '<th scope="col"><span class="sr">Actions</span></th>' : ''}</tr></thead><tbody>
        ${list.map((p) => `<tr><td class="pcell">${photo(p.photo, p.name, 'xs')}<span>${esc(p.name)}<span class="muted small"> ${esc(p.playerId)}</span></span></td><td>${esc(p.role)}</td><td>${esc(p.country)}</td><td>${esc(p.age)}</td><td class="small">${esc(p.battingStyle)}</td><td class="small">${esc(p.bowlingStyle)}</td><td>${esc(p.category)}</td><td>${money(p.basePrice)}</td>
          <td>${p.status === 'sold' ? `<span class="pill live">Sold</span> <span class="small">${esc(teamName.get(p.soldTeamId) || '')} ${money(p.soldPrice)}</span>${org && st !== 'setup' ? ` <button class="link" data-reverse="${p.id}">Reverse</button>` : ''}` : `<span class="pill ${esc(p.status)}">${esc({ pending: 'Waiting', on_block: 'On the block', unsold: 'Unsold' }[p.status])}</span>`}</td>
          ${editable ? `<td class="nowrap">${['pending', 'unsold'].includes(p.status) ? `<button class="link" data-edit="${p.id}">Edit</button> <button class="link" data-photo="${p.id}">Photo</button> <button class="link danger" data-remove="${p.id}">Remove</button>` : ''}</td>` : ''}</tr>`).join('')}
        </tbody></table></div>` : '<p class="muted">None.</p>'}</section>`).join('')}`;
    if (org && S.preview) renderPreview();
  }

  function importPanel() {
    const v = S.view;
    const st = v.tournament.status;
    if (st !== 'setup') {
      return `<section class="card"><h2>Player list</h2><p class="muted">${st === 'paused' ? 'The auction is paused: you can edit waiting and unsold players. Each change asks for a reason, which goes to the audit log.' : 'The player list is frozen while the auction runs. Pause the auction to make a controlled change.'}</p></section>`;
    }
    return `<section class="card"><h2>Import players</h2>
      <p class="muted">Choose where this tournament's players come from. The two sources are never mixed.</p>
      <div class="sources">
        <div class="source"><h3>Your own players</h3><p class="small muted">CSV, Excel (.xlsx) or JSON, up to 5 MB and 2000 players. Columns: Player ID, Player Name, Photo URL (optional), Country, Age, Playing Role, Batting Style, Bowling Style, Base Price, Player Category.</p>
          <div class="row"><a class="btn ghost" href="/api/auction/template.csv" download>Download CSV template</a>
          <label class="btn file">Upload file<input type="file" id="dataFile" accept=".csv,.xlsx,.json,text/csv,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"></label>
          <select id="importMode" aria-label="Import mode"><option value="replace">Replace current list</option><option value="append">Add to current list</option></select></div>
        </div>
        <div class="source"><h3>International demonstration players</h3><p class="small muted">A small set of international players (data from the Cricbuzz API), for trying the system out. Base price and category come from this tournament's settings. Replaces the current list.</p>
          <button class="btn ghost" id="loadDemo">Use demonstration players</button></div>
      </div>
      <div id="preview"></div></section>`;
  }

  const FIELDS = [['player_id', 'Player ID'], ['name', 'Name'], ['photo', 'Photo URL'], ['country', 'Country'], ['age', 'Age'], ['role', 'Role'], ['batting_style', 'Batting'], ['bowling_style', 'Bowling'], ['base_price', 'Base price'], ['category', 'Category']];

  function renderPreview() {
    const box = $('#preview');
    if (!box || !S.preview) return;
    const rows = S.preview.rows;
    const bad = rows.filter((r) => r.errors.length).length;
    box.innerHTML = `<h3>Review ${rows.length} player(s) <span class="pill ${bad ? 'rejected' : 'live'}">${bad ? `${bad} with errors` : 'All valid'}</span></h3>
      <p class="muted small">Edit any cell, then check again. Nothing is saved until you import.</p>
      <div class="row"><button class="btn ghost" id="recheck">Check again</button>${bad ? '<button class="btn ghost" id="dropInvalid">Remove rows with errors</button>' : ''}<button class="btn" id="confirmImport"${bad ? ' disabled' : ''}>Import ${rows.length} players</button><button class="btn ghost" id="cancelImport">Cancel</button></div>
      <div class="table-wrap preview"><table><thead><tr><th scope="col">#</th>${FIELDS.map(([, l]) => `<th scope="col">${esc(l)}</th>`).join('')}<th scope="col"><span class="sr">Remove</span></th></tr></thead><tbody>
      ${rows.map((r, i) => {
        const errs = new Map(r.errors.map((e) => [e.field, e.message]));
        return `<tr class="${r.errors.length ? 'bad' : ''}"><td>${r.row}</td>${FIELDS.map(([f]) => `<td${errs.has(f) ? ' class="cell-bad"' : ''}><input data-i="${i}" data-f="${f}" value="${esc(r.player[f] ?? '')}" aria-label="${esc(f)} row ${r.row}"${errs.has(f) ? ` aria-invalid="true" title="${esc(errs.get(f))}"` : ''}></td>`).join('')}<td><button class="link danger" data-drop="${i}" aria-label="Remove row ${r.row}">✕</button></td></tr>
        ${r.errors.length ? `<tr class="errline"><td></td><td colspan="${FIELDS.length + 1}">${r.errors.map((e) => esc(e.message)).join(' ')}</td></tr>` : ''}`;
      }).join('')}</tbody></table></div>`;
  }

  // ---------- setup tab ----------
  function renderSetupTab() {
    const v = S.view;
    $('#tbody').innerHTML = `<div class="grid2">
      <section class="card"><h2>Settings</h2>${settingsForm(v.tournament)}</section>
      <div>
        <section class="card"><h2>Tournament logo</h2><div class="row">${photo(v.tournament.logo, v.tournament.name, 'logo lg')}<button class="btn ghost" data-image="tournament">Upload logo</button></div>
          <p class="muted small">PNG, JPEG or WebP, up to 2 MB.</p></section>
        <section class="card"><h2>Share with owners and viewers</h2><p>Join code: <b class="code big-code">${esc(v.tournament.joinCode)}</b></p><p class="muted small">Owners and viewers sign up on this page, then enter the code.</p></section>
        <section class="card"><h2>Teams</h2><div id="teamsSetup"></div></section>
      </div>
    </div>`;
    refreshSetupTeams();
  }

  function refreshSetupTeams() {
    const v = S.view;
    const box = $('#teamsSetup');
    if (!box) return;
    const setup = v.tournament.status === 'setup';
    box.innerHTML = `<ul class="teams-setup">${v.teams.map((t) => `<li>${photo(t.logo, t.name, 'logo xs')}<span><b>${esc(t.name)}</b><span class="muted small"> ${t.owner ? `Owner: ${esc(t.owner.name)}` : 'No owner yet'} · Budget ${money(t.initialBudget)}</span></span>
      <span class="nowrap"><button class="link" data-team-edit="${t.id}">Rename${setup ? ' / budget' : ''}</button> <button class="link" data-image="team" data-target="${t.id}">Logo</button></span></li>`).join('')}</ul>`;
  }

  // ---------- registrations tab ----------
  async function renderRegistrationsTab() {
    const v = S.view;
    if (!S.regs) {
      $('#tbody').innerHTML = '<p class="muted">Loading…</p>';
      try { S.regs = (await api('GET', `/tournaments/${encodeURIComponent(S.tid)}/registrations`)).registrations; } catch (err) { toast(err.message); return; }
      if (S.tab !== 'registrations') return;
    }
    const free = v.teams.filter((t) => !t.owner);
    const teamName = new Map(v.teams.map((t) => [t.id, t.name]));
    const block = (title, list, pending) => `<section class="card"><h2>${esc(title)} <span class="count">${list.length}</span></h2>${list.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Team name / details</th><th scope="col">${pending ? 'Decision' : 'Team'}</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td>${esc(r.name)}<br><span class="muted small">${esc(r.email)}</span></td><td>${esc(ROLE_LABEL[r.role])}</td><td>${esc(r.teamName || '')}<br><span class="muted small">${esc(r.details)}</span></td>
        <td>${pending ? `<div class="row">${r.role === 'owner' ? `<select data-team-for="${r.id}" aria-label="Team for ${esc(r.name)}">${free.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>` : ''}<button class="btn small" data-approve="${r.id}"${r.role === 'owner' && (!free.length || v.tournament.status !== 'setup') ? ' disabled' : ''}>Approve</button><button class="btn small ghost danger" data-reject="${r.id}">Reject</button></div>${r.role === 'owner' && !free.length ? '<span class="muted small">Every team already has an owner.</span>' : ''}` : esc(r.teamId ? teamName.get(r.teamId) || '' : '–')}</td></tr>`).join('')}
    </tbody></table></div>` : '<p class="muted">None.</p>'}</section>`;
    $('#tbody').innerHTML = block('Waiting for approval', S.regs.filter((r) => r.status === 'pending'), true)
      + block('Approved', S.regs.filter((r) => r.status === 'approved'), false)
      + block('Rejected', S.regs.filter((r) => r.status === 'rejected'), false);
  }

  // ---------- history and audit ----------
  async function renderHistoryTab() {
    const v = S.view;
    let h;
    try { h = await api('GET', `/tournaments/${encodeURIComponent(S.tid)}/history`); } catch (err) { toast(err.message); return; }
    if (S.tab !== 'history' || !$('#tbody')) return;
    const f = S.historyFilter;
    const bids = h.bids.filter((b) => f === 'all' || (f === 'mine' ? b.teamId === h.myTeamId : String(b.teamId) === f));
    $('#tbody').innerHTML = `<div class="grid2">
      <section class="card"><h2>Bids <span class="count">${bids.length}</span></h2>
        <div class="row"><label>Show <select id="histFilter"><option value="all">All teams</option>${h.myTeamId ? `<option value="mine"${f === 'mine' ? ' selected' : ''}>My team</option>` : ''}${v.teams.map((t) => `<option value="${t.id}"${f === String(t.id) ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
        ${v.role === 'organizer' ? `<a class="btn ghost small" href="/api/auction/tournaments/${esc(S.tid)}/export/players.csv">Export results (CSV)</a><a class="btn ghost small" href="/api/auction/tournaments/${esc(S.tid)}/export/teams.csv">Export team budgets (CSV)</a>` : ''}</div>
        ${bids.length ? `<div class="table-wrap"><table><thead><tr><th scope="col">Time</th><th scope="col">Lot</th><th scope="col">Player</th><th scope="col">Team</th><th scope="col">Bid</th></tr></thead><tbody>${bids.map((b) => `<tr class="${b.teamId === h.myTeamId ? 'mine' : ''}"><td class="small">${fmtTime(b.at)}</td><td>${b.lotNo}</td><td>${esc(b.player)}</td><td>${esc(b.team)}</td><td><b>${money(b.amount)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No bids.</p>'}
      </section>
      <section class="card"><h2>Results</h2>${h.results.length ? `<ol class="results">${h.results.map((r) => `<li><span class="pill ${r.action === 'player_sold' ? 'live' : r.action === 'player_unsold' ? 'unsold' : 'paused'}">${esc({ player_sold: 'Sold', player_unsold: 'Unsold', sale_reversed: 'Sale reversed', lot_withdrawn: 'Withdrawn' }[r.action])}</span> <b>${esc(r.details.player || '')}</b>${r.details.team ? ` to ${esc(r.details.team)}` : ''}${r.details.price ? ` for ${money(r.details.price)}` : ''}${r.details.reason ? ` <span class="muted small">(${esc(r.details.reason)})</span>` : ''} <time class="muted small">${fmtTime(r.at)}</time></li>`).join('')}</ol>` : '<p class="muted">Nothing sold or unsold yet.</p>'}</section>
    </div>`;
  }

  async function renderAuditTab() {
    let entries;
    try { entries = (await api('GET', `/tournaments/${encodeURIComponent(S.tid)}/audit`)).entries; } catch (err) { toast(err.message); return; }
    if (S.tab !== 'audit') return;
    $('#tbody').innerHTML = `<section class="card"><h2>Audit log <span class="count">${entries.length}</span></h2><p class="muted small">Every important action, kept permanently: who did it, when, and the details.</p>
      <div class="table-wrap"><table><thead><tr><th scope="col">Time</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">Details</th></tr></thead><tbody>
      ${entries.map((e) => `<tr><td class="small nowrap">${esc(new Date(e.at).toLocaleString())}</td><td>${esc(e.user || 'System')}</td><td>${esc(e.action.replace(/_/g, ' '))}</td><td class="small"><code>${esc(JSON.stringify(e.details))}</code></td></tr>`).join('')}
      </tbody></table></div></section>`;
  }

  // ---------- actions ----------
  const tpath = (p = '') => `/tournaments/${encodeURIComponent(S.tid)}${p}`;
  const busy = async (btn, fn) => {
    if (btn) btn.disabled = true;
    try { await fn(); } catch (err) { toast(err.message); } finally { if (btn && btn.isConnected) btn.disabled = false; }
  };

  async function uploadImage(kind, targetId) {
    const v = S.view;
    const fields = [{ name: 'file', label: 'Image (PNG, JPEG or WebP, up to 2 MB)', type: 'file', accept: 'image/png,image/jpeg,image/webp', required: true }];
    if (kind === 'player' && v.tournament.status === 'paused') fields.push({ name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true });
    const r = await dialog('Upload image', fields, { submit: 'Upload' });
    if (!r || !r.file) return;
    if (r.file.size > 2 * 1024 * 1024) return toast('Images can be at most 2 MB.');
    await api('POST', tpath('/images'), { kind, targetId, image: await fileToBase64(r.file), reason: r.reason });
    S.players = null;
    toast('Image saved.', 'ok');
    if (S.tab === 'players') renderPlayersTab();
  }

  async function control(act, btn) {
    const body = {};
    if (act === 'end' && !confirm('End the auction? Any player on the block will be withdrawn, and bidding stops for good.')) return;
    if (['withdraw'].includes(act)) {
      body.reason = await askReason('Withdraw this player', 'The player goes back to the waiting list; the bids stay in the history.');
      if (!body.reason) return;
    }
    if (['sell-now', 'unsold-now'].includes(act)) {
      body.reason = await askReason(act === 'sell-now' ? 'Sell to the highest bidder now' : 'Mark this player unsold now', 'This closes bidding before the countdown ends.');
      if (!body.reason) return;
    }
    let path = act;
    if (act === 'pick') {
      body.playerId = $('#pick').value;
      if (!body.playerId) return toast('Choose a player first.');
      path = 'next';
    }
    await busy(btn, async () => {
      await api('POST', tpath(`/auction/${path}`), body);
      if (['next', 'pick', 'reauction-unsold'].includes(act)) S.players = null;
      if (act === 'reauction-unsold' || act === 'pick' || act === 'next') { await loadPlayers(); refreshAuction(); }
    });
  }

  async function placeBid(amount, btn) {
    const v = S.view;
    if (!v.auction.player) return;
    const value = Number(String(amount).replace(/[,\s₹]/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0) return toast('Enter the amount in rupees, e.g. 250000.');
    await busy(btn, () => new Promise((resolve) => {
      const payload = { tournamentId: S.tid, playerId: v.auction.player.id, amount: value };
      const done = (res) => { if (res && res.error) toast(res.error); else { $('#bidAmount').value = ''; } resolve(); };
      if (S.socket && S.socket.connected) S.socket.emit('bid', payload, done);
      else api('POST', tpath('/bid'), payload).then(() => done(), (err) => done({ error: err.message }));
    }));
  }

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('button, [data-login-role]');
    if (!t) return;
    if (t.id === 'logout') {
      await api('POST', '/logout').catch(() => {});
      S.me = null;
      if (S.socket) { S.socket.close(); S.socket = null; }
      location.hash = '#/';
      await loadMe();
      return route();
    }
    if (t.dataset.loginRole) {
      $$('[data-login-role]').forEach((b) => b.setAttribute('aria-selected', String(b === t)));
      $('#loginForm [name="role"]').value = t.dataset.loginRole;
      $('#loginBtn').textContent = `Log in as ${ROLE_LABEL[t.dataset.loginRole].toLowerCase()}`;
      return;
    }
    if (t.dataset.act) return control(t.dataset.act, t);
    if (t.id === 'quickBid') return placeBid(t.dataset.amount, t);
    if (t.dataset.image) return busy(t, () => uploadImage(t.dataset.image, t.dataset.target));
    if (t.id === 'loadDemo') {
      if (!confirm('Replace this tournament\'s player list with the international demonstration players?')) return;
      return busy(t, async () => {
        const r = await api('POST', tpath('/players/demo'));
        toast(`${r.imported} demonstration players loaded.`, 'ok');
        S.players = null; S.preview = null;
        renderPlayersTab();
      });
    }
    if (t.id === 'recheck' || t.id === 'dropInvalid' || t.id === 'confirmImport' || t.id === 'cancelImport' || t.dataset.drop !== undefined) {
      if (t.id === 'cancelImport') { S.preview = null; $('#preview').innerHTML = ''; return; }
      if (t.dataset.drop !== undefined) { S.preview.rows.splice(Number(t.dataset.drop), 1); return renderPreview(); }
      if (t.id === 'dropInvalid') { S.preview.rows = S.preview.rows.filter((r) => !r.errors.length); return renderPreview(); }
      const players = S.preview.rows.map((r) => r.player);
      if (t.id === 'recheck') {
        return busy(t, async () => {
          S.preview = await api('POST', tpath('/players/preview'), { format: 'json', content: JSON.stringify(players), mode: $('#importMode').value });
          renderPreview();
        });
      }
      return busy(t, async () => {
        try {
          const r = await api('POST', tpath('/players/import'), { players, mode: $('#importMode').value });
          toast(`${r.imported} players imported.`, 'ok');
          S.preview = null; S.players = null;
          renderPlayersTab();
        } catch (err) {
          if (err.details) { S.preview = await api('POST', tpath('/players/preview'), { format: 'json', content: JSON.stringify(players), mode: $('#importMode').value }); renderPreview(); }
          throw err;
        }
      });
    }
    if (t.dataset.edit) return editPlayer(Number(t.dataset.edit));
    if (t.dataset.photo) return busy(t, () => uploadImage('player', t.dataset.photo));
    if (t.dataset.remove) {
      const p = S.players.find((x) => x.id === Number(t.dataset.remove));
      let reason = '';
      if (S.view.tournament.status === 'paused') { reason = await askReason(`Remove ${p.name}`); if (!reason) return; } else if (!confirm(`Remove ${p.name}?`)) return;
      return busy(t, async () => { await api('DELETE', tpath(`/players/${p.id}`), { reason }); S.players = null; renderPlayersTab(); });
    }
    if (t.dataset.reverse) {
      const reason = await askReason('Reverse this sale', 'The team gets its money back and the player becomes unsold.');
      if (!reason) return;
      return busy(t, async () => { await api('POST', tpath('/auction/reverse-sale'), { playerId: Number(t.dataset.reverse), reason }); S.players = null; renderPlayersTab(); });
    }
    if (t.dataset.approve || t.dataset.reject) {
      const id = t.dataset.approve || t.dataset.reject;
      const sel = $(`[data-team-for="${id}"]`);
      return busy(t, async () => {
        await api('POST', tpath(`/registrations/${id}/${t.dataset.approve ? 'approve' : 'reject'}`), t.dataset.approve ? { teamId: sel ? Number(sel.value) : undefined } : {});
        S.regs = null;
        renderRegistrationsTab();
      });
    }
    if (t.dataset.teamEdit) {
      const team = S.view.teams.find((x) => x.id === Number(t.dataset.teamEdit));
      const setup = S.view.tournament.status === 'setup';
      const r = await dialog(`Edit ${team.name}`, [{ name: 'name', label: 'Team name', value: team.name, required: true }, ...(setup ? [{ name: 'budget', label: 'Budget (e.g. 50 lakh)', value: team.initialBudget, required: true }] : [])]);
      if (!r) return;
      return busy(t, async () => { await api('PATCH', tpath(`/teams/${team.id}`), setup ? r : { name: r.name }); toast('Team saved.', 'ok'); });
    }
  });

  async function editPlayer(id) {
    const p = S.players.find((x) => x.id === id);
    const paused = S.view.tournament.status === 'paused';
    const r = await dialog(`Edit ${p.name}`, [
      { name: 'player_id', label: 'Player ID', value: p.playerId, required: true },
      { name: 'name', label: 'Name', value: p.name, required: true },
      { name: 'photo', label: 'Photo URL (https://, optional)', value: p.photo && p.photo.startsWith('https://') ? p.photo : '' },
      { name: 'country', label: 'Country', value: p.country, required: true },
      { name: 'age', label: 'Age', type: 'number', value: p.age, required: true },
      { name: 'role', label: 'Playing role', type: 'select', value: p.role, options: ['Batsman', 'Bowler', 'All-rounder', 'Wicketkeeper'].map((x) => ({ value: x, label: x })) },
      { name: 'batting_style', label: 'Batting style', value: p.battingStyle, required: true },
      { name: 'bowling_style', label: 'Bowling style', value: p.bowlingStyle, required: true },
      { name: 'base_price', label: 'Base price', value: p.basePrice, required: true },
      { name: 'category', label: 'Category', value: p.category, required: true },
      ...(paused ? [{ name: 'reason', label: 'Reason (kept in the audit log)', type: 'textarea', required: true }] : []),
    ]);
    if (!r) return;
    if (!r.photo && p.photo && !p.photo.startsWith('https://')) delete r.photo; // keep an uploaded photo
    try {
      await api('PATCH', tpath(`/players/${id}`), r);
      toast('Player saved.', 'ok');
      S.players = null;
      renderPlayersTab();
    } catch (err) { toast(err.message); }
  }

  document.addEventListener('submit', async (e) => {
    const form = e.target;
    if (form.method === 'dialog') return;
    e.preventDefault();
    const btn = form.querySelector('button:not([type]), button[type="submit"]');
    const f = new FormData(form);
    if (form.id === 'loginForm') {
      return busy(btn, async () => {
        const want = f.get('role');
        const r = await api('POST', '/login', { email: f.get('email'), password: f.get('password') });
        if (r.user.role !== want) {
          await api('POST', '/logout');
          throw new Error(`This is a ${ROLE_LABEL[r.user.role].toLowerCase()} account. Choose "${ROLE_LABEL[r.user.role]} login".`);
        }
        await loadMe();
        route();
      });
    }
    if (form.id === 'registerForm') {
      return busy(btn, async () => {
        await api('POST', '/register', { role: f.get('role'), name: f.get('name'), email: f.get('email'), password: f.get('password') });
        await loadMe();
        route();
      });
    }
    if (form.id === 'joinForm') {
      return busy(btn, async () => {
        const r = await api('POST', '/join', { code: f.get('code'), teamName: f.get('teamName') || undefined, details: f.get('details') || '' });
        toast(r.status === 'approved' ? 'You are in. Opening the auction…' : 'Request sent. The organizer will review it.', 'ok');
        await loadMe();
        if (r.status === 'approved') location.hash = `#/t/${r.tournamentId}`; else renderHome();
      });
    }
    if (form.id === 'settingsForm') {
      return busy(btn, async () => {
        const body = readSettingsForm(form);
        if (form.dataset.mode === 'create') {
          const r = await api('POST', '/tournaments', body);
          await loadMe();
          location.hash = `#/t/${r.id}/setup`;
        } else {
          await api('PATCH', tpath(''), body);
          toast('Settings saved.', 'ok');
        }
      });
    }
    if (form.id === 'bidForm') return placeBid($('#bidAmount').value, btn);
  });

  document.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.id === 'histFilter') { S.historyFilter = t.value; return renderHistoryTab(); }
    if (t.dataset.i !== undefined && S.preview) { S.preview.rows[Number(t.dataset.i)].player[t.dataset.f] = t.value; return; }
    if (t.id === 'dataFile' && t.files[0]) {
      const file = t.files[0];
      t.value = '';
      const ext = file.name.split('.').pop().toLowerCase();
      if (!['csv', 'xlsx', 'json'].includes(ext)) return toast('Choose a .csv, .xlsx or .json file.');
      if (file.size > 5 * 1024 * 1024) return toast('The file is larger than 5 MB.');
      try {
        const content = ext === 'xlsx' ? await fileToBase64(file) : await file.text();
        S.preview = await api('POST', tpath('/players/preview'), { format: ext, content, mode: $('#importMode').value });
        renderPreview();
      } catch (err) { toast(err.message); }
    }
  });

  window.addEventListener('hashchange', route);
  loadMe().then(route).catch((err) => { app.innerHTML = `<div class="card center"><h1>Something went wrong</h1><p>${esc(err.message)}</p></div>`; });
})();
