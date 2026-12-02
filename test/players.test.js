const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizeName, fuzzyFirstNameMatch, positionsCompatible,
    buildRosterIndex, matchRosterPlayer, classLabel, formatHeight,
    formatHometown, bioFromRoster, pickSearchResult, careerFromStints
} = require('../lib/players');

test('normalizeName: case, whitespace and empty input', () => {
    assert.equal(normalizeName('  Ty   SIMPSON '), 'ty simpson');
    assert.equal(normalizeName(''), '');
    assert.equal(normalizeName(null), '');
    assert.equal(normalizeName(undefined), '');
});

test('normalizeName: diacritics are stripped', () => {
    assert.equal(normalizeName('José Núñez'), 'jose nunez');
    assert.equal(normalizeName('Zéphyr Ôrsted'), 'zephyr orsted');
});

test('normalizeName: suffixes are dropped', () => {
    assert.equal(normalizeName('Marvin Harrison Jr.'), 'marvin harrison');
    assert.equal(normalizeName('Odell Beckham III'), 'odell beckham');
    assert.equal(normalizeName('Sam Smith IV'), 'sam smith');
    assert.equal(normalizeName('Bob Jones Sr'), 'bob jones');
    assert.equal(normalizeName('Al Jones II'), 'al jones');
});

test('normalizeName: apostrophes/periods removed, hyphens become spaces', () => {
    assert.equal(normalizeName("D'Andre O'Neal"), 'dandre oneal');
    assert.equal(normalizeName('D’Andre O’Neal'), 'dandre oneal');
    assert.equal(normalizeName('T.J. Watkins'), 'tj watkins');
    assert.equal(normalizeName('Smith-Njigba'), 'smith njigba');
    assert.equal(normalizeName('Jaxon Smith-Njigba'), 'jaxon smith njigba');
});

test('fuzzyFirstNameMatch: exact, prefix and nickname groups', () => {
    assert.equal(fuzzyFirstNameMatch('cam', 'cameron'), true);
    assert.equal(fuzzyFirstNameMatch('cameron', 'cam'), true);
    assert.equal(fuzzyFirstNameMatch('mike', 'michael'), true);
    assert.equal(fuzzyFirstNameMatch('bill', 'william'), true);
    assert.equal(fuzzyFirstNameMatch('bob', 'robert'), true);
    assert.equal(fuzzyFirstNameMatch('tj', 'teejay'), true);
    assert.equal(fuzzyFirstNameMatch('jake', 'jacob'), true);
    assert.equal(fuzzyFirstNameMatch('ty', 'ty'), true);
});

test('fuzzyFirstNameMatch: unrelated names and empties do not match', () => {
    assert.equal(fuzzyFirstNameMatch('mike', 'john'), false);
    assert.equal(fuzzyFirstNameMatch('cam', 'chris'), false);
    assert.equal(fuzzyFirstNameMatch('', 'cam'), false);
    assert.equal(fuzzyFirstNameMatch('cam', ''), false);
    assert.equal(fuzzyFirstNameMatch(null, 'cam'), false);
    // Prefix rule needs >= 3 chars on both sides.
    assert.equal(fuzzyFirstNameMatch('al', 'alex'), false);
    assert.equal(fuzzyFirstNameMatch('ty', 'tyler'), false);
});

test('positionsCompatible: same position, ATH, unknown/missing', () => {
    assert.equal(positionsCompatible('QB', 'QB'), true);
    assert.equal(positionsCompatible('qb', 'QB'), true);
    assert.equal(positionsCompatible('ATH', 'QB'), true);
    assert.equal(positionsCompatible('WR', 'ATH'), true);
    assert.equal(positionsCompatible('UNKNOWN', 'QB'), true);
    assert.equal(positionsCompatible(undefined, 'QB'), true);
    assert.equal(positionsCompatible('QB', ''), true);
});

