const test = require('node:test');
const assert = require('node:assert/strict');
const {
    TEAM_INFO, normalizeTeamName, apiConferenceName, buildTeamDirectory
} = require('../lib/teams');

test('normalizeTeamName: CFBD spellings map to the API names', () => {
    assert.equal(normalizeTeamName('Florida Atlantic'), 'FAU');
    assert.equal(normalizeTeamName('San José State'), 'San Jose State');
    assert.equal(normalizeTeamName('Massachusetts'), 'UMass');
    assert.equal(normalizeTeamName('Mississippi'), 'Ole Miss');
    assert.equal(normalizeTeamName('Connecticut'), 'UConn');
    assert.equal(normalizeTeamName('App State'), 'Appalachian State');
    assert.equal(normalizeTeamName('UL Monroe'), 'Louisiana Monroe');
    assert.equal(normalizeTeamName('Hawai\'i'), 'Hawaii');
});

test('normalizeTeamName: case-insensitive for aliases and direct names', () => {
    assert.equal(normalizeTeamName('florida atlantic'), 'FAU');
    assert.equal(normalizeTeamName('ALABAMA'), 'Alabama');
    assert.equal(normalizeTeamName('miami (oh)'), 'Miami (OH)');
});

test('normalizeTeamName: Miami (FL) and Miami (OH) stay distinct', () => {
    assert.equal(normalizeTeamName('Miami'), 'Miami');
    assert.equal(normalizeTeamName('Miami Ohio'), 'Miami (OH)');
});

test('normalizeTeamName: unknown names pass through unchanged; empty is null', () => {
    assert.equal(normalizeTeamName('Sacramento State'), 'Sacramento State');
    assert.equal(normalizeTeamName(''), null);
    assert.equal(normalizeTeamName(null), null);
    assert.equal(normalizeTeamName(undefined), null);
});

test('apiConferenceName: renames CFBD conferences, passes others through', () => {
    assert.equal(apiConferenceName('Mid-American'), 'MAC');
    assert.equal(apiConferenceName('American Athletic'), 'American');
    assert.equal(apiConferenceName('FBS Independents'), 'Independent');
    assert.equal(apiConferenceName('SEC'), 'SEC');
    assert.equal(apiConferenceName('Big Ten'), 'Big Ten');
    assert.equal(apiConferenceName(null), null);
    assert.equal(apiConferenceName(''), null);
});

const cfbdRows = [
    {
        id: 2005, school: 'Florida Atlantic', mascot: 'Owls', abbreviation: 'FAU',
        conference: 'American Athletic', division: null, color: '#003366', alternateColor: '#cc0000',
        location: { city: 'Boca Raton', state: 'FL' },
        logos: ['https://x/logos/2005.png', 'https://x/logos-dark/2005.png']
    },
    {
        id: 23, school: 'San José State', conference: 'Mountain West',
        logos: ['https://x/logos-dark/23.png', 'https://x/logos/23.png']
    },
    { id: 113, school: 'Massachusetts', conference: 'FBS Independents' },
    { id: 193, school: 'Miami (OH)', conference: 'Mid-American', color: '#c41e3a' },
    {
        id: 16, school: 'Sacramento State', mascot: 'Hornets', conference: 'Pac-12',
        color: '#043927', alternateColor: '#C4B581', location: { city: 'Sacramento', state: 'CA' }, logos: []
    },
    { id: 99 }, // no school: skipped
    null
];

test('buildTeamDirectory: CFBD rows are the source', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.equal(dir.source, 'cfbd');
    assert.deepEqual(dir.names.sort(), ['FAU', 'Miami (OH)', 'Sacramento State', 'San Jose State', 'UMass']);
});

test('buildTeamDirectory: spellings map to API names and keep CFBD school', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.ok(dir.teams['FAU']);
    assert.equal(dir.teams['FAU'].name, 'FAU');
    assert.equal(dir.teams['FAU'].school, 'Florida Atlantic');
    assert.ok(dir.teams['San Jose State']);
    assert.equal(dir.teams['San Jose State'].school, 'San José State');
    assert.ok(dir.teams['UMass']);
    assert.equal(dir.teams['Florida Atlantic'], undefined);
});

test('buildTeamDirectory: a school missing from the built-in list is added', () => {
    assert.equal(TEAM_INFO['Sacramento State'], undefined);
    const dir = buildTeamDirectory(cfbdRows);
    const t = dir.teams['Sacramento State'];
    assert.equal(t.id, '16');
    assert.equal(t.mascot, 'Hornets');
    assert.equal(t.city, 'Sacramento');
    assert.equal(t.state, 'CA');
    assert.equal(t.primaryColor, '043927'); // hash stripped, uppercased
    assert.equal(t.secondaryColor, 'C4B581');
    assert.equal(t.logo, null);
    assert.equal(t.logoDark, null);
    assert.equal(dir.isFbs('Sacramento State'), true);
});

