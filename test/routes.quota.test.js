// Quota-protection & push-hardening route tests:
// - /api/push/poll never touches /roster
// - getDirectory clamps future portal-cycle years to the current football season
// - shared L2 cache eliminates repeat CFBD calls across cold serverless instances
// - portalBios shared L2 avoids repeated 30k-row /roster downloads on cold /api/transfers
// - CFBD_CONSERVE_QUOTA stretches TTLs and skips unpublished next-season returning calls
// - DELETE /api/push/register/:deviceId refuses memory fallback in production

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.CFBD_CONSERVE_QUOTA;
delete process.env.VERCEL_ENV;
delete process.env.CRON_SECRET;

const realFetch = global.fetch;
const localOrigins = [];
let cfbd = () => null;
let cfbdUrls = [];

global.fetch = (url, ...rest) => {
    const text = String(url);
    if (localOrigins.some(origin => text.startsWith(origin))) return realFetch(url, ...rest);
    cfbdUrls.push(text);
    const body = cfbd(text);
    if (body === null) return Promise.reject(new Error(`CFBD down: ${text}`));
    return Promise.resolve(new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' }
    }));
};

const { clearCached, expireCached, hasFreshCached, setSharedCache } = require('../lib/cfbd');
const { createSharedCache } = require('../lib/sharedCache');
const { createMemoryStore } = require('../lib/pushStore');
const seasons = require('../lib/seasons');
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

test.beforeEach(() => {
    clearCached('');
    setSharedCache(null);
    cfbdUrls = [];
    cfbd = () => null;
    delete process.env.CFBD_CONSERVE_QUOTA;
    delete process.env.CFBD_CRITICAL_QUOTA;
    delete process.env.VERCEL_ENV;
    delete process.env.CRON_SECRET;
});

const quiet = fn => async () => {
    const saved = [console.error, console.log, console.warn];
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally {
        [console.error, console.log, console.warn] = saved;
    }
};

const CURRENT_SEASON = seasons.footballSeasonYear();
const TARGET_CYCLE = seasons.targetPortalCycle();
const TEAMS = [
    { id: 333, school: 'Alabama', conference: 'SEC', classification: 'fbs' },
    { id: 25, school: 'California', conference: 'ACC', classification: 'fbs' }
];
const PORTAL_ROWS = Array.from({ length: 30 }, (_, i) => ({
    firstName: 'Player',
    lastName: `Num${i}`,
    position: 'WR',
    origin: 'Alabama',
    destination: null,
    eligibility: 'Immediate',
    transferDate: `${CURRENT_SEASON}-12-06T20:00:00.000Z`,
    rating: 0.9,
    stars: 4
}));
const ROSTER_ROWS = [
    { id: 9001, team: 'Alabama', firstName: 'Player', lastName: 'Num0', position: 'WR', height: 73, weight: 200, jersey: 4 }
];

const fullCfbd = url => {
    if (url.includes('/player/portal')) return PORTAL_ROWS;
    if (url.includes('/teams/fbs')) return TEAMS;
    if (url.includes('/roster')) return ROSTER_ROWS;
    if (url.includes('/records')) return [{ team: 'Alabama', total: { games: 12, wins: 10, losses: 2, ties: 0 }, conferenceGames: { games: 8, wins: 6, losses: 2, ties: 0 } }];
    if (url.includes('/player/returning')) return [{ season: CURRENT_SEASON, team: 'Alabama', percentPPA: 0.55, usage: 0.5 }];
    return [];
};

test('/api/push/poll never fetches /roster and clamps directory to current football season', quiet(async () => {
    process.env.CRON_SECRET = 'cron-secret';
    cfbd = fullCfbd;

    const res = await fetch(`${base}/api/push/poll`, {
        headers: { authorization: 'Bearer cron-secret' }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);

    assert.equal(cfbdUrls.some(u => u.includes('/roster')), false, `unexpected /roster call: ${cfbdUrls.join(', ')}`);
    const dirCalls = cfbdUrls.filter(u => u.includes('/teams/fbs'));
    assert.equal(dirCalls.length, 1);
    assert.ok(dirCalls[0].includes(`year=${CURRENT_SEASON}`), `expected clamped season ${CURRENT_SEASON}, got ${dirCalls[0]}`);
}));

test('shared L2 cache serves /api/transfers and /api/season across cold starts with zero CFBD calls', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = fullCfbd;

    const firstTransfers = await fetch(`${base}/api/transfers`);
    assert.equal(firstTransfers.status, 200);
    const firstJson = await firstTransfers.json();
    assert.equal(firstJson.cycle.bios.included, true);
    assert.equal(firstJson.cycle.bios.matched, 1);

    const firstSeason = await fetch(`${base}/api/season`);
    assert.equal(firstSeason.status, 200);
    assert.equal((await firstSeason.json()).teams.Alabama.record.wins, 10);

    await new Promise(r => setImmediate(r));

    // Simulate a brand-new cold serverless instance.
    clearCached('');
    cfbdUrls = [];

    const secondTransfers = await fetch(`${base}/api/transfers`);
    assert.equal(secondTransfers.status, 200);
    assert.equal((await secondTransfers.json()).cycle.bios.matched, 1);

    const secondSeason = await fetch(`${base}/api/season`);
    assert.equal(secondSeason.status, 200);
    assert.equal((await secondSeason.json()).teams.Alabama.record.wins, 10);

    assert.deepEqual(cfbdUrls, [], `cold instance should hit shared L2 with zero CFBD calls, saw: ${cfbdUrls.join(', ')}`);
}));

