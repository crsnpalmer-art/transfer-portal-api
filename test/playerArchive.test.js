// The saved copy of rosters and player stats: only what changed is downloaded,
// and lookups are answered from it without CFBD.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.VERCEL_ENV;
delete process.env.CRON_SECRET;
delete process.env.REFRESH_SECRET;

const realFetch = global.fetch;
const localOrigins = [];
let cfbdUrls = [];
let cfbd = () => null;
global.fetch = (url, ...rest) => {
    const text = String(url);
    if (localOrigins.some(origin => text.startsWith(origin))) return realFetch(url, ...rest);
    cfbdUrls.push(text);
    const body = cfbd(text);
    if (body === null) return Promise.reject(new Error(`CFBD down: ${text}`));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
};

const { createPlayerArchive, setPlayerArchive, FIRST_SEASON } = require('../lib/playerArchive');
const { createMemoryStore } = require('../lib/pushStore');
const { clearCached } = require('../lib/cfbd');
const seasons = require('../lib/seasons');
const app = require('../api/index.js');

const SEASON = seasons.footballSeasonYear();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const quietLog = { warn() {} };

const player = (id, firstName, lastName, team, extra = {}) =>
    ({ id, firstName, lastName, team, position: 'QB', height: 74, weight: 210, jersey: 1, homeCity: 'Waco', homeState: 'TX', ...extra });
const stat = (playerId, name, team, yards) =>
    ({ playerId, player: name, position: 'QB', team, category: 'passing', statType: 'YDS', stat: String(yards) });

// A pretend CFBD that counts its calls.
function source(now) {
    const data = {
        games: [
            { completed: true, startDate: new Date(now - 10 * DAY).toISOString() },
            { completed: false, startDate: new Date(now + 5 * DAY).toISOString() }
        ],
        rosters: {
            [SEASON]: [player('1', 'Ty', 'Simpson', 'Texas'), player('2', 'Joe', 'Simpkins', 'Alabama')],
            [SEASON - 1]: [player('1', 'Ty', 'Simpson', 'Alabama'), player('3', 'Old', 'Simpson', 'Alabama')]
        },
        stats: {
            [SEASON]: [stat('1', 'Ty Simpson', 'Texas', 3000)],
            [SEASON - 1]: [stat('1', 'Ty Simpson', 'Alabama', 2000)]
        }
    };
    const calls = [];
    const fetchFromCFBD = async endpoint => {
        calls.push(endpoint);
        if (data.down) throw new Error('down');
        const year = /year=(\d+)/.exec(endpoint)[1];
        if (endpoint.startsWith('/games')) return data.games;
        // Seasons without their own data get one unrelated player.
        if (endpoint.startsWith('/roster')) return data.rosters[year] || [player(`x${year}`, 'Filler', 'Person', 'Rice')];
        return data.stats[year] || [stat(`x${year}`, 'Filler Person', 'Rice', 1)];
    };
    return { data, calls, fetchFromCFBD, take: () => calls.splice(0) };
}

async function fill(archive, src, now) {
    for (let i = 0; i < 12; i++) await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now });
    return src.take();
}

test('every season is downloaded once, then runs with nothing new make no calls', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    const first = await fill(archive, src, now);

    const years = SEASON - FIRST_SEASON + 1;
    assert.equal(first.filter(e => e.startsWith('/roster')).length, years);
    assert.equal(first.filter(e => e.startsWith('/stats')).length, years);
    assert.equal(new Set(first).size, first.length, 'nothing is downloaded twice');

    for (let hour = 0; hour < 12; hour++) {
        await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + hour * HOUR - 1 });
    }
    assert.deepEqual(src.take(), []);
});

test("this season's stats are downloaded again only after more games finish, plus once for corrections", async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    await fill(archive, src, now);
    const statCalls = async at => {
        await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: at });
        return src.take().filter(e => e.startsWith('/stats')).length;
    };

    assert.equal(await statCalls(now + 12 * HOUR), 1, 'corrections');
    assert.equal(await statCalls(now + 2 * DAY), 0);
    assert.equal(await statCalls(now + 4 * DAY), 0);

    src.data.games[1].completed = true;
    src.data.stats[SEASON] = [stat('1', 'Ty Simpson', 'Texas', 3300)];
    assert.equal(await statCalls(now + 5 * DAY + 5 * HOUR), 1, 'a game finished');
    const [ty] = await archive.teamStats('Texas', SEASON, SEASON);
    assert.equal(ty.passing.yards, 3300);
});

