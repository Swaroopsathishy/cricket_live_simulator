// Turns raw Cricbuzz (RapidAPI) responses into small, predictable objects.
// Every field is read defensively: upstream data can be missing, renamed or contain ad entries.
// Nothing is ever invented: a value the API did not send stays null.

const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const str = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '');
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
// Cricbuzz returns some collections as arrays and others as keyed maps ({ bat_1: {...} }).
const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v) : []).filter((x) => x && typeof x === 'object');
const pick = (o, ...keys) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
};

const CATEGORY = { international: 'international', domestic: 'domestic', league: 'league', women: 'women' };

function matchPhase(state) {
  const s = str(state).toLowerCase();
  if (!s) return 'unknown';
  if (/complete|abandon|no result|cancel/.test(s)) return 'finished';
  if (/preview|upcoming|scheduled/.test(s)) return 'upcoming';
  return 'live'; // In Progress, Toss, Innings Break, Lunch, Tea, Stumps, Rain, Delay...
}

// The match-list feed writes a completed over as "x.6" (e.g. 19.6 where the scorecard says 20).
// Convert it to standard cricket notation; any other value is kept as sent.
function inningsOvers(v) {
  const n = num(v);
  if (n === null) return null;
  const whole = Math.trunc(n);
  return Math.round((n - whole) * 10) === 6 ? whole + 1 : n;
}

function teamInnings(teamScore) {
  const score = obj(teamScore);
  return Object.keys(score)
    .filter((k) => /^inngs\d+$/.test(k))
    .sort()
    .map((k) => obj(score[k]))
    .map((i) => ({ runs: num(i.runs), wickets: num(i.wickets), overs: inningsOvers(i.overs), declared: i.isDeclared === true }))
    .filter((i) => i.runs !== null);
}

function normalizeMatch(wrapperMatch, category, seriesName) {
  const info = obj(wrapperMatch.matchInfo);
  const id = num(info.matchId);
  if (id === null) return null;
  const score = obj(wrapperMatch.matchScore);
  const venue = obj(info.venueInfo);
  const team = (t, s) => ({
    name: str(obj(t).teamName) || null,
    short: str(obj(t).teamSName) || null,
    innings: teamInnings(s),
  });
  const phase = matchPhase(info.state);
  return {
    id,
    category,
    series: str(info.seriesName) || seriesName || null,
    description: str(info.matchDesc) || null,
    format: str(info.matchFormat) || null,
    state: str(info.state) || null,
    status: str(info.status) || null,
    phase,
    isLive: phase === 'live',
    startTime: num(info.startDate),
    venue: { ground: str(venue.ground) || null, city: str(venue.city) || null },
    teams: [team(info.team1, score.team1Score), team(info.team2, score.team2Score)],
  };
}

// For /matches/v1/{live|recent|upcoming}
function normalizeMatchList(raw) {
  const matches = [];
  const seen = new Set();
  for (const type of list(obj(raw).typeMatches)) {
    const category = CATEGORY[str(type.matchType).toLowerCase()] || 'other';
    for (const entry of list(type.seriesMatches)) {
      const wrapper = obj(entry.seriesAdWrapper); // ad entries have adDetail instead and are skipped
      for (const m of list(wrapper.matches)) {
        const match = normalizeMatch(m, category, str(wrapper.seriesName));
        if (match && !seen.has(match.id)) {
          seen.add(match.id);
          matches.push(match);
        }
      }
    }
  }
  return matches;
}

function normalizeBatter(b) {
  const out = str(pick(b, 'outDesc', 'outdec'));
  return {
    name: str(pick(b, 'batName', 'name')) || null,
    runs: num(b.runs),
    balls: num(b.balls),
    fours: num(pick(b, 'fours', 'boundaries')),
    sixes: num(b.sixes),
    strikeRate: num(pick(b, 'strikeRate', 'strkrate')),
    dismissal: out || null,
    notOut: /^(batting|not out)$/i.test(out),
    captain: pick(b, 'isCaptain', 'iscaptain') === true,
    keeper: pick(b, 'isKeeper', 'iskeeper') === true,
  };
}

function normalizeBowler(b) {
  return {
    name: str(pick(b, 'bowlName', 'name')) || null,
    overs: num(b.overs),
    maidens: num(b.maidens),
    runs: num(b.runs),
    wickets: num(b.wickets),
    economy: num(b.economy),
    noBalls: num(pick(b, 'no_balls', 'noBalls', 'noballs')),
    wides: num(b.wides),
  };
}

function normalizeExtras(e) {
  if (!e || typeof e !== 'object') return null;
  const x = {
    total: num(e.total),
    byes: num(e.byes),
    legByes: num(pick(e, 'legByes', 'legbyes')),
    wides: num(e.wides),
    noBalls: num(pick(e, 'noBalls', 'noballs')),
    penalty: num(e.penalty),
  };
  return Object.values(x).some((v) => v !== null) ? x : null;
}

function normalizeFow(inn) {
  const items = list(obj(inn.wicketsData)).length ? list(inn.wicketsData) : list(obj(inn.fow).fow || inn.fow);
  return items
    .map((w) => ({
      wicket: num(pick(w, 'wktNbr', 'wktnbr')),
      batter: str(pick(w, 'batName', 'batsmanname')) || null,
      runs: num(pick(w, 'wktRuns', 'runs')),
      over: num(pick(w, 'wktOver', 'overnbr')),
    }))
    .filter((w) => w.runs !== null)
    .sort((a, b) => a.runs - b.runs);
}