test('portalBios shared L2 lets a cold /api/transfers refresh reuse bios without re-downloading /roster', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = fullCfbd;

    const first = await fetch(`${base}/api/transfers`);
    assert.equal(first.status, 200);
    assert.equal((await first.json()).cycle.bios.matched, 1);
    await new Promise(r => setImmediate(r));

    // Drop transfers: and portal: from L2 (as if 5 min passed), keeping portalBios: (6h TTL).
    await mem.command(['DEL', `pt:cache:transfers:${TARGET_CYCLE}`]);
    await mem.command(['DEL', `pt:cache:portal:${TARGET_CYCLE}`]);
    clearCached('');
    cfbdUrls = [];

    const second = await fetch(`${base}/api/transfers`);
    assert.equal(second.status, 200);
    const body = await second.json();
    assert.equal(body.cycle.bios.included, true);
    assert.equal(body.cycle.bios.matched, 1);
    assert.equal(cfbdUrls.some(u => u.includes('/roster')), false, 'should reuse portalBios from L2 without /roster');
}));

test('CFBD_CONSERVE_QUOTA stretches /api/transfers edge cache and skips next-season returning production', quiet(async () => {
    process.env.CFBD_CONSERVE_QUOTA = 'true';
    cfbd = fullCfbd;

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.quotaConservation, true);

    const transfers = await fetch(`${base}/api/transfers`);
    assert.equal(transfers.status, 200);
    assert.ok(transfers.headers.get('cache-control').includes('s-maxage=900'));

    cfbdUrls = [];
    const seasonRes = await fetch(`${base}/api/season`);
    assert.equal(seasonRes.status, 200);
    assert.equal(
        cfbdUrls.some(u => u.includes(`/player/returning?year=${CURRENT_SEASON + 1}`)),
        false,
        'should skip unpublished next-season returning production in conservation mode'
    );
}));

test('DELETE /api/push/register/:deviceId refuses memory fallback with 503 in production', quiet(async () => {
    process.env.VERCEL_ENV = 'production';
    const res = await fetch(`${base}/api/push/register/device-prod-1`, {
        method: 'DELETE',
        headers: { 'x-real-ip': '203.0.113.77' }
    });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'push store not configured' });
}));

test('CFBD_CRITICAL_QUOTA serves cached long-tail routes and blocks uncached historical CFBD misses while keeping live portal active', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = url => {
        if (url.includes('/teams/matchup')) {
            return { team1: 'Alabama', team2: 'California', team1Wins: 1, team2Wins: 0, ties: 0, games: [] };
        }
        if (url.includes('/draft/picks')) return [];
        return fullCfbd(url);
    };

    // Warm one matchup into shared L2 before critical quota triggers.
    const warmed = await fetch(`${base}/api/matchup?team1=Alabama&team2=California`);
    assert.equal(warmed.status, 200);
    await new Promise(r => setImmediate(r));

    // Switch to critical quota (>90%) on a fresh cold instance.
    clearCached('');
    process.env.CFBD_CRITICAL_QUOTA = 'true';
    cfbdUrls = [];

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.quotaCritical, true);

    // Warmed matchup still serves from L2 with 0 matchup CFBD calls.
    cfbdUrls = [];
    // Warm directory once so we isolate the long-tail call checks.
    await fetch(`${base}/api/teams`);
    cfbdUrls = [];

    const cachedMatchup = await fetch(`${base}/api/matchup?team1=Alabama&team2=California`);
    assert.equal(cachedMatchup.status, 200);
    assert.equal(cfbdUrls.some(u => u.includes('/teams/matchup')), false);

    // Uncached player lookup, draft history, and past season return 503 quotaLimited with 0 CFBD calls.
    const playerRes = await fetch(`${base}/api/player?name=John%20Doe`);
    assert.equal(playerRes.status, 503);
    assert.equal((await playerRes.json()).quotaLimited, true);

    const draftRes = await fetch(`${base}/api/draft/Alabama`);
    assert.equal(draftRes.status, 503);
    assert.equal((await draftRes.json()).quotaLimited, true);

    const pastSeasonRes = await fetch(`${base}/api/season?year=2020`);
    assert.equal(pastSeasonRes.status, 503);
    assert.equal((await pastSeasonRes.json()).quotaLimited, true);

    assert.equal(cfbdUrls.some(u => u.includes('/player/search') || u.includes('/draft/picks') || u.includes('year=2020')), false);

    // Live transfer portal and current season still work normally.
    const liveTransfers = await fetch(`${base}/api/transfers`);
    assert.equal(liveTransfers.status, 200);
    const liveSeason = await fetch(`${base}/api/season`);
    assert.equal(liveSeason.status, 200);
}));