test('positionsCompatible: groups', () => {
    assert.equal(positionsCompatible('EDGE', 'DE'), true);
    assert.equal(positionsCompatible('EDGE', 'LB'), true);
    assert.equal(positionsCompatible('DE', 'DT'), true);
    assert.equal(positionsCompatible('OT', 'OG'), true);
    assert.equal(positionsCompatible('CB', 'S'), true);
    assert.equal(positionsCompatible('RB', 'FB'), true);
    assert.equal(positionsCompatible('K', 'PK'), true);
});

test('positionsCompatible: different groups are incompatible', () => {
    assert.equal(positionsCompatible('QB', 'WR'), false);
    assert.equal(positionsCompatible('WR', 'TE'), false);
    assert.equal(positionsCompatible('OL', 'DL'), false);
    assert.equal(positionsCompatible('K', 'P'), false);
    assert.equal(positionsCompatible('DT', 'LB'), false);
    assert.equal(positionsCompatible('CB', 'LB'), false);
});

// ── Roster matching ──────────────────────────────────────────────────────────

const roster = [
    { id: '1', firstName: 'Ty', lastName: 'Simpson', team: 'Alabama', position: 'QB', year: 4, height: 74, weight: 208, jersey: 15, homeCity: 'Martin', homeState: 'TN' },
    { id: '2', firstName: 'Cameron', lastName: 'Ward', team: 'Miami', position: 'QB', year: 3 },
    { id: '3', firstName: 'Cameron', lastName: 'Ward', team: 'Miami', position: 'LB', year: 2 },
    { id: '4', firstName: 'Cameron', lastName: 'Ward', team: 'Miami', position: 'QB', year: 1 }, // second QB: ambiguous
    { id: '5', firstName: 'Michael', lastName: 'Carter', team: 'Georgia', position: 'WR', year: 2 },
    { id: '6', firstName: 'Jordan', lastName: 'Carter', team: 'Georgia', position: 'WR', year: 2 },
    { id: '7', firstName: 'José', lastName: 'Núñez', team: 'Texas', position: 'DE', year: 1 },
    { id: '8', firstName: 'Sam', lastName: 'Lee', team: 'Florida Atlantic', position: 'RB', year: 1 },
    { id: '9', firstName: 'Alex', lastName: 'Jones', team: 'Texas', position: 'QB', year: 2 },
    { id: '10', firstName: 'Alex', lastName: 'Jones', team: 'Texas', position: 'WR', year: 2 },
    { id: '11', firstName: 'Noah', lastName: 'Fox', team: 'Texas', position: 'DB', year: 2 },
    { id: '12', firstName: 'Noah', lastName: 'Fox', team: 'Texas', position: 'DB', year: 3 },
    { id: '13', firstName: 'Ryan', lastName: 'Hill', team: 'Utah', position: 'OL', year: 3 },
    null,
    { id: '14', firstName: 'Noteam', lastName: 'Player' },
    { id: '15', firstName: 'No', lastName: '', team: 'Utah', position: 'QB' }
];
const canon = n => (n === 'Florida Atlantic' ? 'FAU' : n);
const index = buildRosterIndex(roster, canon);

test('buildRosterIndex: groups by canonical team and skips rows without team or last name', () => {
    assert.equal(index.size, roster.length);
    assert.deepEqual([...index.byTeam.keys()].sort(), ['Alabama', 'FAU', 'Georgia', 'Miami', 'Texas', 'Utah']);
    assert.equal(index.byTeam.get('Utah').byFull.size, 1);
});

test('buildRosterIndex: tolerates empty / missing roster', () => {
    assert.equal(buildRosterIndex([]).size, 0);
    assert.equal(buildRosterIndex(null).size, 0);
    assert.equal(buildRosterIndex(undefined).byTeam.size, 0);
});

