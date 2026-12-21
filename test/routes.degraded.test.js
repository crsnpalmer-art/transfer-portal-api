// Route behaviour when CFBD is down or partly down: short CDN caches for
// degraded answers, generic error bodies, and no X-Powered-By header.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.REFRESH_SECRET;

// `cfbd` decides each CFBD call: a function (url) -> JSON body, or null to fail.
const realFetch = global.fetch;
const localOrigins = [];
let cfbd = () => null;
global.fetch = (url, ...rest) => {
    const text = String(url);
    if (localOrigins.some(origin => text.startsWith(origin))) return realFetch(url, ...rest);
    const body = cfbd(text);
    if (body === null) return Promise.reject(new Error(`CFBD down: ${text}`));
    return Promise.resolve(new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' }
    }));
};

const { clearCached, setSharedCache } = require('../lib/cfbd');
const { createSharedCache } = require('../lib/sharedCache');
const { createMemoryStore } = require('../lib/pushStore');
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
    clearCached();
    setSharedCache(null);
    cfbd = () => null;
});

const quiet = fn => async () => {
    const err = console.error;
    const log = console.log;
    const warn = console.warn;
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally {
        console.error = err; console.log = log; console.warn = warn;
    }
};

const cacheOf = res => res.headers.get('cache-control');

const TEAMS = [{ id: 333, school: 'Alabama', conference: 'SEC' }];
const portalRow = (first, last, origin, destination, eligibility = 'Immediate') => ({
    firstName: first, lastName: last, position: 'WR', origin, destination, eligibility,
    transferDate: '2026-01-05T00:00:00', rating: 0.9, stars: 4
});

// ── Basics ───────────────────────────────────────────────────────────────────

test('the X-Powered-By header is not sent', quiet(async () => {
    const res = await fetch(`${base}/api/years`);
    assert.equal(res.headers.get('x-powered-by'), null);
}));

test('a CFBD outage is a 503 with the generic error only, never error.message', quiet(async () => {
    // Everything fails, so the transfer feed cannot load at all.
    const res = await fetch(`${base}/api/transfers`);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.deepEqual(body, { error: 'Failed to fetch transfer data' });
    assert.ok(!JSON.stringify(body).includes('CFBD down'));
}));

// ── Degraded responses get a short cache ─────────────────────────────────────

test('/api/teams from the built-in list is cached briefly', quiet(async () => {
    const res = await fetch(`${base}/api/teams`);
    const body = await res.json();
    assert.equal(body.source, 'built-in');
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
}));

test('/api/teams from CFBD keeps the long cache', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : null);
    const res = await fetch(`${base}/api/teams`);
    const body = await res.json();
    assert.equal(body.source, 'cfbd');
    assert.equal(cacheOf(res), 'public, s-maxage=3600, stale-while-revalidate=43200');
}));

test('/api/advanced-stats returns 503 when both CFBD calls fail, and caches briefly when only one fails', quiet(async () => {
    const bothDown = await fetch(`${base}/api/advanced-stats/Alabama`);
    assert.equal(bothDown.status, 503);
    assert.equal(bothDown.headers.get('retry-after'), '30');
    assert.equal(cacheOf(bothDown), 'no-store');

    clearCached();
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/ppa/players/season')) return [{ id: 1, name: 'A B', averagePPA: { all: 1 } }];
        return null; // /player/usage fails
    };
    const partial = await fetch(`${base}/api/advanced-stats/Alabama`);
    assert.equal(partial.status, 200);
    assert.equal((await partial.json()).playerCount, 1);
    assert.equal(cacheOf(partial), 'public, s-maxage=60, stale-while-revalidate=300');
}));

test('/api/advanced-stats keeps the normal cache when both calls work', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/ppa/players/season')) return [{ id: 1, name: 'A B', averagePPA: { all: 1 } }];
        if (url.includes('/player/usage')) return [{ id: 1, name: 'A B', usage: { overall: 0.2 } }];
        return null;
    };
    const res = await fetch(`${base}/api/advanced-stats/Alabama`);
    assert.equal((await res.json()).playerCount, 1);
    assert.equal(cacheOf(res), 'public, s-maxage=1800, stale-while-revalidate=21600');
}));