test('H1: POST /api/refresh on a cold instance bypasses stale L2, returns 503 when CFBD is down, and refreshes portalSummary when up', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    process.env.REFRESH_SECRET = 'refresh-secret';

    try {
        // Warm L2 with initial portal rows (30 outgoing from Alabama) + portalSummary via /api/season.
        cfbd = fullCfbd;
        assert.equal((await fetch(`${base}/api/transfers`)).status, 200);
        assert.equal((await fetch(`${base}/api/season`)).status, 200);
        await new Promise(r => setImmediate(r));

        // Cold instance + CFBD DOWN: must NOT serve stale L2 and report 200 OK.
        clearCached('');
        cfbd = () => null;
        const downRes = await fetch(`${base}/api/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer refresh-secret' }
        });
        assert.equal(downRes.status, 503);

        // Cold instance + CFBD UP with updated data (30 commits TO California): must bypass stale L2 & refresh portalSummary.
        clearCached('');
        cfbdUrls = [];
        const updatedPortal = PORTAL_ROWS.map(row => ({ ...row, destination: 'California' }));
        cfbd = url => (url.includes('/player/portal') ? updatedPortal : fullCfbd(url));

        const okRes = await fetch(`${base}/api/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer refresh-secret' }
        });
        assert.equal(okRes.status, 200);
        assert.equal((await okRes.json()).success, true);
        assert.ok(cfbdUrls.some(u => u.includes('/player/portal')), 'refresh must hit CFBD on cold instance');
        await new Promise(r => setImmediate(r));

        // Another cold instance reading /api/transfers and /api/season gets refreshed portal & portalSummary from L2.
        clearCached('');
        cfbdUrls = [];
        const afterTransfers = await (await fetch(`${base}/api/transfers`)).json();
        assert.equal(afterTransfers.teams.California.playersIn.length, 30);

        // Drop season L2 so /api/season re-reads portalSummary from L2.
        await mem.command(['DEL', `pt:cache:season:${CURRENT_SEASON}`]);
        clearCached('');
        const afterSeason = await (await fetch(`${base}/api/season`)).json();
        assert.equal(afterSeason.teams.California.portal.in, 30);
    } finally {
        delete process.env.REFRESH_SECRET;
    }
}));

