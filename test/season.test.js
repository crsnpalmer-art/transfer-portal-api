const test = require('node:test');
const assert = require('node:assert/strict');
const { buildTeamDirectory } = require('../lib/teams');
const S = require('../lib/season');

// ── Fixtures ─────────────────────────────────────────────────────────────────

const row = (school, conference) => ({ id: school.length, school, conference });
const dirOf = (...pairs) => buildTeamDirectory(pairs.map(([s, c]) => row(s, c)));

const split = (w, l, t = 0) => ({ games: w + l + t, wins: w, losses: l, ties: t });
const rec = (team, total, conf, extra = {}) => ({
    team,
    total: split(...total),
    conferenceGames: split(...conf),
    homeGames: split(0, 0), awayGames: split(0, 0), neutralSiteGames: split(0, 0), postseason: split(0, 0),
    ...extra
});

const poll = (name, ranks) => ({
    poll: name,
    ranks: ranks.map(([school, rank, extra]) => ({ school, rank, ...(extra || {}) }))
});

// ── assignRanks / winPct ─────────────────────────────────────────────────────

test('assignRanks: competition ranking (1, 2, 2, 4)', () => {
    const items = [10, 20, 20, 30];
    assert.deepEqual(S.assignRanks(items, (a, b) => a === b), [1, 2, 2, 4]);
    assert.deepEqual(S.assignRanks([5, 5, 5], (a, b) => a === b), [1, 1, 1]);
    assert.deepEqual(S.assignRanks([1, 2, 3], (a, b) => a === b), [1, 2, 3]);
    assert.deepEqual(S.assignRanks([], () => true), []);
    assert.deepEqual(S.assignRanks([7], () => true), [1]);
});

test('winPct: ties count half, no games is null', () => {
    assert.equal(S.winPct(8, 4), 8 / 12);
    assert.equal(S.winPct(0, 0), null);
    assert.equal(S.winPct(0, 0, 0), null);
    assert.equal(S.winPct(1, 1, 2), 0.5);
    assert.equal(S.winPct(0, 3), 0);
    assert.equal(S.winPct(3, 0), 1);
    assert.equal(S.winPct(0, 0, 2), 0.5);
});

// ── Polls ────────────────────────────────────────────────────────────────────

test('latestPolls: picks each poll\'s most recent week; postseason after regular', () => {
    const rankings = [
        { season: 2026, seasonType: 'regular', week: 1, polls: [poll('AP Top 25', [['Alabama', 1]])] },
        { season: 2026, seasonType: 'regular', week: 15, polls: [poll('AP Top 25', [['Georgia', 1]])] },
        { season: 2026, seasonType: 'postseason', week: 1, polls: [poll('AP Top 25', [['Ohio State', 1]])] }
    ];
    const polls = S.latestPolls(rankings);
    assert.equal(polls.ap.week, 1);
    assert.equal(polls.ap.seasonType, 'postseason');
    assert.equal(polls.ap.ranks[0].team, 'Ohio State');
    assert.equal(polls.ap.poll, 'AP Top 25');
});

test('latestPolls: input order does not matter', () => {
    const a = { seasonType: 'regular', week: 3, polls: [poll('AP Top 25', [['Georgia', 1]])] };
    const b = { seasonType: 'regular', week: 9, polls: [poll('AP Top 25', [['Alabama', 1]])] };
    assert.equal(S.latestPolls([a, b]).ap.ranks[0].team, 'Alabama');
    assert.equal(S.latestPolls([b, a]).ap.ranks[0].team, 'Alabama');
});

test('latestPolls: a poll missing from the latest week falls back to an earlier week', () => {
    const rankings = [
        { seasonType: 'regular', week: 5, polls: [poll('AP Top 25', [['Georgia', 1]]), poll('Coaches Poll', [['Alabama', 1]])] },
        { seasonType: 'regular', week: 6, polls: [poll('AP Top 25', [['Ohio State', 1]])] }
    ];
    const polls = S.latestPolls(rankings);
    assert.equal(polls.ap.week, 6);
    assert.equal(polls.coaches.week, 5);
    assert.equal(polls.coaches.ranks[0].team, 'Alabama');
    assert.equal(polls.cfp, null);
});

test('latestPolls: a poll with an empty ranks array in the latest week is skipped', () => {
    const rankings = [
        { seasonType: 'regular', week: 5, polls: [poll('Coaches Poll', [['Alabama', 1]])] },
        { seasonType: 'regular', week: 6, polls: [poll('Coaches Poll', [])] }
    ];
    assert.equal(S.latestPolls(rankings).coaches.week, 5);
});

test('latestPolls: ranks sorted, team canonicalised, vote defaults, copies input', () => {
    const rankings = [{
        seasonType: 'regular', week: 2,
        polls: [poll('Playoff Committee Rankings', [
            ['Massachusetts', 3, { firstPlaceVotes: 2, points: 50 }],
            ['Georgia', 1],
            ['Alabama', 2]
        ])]
    }];
    const canon = n => (n === 'Massachusetts' ? 'UMass' : n);
    const original = rankings[0].polls[0].ranks.map(r => r.rank);
    const cfp = S.latestPolls(rankings, canon).cfp;
    assert.deepEqual(cfp.ranks.map(r => r.team), ['Georgia', 'Alabama', 'UMass']);
    assert.deepEqual(cfp.ranks[0], { rank: 1, team: 'Georgia', firstPlaceVotes: 0, points: 0 });
    assert.deepEqual(cfp.ranks[2], { rank: 3, team: 'UMass', firstPlaceVotes: 2, points: 50 });
    assert.deepEqual(rankings[0].polls[0].ranks.map(r => r.rank), original); // not mutated
});

test('latestPolls: no data -> all null', () => {
    assert.deepEqual(S.latestPolls([]), { ap: null, coaches: null, cfp: null });
    assert.deepEqual(S.latestPolls(null), { ap: null, coaches: null, cfp: null });
});

test('latestPolls: unknown polls ignored', () => {
    const rankings = [{ seasonType: 'regular', week: 1, polls: [poll('FCS Coaches Poll', [['Montana', 1]])] }];
    assert.deepEqual(S.latestPolls(rankings), { ap: null, coaches: null, cfp: null });
});

test('pollRanksByTeam: merges every poll per team', () => {
    const polls = {
        ap: { ranks: [{ team: 'Georgia', rank: 1 }, { team: 'Alabama', rank: 2 }] },
        coaches: { ranks: [{ team: 'Alabama', rank: 1 }] },
        cfp: null
    };
    const byTeam = S.pollRanksByTeam(polls);
    assert.deepEqual(byTeam.get('Georgia'), { ap: 1, coaches: null, cfp: null });
    assert.deepEqual(byTeam.get('Alabama'), { ap: 2, coaches: 1, cfp: null });
    assert.equal(byTeam.get('Michigan'), undefined);
    assert.equal(S.pollRanksByTeam(null).size, 0);
});

