// Phase 2 routes (recruiting, coaches) with CFBD stubbed: shapes, 404s, and
// the 24 h cache for healthy answers vs 60 s for degraded ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.REFRESH_SECRET;

const realFetch = global.fetch;
const localOrigins = [];
let cfbd = () => null;
const calls = [];
global.fetch = (url, ...rest) => {
    const text = String(url);
    if (localOrigins.some(origin => text.startsWith(origin))) return realFetch(url, ...rest);
    calls.push(text);
    const body = cfbd(text);
    if (body === null) return Promise.reject(new Error(`CFBD down: ${text}`));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
};

const { clearCached } = require('../lib/cfbd');
const app = require('../api/index.js');
let server;
let base;

test.before(async () => {
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    localOrigins.push(base);
});
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(() => { clearCached(); cfbd = () => null; calls.length = 0; });

const quiet = fn => async () => {
    const saved = [console.error, console.log, console.warn];
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally { [console.error, console.log, console.warn] = saved; }
};
const cacheOf = res => res.headers.get('cache-control');
const LONG = 'public, s-maxage=86400, stale-while-revalidate=172800';
const SHORT = 'public, s-maxage=60, stale-while-revalidate=300';

const TEAMS = [{ id: 333, school: 'Alabama', conference: 'SEC' }, { id: 251, school: 'Texas', conference: 'SEC' }];
const RECRUITS = [
    { id: '1', athleteId: null, year: 2027, name: 'Top Guy', school: 'IMG', committedTo: 'Alabama', position: 'WR', stars: 5, rating: 0.99, ranking: 1, city: 'Bradenton', stateProvince: 'FL' },
    { id: '2', athleteId: null, year: 2027, name: 'Second', school: 'Westlake', committedTo: 'Texas', position: 'QB', stars: 4, rating: 0.95, ranking: 12, city: 'Austin', stateProvince: 'TX' },
    { id: '3', athleteId: null, year: 2027, name: 'Third', school: 'Hoover', committedTo: 'Alabama', position: 'OT', stars: 4, rating: 0.93, ranking: 40, city: 'Hoover', stateProvince: 'AL' },
    { id: '4', athleteId: null, year: 2027, name: 'Open', school: 'X', committedTo: null, position: 'CB', stars: 4, rating: 0.92, ranking: 50 }
];

const recruitingUp = (rankings = []) => url => {
    if (url.includes('/teams/fbs')) return TEAMS;
    if (url.includes('/recruiting/players')) return RECRUITS;
    if (url.includes('/recruiting/teams')) return rankings;
    return null;
};

test('/api/recruiting lists every class and the top recruits, cached for a day', quiet(async () => {
    cfbd = recruitingUp();
    const res = await fetch(`${base}/api/recruiting?year=2027`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.year, 2027);
    assert.equal(body.rankingSource, 'averageRating');
    assert.deepEqual(body.teams.map(t => [t.team, t.rank, t.commits]), [['Alabama', 1, 2], ['Texas', 2, 1]]);
    assert.deepEqual(body.topRecruits.map(r => r.name), ['Top Guy', 'Second', 'Third', 'Open']);
    assert.equal(cacheOf(res), LONG);
    assert.ok(calls.some(u => u.includes('/recruiting/players?year=2027&classification=HighSchool')));
}));

test('/api/recruiting without CFBD rankings (call failed) is cached briefly', quiet(async () => {
    cfbd = url => (url.includes('/recruiting/teams') ? null : recruitingUp()(url));
    const res = await fetch(`${base}/api/recruiting?year=2027`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).teams.length, 2);
    assert.equal(cacheOf(res), SHORT);
}));

test('/api/recruiting with recruits down is a generic 500', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : null);
    const res = await fetch(`${base}/api/recruiting`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'Failed to fetch recruiting data' });
}));

test('/api/recruiting/:team returns the class; unknown teams are 404', quiet(async () => {
    cfbd = recruitingUp([{ team: 'Texas', rank: 1, points: 300 }, { team: 'Alabama', rank: 2, points: 290 }]);
    const res = await fetch(`${base}/api/recruiting/Alabama?year=2027`);
    const body = await res.json();
    assert.equal(body.team, 'Alabama');
    assert.equal(body.rank, 2);
    assert.equal(body.rankingSource, 'cfbd');
    assert.deepEqual(body.recruits.map(r => r.name), ['Top Guy', 'Third']);
    assert.deepEqual(body.positions, [{ position: 'OT', commits: 1 }, { position: 'WR', commits: 1 }]);
    assert.equal(cacheOf(res), LONG);

    const missing = await fetch(`${base}/api/recruiting/Nowhere%20State`);
    assert.equal(missing.status, 404);
}));

const DEBOER = { id: 564, firstName: 'Kalen', lastName: 'DeBoer', hireDate: '2024-01-12',
    seasons: [{ school: 'Alabama', year: 2025, games: 15, wins: 11, losses: 4, ties: 0 }] };
const DEBOER_FULL = { ...DEBOER, seasons: [
    { school: 'Washington', year: 2023, games: 15, wins: 14, losses: 1, ties: 0 },
    { school: 'Alabama', year: 2025, games: 15, wins: 11, losses: 4, ties: 0 }] };
const SABAN = { id: 406, firstName: 'Nick', lastName: 'Saban', hireDate: '2007-01-03',
    seasons: [{ school: 'Alabama', year: 2023, games: 14, wins: 12, losses: 2, ties: 0 }] };

test('/api/coach/:id finds a current coach and returns the whole career', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/coaches?minYear=')) return [DEBOER];
        if (url.includes('/coaches?firstName=Kalen&lastName=DeBoer')) return [DEBOER_FULL];
        return null;
    };
    const res = await fetch(`${base}/api/coach/564`);
    const body = await res.json();
    assert.equal(body.complete, true);
    assert.equal(body.coach.name, 'Kalen DeBoer');
    assert.deepEqual(body.coach.record, { wins: 25, losses: 5, ties: 0, seasons: 2 });
    assert.equal(body.coach.stints.length, 2);
    assert.equal(cacheOf(res), LONG);
}));

test('/api/coach/:id needs ?team= for an earlier coach, and validates the id', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/coaches?minYear=')) return [DEBOER];
        if (url.includes('/coaches?team=Alabama')) return [DEBOER, SABAN];
        if (url.includes('/coaches?firstName=Nick')) return [SABAN];
        return null;
    };
    assert.equal((await fetch(`${base}/api/coach/406`)).status, 404);
    const found = await fetch(`${base}/api/coach/406?team=Alabama`);
    assert.equal((await found.json()).coach.name, 'Nick Saban');
    assert.equal((await fetch(`${base}/api/coach/abc`)).status, 400);
}));

test('/api/coach/:id without the career call still answers, cached briefly', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/coaches?minYear=')) return [DEBOER];
        return null;
    };
    const res = await fetch(`${base}/api/coach/564`);
    const body = await res.json();
    assert.equal(body.complete, false);
    assert.equal(body.coach.record.wins, 11);
    assert.equal(cacheOf(res), SHORT);
}));