// Accepts both Cricbuzz scorecard formats: the older camelCase one (scoreCard / batTeamDetails)
// and the newer lowercase one (scorecard / batsman / bowler).
function normalizeScorecard(raw) {
  const r = obj(raw);
  const header = obj(r.matchHeader);
  const rawInnings = list(r.scoreCard).length ? list(r.scoreCard) : list(r.scorecard);

  const innings = rawInnings.map((inn) => {
    const bat = obj(inn.batTeamDetails);
    const bowl = obj(inn.bowlTeamDetails);
    const sd = obj(inn.scoreDetails);
    return {
      id: num(pick(inn, 'inningsId', 'inningsid')),
      battingTeam: str(pick(bat, 'batTeamName') ?? pick(inn, 'batteamname')) || null,
      battingTeamShort: str(pick(bat, 'batTeamShortName') ?? pick(inn, 'batteamsname')) || null,
      bowlingTeam: str(bowl.bowlTeamName) || null,
      runs: num(pick(sd, 'runs') ?? pick(inn, 'score')),
      wickets: num(pick(sd, 'wickets') ?? pick(inn, 'wickets')),
      overs: num(pick(sd, 'overs') ?? pick(inn, 'overs')),
      runRate: num(pick(sd, 'runRate') ?? pick(inn, 'runrate')),
      declared: pick(sd, 'isDeclared') === true || pick(inn, 'isdeclared') === true,
      batters: (list(bat.batsmenData).length ? list(bat.batsmenData) : list(inn.batsman))
        .map(normalizeBatter)
        // players listed but yet to bat have no balls faced and no dismissal text
        .filter((b) => b.name && (b.balls > 0 || b.dismissal)),
      bowlers: (list(bowl.bowlersData).length ? list(bowl.bowlersData) : list(inn.bowler))
        .map(normalizeBowler)
        .filter((b) => b.name),
      extras: normalizeExtras(inn.extrasData || inn.extras),
      fallOfWickets: normalizeFow(inn),
    };
  });

  // Fill a missing bowling team from the match's two teams when the format doesn't carry it.
  const teamNames = [str(obj(header.team1).name), str(obj(header.team2).name)].filter(Boolean);
  const names = teamNames.length === 2 ? teamNames : [...new Set(innings.map((i) => i.battingTeam).filter(Boolean))];
  for (const inn of innings) {
    if (!inn.bowlingTeam && names.length === 2 && names.includes(inn.battingTeam)) {
      inn.bowlingTeam = names.find((n) => n !== inn.battingTeam);
    }
  }

  const complete = pick(r, 'isMatchComplete', 'ismatchcomplete') === true || header.complete === true;
  return {
    status: str(pick(r, 'status') ?? header.status) || null,
    state: str(header.state) || null,
    isComplete: complete,
    series: str(header.seriesName) || null,
    description: str(header.matchDescription) || null,
    format: str(header.matchFormat) || null,
    teams: teamNames,
    innings: innings.sort((a, b) => (a.id ?? 0) - (b.id ?? 0)),
  };
}

// For /mcenter/v1/{id}/comm: its miniscore is fresher than the scorecard and is the only feed that
// names the bowlers in action. Returns null when there is no miniscore.
function normalizeMiniscore(raw) {
  const m = obj(obj(raw).miniscore);
  if (!Object.keys(m).length) return null;
  const named = (...ps) => ps.map(obj).filter((p) => str(p.name));
  return {
    inningsId: num(m.inningsid),
    batters: named(m.batsmanstriker, m.batsmannonstriker).map((b, i) => ({ ...normalizeBatter(b), onStrike: i === 0 })),
    bowlers: named(m.bowlerstriker, m.bowlernonstriker).map((b, i) => ({ ...normalizeBowler(b), overs: inningsOvers(b.overs), current: i === 0 })),
    runRate: num(m.crr),
    requiredRate: num(m.rrr) || null, // 0 when there is no chase
    lastWicket: str(m.lastwkt) || null,
    innings: list(obj(m.inningsscores).inningsscore).map((i) => ({
      id: num(i.inningsid), runs: num(i.runs), wickets: num(i.wickets), overs: inningsOvers(i.overs), declared: i.isdeclared === true, // this feed also writes 20.6 for 21
    })).filter((i) => i.id !== null && i.runs !== null),
  };
}

// The miniscore is usually ahead of the scorecard, but not always (seen on real data: miniscore 38/2 in
// 6 overs while the scorecard had 44/2 in 8). Keep it only when it is not behind; otherwise its batters,
// bowlers and totals are older than the scorecard's and would be wrong.
const balls = (overs) => (overs === null ? -1 : Math.trunc(overs) * 6 + Math.round((overs - Math.trunc(overs)) * 10));
function keepIfNotBehind(ms, card) {
  if (!ms) return null;
  const latest = card.innings[card.innings.length - 1];
  if (!latest || latest.id === null) return ms;
  const mine = ms.innings.find((i) => i.id === latest.id);
  if (ms.inningsId !== null && ms.inningsId < latest.id) return null; // the scorecard has moved to a later innings
  if (mine && balls(mine.overs) < balls(latest.overs)) return null;
  return ms;
}

module.exports = { normalizeMatchList, normalizeScorecard, normalizeMiniscore, keepIfNotBehind, matchPhase, inningsOvers };
