const test = require('node:test');
const assert = require('node:assert/strict');
const o = require('../lib/offseason');

const season = (school, year, games, wins, losses) => ({ school, conference: 'SEC', year, games, wins, losses, ties: 0, srs: 10.04, spOverall: 20.06 });

const ALABAMA_COACHES = [
    { id: 564, firstName: 'Kalen', lastName: 'DeBoer', hireDate: '2024-01-12T00:00:00.000Z',
        seasons: [season('Alabama', 2024, 13, 9, 4), season('Alabama', 2025, 15, 11, 4), season('Alabama', 2026, 0, 0, 0)] },
    { id: 406, firstName: 'Nick', lastName: 'Saban', hireDate: '2007-01-03T00:00:00.000Z',
        seasons: [season('Alabama', 2022, 13, 11, 2), season('Alabama', 2023, 14, 12, 2)] },
    { id: 1, firstName: 'Old', lastName: 'Coach', hireDate: null, seasons: [season('Alabama', 1990, 11, 7, 4)] }
];

test('teamCoaches names the current coach and counts only seasons with games', () => {
    const { current, history } = o.teamCoaches(ALABAMA_COACHES, 'Alabama', 2026);
    assert.equal(current.name, 'Kalen DeBoer');
    assert.equal(current.id, '564');
    assert.deepEqual(current.record, { wins: 20, losses: 8, ties: 0, seasons: 2 });
    assert.equal(current.firstYear, 2024);
    assert.deepEqual(history.map(c => c.name), ['Nick Saban', 'Old Coach']);
});

test('teamCoaches before CFBD adds next season keeps the latest coach and caps historical years', () => {
    assert.equal(o.teamCoaches(ALABAMA_COACHES, 'Alabama', 2027).current.name, 'Kalen DeBoer');
    const hist2023 = o.teamCoaches(ALABAMA_COACHES, 'Alabama', 2023);
    assert.equal(hist2023.current.name, 'Nick Saban');
    assert.deepEqual(hist2023.history.map(c => c.name), ['Old Coach']);
    const hist2022 = o.teamCoaches(ALABAMA_COACHES, 'Alabama', 2022);
    assert.equal(hist2022.current.name, 'Nick Saban');
    assert.equal(hist2022.current.lastYear, 2022);
    assert.deepEqual(hist2022.current.record, { wins: 11, losses: 2, ties: 0, seasons: 1 });
    assert.deepEqual(o.teamCoaches(null, 'Alabama', 2026), { current: null, history: [] });
});

test('teamCoaches picks the later hire when the job changed mid-season', () => {
    const rows = [
        { id: 1, firstName: 'Fired', lastName: 'Coach', hireDate: '2020-01-01', seasons: [season('X', 2026, 6, 2, 4)] },
        { id: 2, firstName: 'Interim', lastName: 'Coach', hireDate: '2026-10-15', seasons: [season('X', 2026, 6, 3, 3)] }
    ];
    assert.equal(o.teamCoaches(rows, 'X', 2026).current.name, 'Interim Coach');

    const withNull = [
        { id: 1, firstName: 'Unknown', lastName: 'Date', hireDate: null, seasons: [season('X', 2026, 6, 2, 4)] },
        { id: 2, firstName: 'Dated', lastName: 'Hire', hireDate: '2026-10-15', seasons: [season('X', 2026, 6, 3, 3)] }
    ];
    assert.equal(o.teamCoaches(withNull, 'X', 2026).current.name, 'Dated Hire');
});

test('coachProfile joins consecutive seasons at one school into stints', () => {
    const row = { id: 564, firstName: 'Kalen', lastName: 'DeBoer', hireDate: '2024-01-12',
        seasons: [season('Washington', 2022, 13, 11, 2), season('Washington', 2023, 15, 14, 1),
            season('Alabama', 2024, 13, 9, 4), season('Alabama', 2025, 15, 11, 4)] };
    const p = o.coachProfile(row, name => (name === 'Washington' ? 'UW' : name));
    assert.equal(p.name, 'Kalen DeBoer');
    assert.deepEqual(p.record, { wins: 45, losses: 11, ties: 0, seasons: 4 });
    assert.deepEqual(p.stints.map(s => [s.team, s.firstYear, s.lastYear]), [['Alabama', 2024, 2025], ['UW', 2022, 2023]]);
    assert.equal(p.career[0].year, 2025);
    assert.equal(p.career[0].srs, 10);
});

const recruit = (name, committedTo, stars, rating, ranking, extra = {}) => o.slimRecruit({
    id: name, athleteId: extra.athleteId ?? null, year: 2027, name, school: 'Some HS', committedTo,
    position: extra.position || 'WR', height: 72, weight: 190, stars, rating, ranking, city: 'Austin', stateProvince: 'TX'
});
const FBS = new Set(['Alabama', 'Texas', 'Ohio State']);
const isFbs = name => FBS.has(name);