// ── Records and standings ────────────────────────────────────────────────────

test('recordsByTeam: FBS only, canonical names, rounded expectedWins', () => {
    const dir = dirOf(['Florida Atlantic', 'American Athletic'], ['Georgia', 'SEC']);
    const records = S.recordsByTeam([
        { ...rec('Florida Atlantic', [7, 5], [4, 4]), expectedWins: 6.226 },
        rec('Georgia', [12, 0], [8, 0]),
        rec('Montana', [10, 2], [8, 0])
    ], dir);
    assert.deepEqual([...records.keys()].sort(), ['FAU', 'Georgia']);
    const fau = records.get('FAU');
    assert.equal(fau.wins, 7);
    assert.equal(fau.losses, 5);
    assert.equal(fau.conference.wins, 4);
    assert.equal(fau.expectedWins, 6.2);
    assert.equal(records.get('Georgia').expectedWins, null);
    assert.deepEqual(fau.home, { games: 0, wins: 0, losses: 0, ties: 0 });
});

test('recordsByTeam: missing sections default to zeros', () => {
    const dir = dirOf(['Georgia', 'SEC']);
    const r = S.recordsByTeam([{ team: 'Georgia', total: { games: 1, wins: 1, losses: 0 } }], dir).get('Georgia');
    assert.equal(r.ties, 0);
    assert.deepEqual(r.conference, { games: 0, wins: 0, losses: 0, ties: 0 });
    assert.equal(S.recordsByTeam(null, dir).size, 0);
});

function standingsFor(teamsAndConfs, recordRows) {
    const dir = buildTeamDirectory(teamsAndConfs.map(([s, c]) => row(s, c)));
    return S.buildStandings(S.recordsByTeam(recordRows, dir), dir);
}

test('buildStandings: ordered by conference record, then overall', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC'], ['Auburn', 'SEC']],
        [
            rec('Georgia', [10, 2], [6, 2]),
            rec('Alabama', [12, 0], [7, 1]),
            rec('Auburn', [9, 3], [3, 5])
        ]
    );
    assert.equal(tables.length, 1);
    assert.equal(tables[0].conference, 'SEC');
    assert.deepEqual(tables[0].teams.map(t => [t.team, t.rank, t.tied]), [
        ['Alabama', 1, false], ['Georgia', 2, false], ['Auburn', 3, false]
    ]);
});

test('buildStandings: rows expose only public fields', () => {
    const tables = standingsFor([['Georgia', 'SEC']], [rec('Georgia', [10, 2], [6, 2])]);
    assert.deepEqual(tables[0].teams[0], {
        team: 'Georgia', wins: 10, losses: 2, ties: 0,
        confWins: 6, confLosses: 2, confTies: 0, rank: 1, tied: false
    });
});

test('buildStandings: equal conference records share a rank and are flagged tied', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC'], ['Auburn', 'SEC'], ['Florida', 'SEC']],
        [
            rec('Georgia', [11, 1], [7, 1]),
            rec('Alabama', [9, 3], [7, 1]),
            rec('Auburn', [8, 4], [4, 4]),
            rec('Florida', [6, 6], [2, 6])
        ]
    );
    const t = tables[0].teams;
    // Overall record only orders the two tied teams; it does not break the tie.
    assert.deepEqual(t.map(r => r.team), ['Georgia', 'Alabama', 'Auburn', 'Florida']);
    assert.deepEqual(t.map(r => r.rank), [1, 1, 3, 4]);
    assert.deepEqual(t.map(r => r.tied), [true, true, false, false]);
});

test('buildStandings: same win pct but different win totals are not tied', () => {
    // 4-2 (0.667) vs 2-1 (0.667): equal percentage, different wins -> not tied, more wins ahead.
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC']],
        [rec('Alabama', [8, 4], [2, 1]), rec('Georgia', [8, 4], [4, 2])]
    );
    assert.deepEqual(tables[0].teams.map(r => [r.team, r.rank, r.tied]), [['Georgia', 1, false], ['Alabama', 2, false]]);
});

test('buildStandings: independents are ordered by overall record', () => {
    const tables = standingsFor(
        [['Notre Dame', 'FBS Independents'], ['UConn', 'FBS Independents'], ['UMass', 'FBS Independents']],
        [
            rec('UConn', [5, 7], [0, 0]),
            rec('Notre Dame', [11, 1], [0, 0]),
            rec('UMass', [5, 7], [0, 0])
        ]
    );
    assert.equal(tables[0].conference, 'Independent');
    assert.deepEqual(tables[0].teams.map(r => [r.team, r.rank, r.tied]), [
        ['Notre Dame', 1, false], ['UConn', 2, true], ['UMass', 2, true]
    ]);
});

test('buildStandings: conference tables follow the display order, unknown conferences last', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Ohio State', 'Big Ten'], ['Notre Dame', 'FBS Independents'],
         ['Boise State', 'Mountain West'], ['Army', 'American Athletic'], ['Navy', 'Zeta League']],
        [
            rec('Georgia', [1, 0], [1, 0]), rec('Ohio State', [1, 0], [1, 0]), rec('Notre Dame', [1, 0], [0, 0]),
            rec('Boise State', [1, 0], [1, 0]), rec('Army', [1, 0], [1, 0]), rec('Navy', [1, 0], [1, 0])
        ]
    );
    assert.deepEqual(tables.map(t => t.conference),
        ['SEC', 'Big Ten', 'American', 'Mountain West', 'Independent', 'Zeta League']);
});

test('buildStandings: teams without a record are omitted', () => {
    const tables = standingsFor([['Georgia', 'SEC'], ['Alabama', 'SEC']], [rec('Georgia', [1, 0], [1, 0])]);
    assert.deepEqual(tables[0].teams.map(t => t.team), ['Georgia']);
});

test('standingsByTeam: maps team to conference rank, size and tie flag', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC'], ['Ohio State', 'Big Ten']],
        [rec('Georgia', [1, 0], [1, 0]), rec('Alabama', [1, 0], [1, 0]), rec('Ohio State', [1, 0], [1, 0])]
    );
    const by = S.standingsByTeam(tables);
    assert.deepEqual(by.get('Georgia'), { conference: 'SEC', rank: 1, of: 2, tied: true });
    assert.deepEqual(by.get('Ohio State'), { conference: 'Big Ten', rank: 1, of: 1, tied: false });
});

// ── Games ────────────────────────────────────────────────────────────────────