test('buildRosterIndex: accepts snake_case name fields', () => {
    const idx = buildRosterIndex([{ first_name: 'Ty', last_name: 'Simpson', team: 'Alabama', position: 'QB' }]);
    const m = matchRosterPlayer(idx, 'Alabama', { firstName: 'Ty', lastName: 'Simpson', position: 'QB' });
    assert.ok(m);
});

test('matchRosterPlayer: exact unique match', () => {
    const m = matchRosterPlayer(index, 'Alabama', { firstName: 'Ty', lastName: 'Simpson', position: 'QB' });
    assert.equal(m.id, '1');
});

test('matchRosterPlayer: ignores diacritics, suffixes and case', () => {
    const m = matchRosterPlayer(index, 'Texas', { firstName: 'JOSE', lastName: 'Nunez Jr.', position: 'DE' });
    assert.equal(m.id, '7');
});

test('matchRosterPlayer: exact unique match even if portal position disagrees', () => {
    const m = matchRosterPlayer(index, 'Alabama', { firstName: 'Ty', lastName: 'Simpson', position: 'WR' });
    assert.equal(m.id, '1');
});

test('matchRosterPlayer: same-named players are disambiguated by position', () => {
    assert.equal(matchRosterPlayer(index, 'Texas', { firstName: 'Alex', lastName: 'Jones', position: 'QB' }).id, '9');
    assert.equal(matchRosterPlayer(index, 'Texas', { firstName: 'Alex', lastName: 'Jones', position: 'WR' }).id, '10');
});

test('matchRosterPlayer: same name, position cannot decide -> null', () => {
    // Two QBs named Cameron Ward on Miami.
    assert.equal(matchRosterPlayer(index, 'Miami', { firstName: 'Cameron', lastName: 'Ward', position: 'QB' }), null);
    // Two DBs named Noah Fox.
    assert.equal(matchRosterPlayer(index, 'Texas', { firstName: 'Noah', lastName: 'Fox', position: 'CB' }), null);
    // Position that matches nobody.
    assert.equal(matchRosterPlayer(index, 'Texas', { firstName: 'Alex', lastName: 'Jones', position: 'K' }), null);
});

test('matchRosterPlayer: same-name players resolved when only one is position-compatible', () => {
    // LB Cameron Ward is the only LB among the three.
    assert.equal(matchRosterPlayer(index, 'Miami', { firstName: 'Cameron', lastName: 'Ward', position: 'LB' }).id, '3');
});

test('matchRosterPlayer: nickname + same last name + compatible position matches', () => {
    const m = matchRosterPlayer(index, 'Georgia', { firstName: 'Mike', lastName: 'Carter', position: 'WR' });
    assert.equal(m.id, '5');
    // Prefix rule needs 3+ chars on both sides, so 'tyy' does not match 'ty'.
    assert.equal(matchRosterPlayer(index, 'Alabama', { firstName: 'Tyy', lastName: 'Simpson', position: 'QB' }), null);
});

test('matchRosterPlayer: nickname match requires compatible position', () => {
    assert.equal(matchRosterPlayer(index, 'Georgia', { firstName: 'Mike', lastName: 'Carter', position: 'QB' }), null);
});

test('matchRosterPlayer: a different player who merely shares a last name must NOT match', () => {
    assert.equal(matchRosterPlayer(index, 'Georgia', { firstName: 'Devin', lastName: 'Carter', position: 'WR' }), null);
    assert.equal(matchRosterPlayer(index, 'Alabama', { firstName: 'Jalen', lastName: 'Simpson', position: 'QB' }), null);
});

test('matchRosterPlayer: nickname that fits two roster players is ambiguous -> null', () => {
    const idx = buildRosterIndex([
        { firstName: 'Michael', lastName: 'Carter', team: 'Georgia', position: 'WR' },
        { firstName: 'Mikey', lastName: 'Carter', team: 'Georgia', position: 'WR' }
    ]);
    assert.equal(matchRosterPlayer(idx, 'Georgia', { firstName: 'Mike', lastName: 'Carter', position: 'WR' }), null);
});