test('/api/advanced-stats does not hold a partial result for the full in-memory TTL', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/ppa/players/season')) return [];
        return null; // /player/usage fails -> partial result
    };
    const res = await fetch(`${base}/api/advanced-stats/Alabama`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).playerCount, 0);
    // CFBD recovers: the next request must reload instead of reusing the partial result.
    const { expireCached } = require('../lib/cfbd');
    expireCached('advancedPlayers:');
    cfbd = url => {
        if (url.includes('/ppa/players/season')) return [{ id: 1, name: 'A B', averagePPA: { all: 1 } }];
        if (url.includes('/player/usage')) return [];
        return null;
    };
    const again = await fetch(`${base}/api/advanced-stats/Alabama`);
    assert.equal((await again.json()).playerCount, 1);
}));

test('/api/seasons with CFBD down (fallback cycle) is cached briefly', quiet(async () => {
    const res = await fetch(`${base}/api/seasons`);
    assert.equal(res.status, 200);
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
}));

test('/api/transfers without player bios is cached briefly', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/portal')) return [portalRow('Pat', 'Lee', 'Alabama', null)];
        return null; // the roster used for bios fails
    };
    const res = await fetch(`${base}/api/transfers`);
    const body = await res.json();
    assert.equal(body.cycle.bios.included, false);
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
}));

test('/api/transfers/:team without player bios is cached briefly', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/portal')) return [portalRow('Pat', 'Lee', 'Alabama', null)];
        return null;
    };
    const res = await fetch(`${base}/api/transfers/Alabama`);
    assert.equal(res.status, 200);
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
}));

// ── Withdrawn counts ─────────────────────────────────────────────────────────

test('/api/transfers totals and the team netChange both leave out withdrawn players', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/portal')) {
            return [
                portalRow('Pat', 'Lee', 'Alabama', null),
                portalRow('Sam', 'Roe', 'Alabama', null, 'Withdrawn'),
                portalRow('Kit', 'Fox', 'Alabama', null, 'Withdrawn')
            ];
        }
        return null;
    };
    const all = await (await fetch(`${base}/api/transfers`)).json();
    // The lists still carry the withdrawn players...
    assert.equal(all.teams.Alabama.playersOut.length, 3);
    // ...but the totals do not count them.
    assert.equal(all.totalPlayers, 1);
    assert.equal(all.totalMovement, 1);

    const team = await (await fetch(`${base}/api/transfers/Alabama`)).json();
    assert.equal(team.playersOut.length, 3);
    assert.equal(team.netChange, -1);
}));

test('a returnee correction applies to its own cycle only', quiet(async () => {
    const { RETURNED_TO_TEAM } = require('../lib/transfers');
    const entry = RETURNED_TO_TEAM[0];
    const [first, ...rest] = entry.name.split(' ');
    const team = { id: 1, school: entry.team, conference: 'SEC' };
    cfbd = url => {
        if (url.includes('/teams/fbs')) return [team];
        if (url.includes('/player/portal')) return [portalRow(first, rest.join(' '), entry.team, null)];
        return null;
    };
    const statusIn = async year => {
        const body = await (await fetch(`${base}/api/transfers/${encodeURIComponent(entry.team)}?year=${year}`)).json();
        return body.playersOut[0].status;
    };
    assert.equal(await statusIn(entry.year), 'Withdrawn');
    assert.equal(await statusIn(entry.year - 1), 'Entered');
}));