test('H5: resolvePortalBios uses hasFreshCached so expired rosterIndex reuses L2 portalBios and fresh rosterIndex populates L2', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = fullCfbd;

    // Initial load warms rosterIndex (L1) and portalBios (L1 + L2).
    assert.equal((await fetch(`${base}/api/transfers`)).status, 200);
    await new Promise(r => setImmediate(r));
    assert.equal(hasFreshCached(`rosterIndex:${TARGET_CYCLE - 1}`), true);

    // 1. Expire rosterIndex and transfers in L1 (leaving portalBios in L2).
    // Next /api/transfers must NOT hit /roster (it checks hasFreshCached and reuses L2 portalBios).
    expireCached('rosterIndex:');
    expireCached('transfers:');
    clearCached('portalBios:');
    cfbdUrls = [];
    const res1 = await fetch(`${base}/api/transfers`);
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).cycle.bios.matched, 1);
    assert.equal(cfbdUrls.some(u => u.includes('/roster')), false, 'expired rosterIndex must not stall on /roster when L2 portalBios exists');

    // 2. Fresh rosterIndex in L1 with portalBios absent from L1 & L2 must repopulate L2 portalBios.
    clearCached('');
    await mem.command(['DEL', `pt:cache:portalBios:${TARGET_CYCLE}`]);
    await mem.command(['DEL', `pt:cache:transfers:${TARGET_CYCLE}`]);
    assert.equal((await fetch(`${base}/api/transfers`)).status, 200);
    await new Promise(r => setImmediate(r));
    // Delete portalBios from L1 & L2 while keeping rosterIndex fresh in L1.
    clearCached('portalBios:');
    clearCached('transfers:');
    await mem.command(['DEL', `pt:cache:portalBios:${TARGET_CYCLE}`]);
    await mem.command(['DEL', `pt:cache:transfers:${TARGET_CYCLE}`]);
    assert.equal(hasFreshCached(`rosterIndex:${TARGET_CYCLE - 1}`), true);

    assert.equal((await fetch(`${base}/api/transfers`)).status, 200);
    await new Promise(r => setImmediate(r));
    // Verify portalBios was written back to L2 so a cold instance needs 0 /roster calls.
    clearCached('');
    await mem.command(['DEL', `pt:cache:transfers:${TARGET_CYCLE}`]);
    cfbdUrls = [];
    const cold = await fetch(`${base}/api/transfers`);
    assert.equal(cold.status, 200);
    assert.equal((await cold.json()).cycle.bios.matched, 1);
    assert.equal(cfbdUrls.some(u => u.includes('/roster')), false, 'warm fast path should have repopulated shared L2 portalBios');
}));

test('a failed or empty portal call never switches an open cycle back to last year', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = fullCfbd;
    const open = await (await fetch(`${base}/api/transfers`)).json();
    assert.equal(open.season, TARGET_CYCLE);
    await new Promise(r => setImmediate(r));

    const portal = answer => url => {
        if (url.includes(`/player/portal?year=${TARGET_CYCLE}`)) return answer;
        return fullCfbd(url);
    };
    // The cached feed is gone and CFBD fails (null) or answers with nothing ([]).
    for (const answer of [null, []]) {
        for (const key of ['transfers', 'portal']) await mem.command(['DEL', `pt:cache:${key}:${TARGET_CYCLE}`]);
        clearCached('');
        cfbd = portal(answer);

        const feed = await fetch(`${base}/api/transfers`);
        assert.equal(feed.status, 503, 'an error lets the apps keep their saved feed');
        const cycles = await (await fetch(`${base}/api/seasons`)).json();
        assert.equal(cycles.defaultPortalCycle, TARGET_CYCLE);
        const season = await fetch(`${base}/api/season`);
        assert.equal(season.status, 200, 'season pages still load without portal counts');
    }
}));

// Last in the file: it leaves an observed quota behind in the app module.
test('critical quota still answers player lookups until the daily allowance is spent, and never touches the live reserve', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    const resetAt = new Date(Date.now() + 9.5 * 24 * 3600 * 1000).toISOString();
    process.env.CFBD_API_KEY = 'test-key'; // health reads the quota only when configured
    let remaining = 3040; // 10 days x 300 reserved leaves 40, so 4 calls a day
    cfbd = url => {
        if (url.endsWith('/info')) return { tierName: 'T', monthlyLimit: 75000, usedCalls: 75000 - remaining, remainingCalls: remaining, resetAt };
        if (url.endsWith('/info/usage')) return { totals: { requests: 1 }, topEndpoints: [] };
        return fullCfbd(url);
    };
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.quotaCritical, true);
    assert.equal(health.lookupAllowanceToday, 4);

    // A search with no match on this season's rosters also tries every season: 2 calls.
    const search = q => fetch(`${base}/api/players/search?q=${q}`);
    assert.equal((await search('smith')).status, 200);
    clearCached('playerSearch');
    assert.equal((await search('jones')).status, 200);
    clearCached('playerSearch');

    cfbdUrls = [];
    const blocked = await search('brown');
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).quotaLimited, true);
    assert.equal(cfbdUrls.some(u => u.includes('/player/search')), false);

    // An answer already paid for is still served, and the live feed still loads.
    await new Promise(r => setImmediate(r));
    assert.equal((await search('smith')).status, 200);
    assert.equal((await fetch(`${base}/api/transfers`)).status, 200);

    // Only the reserve is left: no lookups at all.
    remaining = 2900;
    clearCached('cfbd:usage');
    await mem.command(['DEL', 'pt:cache:cfbd:usage']);
    const low = await (await fetch(`${base}/api/health`)).json();
    assert.equal(low.lookupAllowanceToday, 0);
    assert.equal((await search('davis')).status, 503);
    delete process.env.CFBD_API_KEY;
}));