test("this season's rosters are replaced weekly, and players who left are dropped", async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    await fill(archive, src, now);
    const rosterCalls = async at => {
        await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: at });
        return src.take().filter(e => e.startsWith('/roster')).length;
    };
    assert.equal(await rosterCalls(now + 6 * DAY), 0);
    src.data.rosters[SEASON] = [player('1', 'Ty', 'Simpson', 'Texas')];
    assert.equal(await rosterCalls(now + 7 * DAY), 1);
    assert.deepEqual((await archive.search('simpkins', SEASON, { currentOnly: true })), []);
    assert.equal((await archive.search('simpson', SEASON, { currentOnly: true })).length, 1);
});

test('search joins seasons into one career and finds words in any order', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);

    await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now });
    assert.equal(await archive.search('simpson', SEASON), null, 'not answered until every season is saved');

    await fill(archive, src, now);
    const [current, ...others] = await archive.search('simpson', SEASON, { currentOnly: true });
    assert.equal(others.length, 0);
    assert.equal(current.teamStints[0].startYear, SEASON - 1, 'current players keep their earlier seasons');
    const [ty] = await archive.search('simpson ty', SEASON);
    assert.equal(ty.name, 'Ty Simpson');
    assert.equal(ty.team, 'Texas');
    assert.equal(ty.hometown, 'Waco, TX');
    assert.deepEqual(ty.teamStints, [
        { team: 'Alabama', startYear: SEASON - 1, endYear: SEASON - 1 },
        { team: 'Texas', startYear: SEASON, endYear: SEASON }
    ]);
    assert.deepEqual((await archive.search('simp', SEASON)).map(p => p.id).sort(), ['1', '2', '3']);
    assert.deepEqual(await archive.search('zzzz', SEASON), []);
});

test('an empty past season is only believed the second time', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    src.data.rosters[SEASON - 1] = [];
    await fill(archive, src, now);
    assert.equal(await archive.search('simpson', SEASON), null);

    src.data.rosters[SEASON - 1] = [player('3', 'Old', 'Simpson', 'Alabama')];
    await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + 6 * HOUR });
    assert.equal((await archive.search('simpson', SEASON)).length, 2);
});

test('a failed download keeps the last good copy and waits before trying again', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    await fill(archive, src, now);

    src.data.down = true;
    const result = await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + 7 * DAY });
    assert.deepEqual(result.failed.sort(), [`games ${SEASON}`, `rosters ${SEASON}`]);
    src.take();
    await archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + 7 * DAY + HOUR });
    assert.deepEqual(src.take(), []);
    assert.equal((await archive.search('simpson', SEASON, { currentOnly: true })).length, 1);
});

test('unreadable storage or a stopped job answers null, so the source is asked', async () => {
    const now = Date.now();
    const memory = createMemoryStore();
    let broken = false;
    const backend = { ...memory, command: async args => { if (broken) throw new Error('offline'); return memory.command(args); } };
    await fill(createPlayerArchive({}, { backend, log: quietLog }), source(now), now - 3 * DAY);

    const stale = createPlayerArchive({}, { backend, log: quietLog });
    assert.equal(await stale.search('simpson', SEASON), null);
    assert.equal(await stale.teamStats('Texas', SEASON, SEASON), null);
    assert.equal((await stale.teamStats('Alabama', SEASON - 1, SEASON)).length, 1, 'past seasons never go stale');

    broken = true;
    const offline = createPlayerArchive({}, { backend, log: quietLog });
    assert.equal(await offline.search('simpson', SEASON, { currentOnly: true }), null);
    assert.equal(await offline.teamStats('Alabama', SEASON - 1, SEASON), null);
});

test('a run killed partway waits before downloading the same thing again', async () => {
    const now = Date.now();
    const backend = createMemoryStore();
    const src = source(now);
    const killed = createPlayerArchive({}, { backend, log: quietLog });
    // Never resolves, like a function stopped at its time limit.
    killed.run({ season: SEASON, now, fetchFromCFBD: endpoint => { src.calls.push(endpoint); return new Promise(() => {}); } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(src.take().length, 1);

    await backend.command(['DEL', 'pt:data:v1:lock']); // the lock expires on its own
    const next = createPlayerArchive({}, { backend, log: quietLog });
    await next.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + HOUR });
    assert.equal(src.take().filter(e => e.startsWith('/games')).length, 0);
    await next.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now: now + 6 * HOUR });
    assert.equal(src.take().filter(e => e.startsWith('/games')).length, 1);
});