test('health reports the CFBD quota, and still answers when CFBD is down', quiet(async () => {
    process.env.CFBD_API_KEY = 'test-key';
    try {
        cfbd = url => {
            if (url.endsWith('/info')) return { tierName: 'Tier 3', monthlyLimit: 75000, usedCalls: 7500, remainingCalls: 67500, resetAt: '2027-01-01T00:00:00.000Z' };
            if (url.endsWith('/info/usage')) return { window: {}, totals: { requests: 10 }, topEndpoints: [] };
            return null;
        };
        let res = await fetch(`${base}/api/health`);
        let body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(cacheOf(res), 'no-store');
        assert.equal(body.cfbd.quota.remaining, 67500);
        assert.equal(body.cfbd.quota.percentUsed, 10);

        clearCached();
        cfbd = () => null;
        res = await fetch(`${base}/api/health`);
        body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(body.status, 'ok');
        assert.equal(body.cfbd.error, 'CFBD usage unavailable');
    } finally {
        delete process.env.CFBD_API_KEY;
    }
}));

// ── Quota and reliability hotfixes ───────────────────────────────────────────

test('a player whose destination is the school they left is withdrawn, not an incoming transfer', quiet(async () => {
    const teams = [...TEAMS, { id: 1, school: 'Auburn', conference: 'SEC' }];
    cfbd = url => {
        if (url.includes('/teams/fbs')) return teams;
        if (url.includes('/player/portal')) {
            return [portalRow('Sam', 'Roe', 'Alabama', 'Alabama'), portalRow('Pat', 'Lee', 'Alabama', 'Auburn')];
        }
        return null;
    };
    const body = await (await fetch(`${base}/api/transfers`)).json();
    const out = body.teams.Alabama.playersOut;
    assert.equal(out.find(p => p.lastName === 'Roe').status, 'Withdrawn');
    assert.equal((body.teams.Alabama.playersIn || []).length, 0);
    assert.equal(body.teams.Auburn.playersIn.length, 1);
    assert.equal(body.totalPlayers, 1);
}));

test('/api/season and /api/team build portal counts without downloading rosters', quiet(async () => {
    const urls = [];
    cfbd = url => {
        urls.push(url);
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/portal')) return [portalRow('Pat', 'Lee', 'Alabama', null)];
        if (url.includes('/records')) return [{ team: 'Alabama', total: { wins: 10, losses: 2 } }];
        return null;
    };
    const season = await fetch(`${base}/api/season`);
    assert.equal(season.status, 200);
    const team = await fetch(`${base}/api/team/Alabama`);
    assert.equal(team.status, 200);
    assert.ok(urls.some(u => u.includes('/player/portal')));
    assert.ok(!urls.some(u => u.includes('/roster')), 'no roster download');
}));

test('/api/team for an unknown team answers 404 before any season call', quiet(async () => {
    const urls = [];
    cfbd = url => {
        urls.push(url);
        return url.includes('/teams/fbs') ? TEAMS : null;
    };
    const res = await fetch(`${base}/api/team/Not%20A%20Team`);
    assert.equal(res.status, 404);
    assert.ok(urls.every(u => u.includes('/teams/fbs')), urls.join(', '));
}));

test('a full CFBD outage on /api/season and /api/team is a 503, not a 500', quiet(async () => {
    for (const path of ['/api/season', '/api/team/Alabama']) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 503, path);
        assert.equal(res.headers.get('retry-after'), '30');
    }
}));

test('?year[toString]=1 falls back to the default year instead of a 500', quiet(async () => {
    const res = await fetch(`${base}/api/years?year[toString]=1`);
    assert.notEqual(res.status, 500);
    const season = await fetch(`${base}/api/season?year[toString]=1`);
    assert.notEqual(season.status, 500);
}));

test('/api/player and /api/career reject names that are only punctuation or too long', quiet(async () => {
    for (const path of [
        '/api/player?name=...',
        '/api/player?name=Jr.',
        `/api/player?name=${'a'.repeat(61)}`,
        '/api/career/...?team=Alabama',
        `/api/career/${'a'.repeat(61)}?team=Alabama`
    ]) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 400, path);
    }
}));

// ── Non-FBS portal entrants ──────────────────────────────────────────────────

