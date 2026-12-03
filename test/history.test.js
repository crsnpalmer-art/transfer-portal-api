const test = require('node:test');
const assert = require('node:assert/strict');
const history = require('../lib/history');

// ── Matchups ─────────────────────────────────────────────────────────────────

const game = (season, date, homeTeam, homeScore, awayTeam, awayScore) =>
    ({ season, week: 13, seasonType: 'regular', date, neutralSite: false, venue: 'V', homeTeam, homeScore, awayTeam, awayScore, winner: null });

test('matchupSummary counts the record from the games, newest first', () => {
    const row = {
        team1: 'Alabama', team2: 'Auburn', team1Wins: 99, team2Wins: 99, ties: 9,
        games: [
            game(2024, '2024-11-30T20:30:00.000Z', 'Alabama', 28, 'Auburn', 14),
            game(1907, '1907-11-16T00:00:00.000Z', 'Alabama', 6, 'Auburn', 6),
            game(2026, '2026-11-29T00:30:00.000Z', 'Alabama', 23, 'Auburn', 30),
            game(2025, '2025-11-29T00:30:00.000Z', 'Auburn', 17, 'Alabama', 20)
        ]
    };
    const m = history.matchupSummary(row, 'Alabama', 'Auburn');
    assert.equal(m.team1Wins, 2);
    assert.equal(m.team2Wins, 1);
    assert.equal(m.ties, 1);
    assert.equal(m.gamesPlayed, 4);
    assert.deepEqual([m.firstSeason, m.lastSeason], [1907, 2026]);
    assert.deepEqual(m.games.map(g => g.season), [2026, 2025, 2024, 1907]);
    assert.equal(m.games[0].winner, 'Auburn');
    assert.equal(m.games[3].tie, true);
    assert.deepEqual(m.streak, { team: 'Auburn', count: 1 });
    assert.equal(m.lastMeeting.season, 2026);
});

test('matchupSummary streaks run back over consecutive wins and skip unplayed games', () => {
    const row = {
        games: [
            game(2027, '2027-11-28T00:00:00.000Z', 'Texas', null, 'Texas A&M', null),
            game(2026, '2026-11-28T00:00:00.000Z', 'Texas', 31, 'Texas A&M', 20),
            game(2025, '2025-11-29T00:00:00.000Z', 'Texas A&M', 17, 'Texas', 27),
            game(2024, '2024-11-30T00:00:00.000Z', 'Texas A&M', 30, 'Texas', 21)
        ]
    };
    const m = history.matchupSummary(row, 'Texas', 'Texas A&M');
    assert.deepEqual(m.streak, { team: 'Texas', count: 2 });
    assert.equal(m.gamesPlayed, 3);
    assert.equal(m.games.length, 4);
    assert.equal(m.games[0].winner, null);
    assert.equal(m.lastMeeting.season, 2026);
});

test('matchupSummary maps CFBD names and copes with no games', () => {
    const canonical = name => (name === 'Miami (FL)' ? 'Miami' : name);
    const m = history.matchupSummary({ games: [game(2020, '2020-10-01T00:00:00Z', 'Miami (FL)', 10, 'FSU', 3)] }, 'Miami', 'FSU', canonical);
    assert.equal(m.team1Wins, 1);
    assert.equal(m.games[0].homeTeam, 'Miami');
    const none = history.matchupSummary(null, 'A', 'B');
    assert.deepEqual([none.gamesPlayed, none.streak, none.lastMeeting, none.firstSeason], [0, null, null, null]);
});

// ── Playoff bracket ──────────────────────────────────────────────────────────

const team = (school, conference = 'SEC') => ({ id: 1, school, conference });
const CFP = {
    season: 2024,
    format: 'twelve_team_2024',
    teamCount: 12,
    status: 'completed',
    champion: team('Ohio State', 'Big Ten'),
    participants: [
        { team: team('Texas'), committeeRank: 3, seed: 5, bidType: 'at_large', qualificationReason: null, conferenceChampion: false, qualifyingConference: null, firstRoundBye: false, outcome: 'eliminated', eliminatedRound: 'semifinal' },
        { team: team('Oregon', 'Big Ten'), committeeRank: 1, seed: 1, bidType: 'automatic', qualificationReason: 'x', conferenceChampion: true, qualifyingConference: 'Big Ten', firstRoundBye: true, outcome: 'eliminated', eliminatedRound: 'quarterfinal' }
    ],
    rounds: [
        {
            code: 'quarterfinal', name: 'Quarterfinals', order: 2,
            matchups: [{ id: 36, bracketSlot: 'QF2', round: 'quarterfinal', roundName: 'Quarterfinals', roundOrder: 2, matchupOrder: 2, startDate: null, bowlName: 'Peach Bowl', slots: [], game: null, advancesTo: null }]
        },
        {
            code: 'first_round', name: 'First Round', order: 1,
            matchups: [{
                id: 31, bracketSlot: 'FR1', round: 'first_round', roundName: 'First Round', roundOrder: 1, matchupOrder: 1,
                startDate: '2024-12-21T21:00:00.000Z', bowlName: null,
                slots: [
                    { position: 2, seed: 12, participant: team('Clemson', 'ACC'), source: null },
                    { position: 1, seed: 5, participant: team('Texas'), source: null }
                ],
                game: { id: 1, startDate: '2024-12-21T21:00:00.000Z', completed: true, homeTeam: team('Texas'), homePoints: 38, awayTeam: team('Clemson', 'ACC'), awayPoints: 24, venueId: 1, venue: 'DKR' },
                advancesTo: { matchupId: 36, bracketSlot: 'QF2', position: 2 }
            }]
        }
    ]
};