const dir4 = dirOf(['Georgia', 'SEC'], ['Alabama', 'SEC'], ['Ohio State', 'Big Ten'], ['Michigan', 'Big Ten']);

const g = (id, week, date, home, hp, away, ap, extra = {}) => ({
    id, season: 2026, week, seasonType: 'regular', startDate: date,
    completed: hp != null && ap != null, neutralSite: false, conferenceGame: false,
    homeTeam: home, homePoints: hp, awayTeam: away, awayPoints: ap, ...extra
});

const games = [
    g(1, 1, '2026-08-29T16:00:00.000Z', 'Georgia', 40, 'Montana', 10),
    g(2, 2, '2026-09-05T16:00:00.000Z', 'Alabama', 17, 'Ohio State', 21, { neutralSite: true }),
    g(3, 5, '2026-09-26T16:00:00.000Z', 'Georgia', 30, 'Alabama', 20, { conferenceGame: true, venue: 'Sanford Stadium', notes: 'Rivalry' }),
    g(4, 12, '2026-11-21T17:00:00.000Z', 'Michigan', 27, 'Ohio State', 24, { conferenceGame: true }),
    g(5, 15, '2026-12-05T17:00:00.000Z', 'Georgia', null, 'Michigan', null, { completed: false })
];

test('pointsByTeam: totals completed games with scores, FCS opponents get no row', () => {
    const p = S.pointsByTeam(games, dir4);
    assert.deepEqual(p.get('Georgia'), { games: 2, pointsFor: 70, pointsAgainst: 30 });
    assert.deepEqual(p.get('Alabama'), { games: 2, pointsFor: 37, pointsAgainst: 51 });
    assert.deepEqual(p.get('Ohio State'), { games: 2, pointsFor: 45, pointsAgainst: 44 });
    assert.deepEqual(p.get('Michigan'), { games: 1, pointsFor: 27, pointsAgainst: 24 });
    assert.equal(p.has('Montana'), false);
    assert.equal(p.size, 4);
});

test('pointsByTeam: ignores incomplete games and games missing a score', () => {
    const list = [
        g(1, 1, 'd', 'Georgia', 10, 'Alabama', 3, { completed: false }),
        g(2, 2, 'd', 'Georgia', 10, 'Alabama', null, { completed: true }),
        g(3, 3, 'd', 'Georgia', null, 'Alabama', 3, { completed: true })
    ];
    assert.equal(S.pointsByTeam(list, dir4).size, 0);
    assert.equal(S.pointsByTeam(null, dir4).size, 0);
});

test('pointsByTeam: a 0-0 completed game still counts', () => {
    const p = S.pointsByTeam([g(1, 1, 'd', 'Georgia', 0, 'Alabama', 0, { completed: true })], dir4);
    assert.deepEqual(p.get('Georgia'), { games: 1, pointsFor: 0, pointsAgainst: 0 });
});

test('pointsByTeam: canonicalises CFBD spellings', () => {
  const d = buildTeamDirectory([row('Florida Atlantic', 'American Athletic'), row('Georgia', 'SEC')]);
  const p = S.pointsByTeam([g(1, 1, 'd', 'Florida Atlantic', 21, 'Georgia', 42)], d);
  assert.equal(p.get('FAU').pointsFor, 21);
  assert.equal(p.has('Florida Atlantic'), false);
});

test('scheduleForTeam: home / away / neutral, ordered by date, opponent rank attached', () => {
  const ranks = new Map([['Ohio State', { ap: 2, coaches: 3, cfp: null }]]);
  const sched = S.scheduleForTeam(games, 'Alabama', dir4, ranks);
  assert.deepEqual(sched.map(r => r.id), ['2', '3']);
  const [neutral, away] = sched;
  assert.equal(neutral.opponent, 'Ohio State');
  assert.equal(neutral.opponentRank, 2);
  assert.equal(neutral.location, 'neutral');
  assert.equal(neutral.week, 2);
  assert.equal(away.opponent, 'Georgia');
  assert.equal(away.location, 'away');
  assert.equal(away.conferenceGame, true);
  assert.equal(away.venue, 'Sanford Stadium');
  assert.equal(away.notes, 'Rivalry');
});

test('scheduleForTeam: result is from the team\'s perspective', () => {
  const sched = S.scheduleForTeam(games, 'Alabama', dir4);
  // Alabama lost 17-21 (neutral) and lost 20-30 at Georgia.
  assert.deepEqual(sched.map(r => r.result), ['L', 'L']);
  assert.deepEqual(sched.map(r => r.location), ['neutral', 'away']);
  assert.deepEqual(sched.map(r => [r.pointsFor, r.pointsAgainst]), [[17, 21], [20, 30]]);
  const ga = S.scheduleForTeam(games, 'Georgia', dir4);
  assert.deepEqual(ga.map(r => [r.opponent, r.location, r.result]), [
      ['Montana', 'home', 'W'], ['Alabama', 'home', 'W'], ['Michigan', 'home', null]
  ]);
});

test('scheduleForTeam: unplayed game has null result and null points', () => {
    const last = S.scheduleForTeam(games, 'Georgia', dir4).pop();
    assert.equal(last.completed, false);
    assert.equal(last.result, null);
    assert.equal(last.pointsFor, null);
    assert.equal(last.pointsAgainst, null);
    assert.equal(last.id, '5');
});

test('scheduleForTeam: tie, flags, venue, notes and null defaults', () => {
    const list = [
        g(9, 3, '2026-09-12T00:00:00Z', 'Georgia', 17, 'Alabama', 17, { conferenceGame: true, venue: 'V', notes: 'N' }),
        { id: null, homeTeam: 'Michigan', awayTeam: 'Georgia', completed: false }
    ];
    // Games without a date sort first.
    const [bare, tie] = S.scheduleForTeam(list, 'Georgia', dir4);
    assert.equal(tie.result, 'T');
    assert.equal(tie.conferenceGame, true);
    assert.equal(tie.venue, 'V');
    assert.equal(tie.notes, 'N');
    assert.equal(bare.id, null);
    assert.equal(bare.week, null);
    assert.equal(bare.date, null);
    assert.equal(bare.seasonType, 'regular');
    assert.equal(bare.venue, null);
    assert.equal(bare.location, 'away');
});

test('scheduleForTeam: neutral site wins over home/away; away team perspective', () => {
    const sched = S.scheduleForTeam(games, 'Ohio State', dir4);
    assert.deepEqual(sched.map(r => r.location), ['neutral', 'away']);
    assert.deepEqual(sched.map(r => r.result), ['W', 'L']);
});