test('/api/transfers lists non-FBS-only players in nonFbsEntries and keeps teams FBS-only', quiet(async () => {
    const teams = [...TEAMS, { id: 1, school: 'Auburn', conference: 'SEC' }];
    const rows = [
        portalRow('Pat', 'Lee', 'Alabama', 'Auburn'),            // FBS -> FBS
        portalRow('Ace', 'Up', 'Montana State', 'Alabama'),      // non-FBS -> FBS
        portalRow('Dee', 'Down', 'Auburn', 'Montana'),           // FBS -> non-FBS
        portalRow('Fay', 'Fcs', 'Montana State', null),          // non-FBS, still in the portal
        portalRow('Gus', 'Side', 'Montana', 'Idaho'),            // non-FBS -> non-FBS
        portalRow('Hal', 'Back', 'Idaho', 'Idaho'),              // non-FBS self-transfer
        portalRow('Ivy', 'Out', 'Ferris State', null, 'Withdrawn'),
        portalRow('Jo', 'Nowhere', null, null)                   // no origin: no identity
    ];
    cfbd = url => {
        if (url.includes('/teams/fbs')) return teams;
        if (url.includes('/player/portal')) return rows;
        return null;
    };
    const body = await (await fetch(`${base}/api/transfers`)).json();

    // `teams` is exactly what it was before: FBS schools only, FBS counts only.
    assert.deepEqual(Object.keys(body.teams).sort(), ['Alabama', 'Auburn']);
    assert.deepEqual(body.teams.Alabama.playersOut.map(p => p.lastName), ['Lee']);
    assert.deepEqual(body.teams.Alabama.playersIn.map(p => p.lastName), ['Up']);
    assert.deepEqual(body.teams.Auburn.playersIn.map(p => p.lastName), ['Lee']);
    assert.deepEqual(body.teams.Auburn.playersOut.map(p => p.lastName), ['Down']);
    // Totals are unchanged: players leaving FBS (Lee, Down) and all FBS movement.
    assert.equal(body.totalPlayers, 2);
    assert.equal(body.totalMovement, 4);

    const byName = Object.fromEntries(body.nonFbsEntries.map(p => [p.lastName, p]));
    assert.deepEqual(Object.keys(byName).sort(), ['Back', 'Fcs', 'Out', 'Side']);
    assert.equal(byName.Fcs.status, 'Entered');
    assert.equal(byName.Fcs.origin, 'Montana State');
    assert.equal(byName.Fcs.destination, null);
    assert.equal(byName.Side.status, 'Committed');
    assert.equal(byName.Side.destination, 'Idaho');
    assert.equal(byName.Back.status, 'Withdrawn');
    assert.equal(byName.Back.destination, null);
    assert.equal(byName.Out.status, 'Withdrawn');

    // Shaped like the team lists' player entries.
    for (const key of ['name', 'firstName', 'lastName', 'position', 'rating', 'stars', 'year',
        'transferDate', 'status', 'origin', 'destination', 'playerId', 'bio']) {
        assert.ok(key in byName.Fcs, `missing ${key}`);
    }
    assert.equal(byName.Fcs.name, 'Fay Fcs');
    assert.equal(byName.Fcs.year, null);
    assert.equal(byName.Fcs.bio, null);

    // Nobody listed under a team is repeated in nonFbsEntries.
    const inTeams = new Set();
    for (const team of Object.values(body.teams)) {
        for (const p of [...team.playersIn, ...team.playersOut]) inTeams.add(p.name);
    }
    assert.ok(body.nonFbsEntries.every(p => !inTeams.has(p.name)));
}));

test('/api/transfers with only FBS rows has an empty nonFbsEntries', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/portal')) return [portalRow('Pat', 'Lee', 'Alabama', null)];
        return null;
    };
    const body = await (await fetch(`${base}/api/transfers`)).json();
    assert.deepEqual(body.nonFbsEntries, []);
    assert.equal(body.teams.Alabama.playersOut.length, 1);
}));