test('buildTeamDirectory: conference comes from the CFBD row and is renamed', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.equal(dir.teams['FAU'].conference, 'American');       // built-in also says American
    assert.equal(dir.teams['Miami (OH)'].conference, 'MAC');
    assert.equal(dir.teams['UMass'].conference, 'Independent');
    assert.equal(dir.teams['Sacramento State'].conference, 'Pac-12');
});

test('buildTeamDirectory: CFBD conference wins over the built-in one', () => {
    // Built-in says Boise State is Mountain West.
    const dir = buildTeamDirectory([{ id: 1, school: 'Boise State', conference: 'Pac-12' }]);
    assert.equal(dir.teams['Boise State'].conference, 'Pac-12');
});

test('buildTeamDirectory: falls back to built-in conference/city/color when CFBD lacks them', () => {
    const dir = buildTeamDirectory([{ id: 333, school: 'Alabama' }]);
    const t = dir.teams['Alabama'];
    assert.equal(t.conference, 'SEC');
    assert.equal(t.city, 'Tuscaloosa');
    assert.equal(t.state, 'AL');
    assert.equal(t.primaryColor, '9E1B32');
});

test('buildTeamDirectory: built-in primary color beats CFBD color', () => {
    const dir = buildTeamDirectory([{ id: 333, school: 'Alabama', color: '#000000' }]);
    assert.equal(dir.teams['Alabama'].primaryColor, '9E1B32');
});

test('buildTeamDirectory: logos pick light and dark variants regardless of order', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.equal(dir.teams['FAU'].logo, 'https://x/logos/2005.png');
    assert.equal(dir.teams['FAU'].logoDark, 'https://x/logos-dark/2005.png');
    assert.equal(dir.teams['San Jose State'].logo, 'https://x/logos/23.png');
    assert.equal(dir.teams['San Jose State'].logoDark, 'https://x/logos-dark/23.png');
});

test('buildTeamDirectory: ids become strings, missing id is null', () => {
    const dir = buildTeamDirectory([{ id: 0, school: 'Alabama' }, { school: 'Auburn' }]);
    assert.equal(dir.teams['Alabama'].id, '0');
    assert.equal(dir.teams['Auburn'].id, null);
});

test('buildTeamDirectory: names are sorted', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.deepEqual(dir.names, [...dir.names].sort((a, b) => a.localeCompare(b)));
});

test('canonical(): maps any spelling, including the CFBD school string', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.equal(dir.canonical('Florida Atlantic'), 'FAU');
    assert.equal(dir.canonical('florida atlantic'), 'FAU');
    assert.equal(dir.canonical('FAU'), 'FAU');
    assert.equal(dir.canonical('San José State'), 'San Jose State');
    assert.equal(dir.canonical('Massachusetts'), 'UMass');
    assert.equal(dir.canonical(null), null);
    assert.equal(dir.canonical(''), null);
});

test('canonical() leaves a non-FBS school unchanged and isFbs() is false for it', () => {
    const dir = buildTeamDirectory(cfbdRows);
    assert.equal(dir.canonical('Montana'), 'Montana');
    assert.equal(dir.isFbs('Montana'), false);
    assert.equal(dir.isFbs('FAU'), true);
    assert.equal(dir.isFbs(null), false);
    assert.equal(dir.isFbs(''), false);
    // Only canonical API names count, not raw CFBD spellings.
    assert.equal(dir.isFbs('Florida Atlantic'), false);
    // Prototype keys must not be treated as teams.
    assert.equal(dir.isFbs('constructor'), false);
    assert.equal(dir.isFbs('toString'), false);
});

test('empty / non-array input uses the built-in fallback', () => {
    for (const input of [[], undefined, null, 'x']) {
        const dir = buildTeamDirectory(input);
        assert.equal(dir.source, 'built-in');
        assert.equal(dir.names.length, Object.keys(TEAM_INFO).length);
    }
});

test('built-in fallback: shape and canonical/isFbs', () => {
    const dir = buildTeamDirectory([]);
    assert.deepEqual(dir.teams['Alabama'], {
        name: 'Alabama', school: 'Alabama', id: null, abbreviation: null, mascot: null,
        conference: 'SEC', division: null, state: 'AL', city: 'Tuscaloosa',
        primaryColor: '9E1B32', secondaryColor: null, logo: null, logoDark: null
    });
    assert.equal(dir.canonical('Florida Atlantic'), 'FAU');
    assert.equal(dir.isFbs('FAU'), true);
    assert.equal(dir.canonical('Sacramento State'), 'Sacramento State');
    assert.equal(dir.isFbs('Sacramento State'), false);
});

test('built-in list: every alias target exists in TEAM_INFO', () => {
    const { TEAM_ALIASES } = require('../lib/teams');
    for (const target of Object.keys(TEAM_ALIASES)) {
        assert.ok(TEAM_INFO[target], `${target} missing from TEAM_INFO`);
        assert.ok(TEAM_ALIASES[target].includes(target), `${target} should alias itself`);
    }
});