test('scheduleForTeam: opponentRank prefers CFP over AP, null when unranked', () => {
    const ranks = new Map([
        ['Alabama', { ap: 4, coaches: 5, cfp: 7 }],
        ['Montana', { ap: 12, coaches: null, cfp: null }]
    ]);
    const sched = S.scheduleForTeam(games, 'Georgia', dir4, ranks);
    assert.equal(sched.find(r => r.opponent === 'Alabama').opponentRank, 7);
    assert.equal(sched.find(r => r.opponent === 'Montana').opponentRank, 12);
    assert.equal(sched.find(r => r.opponent === 'Michigan').opponentRank, null);
});

test('scheduleForTeam: canonicalises names and ignores other teams\' games', () => {
    const d = buildTeamDirectory([row('Florida Atlantic', 'American Athletic'), row('Georgia', 'SEC')]);
    const list = [g(1, 1, 'd', 'Florida Atlantic', 1, 'Georgia', 2), g(2, 2, 'd', 'Alabama', 1, 'Auburn', 2)];
    const sched = S.scheduleForTeam(list, 'FAU', d);
    assert.equal(sched.length, 1);
    assert.equal(sched[0].opponent, 'Georgia');
    assert.deepEqual(S.scheduleForTeam(null, 'FAU', d), []);
});

// ── Ratings ──────────────────────────────────────────────────────────────────

test('buildRatings: Elo and talent ranks are computed, ties share a rank, non-FBS dropped', () => {
    const ratings = S.buildRatings({
        elo: [
            { team: 'Georgia', elo: 1900 }, { team: 'Alabama', elo: 1800 },
            { team: 'Ohio State', elo: 1850 }, { team: 'Michigan', elo: 1850 },
            { team: 'Montana', elo: 2500 }
        ],
        talent: [
            { team: 'Georgia', talent: 1003.67 }, { team: 'Alabama', talent: 900.04 },
            { team: 'Montana', talent: 9999 }
        ]
    }, dir4);
    assert.equal(ratings.has('Montana'), false);
    assert.deepEqual(ratings.get('Georgia').elo, { rating: 1900, rank: 1 });
    assert.deepEqual(ratings.get('Ohio State').elo, { rating: 1850, rank: 2 });
    assert.deepEqual(ratings.get('Michigan').elo, { rating: 1850, rank: 2 });
    assert.deepEqual(ratings.get('Alabama').elo, { rating: 1800, rank: 4 });
    assert.deepEqual(ratings.get('Georgia').talent, { rating: 1003.7, rank: 1 });
    assert.deepEqual(ratings.get('Alabama').talent, { rating: 900, rank: 2 });
    assert.equal(ratings.get('Michigan').talent, null);
    assert.equal(ratings.get('Georgia').sp, null);
    assert.equal(ratings.get('Georgia').fpi, null);
});

test('buildRatings: Elo rank is computed from rating, not row order', () => {
    const ratings = S.buildRatings({
        elo: [{ team: 'Alabama', elo: 1000 }, { team: 'Georgia', elo: 2000 }]
    }, dir4);
    assert.equal(ratings.get('Georgia').elo.rank, 1);
    assert.equal(ratings.get('Alabama').elo.rank, 2);
});

test('buildRatings: rows with missing/invalid values are not ranked', () => {
    const ratings = S.buildRatings({
        elo: [{ team: 'Georgia', elo: 1900 }, { team: 'Alabama', elo: null }, { team: 'Michigan', elo: 'x' }]
    }, dir4);
    assert.deepEqual(ratings.get('Georgia').elo, { rating: 1900, rank: 1 });
    assert.deepEqual(ratings.get('Alabama').elo, { rating: null, rank: null });
    assert.deepEqual(ratings.get('Michigan').elo, { rating: null, rank: null });
});

test('buildRatings: SP+ and FPI shapes', () => {
    const ratings = S.buildRatings({
        sp: [{
            team: 'Georgia', rating: 35.74, ranking: 1,
            offense: { ranking: 2, rating: 42.46 }, defense: { ranking: 1, rating: 7.44 }, specialTeams: { rating: 0.66 }
        }],
        fpi: [{
            team: 'Georgia', fpi: 24.153,
            resumeRanks: { fpi: 1, strengthOfRecord: 3, strengthOfSchedule: 10, gameControl: 4, averageWinProbability: 2 },
            efficiencies: { overall: 90.04, offense: 80.56, defense: 70.06, specialTeams: 60.07 }
        }]
    }, dir4);
    const r = ratings.get('Georgia');
    assert.deepEqual(r.sp, {
        rating: 35.7, rank: 1,
        offense: { rating: 42.5, rank: 2 }, defense: { rating: 7.4, rank: 1 }, specialTeams: { rating: 0.7 }
    });
    assert.deepEqual(r.fpi, {
        rating: 24.2, rank: 1, strengthOfRecordRank: 3, strengthOfScheduleRank: 10,
        gameControlRank: 4, averageWinProbabilityRank: 2,
        efficiencies: { overall: 90, offense: 80.6, defense: 70.1, specialTeams: 60.1 }
    });
});

test('buildRatings: sparse SP+/FPI rows do not throw', () => {
    const ratings = S.buildRatings({ sp: [{ team: 'Georgia' }], fpi: [{ team: 'Georgia' }] }, dir4);
    assert.equal(ratings.get('Georgia').sp.rank, null);
    assert.equal(ratings.get('Georgia').sp.offense.rating, null);
    assert.equal(ratings.get('Georgia').fpi.efficiencies.overall, null);
    assert.equal(S.buildRatings({}, dir4).size, 0);
});

test('buildRatings: CFBD spellings are canonicalised (App State, San José State)', () => {
    const d = buildTeamDirectory([row('Appalachian State', 'Sun Belt'), row('San José State', 'Mountain West')]);
    const ratings = S.buildRatings({
        elo: [{ team: 'App State', elo: 1247 }, { team: 'San José State', elo: 1100 }]
    }, d);
    assert.equal(ratings.get('Appalachian State').elo.rank, 1);
    assert.equal(ratings.get('San Jose State').elo.rank, 2);
});

// ── Stats ────────────────────────────────────────────────────────────────────