test('matchRosterPlayer: wrong team -> null', () => {
    assert.equal(matchRosterPlayer(index, 'Georgia', { firstName: 'Ty', lastName: 'Simpson', position: 'QB' }), null);
    assert.equal(matchRosterPlayer(index, 'Nowhere', { firstName: 'Ty', lastName: 'Simpson', position: 'QB' }), null);
});

test('matchRosterPlayer: roster team names are canonicalised on both sides', () => {
    const m = matchRosterPlayer(index, 'FAU', { firstName: 'Sam', lastName: 'Lee', position: 'RB' });
    assert.equal(m.id, '8');
    assert.equal(matchRosterPlayer(index, 'Florida Atlantic', { firstName: 'Sam', lastName: 'Lee', position: 'RB' }), null);
});

test('matchRosterPlayer: degenerate input -> null', () => {
    assert.equal(matchRosterPlayer(null, 'Alabama', { firstName: 'Ty', lastName: 'Simpson' }), null);
    assert.equal(matchRosterPlayer(index, null, { firstName: 'Ty', lastName: 'Simpson' }), null);
    assert.equal(matchRosterPlayer(index, 'Alabama', { firstName: 'Ty', lastName: '' }), null);
    assert.equal(matchRosterPlayer(index, 'Alabama', { firstName: 'Ty' }), null);
});

test('matchRosterPlayer: returned record keeps original row fields', () => {
    const m = matchRosterPlayer(index, 'Alabama', { firstName: 'Ty', lastName: 'Simpson', position: 'QB' });
    assert.equal(m.height, 74);
    assert.equal(m.firstName, 'Ty');
});

// ── Bio formatting ───────────────────────────────────────────────────────────

test('classLabel', () => {
    assert.equal(classLabel(1), 'Fr');
    assert.equal(classLabel(2), 'So');
    assert.equal(classLabel(3), 'Jr');
    assert.equal(classLabel(4), 'Sr');
    assert.equal(classLabel('3'), 'Jr');
    assert.equal(classLabel(5), 'Sr');   // fifth/sixth-year players cap at Sr
    assert.equal(classLabel(6), 'Sr');
    assert.equal(classLabel(0), null);
    assert.equal(classLabel(-1), null);
    assert.equal(classLabel(null), null);
    assert.equal(classLabel(undefined), null);
    assert.equal(classLabel('x'), null);
});

test('formatHeight', () => {
    assert.equal(formatHeight(74), `6'2"`);
    assert.equal(formatHeight(72), `6'0"`);
    assert.equal(formatHeight(71), `5'11"`);
    assert.equal(formatHeight(48), `4'0"`);
    assert.equal(formatHeight(96), `8'0"`);
});

test('formatHeight: implausible or missing -> null', () => {
    assert.equal(formatHeight(47), null);
    assert.equal(formatHeight(97), null);
    assert.equal(formatHeight(null), null);
    assert.equal(formatHeight(undefined), null);
    assert.equal(formatHeight('abc'), null);
    assert.equal(formatHeight(0), null);
});

test('formatHometown', () => {
    assert.equal(formatHometown({ homeCity: 'Martin', homeState: 'TN' }), 'Martin, TN');
    assert.equal(formatHometown({ home_city: 'Martin', home_state: 'TN' }), 'Martin, TN');
    assert.equal(formatHometown({ homeCity: 'Toronto', homeState: '', homeCountry: 'Canada' }), 'Toronto, Canada');
    assert.equal(formatHometown({ homeCity: 'Apia' }), 'Apia');
    assert.equal(formatHometown({ hometown: 'Martin' }), 'Martin');
    assert.equal(formatHometown({ homeState: 'TN' }), null);
    assert.equal(formatHometown({}), null);
    // state preferred over country when both present
    assert.equal(formatHometown({ homeCity: 'Athens', homeState: 'GA', homeCountry: 'USA' }), 'Athens, GA');
});