test('non-FBS entrants cost no extra CFBD calls', quiet(async () => {
    const countCalls = async portalRows => {
        clearCached();
        const calls = [];
        cfbd = url => {
            calls.push(url);
            if (url.includes('/teams/fbs')) return TEAMS;
            if (url.includes('/player/portal')) return portalRows;
            return null;
        };
        await fetch(`${base}/api/transfers`);
        return calls.length;
    };
    const fbsOnly = await countCalls([portalRow('Pat', 'Lee', 'Alabama', null)]);
    const withNonFbs = await countCalls([
        portalRow('Pat', 'Lee', 'Alabama', null),
        portalRow('Fay', 'Fcs', 'Montana State', null),
        portalRow('Gus', 'Side', 'Montana', 'Idaho')
    ]);
    assert.equal(withNonFbs, fbsOnly);
}));

// ── Audit regression tests ───────────────────────────────────────────────────

test('withdrawn self-transfers and returnees never leak into playersIn', quiet(async () => {
    const { RETURNED_TO_TEAM } = require('../lib/transfers');
    const entry = RETURNED_TO_TEAM[0];
    const [first, ...rest] = entry.name.split(' ');
    const teams = [
        { id: 333, school: 'Alabama', conference: 'SEC' },
        { id: 2, school: 'Auburn', conference: 'SEC' }
    ];
    cfbd = url => {
        if (url.includes('/teams/fbs')) return teams;
        if (url.includes('/player/portal')) {
            return [
                portalRow('Sam', 'Roe', 'Alabama', 'Alabama', 'Withdrawn'),
                portalRow(first, rest.join(' '), entry.team, 'Auburn', 'Immediate')
            ];
        }
        return null;
    };
    const body = await (await fetch(`${base}/api/transfers?year=${entry.year}`)).json();
    assert.equal((body.teams.Alabama.playersIn || []).length, 0);
    assert.equal((body.teams.Auburn && body.teams.Auburn.playersIn || []).length, 0);
    assert.equal(body.teams.Alabama.playersOut.every(p => p.status === 'Withdrawn' && p.destination === null), true);
}));

test('/api/player skips /stats/player/season for non-FBS stints', quiet(async () => {
    const urls = [];
    cfbd = url => {
        urls.push(url);
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/search')) {
            return [{
                id: 77, name: 'Fay Fcs', team: 'Montana State', position: 'WR',
                teamStints: [{ team: 'Montana State', startYear: 2024, endYear: 2025 }]
            }];
        }
        return [];
    };
    const res = await fetch(`${base}/api/player?name=Fay%20Fcs&team=Montana%20State`);
    assert.equal(res.status, 200);
    assert.ok(!urls.some(u => u.includes('/stats/player/season')), `unexpected stats calls: ${urls.join(', ')}`);
}));