test('formatStat: every format', () => {
    assert.equal(S.formatStat(3.6, 'integer'), '4');
    assert.equal(S.formatStat(12, 'integer'), '12');
    assert.equal(S.formatStat(34.567, 'decimal1'), '34.6');
    assert.equal(S.formatStat(7, 'decimal1'), '7.0');
    assert.equal(S.formatStat(5.678, 'decimal2'), '5.68');
    assert.equal(S.formatStat(0.4567, 'percent'), '45.7%');
    assert.equal(S.formatStat(1, 'percent'), '100.0%');
    assert.equal(S.formatStat(0, 'percent'), '0.0%');
    assert.equal(S.formatStat(3, 'signed0'), '+3');
    assert.equal(S.formatStat(-2, 'signed0'), '-2');
    assert.equal(S.formatStat(0, 'signed0'), '0');
    assert.equal(S.formatStat(2.34, 'signed1'), '+2.3');
    assert.equal(S.formatStat(-7.06, 'signed1'), '-7.1');
    assert.equal(S.formatStat(0, 'signed1'), '0');
    assert.equal(S.formatStat(2, 'signed1'), '+2');
    assert.equal(S.formatStat(1800, 'clock'), '30:00');
    assert.equal(S.formatStat(1805.4, 'clock'), '30:05');
    assert.equal(S.formatStat(1865, 'clock'), '31:05');
    assert.equal(S.formatStat(59.6, 'clock'), '1:00');
    assert.equal(S.formatStat(0, 'clock'), '0:00');
    assert.equal(S.formatStat(12.5, 'mystery'), '12.5');
});

test('formatStat: null/undefined -> null', () => {
    assert.equal(S.formatStat(null, 'integer'), null);
    assert.equal(S.formatStat(undefined, 'decimal1'), null);
});

const catalog = key => S.STAT_CATALOG.find(s => s.key === key);

test('STAT_CATALOG: keys unique, headline stats exist, formats are known', () => {
    const keys = S.STAT_CATALOG.map(s => s.key);
    assert.equal(new Set(keys).size, keys.length);
    for (const k of S.HEADLINE_STATS) assert.ok(keys.includes(k), k);
    const formats = new Set(['integer', 'decimal1', 'decimal2', 'percent', 'signed0', 'signed1', 'clock']);
    for (const s of S.STAT_CATALOG) {
        assert.ok(formats.has(s.format), `${s.key}: ${s.format}`);
        assert.equal(typeof s.higherIsBetter, 'boolean');
    }
});

test('stat semantics: turnovers = giveaways, turnoversOpponent = takeaways', () => {
    const raw = { turnovers: 20, turnoversOpponent: 12, games: 12 };
    assert.equal(catalog('giveaways').value(raw), 20);
    assert.equal(catalog('takeaways').value(raw), 12);
    assert.equal(catalog('turnoverMargin').value(raw), -8);
    assert.equal(catalog('turnoverMargin').value({ turnovers: 5 }), null);
    assert.equal(catalog('turnoverMargin').value({ turnoversOpponent: 5 }), null);
});

test('stat semantics: passesIntercepted = interceptions made by the defense (not thrown)', () => {
    const raw = { interceptions: 9, passesIntercepted: 14 };
    assert.equal(catalog('interceptions').value(raw), 14);
    assert.equal(catalog('interceptions').group, 'defense');
    assert.equal(catalog('interceptions').higherIsBetter, true);
});

test('stat semantics: sacksOpponent = sacks allowed (lower is better); sacks = made by defense', () => {
    const raw = { sacks: 40, sacksOpponent: 17 };
    assert.equal(catalog('sacksAllowed').value(raw), 17);
    assert.equal(catalog('sacksAllowed').higherIsBetter, false);
    assert.equal(catalog('sacksAllowed').group, 'offense');
    assert.equal(catalog('sacks').value(raw), 40);
    assert.equal(catalog('sacks').higherIsBetter, true);
});

test('stat direction: lower-is-better stats', () => {
    for (const k of ['sacksAllowed', 'giveaways', 'pointsAllowedPerGame', 'yardsAllowedPerGame',
        'passingYardsAllowedPerGame', 'rushingYardsAllowedPerGame', 'yardsPerPlayAllowed',
        'thirdDownPctAllowed', 'penaltiesPerGame', 'penaltyYardsPerGame']) {
        assert.equal(catalog(k).higherIsBetter, false, k);
    }
    for (const k of ['pointsPerGame', 'totalYardsPerGame', 'sacks', 'interceptions', 'takeaways',
        'turnoverMargin', 'scoringMargin', 'thirdDownPct']) {
        assert.equal(catalog(k).higherIsBetter, true, k);
    }
});

test('stat formulas: per-game, per-play, percentages, possession', () => {
    const raw = {
        games: 12, totalYards: 5400, netPassingYards: 3000, rushingYards: 2400,
        passAttempts: 400, rushingAttempts: 500, passCompletions: 260,
        thirdDowns: 150, thirdDownConversions: 60, fourthDowns: 0, fourthDownConversions: 0,
        possessionTime: 21600, firstDowns: 288,
        totalYardsOpponent: 4200, passAttemptsOpponent: 300, rushingAttemptsOpponent: 300,
        kickReturns: 10, kickReturnYards: 215
    };
    assert.equal(catalog('totalYardsPerGame').value(raw), 450);
    assert.equal(catalog('passingYardsPerGame').value(raw), 250);
    assert.equal(catalog('rushingYardsPerGame').value(raw), 200);
    assert.equal(catalog('yardsPerPlay').value(raw), 6);
    assert.equal(catalog('yardsPerPassAttempt').value(raw), 7.5);
    assert.equal(catalog('yardsPerRush').value(raw), 4.8);
    assert.equal(catalog('completionPct').value(raw), 0.65);
    assert.equal(catalog('thirdDownPct').value(raw), 0.4);
    assert.equal(catalog('fourthDownPct').value(raw), null); // 0 attempts -> no value, not NaN
    assert.equal(catalog('timeOfPossession').value(raw), 1800);
    assert.equal(catalog('firstDownsPerGame').value(raw), 24);
    assert.equal(catalog('yardsAllowedPerGame').value(raw), 350);
    assert.equal(catalog('yardsPerPlayAllowed').value(raw), 7);
    assert.equal(catalog('kickReturnAverage').value(raw), 21.5);
    assert.equal(catalog('puntReturnAverage').value(raw), null);
    assert.equal(catalog('totalYardsPerGame').value({ totalYards: 100 }), null); // no games
    assert.equal(catalog('totalYardsPerGame').value({ games: 0, totalYards: 100 }), null);
});

test('stat formulas: scoring stats come from the points object', () => {
    const p = { games: 4, pointsFor: 100, pointsAgainst: 60 };
    assert.equal(catalog('pointsPerGame').value({}, p), 25);
    assert.equal(catalog('pointsAllowedPerGame').value({}, p), 15);
    assert.equal(catalog('scoringMargin').value({}, p), 10);
    assert.equal(catalog('pointsPerGame').value({}, undefined), null);
    assert.equal(catalog('scoringMargin').value({}, undefined), null);
});

