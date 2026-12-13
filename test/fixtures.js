// Test-only data shaped like Cricbuzz (RapidAPI) responses. Teams are fictional on purpose.
// The list shape (typeMatches > seriesMatches > seriesAdWrapper | adDetail) matches what the live API returned during the audit.

const liveList = {
  typeMatches: [
    {
      matchType: 'International',
      seriesMatches: [
        {
          seriesAdWrapper: {
            seriesId: 1,
            seriesName: 'Testland tour of Mockistan',
            matches: [
              {
                matchInfo: {
                  matchId: 101, seriesName: 'Testland tour of Mockistan', matchDesc: '2nd Test', matchFormat: 'TEST',
                  startDate: '1765600000000', state: 'In Progress', status: 'Day 2: Session 1 - Testland trail by 40 runs',
                  team1: { teamName: 'Testland', teamSName: 'TST' }, team2: { teamName: 'Mockistan', teamSName: 'MOK' },
                  venueInfo: { ground: 'Fixture Oval', city: 'Stubville' },
                },
                matchScore: {
                  team1Score: { inngs1: { inningsId: 2, runs: 210, wickets: 4, overs: 55.3 } },
                  team2Score: { inngs1: { inningsId: 1, runs: 250, wickets: 10, overs: 80.1 } },
                },
              },
              {
                matchInfo: {
                  matchId: 102, matchDesc: '3rd Test', matchFormat: 'TEST', state: 'Preview', status: 'Match starts at 10:00',
                  team1: { teamName: 'Testland' }, team2: { teamName: 'Mockistan' },
                },
              },
            ],
          },
        },
        { adDetail: { name: 'native_ad', layout: 'native_large', position: 1 } },
      ],
    },
    {
      matchType: 'League',
      seriesMatches: [{ seriesAdWrapper: { seriesName: 'Fixture Premier League', matches: [{ matchInfo: { matchId: 201, state: 'Complete', status: 'Stub Strikers won by 5 wkts', team1: { teamName: 'Stub Strikers' }, team2: { teamName: 'Mock Mavericks' } } }] } }],
    },
    {
      matchType: 'Domestic',
      seriesMatches: [{ seriesAdWrapper: { seriesName: 'Sample Shield', matches: [{ matchInfo: { matchId: 301, state: 'Innings Break', team1: {}, team2: null } }] } }],
    },
    {
      matchType: 'Women',
      seriesMatches: [{ seriesAdWrapper: { seriesName: 'Women Mock Series', matches: [{ matchInfo: { matchId: 401, state: 'Toss', status: '<img src=x onerror=alert(1)> won the toss', team1: { teamName: 'Testland Women' }, team2: { teamName: 'Mockistan Women' } } }] } }],
    },
  ],
};

// Older camelCase scorecard format.
const scorecardClassic = {
  scoreCard: [
    {
      inningsId: 1,
      batTeamDetails: {
        batTeamName: 'Mockistan', batTeamShortName: 'MOK',
        batsmenData: {
          bat_1: { batName: 'A Opener', runs: 80, balls: 120, fours: 9, sixes: 1, strikeRate: 66.67, outDesc: 'c Keeper b Quick', isCaptain: true },
          bat_2: { batName: 'B Second', runs: 0, balls: 3, fours: 0, sixes: 0, strikeRate: 0, outDesc: 'lbw b Spinner' },
          bat_3: { batName: 'Did Not Bat', runs: 0, balls: 0, outDesc: '' },
        },
      },
      bowlTeamDetails: {
        bowlTeamName: 'Testland',
        bowlersData: { bowl_1: { bowlName: 'Quick', overs: 20, maidens: 4, runs: 60, wickets: 3, economy: 3, no_balls: 1, wides: 2 } },
      },
      scoreDetails: { runs: 250, wickets: 10, overs: 80.1, runRate: 3.12 },
      extrasData: { total: 12, byes: 2, legByes: 4, wides: 2, noBalls: 1, penalty: 0 },
      wicketsData: { wkt_2: { batName: 'A Opener', wktNbr: 2, wktRuns: 150, wktOver: 50.2 }, wkt_1: { batName: 'B Second', wktNbr: 1, wktRuns: 10, wktOver: 3.1 } },
    },
    {
      inningsId: 2,
      batTeamDetails: {
        batTeamName: 'Testland',
        batsmenData: { bat_1: { batName: 'C Current', runs: 45, balls: 60, outDesc: 'batting' }, bat_2: { batName: 'D Partner', runs: 12, balls: 20, outDesc: 'batting' } },
      },
      bowlTeamDetails: { bowlTeamName: 'Mockistan', bowlersData: { bowl_1: { bowlName: 'Spinner', overs: 10, runs: 40, wickets: 1, economy: 4 } } },
      scoreDetails: { runs: 210, wickets: 4, overs: 55.3, runRate: 3.78 },
    },
  ],
  matchHeader: {
    state: 'In Progress', status: 'Testland trail by 40 runs', complete: false, seriesName: 'Testland tour of Mockistan',
    matchDescription: '2nd Test', matchFormat: 'TEST', team1: { name: 'Testland' }, team2: { name: 'Mockistan' },
  },
  isMatchComplete: false,
};

// Newer lowercase scorecard format.
const scorecardLower = {
  scorecard: [
    {
      inningsid: 1, batteamname: 'Stub Strikers', batteamsname: 'SS', score: 180, wickets: 6, overs: 20, runrate: 9,
      batsman: [{ name: 'E Hitter', runs: 70, balls: 40, fours: 5, sixes: 4, strkrate: '175.0', outdec: 'not out', iskeeper: true }],
      bowler: [{ name: 'F Bowler', overs: 4, maidens: 0, runs: 30, wickets: 2, economy: 7.5 }],
      extras: { legbyes: 1, byes: 0, wides: 5, noballs: 1, penalty: 0, total: 7 },
      fow: { fow: [{ batsmanname: 'G Early', overnbr: 2.4, runs: 20 }] },
    },
    { inningsid: 2, batteamname: 'Mock Mavericks', score: 181, wickets: 5, overs: 19.2, batsman: [], bowler: [] },
  ],
  status: 'Mock Mavericks won by 5 wkts',
  ismatchcomplete: true,
};

// Commentary feed (mcenter/v1/{id}/comm), trimmed to the miniscore fields we read. Shape from the real API.
const commMiniscore = {
  miniscore: {
    inningsid: 2, crr: 3.8, rrr: 0, lastwkt: 'X Gone  c Keeper b Spinner 30(50)  - 190/4 in 50.1 ov.',
    batsmanstriker: { name: 'C Current', runs: 47, balls: 63, fours: 5, sixes: 0, strkrate: '74.6', outdec: '' },
    batsmannonstriker: { name: 'D Partner', runs: 13, balls: 22, fours: 1, sixes: 0, strkrate: '59.09', outdec: '' },
    bowlerstriker: { name: 'Spinner', overs: '11.3', maidens: 1, runs: 42, wickets: 1, economy: '3.65' },
    bowlernonstriker: { id: 0, name: '', overs: '0' }, // empty slot, as the API sends between spells
    inningsscores: { inningsscore: [{ inningsid: 2, runs: 213, wickets: 4, overs: 56.3, isdeclared: false }, { inningsid: 1, runs: 250, wickets: 10, overs: 80.1 }] },
  },
};

module.exports = { liveList, scorecardClassic, scorecardLower, commMiniscore };