test('slimRecruit keeps the served fields', () => {
    const r = o.slimRecruit({ id: 1, athleteId: 55, year: 2026, name: 'A', school: 'IMG', committedTo: 'Miami (FL)',
        position: 'QB', height: 75.5, weight: 210, stars: 5, rating: 0.99871, ranking: 3, city: 'Bradenton', stateProvince: 'FL',
        hometownInfo: { latitude: 1 } }, name => (name === 'Miami (FL)' ? 'Miami' : name));
    assert.deepEqual(r, { id: '1', athleteId: '55', year: 2026, name: 'A', position: 'QB', stars: 5, rating: 0.9987,
        ranking: 3, highSchool: 'IMG', hometown: 'Bradenton, FL', heightInches: 75.5, weight: 210, committedTo: 'Miami' });
});

test('recruitingClasses without CFBD rankings orders by average rating, small classes last', () => {
    const many = (team, n, rating) => Array.from({ length: n }, (_, i) => recruit(`${team}${i}`, team, 3, rating, null));
    const recruits = [
        ...many('Texas', 30, 0.84),                       // big class, lower ratings
        recruit('A1', 'Alabama', 5, 0.99, 1), recruit('A2', 'Alabama', 4, 0.93, 40), ...many('Alabama', 3, 0.9),
        recruit('O1', 'Ohio State', 5, 0.99, 2),          // one commit: not ranked ahead of full classes
        recruit('U1', null, 4, 0.92, 50), recruit('F1', 'Some FCS', 3, 0.8, null)
    ];
    const { rankingSource, teams } = o.recruitingClasses(recruits, [], isFbs);
    assert.equal(rankingSource, 'averageRating');
    assert.deepEqual(teams.map(t => [t.team, t.rank, t.commits]), [['Alabama', 1, 5], ['Texas', 2, 30], ['Ohio State', 3, 1]]);
    assert.deepEqual(teams[0].stars, { five: 1, four: 1, three: 3 });
    assert.equal(teams[0].averageRating, 0.924);
});

test('recruitingClasses uses CFBD ranks and points when they exist', () => {
    const recruits = [recruit('A1', 'Alabama', 5, 0.99, 1), recruit('T1', 'Texas', 4, 0.95, 20)];
    const rankings = [{ team: 'Texas', rank: 1, points: 310.674 }, { team: 'Alabama', rank: 2, points: 300 }, { team: 'Some FCS', rank: 3, points: 1 }];
    const { rankingSource, teams } = o.recruitingClasses(recruits, rankings, isFbs);
    assert.equal(rankingSource, 'cfbd');
    assert.deepEqual(teams.map(t => [t.team, t.rank, t.points]), [['Texas', 1, 310.67], ['Alabama', 2, 300]]);
});

test('teamClass lists recruits by ranking and counts positions', () => {
    const recruits = [
        recruit('B', 'Alabama', 4, 0.93, 40, { position: 'WR' }), recruit('A', 'Alabama', 5, 0.99, 1, { position: 'QB' }),
        recruit('C', 'Alabama', 3, 0.85, null, { position: 'WR' }), recruit('T', 'Texas', 4, 0.95, 20)
    ];
    const classes = o.recruitingClasses(recruits, [], isFbs);
    const mine = o.teamClass(recruits, 'Alabama', classes);
    assert.equal(mine.rank, 2);      // three commits: after Texas (fewer than five, so listed last)
    assert.equal(mine.commits, 3);
    assert.deepEqual(mine.recruits.map(r => r.name), ['A', 'B', 'C']);
    assert.deepEqual(mine.positions, [{ position: 'WR', commits: 2 }, { position: 'QB', commits: 1 }]);
    assert.equal(o.teamClass(recruits, 'Ohio State', classes).commits, 0);
});

test('findRecruit matches by athlete id across the classes given', () => {
    const c2025 = [recruit('X', 'Texas', 4, 0.9, 99, { athleteId: 7 })];
    const c2026 = [recruit('Y', 'Texas', 5, 0.99, 2, { athleteId: 8 })];
    assert.equal(o.findRecruit([c2026, c2025], 7).name, 'X');
    assert.equal(o.findRecruit([c2026, null], '8').name, 'Y');
    assert.equal(o.findRecruit([c2026], 9), null);
    assert.equal(o.findRecruit([c2026], null), null);
});

test('returning production is keyed by team and ranked by share of PPA back', () => {
    const rows = [
        { season: 2026, team: 'Alabama', percentPPA: 0.264, usage: 0.301, totalPPA: 120.24 },
        { season: 2026, team: 'Miami (FL)', percentPPA: 0.71, usage: 0.65 },
        { season: 2026, team: 'Texas', percentPPA: null, usage: 0.5 }
    ];
    const map = o.rankReturning(o.returningByTeam(rows, name => (name === 'Miami (FL)' ? 'Miami' : name)));
    assert.equal(map.Miami.rank, 1);
    assert.equal(map.Alabama.rank, 2);
    assert.equal(map.Alabama.totalPPA, 120.2);
    assert.equal(map.Texas.rank, null);
    assert.deepEqual(o.returningByTeam(null), {});
});