test('rankedStatsByTeam: higher-is-better ranks descending, lower-is-better ascending', () => {
    const raw = new Map([
        ['Georgia', { sacks: 50, sacksOpponent: 10 }],
        ['Alabama', { sacks: 30, sacksOpponent: 30 }],
        ['Michigan', { sacks: 40, sacksOpponent: 20 }]
    ]);
    const out = S.rankedStatsByTeam(raw, new Map());
    assert.deepEqual(out.get('Georgia').sacks, { value: 50, rank: 1, of: 3 });
    assert.deepEqual(out.get('Michigan').sacks, { value: 40, rank: 2, of: 3 });
    assert.deepEqual(out.get('Alabama').sacks, { value: 30, rank: 3, of: 3 });
    // fewer sacks allowed is better
    assert.deepEqual(out.get('Georgia').sacksAllowed, { value: 10, rank: 1, of: 3 });
    assert.deepEqual(out.get('Michigan').sacksAllowed, { value: 20, rank: 2, of: 3 });
    assert.deepEqual(out.get('Alabama').sacksAllowed, { value: 30, rank: 3, of: 3 });
});

test('rankedStatsByTeam: ties share a rank and the next rank skips', () => {
    const raw = new Map([
        ['A', { sacksOpponent: 10 }], ['B', { sacksOpponent: 20 }],
        ['C', { sacksOpponent: 20 }], ['D', { sacksOpponent: 30 }]
    ]);
    const out = S.rankedStatsByTeam(raw, new Map());
    assert.deepEqual(['A', 'B', 'C', 'D'].map(t => out.get(t).sacksAllowed.rank), [1, 2, 2, 4]);
});

test('rankedStatsByTeam: near-equal floats count as tied', () => {
    const raw = new Map([
        ['A', { games: 10, totalYards: 4500 }],
        ['B', { games: 3, totalYards: 1350 }],   // 450 exactly
        ['C', { games: 7, totalYards: 3150.0000000001 }]
    ]);
    const out = S.rankedStatsByTeam(raw, new Map());
    assert.deepEqual(['A', 'B', 'C'].map(t => out.get(t).totalYardsPerGame.rank), [1, 1, 1]);
});

test('rankedStatsByTeam: `of` counts only teams that have a value; missing stats are absent', () => {
    const raw = new Map([
        ['A', { sacks: 5 }], ['B', { sacks: 7 }], ['C', {}]
    ]);
    const out = S.rankedStatsByTeam(raw, new Map());
    assert.equal(out.get('A').sacks.of, 2);
    assert.equal(out.get('B').sacks.rank, 1);
    assert.equal(out.get('C').sacks, undefined);
    assert.deepEqual(out.get('C'), {});
    assert.equal(out.size, 3);
});

test('rankedStatsByTeam: a value of 0 is ranked (not treated as missing)', () => {
    const raw = new Map([['A', { sacks: 0 }], ['B', { sacks: 3 }]]);
    const out = S.rankedStatsByTeam(raw, new Map());
    assert.deepEqual(out.get('A').sacks, { value: 0, rank: 2, of: 2 });
});

test('rankedStatsByTeam: scoring stats use the points map', () => {
    const raw = new Map([['Georgia', {}], ['Alabama', {}]]);
    const points = new Map([
        ['Georgia', { games: 2, pointsFor: 70, pointsAgainst: 30 }],
        ['Alabama', { games: 2, pointsFor: 37, pointsAgainst: 51 }]
    ]);
    const out = S.rankedStatsByTeam(raw, points);
    assert.equal(out.get('Georgia').pointsPerGame.value, 35);
    assert.equal(out.get('Georgia').pointsPerGame.rank, 1);
    assert.equal(out.get('Georgia').pointsAllowedPerGame.rank, 1);  // 15 < 25.5
    assert.equal(out.get('Alabama').pointsAllowedPerGame.rank, 2);
    assert.equal(out.get('Alabama').scoringMargin.value, -7);
    assert.equal(out.get('Alabama').scoringMargin.rank, 2);
});

test('rawStatsByTeam: FBS only, canonical names, non-numeric values become null', () => {
    const d = buildTeamDirectory([row('Florida Atlantic', 'American Athletic'), row('Georgia', 'SEC')]);
    const raw = S.rawStatsByTeam([
        { team: 'Florida Atlantic', statName: 'games', statValue: 12 },
        { team: 'Florida Atlantic', statName: 'sacks', statValue: '31' },
        { team: 'Florida Atlantic', statName: 'penalties', statValue: null },
        { team: 'Montana', statName: 'games', statValue: 11 }
    ], d);
    assert.deepEqual([...raw.keys()], ['FAU']);
    assert.deepEqual(raw.get('FAU'), { games: 12, sacks: 31, penalties: null });
});

// ── End to end: a tiny 4-team league ─────────────────────────────────────────

const statRows = (team, obj) => Object.entries(obj).map(([statName, statValue]) => ({ team, statName, statValue }));

const datasets = {
    records: [
        rec('Georgia', [2, 0], [1, 0]),
        rec('Alabama', [0, 2], [0, 1]),
        rec('Ohio State', [1, 1], [0, 1]),
        rec('Michigan', [1, 0], [1, 0]),
        rec('Montana', [9, 3], [7, 1])
    ],
    rankings: [
        { season: 2026, seasonType: 'regular', week: 1, polls: [poll('AP Top 25', [['Georgia', 1], ['Alabama', 2]])] },
        {
            season: 2026, seasonType: 'regular', week: 6,
            polls: [poll('AP Top 25', [['Georgia', 1, { firstPlaceVotes: 50, points: 1500 }], ['Ohio State', 2]])]
        }
    ],
    sp: [{ team: 'Georgia', rating: 30, ranking: 1, offense: { ranking: 3, rating: 40 }, defense: { ranking: 2, rating: 10 }, specialTeams: { rating: 1 } }],
    fpi: [{ team: 'Georgia', fpi: 20, resumeRanks: { fpi: 1 }, efficiencies: {} }],
    elo: [
        { team: 'Georgia', elo: 1900 }, { team: 'Alabama', elo: 1800 },
        { team: 'Ohio State', elo: 1850 }, { team: 'Michigan', elo: 1850 }, { team: 'Montana', elo: 1000 }
    ],
    talent: [{ team: 'Georgia', talent: 1000 }, { team: 'Alabama', talent: 900 }],
    teamStats: [
        ...statRows('Georgia', { games: 2, totalYards: 900, turnovers: 2, turnoversOpponent: 5, passesIntercepted: 3, interceptions: 1, sacks: 6, sacksOpponent: 1, possessionTime: 3600 }),
        ...statRows('Alabama', { games: 2, totalYards: 700, turnovers: 4, turnoversOpponent: 1, passesIntercepted: 0, interceptions: 3, sacks: 2, sacksOpponent: 5 }),
        ...statRows('Ohio State', { games: 2, totalYards: 800, turnovers: 3, turnoversOpponent: 3, passesIntercepted: 1, interceptions: 2, sacks: 3, sacksOpponent: 2 }),
        ...statRows('Michigan', { games: 1, totalYards: 450, turnovers: 1, turnoversOpponent: 2, passesIntercepted: 2, interceptions: 0, sacks: 4, sacksOpponent: 0 }),
        ...statRows('Montana', { games: 12, totalYards: 6000 })
    ],
    games
};