test('POST /api/refresh returns 503 + no-store when CFBD outage serves stale cache', quiet(async () => {
    process.env.REFRESH_SECRET = 'test-secret';
    try {
        cfbd = url => {
            if (url.includes('/teams/fbs')) return TEAMS;
            if (url.includes('/player/portal')) return [portalRow('Pat', 'Lee', 'Alabama', null)];
            return null;
        };
        assert.equal((await fetch(`${base}/api/transfers`)).status, 200);
        // Now CFBD goes down; refresh must NOT report 200 OK.
        cfbd = () => null;
        const res = await fetch(`${base}/api/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer test-secret' }
        });
        assert.equal(res.status, 503);
        assert.equal(cacheOf(res), 'no-store');
        assert.equal(res.headers.get('retry-after'), '30');
    } finally {
        delete process.env.REFRESH_SECRET;
    }
}));

test('unmatched routes return JSON 404 with no-store', quiet(async () => {
    const res = await fetch(`${base}/api/does-not-exist`);
    assert.equal(res.status, 404);
    assert.equal(cacheOf(res), 'no-store');
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.deepEqual(await res.json(), { error: 'Not found' });
}));

test('M1: historical /api/season with built-in fallback directory is marked degraded and not cached in L2 or frozen', quiet(async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));
    cfbd = url => {
        if (url.includes('/teams/fbs')) return null; // force built-in fallback directory
        if (url.includes('/records?')) return [{ team: 'Alabama', total: { games: 13, wins: 13, losses: 0, ties: 0 } }];
        return [];
    };
    const res = await fetch(`${base}/api/season?year=2020`);
    assert.equal(res.status, 200);
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
    await new Promise(r => setImmediate(r));
    assert.equal(await mem.command(['GET', 'pt:cache:season:2020']), null, 'incomplete fallback-directory season must not write to L2');
}));

test('M7: /api/player never attaches a same-named teammate stats when athlete IDs differ', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/search')) {
            return [{
                id: 1001,
                name: 'Chris Jones',
                team: 'Alabama',
                position: 'WR',
                teamStints: [{ team: 'Alabama', startYear: 2025, endYear: 2025 }]
            }];
        }
        if (url.includes('/stats/player/season')) {
            return [
                // Different athlete ID with the exact same name!
                { playerId: '9999', player: 'Chris Jones', position: 'WR', category: 'receiving', statType: 'YDS', stat: '850' }
            ];
        }
        return [];
    };
    const res = await fetch(`${base}/api/player?name=Chris%20Jones&team=Alabama`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.career[0].stats, null, 'must not attach teammate 9999 stats to athlete 1001');

    // When a stat row has NO playerId, name fallback still works.
    clearCached();
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/player/search')) {
            return [{
                id: 1001,
                name: 'Chris Jones',
                team: 'Alabama',
                position: 'WR',
                teamStints: [{ team: 'Alabama', startYear: 2025, endYear: 2025 }]
            }];
        }
        if (url.includes('/stats/player/season')) {
            return [
                { playerId: '', player: 'Chris Jones', position: 'WR', category: 'receiving', statType: 'YDS', stat: '120' }
            ];
        }
        return [];
    };
    const fallbackRes = await fetch(`${base}/api/player?name=Chris%20Jones&team=Alabama`);
    assert.equal(fallbackRes.status, 200);
    const fallbackBody = await fallbackRes.json();
    assert.equal(fallbackBody.career[0].stats.receiving.yards, 120);
}));

test('M7: /api/team/:team recovers safely when cached season model directory lacks a newly promoted FBS team', quiet(async () => {
    // 1. Load /api/season while /teams/fbs fails -> season model caches with built-in directory (lacks "New FBS Tech").
    cfbd = url => {
        if (url.includes('/teams/fbs')) return null;
        if (url.includes('/records?')) return [{ team: 'Alabama', total: { games: 12, wins: 10, losses: 2, ties: 0 } }];
        return [];
    };
    assert.equal((await fetch(`${base}/api/season?year=2025`)).status, 200);

    // 2. /teams/fbs recovers with a brand-new FBS team absent from built-in directory.
    // Clear only directory cache so season:2025 stays in L1 with the older fallback directory.
    clearCached('directory:');
    cfbd = url => {
        if (url.includes('/teams/fbs')) {
            return [...TEAMS, { id: 99999, school: 'New FBS Tech', conference: 'Conference USA', classification: 'fbs' }];
        }
        return [];
    };
    const res = await fetch(`${base}/api/team/New%20FBS%20Tech?year=2025`);
    assert.equal(res.status, 200);
    assert.equal(cacheOf(res), 'public, s-maxage=60, stale-while-revalidate=300');
    const body = await res.json();
    assert.equal(body.team, 'New FBS Tech');
    assert.equal(body.season, 2025);
    assert.ok(body.info && body.info.conference === 'Conference USA');
    assert.ok(Array.isArray(body.schedule));
}));

test('L5: /api/player 404 uses brief edge cache instead of 1h + 12h SWR', quiet(async () => {
    // Healthy CFBD directory -> 5m + 15m SWR
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : []);
    const healthy = await fetch(`${base}/api/player?name=Nobody%20Real`);
    assert.equal(healthy.status, 404);
    assert.equal(cacheOf(healthy), 'public, s-maxage=300, stale-while-revalidate=900');

    // Degraded fallback directory -> 60s + 5m SWR
    clearCached();
    cfbd = url => (url.includes('/teams/fbs') ? null : []);
    const degraded = await fetch(`${base}/api/player?name=Nobody%20Real`);
    assert.equal(degraded.status, 404);
    assert.equal(cacheOf(degraded), 'public, s-maxage=60, stale-while-revalidate=300');
}));