test('bioFromRoster: full row', () => {
    const bio = bioFromRoster(roster[0], 2026);
    assert.deepEqual(bio, {
        playerId: '1', heightInches: 74, height: `6'2"`,
        weight: 208, jersey: 15, hometown: 'Martin, TN', season: 2026
    });
});

test('bioFromRoster: missing fields become null, not 0', () => {
    const bio = bioFromRoster({ id: 99, firstName: 'A', lastName: 'B', height: null, weight: null, jersey: null, year: null }, 2026);
    assert.deepEqual(bio, {
        playerId: '99', heightInches: null, height: null,
        weight: null, jersey: null, hometown: null, season: 2026
    });
    const bare = bioFromRoster({}, 2025);
    assert.equal(bare.playerId, null);
    assert.equal(bare.heightInches, null);
    assert.equal(bare.weight, null);
    assert.equal(bare.jersey, null);
    assert.equal(bare.season, 2025);
});

test('bioFromRoster: jersey 0 is kept', () => {
    assert.equal(bioFromRoster({ jersey: 0 }, 2026).jersey, 0);
});

// ── Player search ────────────────────────────────────────────────────────────

const stints = (team, startYear, endYear) => ({ team, startYear, endYear });

test('pickSearchResult: single exact hit', () => {
    const results = [{ name: 'Ty Simpson', team: 'Alabama' }, { name: 'Tyler Simpson', team: 'Ohio' }];
    assert.equal(pickSearchResult(results, 'Ty Simpson', null), results[0]);
    assert.equal(pickSearchResult(results, 'ty simpson', 'Alabama'), results[0]);
});

test('pickSearchResult: name is matched after normalisation (suffix, diacritics)', () => {
    const results = [{ name: 'Marvin Harrison Jr.', team: 'Ohio State' }];
    assert.equal(pickSearchResult(results, 'Marvin Harrison', null), results[0]);
});

test('pickSearchResult: no exact name hit -> null', () => {
    assert.equal(pickSearchResult([{ name: 'Tyler Simpson' }], 'Ty Simpson', null), null);
    assert.equal(pickSearchResult([], 'Ty Simpson', null), null);
    assert.equal(pickSearchResult(null, 'Ty Simpson', null), null);
});

test('pickSearchResult: several same-named players without a known team -> null', () => {
    const results = [{ name: 'Chris Brown', team: 'A' }, { name: 'Chris Brown', team: 'B' }];
    assert.equal(pickSearchResult(results, 'Chris Brown', null), null);
});

test('pickSearchResult: several same-named players resolved by team in teamStints', () => {
    const a = { name: 'Chris Brown', team: 'Utah', teamStints: [stints('Utah', 2023, 2025)] };
    const b = { name: 'Chris Brown', team: 'Ohio', teamStints: [stints('Kent State', 2021, 2022), stints('Ohio', 2023, 2025)] };
    assert.equal(pickSearchResult([a, b], 'Chris Brown', 'Kent State'), b);   // past school only in stints
    assert.equal(pickSearchResult([a, b], 'Chris Brown', 'Utah'), a);
});

test('pickSearchResult: team resolved via current team field and canonical()', () => {
    const a = { name: 'Chris Brown', team: 'Florida Atlantic' };
    const b = { name: 'Chris Brown', team: 'Ohio' };
    assert.equal(pickSearchResult([a, b], 'Chris Brown', 'FAU', canon), a);
});

test('pickSearchResult: stints team names are canonicalised too', () => {
    const a = { name: 'Chris Brown', team: 'Ohio', teamStints: [stints('Florida Atlantic', 2020, 2021)] };
    const b = { name: 'Chris Brown', team: 'Utah', teamStints: [stints('Utah', 2020, 2021)] };
    assert.equal(pickSearchResult([a, b], 'Chris Brown', 'FAU', canon), a);
});

