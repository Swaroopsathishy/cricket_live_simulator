// DOM-free logic shared by the page (window.LiveCore) and the Node tests (require): rendering and fetching.
(() => {
  'use strict';

  const ROUTES = {
    home: { title: 'All matches', sub: "Live and today's matches in every category", source: 'live' },
    live: { title: 'Live now', sub: 'Matches currently in play', source: 'live', filter: (m) => m.isLive },
    // Category pages combine all three feeds, so a category with nothing in play still shows its fixtures and results.
    international: { title: 'International', sub: 'Live, upcoming and recent international matches', sources: ['live', 'upcoming', 'recent'], filter: (m) => m.category === 'international' },
    domestic: { title: 'Domestic', sub: 'Live, upcoming and recent domestic matches', sources: ['live', 'upcoming', 'recent'], filter: (m) => m.category === 'domestic' },
    league: { title: 'Leagues', sub: 'Live, upcoming and recent franchise league matches', sources: ['live', 'upcoming', 'recent'], filter: (m) => m.category === 'league' },
    women: { title: "Women's cricket", sub: "Live, upcoming and recent women's matches", sources: ['live', 'upcoming', 'recent'], filter: (m) => m.category === 'women' },
    recent: { title: 'Recent matches', sub: 'Recently completed matches', source: 'recent' },
    upcoming: { title: 'Upcoming matches', sub: 'Scheduled fixtures', source: 'upcoming' },
  };
  const CATEGORY_ORDER = ['international', 'league', 'domestic', 'women', 'other'];
  const CATEGORY_LABEL = { international: 'International', league: 'Leagues', domestic: 'Domestic', women: "Women's", other: 'Other' };
  const SOURCE_LABEL = { live: "Live & today's", upcoming: 'Upcoming', recent: 'Recent results' };
  const PHASE_ORDER = { live: 0, upcoming: 1, unknown: 2, finished: 3 };

  // Every value from the API goes through esc() before it reaches innerHTML.
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const has = (v) => v !== null && v !== undefined && v !== '';
  const val = (v) => (has(v) ? esc(v) : '–');

  function inningsText(i) {
    const wk = has(i.wickets) && i.wickets < 10 ? `/${i.wickets}` : '';
    const ov = has(i.overs) ? ` <span class="ov">(${esc(i.overs)} ov)</span>` : '';
    return `${esc(i.runs)}${esc(wk)}${i.declared ? 'd' : ''}${ov}`;
  }
  const scoreText = (innings) => (innings && innings.length ? innings.map(inningsText).join(' &amp; ') : '');

  function badge(phase) {
    if (phase === 'live') return '<span class="badge live"><span class="dot" aria-hidden="true"></span>Live</span>';
    if (phase === 'finished') return '<span class="badge finished">Result</span>';
    if (phase === 'upcoming') return '<span class="badge upcoming">Upcoming</span>';
    return '';
  }

  const fmtTime = (ms) => (has(ms) ? new Date(Number(ms)).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');

  function card(m) {
    const team = (t) => {
      const score = scoreText(t.innings);
      return `<div class="team"><span class="tname">${esc(t.name || t.short || 'TBC')}</span><span class="tscore${score ? '' : ' none'}">${score || (m.isLive ? 'Yet to bat' : '')}</span></div>`;
    };
    const desc = [m.description, m.format].filter(has).map(esc).join(' · ');
    const where = [m.venue.ground, m.venue.city].filter(has).map(esc).join(', ');
    const when = m.phase === 'upcoming' ? esc(fmtTime(m.startTime)) : '';
    const label = `${m.teams.map((t) => t.name || 'TBC').join(' vs ')}${m.status ? `, ${m.status}` : ''}`;
    return `<a class="card" href="#/match/${encodeURIComponent(m.id)}" aria-label="${esc(label)}">
      <div class="card-top"><span class="series" title="${esc(m.series)}">${esc(m.series || 'Match')}</span>${badge(m.phase)}</div>
      ${desc ? `<div class="card-desc">${desc}</div>` : ''}
      <div class="teams">${m.teams.map(team).join('')}</div>
      ${m.status ? `<p class="status${m.isLive ? ' live' : ''}">${esc(m.status)}</p>` : ''}
      ${where || when ? `<div class="card-foot"><span>${where}</span><span>${when}</span></div>` : ''}
    </a>`;
  }

  function stateBox({ icon, title, text, action, kind = '' }) {
    return `<div class="state ${kind}"><div class="icon" aria-hidden="true">${icon}</div><h2>${esc(title)}</h2><p>${esc(text)}</p>${action || ''}</div>`;
  }

  const groupHtml = (label, ms) => `<section class="group"><h2>${esc(label)}<span class="count">${ms.length}</span></h2><div class="grid">${ms.map(card).join('')}</div></section>`;

  // Category pages: one group per feed (live, upcoming, recent), filtered to the category.
  function renderSections(route, body, index) {
    const cfg = ROUTES[route.name];
    const html = body.sections.map(({ source, matches }) => {
      matches.forEach((m) => index.set(String(m.id), m));
      const ms = matches.filter(cfg.filter);
      if (source === 'live') ms.sort((a, b) => PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase]);
      return ms.length ? groupHtml(SOURCE_LABEL[source], ms) : '';
    }).join('');
    return html || stateBox({ icon: '🏏', title: 'No matches to show', text: `The data provider has no live, upcoming or recent ${cfg.title.toLowerCase()} matches right now.` });
  }

  function renderList(route, body, index = new Map()) {
    if (Array.isArray(body.sections)) return renderSections(route, body, index);
    const cfg = ROUTES[route.name];
    const all = Array.isArray(body.matches) ? body.matches : [];
    all.forEach((m) => index.set(String(m.id), m));
    const matches = cfg.filter ? all.filter(cfg.filter) : all;
    if (!matches.length) {
      const text = route.name === 'live'
        ? 'No match is in play at the moment. Check the upcoming fixtures or recent results.'
        : cfg.source === 'live'
          ? `The live feed has no ${cfg.title.toLowerCase()} matches right now.`
          : 'The data provider returned no matches for this list.';
      return stateBox({ icon: '🏏', title: 'No matches to show', text, action: route.name === 'upcoming' ? '<a class="btn ghost" href="#/recent">See recent results</a>' : '<a class="btn ghost" href="#/upcoming">See upcoming matches</a>' });
    }
    const groups = new Map(CATEGORY_ORDER.map((c) => [c, []]));
    matches.forEach((m) => (groups.get(m.category) || groups.get('other')).push(m));
    return [...groups]
      .filter(([, ms]) => ms.length)
      .map(([cat, ms]) => {
        if (cfg.source === 'live') ms.sort((a, b) => PHASE_ORDER[a.phase] - PHASE_ORDER[b.phase]);
        return groupHtml(CATEGORY_LABEL[cat], ms);
      })
      .join('');
  }

  function battingTable(inn, live) {
    if (!inn.batters.length) return '';
    const rows = inn.batters.map((b) => {
      const atCrease = live && b.notOut;
      const tags = `${b.captain ? '<span class="tag">c</span>' : ''}${b.keeper ? '<span class="tag">wk</span>' : ''}`;
      return `<tr class="${atCrease ? 'at-crease' : ''}"><td>${esc(b.name)}${atCrease ? '<span class="crease" title="At the crease"> *</span>' : ''}${tags}<span class="how">${esc(b.dismissal || '')}</span></td><td><b>${val(b.runs)}</b></td><td>${val(b.balls)}</td><td>${val(b.fours)}</td><td>${val(b.sixes)}</td><td>${val(b.strikeRate)}</td></tr>`;
    }).join('');
    return `<div class="table-wrap"><table><caption>Batting${live ? ' · * at the crease' : ''}</caption><thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function bowlingTable(inn) {
    if (!inn.bowlers.length) return '';
    // The current Cricbuzz scorecard format has no per-bowler no-balls/wides: drop columns with no data at all.
    const showNb = inn.bowlers.some((b) => has(b.noBalls));
    const showWd = inn.bowlers.some((b) => has(b.wides));
    const rows = inn.bowlers.map((b) => `<tr><td>${esc(b.name)}</td><td>${val(b.overs)}</td><td>${val(b.maidens)}</td><td>${val(b.runs)}</td><td><b>${val(b.wickets)}</b></td><td>${val(b.economy)}</td>${showNb ? `<td>${val(b.noBalls)}</td>` : ''}${showWd ? `<td>${val(b.wides)}</td>` : ''}</tr>`).join('');
    return `<div class="table-wrap"><table><caption>Bowling${inn.bowlingTeam ? ` · ${esc(inn.bowlingTeam)}` : ''}</caption><thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">M</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Econ</th>${showNb ? '<th scope="col">NB</th>' : ''}${showWd ? '<th scope="col">WD</th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  function extrasText(x) {
    if (!x) return '';
    const parts = [['b', x.byes], ['lb', x.legByes], ['w', x.wides], ['nb', x.noBalls], ['p', x.penalty]].filter(([, v]) => has(v)).map(([k, v]) => `${k} ${esc(v)}`);
    return `${has(x.total) ? esc(x.total) : ''}${parts.length ? ` (${parts.join(', ')})` : ''}`;
  }

  // m: the match from the lists (teams, venue), if known. back: the link for "Back to matches".
  function renderMatch(route, body, m, back = '#/home') {
    const sc = body.scorecard || {};
    const innings = Array.isArray(sc.innings) ? sc.innings : [];
    const live = !sc.isComplete && (m ? m.isLive : true);

    // The scorecard may name a side by its full name in one innings and its short code in another
    // (e.g. "England Lions", then "ENGA"): map both to the team's full name from the match list.
    if (m) innings.forEach((i) => {
      const t = m.teams.find((x) => x.name && [i.battingTeam, i.battingTeamShort].some((n) => has(n) && (n === x.name || n === x.short)));
      if (t) i.battingTeam = t.name;
    });
    const names = sc.teams && sc.teams.length ? sc.teams : m ? m.teams.map((t) => t.name).filter(has) : [...new Set(innings.map((i) => i.battingTeam).filter(has))];
    // Miniscore (live matches only): fresher totals than the scorecard, plus the batters and bowlers in action.
    const ms = live && sc.live ? sc.live : null;
    const fresh = new Map(ms ? ms.innings.map((i) => [i.id, i]) : []);
    const totals = (i) => (fresh.has(i.id) ? { ...i, ...fresh.get(i.id) } : i);
    // The current scorecard format names only the batting side: the other of the two teams is bowling.
    if (names.length === 2) innings.forEach((i) => { if (!i.bowlingTeam && names.includes(i.battingTeam)) i.bowlingTeam = names.find((n) => n !== i.battingTeam); });
    const teamLine = (name, idx) => {
      const own = innings.filter((i) => i.battingTeam === name);
      const score = own.length ? scoreText(own.map(totals)) : m && m.teams[idx] ? scoreText(m.teams[idx].innings) : '';
      return `<div class="team"><span class="tname">${esc(name)}</span><span class="tscore">${score || (live ? '<span class="ov">Yet to bat</span>' : '')}</span></div>`;
    };
    const desc = [sc.description || (m && m.description), sc.format || (m && m.format)].filter(has).map(esc).join(' · ');
    const where = m ? [m.venue.ground, m.venue.city].filter(has).map(esc).join(', ') : '';
    const status = sc.status || (m && m.status);
    const current = ms && ms.batters.length ? ms.batters : live && innings.length ? innings[innings.length - 1].batters.filter((b) => b.notOut) : [];
    const bowling = ms ? ms.bowlers.map((b) => `${esc(b.name)}${b.current ? ' *' : ''} ${val(b.overs)}-${val(b.maidens)}-${val(b.runs)}-${val(b.wickets)}`).join(' · ') : '';

    const hero = `<div class="hero">
      <span class="series">${esc(sc.series || (m && m.series) || '')}</span>
      <h2>${names.length ? names.map(esc).join(' vs ') : 'Match centre'}${desc ? ` <span class="small">· ${desc}</span>` : ''}</h2>
      ${names.map(teamLine).join('')}
      ${status ? `<p class="status">${esc(status)}</p>` : ''}
      ${current.length ? `<div class="meta">At the crease: ${current.map((b) => `${esc(b.name)}${b.onStrike ? ' *' : ''} ${val(b.runs)} (${val(b.balls)})`).join(' · ')}</div>` : ''}
      ${bowling ? `<div class="meta">Bowling: ${bowling} <span class="small">(O-M-R-W, * = current)</span></div>` : ''}
      ${ms && ms.lastWicket ? `<div class="meta">Last wicket: ${esc(ms.lastWicket)}</div>` : ''}
      ${where ? `<div class="meta">📍 ${where}</div>` : ''}
    </div>`;

    if (!innings.length) {
      return `<a class="back" href="${esc(back)}">← Back to matches</a>${hero}${stateBox({ icon: '📋', title: 'Scorecard not available yet', text: 'The data provider has no innings for this match yet. It will appear here once play starts.' })}`;
    }

    const perTeam = {};
    const blocks = innings.map((inn, idx) => {
      perTeam[inn.battingTeam] = (perTeam[inn.battingTeam] || 0) + 1;
      return { inn, n: perTeam[inn.battingTeam], last: idx === innings.length - 1 };
    });
    const multi = Object.values(perTeam).some((n) => n > 1);
    const ord = (n) => ['1st', '2nd', '3rd', '4th'][n - 1] || `${n}th`;

    const sections = blocks.reverse().map(({ inn, n, last }, i) => {
      const f = last && fresh.get(inn.id);
      const facts = [
        f && (f.runs !== inn.runs || f.overs !== inn.overs) && `<span>Live <b>${scoreText([f])}</b>: the details below can be a few balls behind</span>`,
        has(inn.runRate) && `<span>Run rate <b>${esc(inn.runRate)}</b></span>`,
        inn.extras && `<span>Extras <b>${extrasText(inn.extras)}</b></span>`,
        inn.bowlingTeam && `<span>Bowling <b>${esc(inn.bowlingTeam)}</b></span>`,
      ].filter(Boolean).join('');
      const fow = inn.fallOfWickets.length
        ? `<p class="fow"><b>Fall of wickets:</b> ${inn.fallOfWickets.map((w) => `${val(w.runs)}${has(w.wicket) ? `-${esc(w.wicket)}` : ''}${w.batter ? ` (${esc(w.batter)}${has(w.over) ? `, ${esc(w.over)} ov` : ''})` : ''}`).join(', ')}</p>`
        : '';
      const key = esc(inn.id ?? i);
      return `<details class="innings" data-inn="${key}"${i === 0 ? ' open' : ''}>
        <summary><span>${esc(inn.battingTeam || 'Innings')}${multi ? ` · ${ord(n)} innings` : ''}</span><span class="sum-score">${scoreText([inn])}</span></summary>
        <div class="inn-body">
          ${facts ? `<div class="facts">${facts}</div>` : ''}
          ${battingTable(inn, live && last)}
          ${bowlingTable(inn)}
          ${fow}
          ${inn.batters.length || inn.bowlers.length ? '' : '<p class="fow">The data provider sent only the total for this innings.</p>'}
        </div>
      </details>`;
    }).join('');

    return `<a class="back" href="${esc(back)}">← Back to matches</a>${hero}${sections}`;
  }


  async function getJson(url) {
    let res;
    try {
      res = await fetch(url, { headers: { Accept: 'application/json' } });
    } catch {
      throw new Error("Can't reach the server. Check your connection and that the server is running.");
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) throw new Error((body && body.error) || `The server responded with HTTP ${res.status}.`);
    if (!body) throw new Error('The server sent an empty response.');
    return body;
  }

  // Fetch several feeds for a category page. One failed feed does not blank the page: the others still show,
  // with a warning. The server caches each feed, so this costs no extra upstream calls per visitor.
  async function getSections(sources) {
    const results = await Promise.allSettled(sources.map((s) => getJson(`/api/matches/${s}`)));
    const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const failed = results.filter((r) => r.status === 'rejected');
    if (!ok.length) throw failed[0].reason;
    const seen = new Set(); // a match can sit in two feeds (e.g. finished today): show it once, in the first
    const sections = results.map((r, i) => ({
      source: sources[i],
      matches: r.status === 'fulfilled' && Array.isArray(r.value.matches) ? r.value.matches.filter((m) => !seen.has(m.id) && seen.add(m.id)) : [],
    }));
    const warning = failed.length ? `Some matches could not be loaded: ${failed[0].reason.message}` : ok.map((b) => b.warning).find(Boolean);
    return { updatedAt: ok[0].updatedAt, stale: failed.length > 0 || ok.some((b) => b.stale), warning, sections };
  }

  const api = { ROUTES, esc, scoreText, card, stateBox, renderList, renderMatch, getJson, getSections };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else window.LiveCore = api;
})();