test('when a new season starts, last season becomes a saved past season', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    await fill(archive, src, now);
    src.data.rosters[SEASON + 1] = [player('1', 'Ty', 'Simpson', 'Texas')];
    for (let i = 0; i < 2; i++) await archive.run({ season: SEASON + 1, fetchFromCFBD: src.fetchFromCFBD, now });
    const calls = src.take();
    assert.deepEqual(calls.filter(e => e.startsWith('/roster')).sort(), [`/roster?year=${SEASON}`, `/roster?year=${SEASON + 1}`]);
    const [ty] = await archive.search('ty simpson', SEASON + 1, { currentOnly: true });
    assert.deepEqual(ty.teamStints.map(s => [s.team, s.startYear, s.endYear]), [['Alabama', SEASON - 1, SEASON - 1], ['Texas', SEASON, SEASON + 1]]);
});

test('time limits fit inside the function, and locks outlast it', () => {
    const { maxDuration } = require('../vercel.json').functions['api/index.js'];
    const { LIMITS } = require('../lib/playerArchive');
    assert.ok(LIMITS.budgetMs + LIMITS.downloadMs <= LIMITS.deadlineMs, 'a download that starts in time can use its full timeout');
    assert.ok(LIMITS.deadlineMs + 20 * 1000 <= maxDuration * 1000, 'time is left to save');
    assert.ok(LIMITS.lockSeconds > maxDuration);
    assert.ok(require('../lib/pushJobs').LOCK_TTL_SECONDS > maxDuration);
});

test('two runs at once do not both download', async () => {
    const now = Date.now();
    const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
    const src = source(now);
    const run = () => archive.run({ season: SEASON, fetchFromCFBD: src.fetchFromCFBD, now });
    const results = await Promise.all([run(), run()]);
    assert.equal(results.filter(r => r.skipped === 'locked').length, 1);
});

test('routes answer search, careers and team stats from the saved copy without any lookup call', async () => {
    const saved = [console.error, console.log, console.warn];
    console.error = console.log = console.warn = () => {};
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    localOrigins.push(base);
    try {
        const now = Date.now();
        const archive = createPlayerArchive({}, { backend: createMemoryStore(), log: quietLog });
        await fill(archive, source(now), now);
        setPlayerArchive(archive);
        clearCached('');
        const get = async path => {
            const res = await fetch(base + path);
            return { status: res.status, body: await res.json() };
        };

        // CFBD is down for everything.
        cfbdUrls = [];
        const search = await get('/api/players/search?q=simpson');
        assert.equal(search.status, 200);
        assert.deepEqual(search.body.players.map(p => p.name).sort(), ['Old Simpson', 'Ty Simpson']);

        const profile = await get('/api/player?name=Ty%20Simpson&team=Texas');
        assert.equal(profile.status, 200);
        assert.deepEqual(profile.body.career.map(c => [c.year, c.team, c.stats.passing.yards]),
            [[SEASON, 'Texas', 3000], [SEASON - 1, 'Alabama', 2000]]);

        const stats = await get(`/api/stats/Alabama?year=${SEASON - 1}`);
        assert.equal(stats.body.players[0].team, 'Alabama');
        assert.deepEqual(cfbdUrls.filter(url => /player\/search|stats\/player/.test(url)), []);

        const health = await get('/api/health');
        assert.equal(health.body.savedPlayers.searchReady, true);

        // Someone who isn't on a saved roster is still looked up at the source.
        cfbd = url => (url.includes('/player/search')
            ? [{ id: '9', name: 'New Guy', team: 'Texas', position: 'WR', teamStints: [{ team: 'Texas', startYear: SEASON, endYear: null }] }]
            : null);
        assert.equal((await get('/api/player?name=New%20Guy&team=Texas')).body.player.id, '9');

        // The job is closed to the public.
        assert.equal((await get('/api/archive/refresh')).status, 404);
    } finally {
        setPlayerArchive(null);
        [console.error, console.log, console.warn] = saved;
        await new Promise(resolve => server.close(resolve));
    }
});

test('season data is only refreshed quickly around games', () => {
    const { hasGamesAround } = require('../lib/season');
    const now = Date.now();
    const at = offset => [{ startDate: new Date(now + offset).toISOString() }];
    assert.equal(hasGamesAround(at(2 * HOUR), now), true);
    assert.equal(hasGamesAround(at(-20 * HOUR), now), true);
    assert.equal(hasGamesAround(at(-2 * DAY), now), false);
    assert.equal(hasGamesAround(at(3 * DAY), now), false);
    assert.equal(hasGamesAround([], now), false);
});