test('pickSearchResult: unresolvable -> null', () => {
    const a = { name: 'Chris Brown', team: 'Utah' };
    const b = { name: 'Chris Brown', team: 'Ohio' };
    // Neither played for the known team.
    assert.equal(pickSearchResult([a, b], 'Chris Brown', 'Texas'), null);
    // Both played for the known team.
    const c = { name: 'Chris Brown', team: 'Ohio', teamStints: [stints('Utah', 2019, 2020)] };
    assert.equal(pickSearchResult([a, c], 'Chris Brown', 'Utah'), null);
});

test('pickSearchResult: a same-named player with no link to the known team is not a match', () => {
    // A missing bio is better than the wrong player's.
    const only = { name: 'Chris Brown', team: 'Ohio' };
    assert.equal(pickSearchResult([only], 'Chris Brown', 'Texas'), null);
});

test('formatHeight: fractional inches never produce 12 inches', () => {
    assert.equal(formatHeight(71.6), `6'0"`);
    assert.equal(formatHeight(71.4), `5'11"`);
    assert.equal(formatHeight(null), null);
});

test('careerFromStints: a stint with no end year runs to the latest season', () => {
    const open = [{ team: 'Ohio', startYear: 2024, endYear: null }];
    assert.deepEqual(careerFromStints(open, n => n, 2026), [
        { team: 'Ohio', year: 2026 }, { team: 'Ohio', year: 2025 }, { team: 'Ohio', year: 2024 }
    ]);
    // Without a latest season there is no way to know where it ends.
    assert.deepEqual(careerFromStints(open), []);
});

test('careerFromStints: expands ranges, newest first', () => {
    const career = careerFromStints([stints('Kent State', 2021, 2022), stints('Ohio', 2023, 2025)]);
    assert.deepEqual(career, [
        { team: 'Ohio', year: 2025 }, { team: 'Ohio', year: 2024 }, { team: 'Ohio', year: 2023 },
        { team: 'Kent State', year: 2022 }, { team: 'Kent State', year: 2021 }
    ]);
});

test('careerFromStints: sorted newest first even if stints are given out of order', () => {
    const career = careerFromStints([stints('Ohio', 2023, 2024), stints('Kent State', 2020, 2021)]);
    assert.deepEqual(career.map(c => c.year), [2024, 2023, 2021, 2020]);
});

test('careerFromStints: capped by latestSeason', () => {
    const career = careerFromStints([stints('Ohio', 2023, 2027)], n => n, 2025);
    assert.deepEqual(career.map(c => c.year), [2025, 2024, 2023]);
    assert.deepEqual(careerFromStints([stints('Ohio', 2026, 2027)], n => n, 2025), []);
});

test('careerFromStints: canonicalises team names', () => {
    const career = careerFromStints([stints('Florida Atlantic', 2024, 2024)], canon);
    assert.deepEqual(career, [{ team: 'FAU', year: 2024 }]);
});

test('careerFromStints: single-year stint, empty and invalid input', () => {
    assert.deepEqual(careerFromStints([stints('Ohio', 2024, 2024)]), [{ team: 'Ohio', year: 2024 }]);
    assert.deepEqual(careerFromStints([]), []);
    assert.deepEqual(careerFromStints(null), []);
    assert.deepEqual(careerFromStints([{ team: 'X', startYear: 'abc', endYear: 2020 }]), []);
    assert.deepEqual(careerFromStints([stints('Ohio', 2025, 2023)]), []); // reversed range
});

test('careerFromStints: one entry per season when stints overlap', () => {
    const career = careerFromStints([stints('A', 2022, 2023), stints('B', 2023, 2024)]);
    assert.equal(career.length, 3);
    assert.deepEqual(career.map(c => c.year), [2024, 2023, 2022]);
});

test('bioFromRoster: class year is never included (the source field is unreliable)', () => {
    const bio = bioFromRoster({ id: 7, year: 1, height: 72, weight: 200 }, 2025);
    assert.equal('classYear' in bio, false);
});