test('playoffBracket orders seeds and rounds and works out winners', () => {
    const b = history.playoffBracket(CFP);
    assert.equal(b.champion, 'Ohio State');
    assert.equal(b.status, 'completed');
    assert.deepEqual(b.participants.map(p => [p.seed, p.team]), [[1, 'Oregon'], [5, 'Texas']]);
    assert.equal(b.participants[0].firstRoundBye, true);
    assert.deepEqual(b.rounds.map(r => r.code), ['first_round', 'quarterfinal']);
    const fr = b.rounds[0].matchups[0];
    assert.equal(fr.slot, 'FR1');
    assert.deepEqual(fr.teams.map(t => [t.position, t.seed, t.team]), [[1, 5, 'Texas'], [2, 12, 'Clemson']]);
    assert.equal(fr.winner, 'Texas');
    assert.deepEqual(fr.game.home, { team: 'Texas', points: 38 });
    assert.deepEqual(fr.advancesTo, { slot: 'QF2', position: 2 });
    const qf = b.rounds[1].matchups[0];
    assert.equal(qf.game, null);
    assert.equal(qf.winner, null);
});

test('playoffBracket handles an unselected bracket and bad input', () => {
    const scheduled = history.playoffBracket({ ...CFP, status: 'scheduled', champion: null, participants: [] });
    assert.equal(scheduled.champion, null);
    assert.deepEqual(scheduled.participants, []);
    assert.equal(history.playoffBracket(null), null);
    assert.equal(history.playoffBracket([]), null);
});

// ── Conference history ───────────────────────────────────────────────────────

test('conferenceHistory joins back-to-back stints and lists the newest first', () => {
    const rows = [
        { conference: 'Big 12', conferenceAbbreviation: 'B12', startYear: 2011, endYear: 2023 },
        { conference: 'SEC', conferenceAbbreviation: 'SEC', startYear: 2024, endYear: null },
        { conference: 'Southwest', conferenceAbbreviation: 'SWC', startYear: 1915, endYear: 1995 },
        { conference: 'Big 12', conferenceAbbreviation: 'B12', conferenceDivision: 'South', startYear: 1996, endYear: 2010 }
    ];
    assert.deepEqual(history.conferenceHistory(rows), [
        { conference: 'SEC', abbreviation: 'SEC', startYear: 2024, endYear: null },
        { conference: 'Big 12', abbreviation: 'B12', startYear: 1996, endYear: 2023 },
        { conference: 'Southwest', abbreviation: 'SWC', startYear: 1915, endYear: 1995 }
    ]);
    assert.deepEqual(history.conferenceHistory(null), []);
});

// ── Draft ────────────────────────────────────────────────────────────────────

test('latestDraftYear rolls over in May', () => {
    assert.equal(history.latestDraftYear(new Date('2026-04-20T12:00:00Z')), 2025);
    assert.equal(history.latestDraftYear(new Date('2026-05-01T12:00:00Z')), 2026);
    assert.equal(history.latestDraftYear(new Date('2026-12-02T12:00:00Z')), 2026);
});

const pickRow = (year, overall, round, name, collegeAthleteId = null) => ({
    collegeAthleteId, nflAthleteId: 1, collegeId: 333, collegeTeam: 'Alabama', collegeConference: 'SEC',
    nflTeamId: 1, nflTeam: 'Miami', year, overall, round, pick: overall, name, position: 'Offensive Tackle',
    height: 78, weight: 352, preDraftRanking: 17, preDraftPositionRanking: 3, preDraftGrade: 88, hometownInfo: {}
});

test('slimPick keeps the served fields with the athlete id as a string', () => {
    const p = history.slimPick(pickRow(2026, 12, 1, 'Kadyn Proctor', 4870976));
    assert.deepEqual(p, {
        year: 2026, round: 1, pick: 12, overall: 12, name: 'Kadyn Proctor', position: 'Offensive Tackle',
        nflTeam: 'Miami', collegeTeam: 'Alabama', collegeAthleteId: '4870976', preDraftRanking: 17, preDraftGrade: 88
    });
});

test('draftHistory groups picks by year in draft order', () => {
    const picks = [pickRow(2025, 40, 2, 'B'), pickRow(2026, 50, 2, 'C'), pickRow(2026, 12, 1, 'A'), pickRow(2024, 3, 1, 'D')]
        .map(row => history.slimPick(row));
    const h = history.draftHistory(picks);
    assert.equal(h.totalPicks, 4);
    assert.equal(h.firstRoundPicks, 2);
    assert.deepEqual(h.years.map(y => [y.year, y.count, y.firstRound]), [[2026, 2, 1], [2025, 1, 0], [2024, 1, 1]]);
    assert.deepEqual(h.years[0].picks.map(p => p.name), ['A', 'C']);
});

test('findDraftPick matches on the college athlete id', () => {
    const picks = [history.slimPick(pickRow(2026, 12, 1, 'Kadyn Proctor', 4870976))];
    assert.deepEqual(history.findDraftPick(picks, 4870976), { year: 2026, round: 1, pick: 12, overall: 12, nflTeam: 'Miami' });
    assert.equal(history.findDraftPick(picks, '1'), null);
    assert.equal(history.findDraftPick(picks, null), null);
    assert.equal(history.findDraftPick(null, 4870976), null);
});