const model = S.buildSeasonModel(2026, dir4, datasets);

test('buildSeasonModel: assembles records, standings, polls, ratings and stats', () => {
    assert.equal(model.season, 2026);
    assert.equal(model.records.size, 4);                 // Montana dropped
    assert.deepEqual(model.standings.map(t => t.conference), ['SEC', 'Big Ten']);
    assert.equal(model.polls.ap.week, 6);
    assert.equal(model.polls.coaches, null);
    assert.equal(model.pollRanks.get('Ohio State').ap, 2);
    assert.equal(model.pollRanks.get('Alabama'), undefined);  // only in the older week
    assert.equal(model.stats.has('Montana'), false);
    assert.equal(model.ratings.get('Georgia').elo.rank, 1);
    assert.deepEqual(model.available, {
        records: true, rankings: true, sp: true, fpi: true, elo: true, talent: true, teamStats: true, games: true
    });
});

test('buildSeasonModel: national ranks respect ties and stat direction', () => {
    const rank = (team, key) => model.stats.get(team)[key].rank;
    // total yards per game: Georgia 450, Michigan 450, Ohio State 400, Alabama 350
    assert.deepEqual(['Georgia', 'Michigan', 'Ohio State', 'Alabama'].map(t => rank(t, 'totalYardsPerGame')), [1, 1, 3, 4]);
    // points per game: Georgia 35, Michigan 27, Ohio State 22.5, Alabama 18.5
    assert.deepEqual(['Georgia', 'Michigan', 'Ohio State', 'Alabama'].map(t => rank(t, 'pointsPerGame')), [1, 2, 3, 4]);
    // points allowed per game: Georgia 15, Michigan 24, Ohio State 22, Alabama 25.5 (lower is better)
    assert.deepEqual(['Georgia', 'Ohio State', 'Michigan', 'Alabama'].map(t => rank(t, 'pointsAllowedPerGame')), [1, 2, 3, 4]);
    // turnover margin (takeaways - giveaways): Georgia +3, Michigan +1, Ohio State 0, Alabama -3
    assert.deepEqual(['Georgia', 'Michigan', 'Ohio State', 'Alabama'].map(t => rank(t, 'turnoverMargin')), [1, 2, 3, 4]);
    assert.equal(model.stats.get('Georgia').turnoverMargin.value, 3);
    assert.equal(model.stats.get('Alabama').giveaways.value, 4);
    assert.equal(model.stats.get('Alabama').takeaways.value, 1);
    assert.equal(model.stats.get('Alabama').interceptions.value, 0);
    assert.equal(model.stats.get('Alabama').sacksAllowed.value, 5);
    assert.equal(model.stats.get('Alabama').sacksAllowed.rank, 4);
    assert.equal(model.stats.get('Georgia').totalYardsPerGame.of, 4);
});

test('buildSeasonModel: a team with scores but no stat rows still gets scoring stats', () => {
    const m = S.buildSeasonModel(2026, dir4, { ...datasets, teamStats: statRows('Georgia', { games: 2, totalYards: 900 }) });
    assert.equal(m.stats.get('Michigan').pointsPerGame.value, 27);
    assert.equal(m.stats.get('Michigan').totalYardsPerGame, undefined);
    assert.equal(m.stats.get('Georgia').totalYardsPerGame.of, 1);
    assert.equal(m.available.teamStats, true);
});

test('buildSeasonModel: tolerates every dataset being null/missing', () => {
    const m = S.buildSeasonModel(2026, dir4, {});
    assert.equal(m.records.size, 0);
    assert.deepEqual(m.standings, []);
    assert.equal(m.polls.ap, null);
    assert.equal(m.stats.size, 0);
    assert.deepEqual(m.games, []);
    assert.ok(Object.values(m.available).every(v => v === false));
    const summary = S.seasonSummary(m);
    assert.equal(summary.teams['Georgia'].record, null);
    assert.equal(summary.teams['Georgia'].standing, null);
    assert.deepEqual(summary.teams['Georgia'].ratings, { sp: null, spOffense: null, spDefense: null, fpi: null, elo: null, talent: null });
    assert.deepEqual(S.teamDetail(m, 'Georgia').polls, { ap: null, coaches: null, cfp: null });
});

test('seasonSummary: league-wide payload', () => {
    const s = S.seasonSummary(model);
    assert.equal(s.season, 2026);
    assert.equal(s.teamCount, 4);
    assert.equal(s.polls.ap.week, 6);
    assert.equal(s.standings.length, 2);
    assert.deepEqual(Object.keys(s.teams).sort(), ['Alabama', 'Georgia', 'Michigan', 'Ohio State']);

    const ga = s.teams['Georgia'];
    assert.equal(ga.conference, 'SEC');
    assert.deepEqual(ga.record, { wins: 2, losses: 0, ties: 0, confWins: 1, confLosses: 0, confTies: 0 });
    assert.deepEqual(ga.standing, { rank: 1, of: 2, tied: false });
    assert.deepEqual(ga.polls, { ap: 1, coaches: null, cfp: null });
    assert.deepEqual(ga.ratings, { sp: 1, spOffense: 3, spDefense: 2, fpi: 1, elo: 1, talent: 1 });
    assert.deepEqual(ga.stats.pointsPerGame, { value: 35, rank: 1 });
    assert.deepEqual(ga.stats.turnoverMargin, { value: 3, rank: 1 });
    assert.deepEqual(Object.keys(ga.stats), S.HEADLINE_STATS);
    assert.equal(ga.portal, null);
});

test('seasonSummary: unranked / unrated team and portal passthrough', () => {
    const s = S.seasonSummary(model, { Alabama: { in: 3, out: 5 } });
    assert.deepEqual(s.teams['Alabama'].polls, { ap: null, coaches: null, cfp: null });
    assert.equal(s.teams['Alabama'].ratings.sp, null);
    assert.equal(s.teams['Alabama'].ratings.elo, 4);
    assert.deepEqual(s.teams['Alabama'].portal, { in: 3, out: 5 });
    assert.equal(s.teams['Georgia'].portal, null);
    assert.equal(s.teams['Alabama'].record.wins, 0);
    // headline stat values are rounded to 2 places
    assert.equal(s.teams['Ohio State'].stats.pointsAllowedPerGame.value, 22);
});