// ── Player directory search ──────────────────────────────────────────────────

const { searchMatchRank, buildSearchResults } = require('../lib/players');

const searchRow = (overrides = {}) => ({
    id: '1', name: 'Arch Manning', team: 'Texas', position: 'QB', jersey: 16,
    height: 76, weight: 222, hometown: 'New Orleans',
    activeStartYear: 2023, activeEndYear: 2026,
    teamStints: [{ team: 'Texas', startYear: 2023, endYear: 2026 }],
    ...overrides
});

test('searchMatchRank: whole name, start of name, start of a word, elsewhere', () => {
    assert.equal(searchMatchRank('Arch Manning', 'arch manning'), 0);
    assert.equal(searchMatchRank('Arch Manning', 'arch'), 1);
    assert.equal(searchMatchRank('Arch Manning', 'mann'), 2);
    assert.equal(searchMatchRank('Zach Marchand', 'arch'), 3);
});

test('buildSearchResults: shapes one entry per player', () => {
    const [player] = buildSearchResults([searchRow()], 'arch manning', { season: 2026 });
    assert.deepEqual(player, {
        id: '1', name: 'Arch Manning', position: 'QB', team: 'Texas', fbs: true,
        jersey: 16, height: `6'4"`, weight: 222, hometown: 'New Orleans',
        firstSeason: 2023, lastSeason: 2026, active: true
    });
});

test('buildSearchResults: drops duplicates and rows without a name or team', () => {
    const results = buildSearchResults([
        searchRow(),
        searchRow(),
        searchRow({ id: '2', name: null }),
        searchRow({ id: '3', team: null }),
        null
    ], 'arch', { season: 2026 });
    assert.equal(results.length, 1);
});

test('buildSearchResults: current players first, then closest name, then FBS, then name', () => {
    const rows = [
        searchRow({ id: 'old', name: 'Jeremiah Smith', team: 'Ohio State', activeStartYear: 2010, activeEndYear: 2012 }),
        searchRow({ id: 'fcs', name: 'Jeremiah Smith', team: 'Howard' }),
        searchRow({ id: 'partial', name: 'Jeremiah Smithson', team: 'Texas' }),
        searchRow({ id: 'fbs', name: 'Jeremiah Smith', team: 'Ohio State' })
    ];
    const results = buildSearchResults(rows, 'Jeremiah Smith', {
        season: 2026,
        isFbs: team => team !== 'Howard'
    });
    assert.deepEqual(results.map(p => p.id), ['fbs', 'fcs', 'partial', 'old']);
    assert.equal(results[3].active, false);
    assert.equal(results[1].fbs, false);
});

test('buildSearchResults: team names are canonicalised and the list is capped', () => {
    const rows = Array.from({ length: 80 }, (_, i) => searchRow({ id: String(i), name: `Player ${String(i).padStart(2, '0')}`, team: 'Miami (FL)' }));
    const results = buildSearchResults(rows, 'player', {
        season: 2026,
        canonical: name => (name === 'Miami (FL)' ? 'Miami' : name)
    });
    assert.equal(results.length, 50);
    assert.equal(results[0].team, 'Miami');
    assert.equal(results[0].name, 'Player 00');
});

test('buildSearchResults: missing numbers stay null and seasons fall back to stints', () => {
    const [player] = buildSearchResults([searchRow({
        jersey: null, height: null, weight: null, hometown: null, position: null,
        activeStartYear: null, activeEndYear: null,
        teamStints: [{ team: 'Texas', startYear: 2024, endYear: null }]
    })], 'arch', { season: 2026 });
    assert.equal(player.jersey, null);
    assert.equal(player.height, null);
    assert.equal(player.weight, null);
    assert.equal(player.firstSeason, 2024);
    assert.equal(player.lastSeason, 2026);
    assert.equal(player.active, true);
});