test('seasonSummary: tied standings flag is carried through', () => {
    const m = S.buildSeasonModel(2026, dir4, {
        records: [rec('Georgia', [1, 0], [1, 0]), rec('Alabama', [1, 0], [1, 0])]
    });
    const s = S.seasonSummary(m);
    assert.deepEqual(s.teams['Georgia'].standing, { rank: 1, of: 2, tied: true });
    assert.deepEqual(s.teams['Alabama'].standing, { rank: 1, of: 2, tied: true });
});

test('teamDetail: unknown team -> null', () => {
    assert.equal(S.teamDetail(model, 'Montana'), null);
    assert.equal(S.teamDetail(model, 'Nowhere'), null);
});

test('teamDetail: one team for one season', () => {
    const d = S.teamDetail(model, 'Georgia');
    assert.equal(d.team, 'Georgia');
    assert.equal(d.season, 2026);
    assert.equal(d.info.conference, 'SEC');
    assert.equal(d.record.wins, 2);
    assert.equal(d.record.conference.wins, 1);
    assert.deepEqual(
        { ...d.standing, table: d.standing.table.map(t => t.team) },
        { conference: 'SEC', rank: 1, of: 2, tied: false, table: ['Georgia', 'Alabama'] }
    );
    assert.deepEqual(d.polls, { ap: { rank: 1, week: 6, seasonType: 'regular' }, coaches: null, cfp: null });
    assert.equal(d.ratings.elo.rank, 1);
    assert.equal(d.advanced, null);
    assert.equal(d.portal, null);
    assert.equal(d.available.sp, true);
});

test('teamDetail: stats list is catalog-ordered, only includes available stats, with display values', () => {
    const d = S.teamDetail(model, 'Georgia');
    const keys = d.stats.map(s => s.key);
    const order = S.STAT_CATALOG.map(s => s.key);
    assert.deepEqual(keys, order.filter(k => keys.includes(k)));
    assert.ok(!keys.includes('kickReturnAverage'));   // no raw data for it
    const ppg = d.stats.find(s => s.key === 'pointsPerGame');
    assert.deepEqual(ppg, {
        key: 'pointsPerGame', label: 'Points per game', group: 'offense',
        value: 35, display: '35.0', rank: 1, of: 4, higherIsBetter: true
    });
    const margin = d.stats.find(s => s.key === 'turnoverMargin');
    assert.equal(margin.display, '+3');
    const top = d.stats.find(s => s.key === 'timeOfPossession');
    assert.equal(top.display, '30:00');
    const sa = d.stats.find(s => s.key === 'sacksAllowed');
    assert.equal(sa.higherIsBetter, false);
    assert.equal(sa.rank, 2);   // Michigan 0 allowed, Georgia 1 -> 2nd best
});

test('teamDetail: schedule includes ranked-opponent info; polls reflect the team\'s own rank', () => {
    const d = S.teamDetail(model, 'Alabama');
    assert.deepEqual(d.schedule.map(r => [r.opponent, r.result, r.opponentRank]), [
        ['Ohio State', 'L', 2],
        ['Georgia', 'L', 1]
    ]);
    assert.deepEqual(d.polls.ap, { rank: null, week: 6, seasonType: 'regular' });
    assert.equal(d.standing.rank, 2);
    assert.equal(d.record.losses, 2);
});

test('teamDetail: advanced block is trimmed, portal passes through', () => {
    const advanced = {
        offense: { plays: 800, ppa: 0.123456, successRate: 0.5, havoc: { total: 0.1111, frontSeven: 0.05, db: 0.0611, extra: 1 } },
        defense: null
    };
    const d = S.teamDetail(model, 'Georgia', { advanced, portal: { in: 1 } });
    assert.equal(d.advanced.offense.plays, 800);
    assert.equal(d.advanced.offense.ppa, 0.123);
    assert.deepEqual(d.advanced.offense.havoc, { total: 0.111, frontSeven: 0.05, db: 0.061 });
    assert.equal(d.advanced.offense.explosiveness, null);
    assert.equal(d.advanced.offense.standardDowns, null);
    assert.equal(d.advanced.defense, null);
    assert.deepEqual(d.portal, { in: 1 });
    assert.equal(S.trimAdvanced(null), null);
});

// ── Early-season standings ───────────────────────────────────────────────────

test('buildStandings: a team with 0 conference games still appears in its conference table', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC'], ['Notre Dame', 'FBS Independents']],
        [
            rec('Georgia', [1, 0], [0, 0]),
            rec('Alabama', [0, 1], [0, 0]),
            rec('Notre Dame', [1, 0], [0, 0])
        ]
    );
    const sec = tables.find(t => t.conference === 'SEC');
    assert.deepEqual(sec.teams.map(t => t.team), ['Georgia', 'Alabama']);
    // No conference games yet: both share the top rank rather than being
    // ranked by overall record as if they were independents.
    assert.deepEqual(sec.teams.map(t => [t.rank, t.tied]), [[1, true], [1, true]]);
    assert.ok(!tables.find(t => t.conference === 'Independent').teams.some(t => t.team === 'Georgia'));
});

test('buildStandings: once a conference game is played it decides the order, not overall record', () => {
    const tables = standingsFor(
        [['Georgia', 'SEC'], ['Alabama', 'SEC']],
        [
            rec('Georgia', [3, 0], [0, 1]),
            rec('Alabama', [1, 2], [1, 0])
        ]
    );
    assert.deepEqual(tables[0].teams.map(t => t.team), ['Alabama', 'Georgia']);
});

test('L1: buildStandings ranks 0-0 conference teams above 0-1 teams and below teams with wins', () => {
    const tables = standingsFor(
        [['Alabama', 'SEC'], ['LSU', 'SEC'], ['Tennessee', 'SEC'], ['Auburn', 'SEC'], ['Georgia', 'SEC']],
        [
            rec('Alabama', [2, 0], [1, 0]),
            rec('LSU', [2, 1], [1, 1]),
            rec('Tennessee', [2, 0], [0, 0]),
            rec('Auburn', [1, 1], [0, 0]),
            rec('Georgia', [1, 1], [0, 1])
        ]
    );
    const sec = tables[0].teams;
    assert.deepEqual(sec.map(t => [t.team, t.rank, t.tied]), [
        ['Alabama', 1, false],
        ['LSU', 2, false],
        ['Tennessee', 3, true],
        ['Auburn', 3, true],
        ['Georgia', 5, false]
    ]);
});
