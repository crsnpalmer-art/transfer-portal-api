// Push routes over HTTP: Vercel Cron's GET + bearer, production guards,
// degraded-season skip, the `features` flag on /api/seasons and /api/teams,
// and the website's internal-key rate-limit bypass.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.REFRESH_SECRET;
delete process.env.CRON_SECRET;
delete process.env.VERCEL_ENV;
delete process.env.ENABLE_PUSH;
delete process.env.UPSTASH_REDIS_REST_URL;
delete process.env.UPSTASH_REDIS_REST_TOKEN;
delete process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_TOKEN;
process.env.SEARCH_RATE_LIMIT_MAX = '2';
process.env.INTERNAL_API_KEY = 'test-internal-key';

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

test.beforeEach(() => {
    clearCached();
    cfbd = () => null;
});

const quiet = fn => async () => {
    const saved = [console.error, console.log, console.warn];
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally {
        [console.error, console.log, console.warn] = saved;
    }
};

// Sets env vars for one test and restores them after.
const withEnv = (vars, fn) => async () => {
    const saved = {};
    for (const [k, v] of Object.entries(vars)) {
        saved[k] = process.env[k];
        if (v == null) delete process.env[k]; else process.env[k] = v;
    }
    try { return await fn(); } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v == null) delete process.env[k]; else process.env[k] = v;
        }
    }
};

const TEAMS = [{ id: 333, school: 'Alabama', conference: 'SEC', classification: 'fbs' }];
const portalRow = (first, last, origin, destination, eligibility = 'Immediate') => ({
    firstName: first, lastName: last, position: 'WR', origin, destination, eligibility,
    transferDate: '2026-01-05T00:00:00', rating: 0.9, stars: 4
});
const ROWS = Array.from({ length: 30 }, (_, i) => portalRow('Player', `${i}`, 'Alabama', null));
const cfbdUp = url => {
    if (url.includes('/player/portal')) return ROWS;
    if (url.includes('/teams')) return TEAMS;
    return [];
};

const bearer = secret => ({ authorization: `Bearer ${secret}` });

test('cron routes accept Vercel Cron\'s GET and manual POST with the CRON_SECRET bearer',
    withEnv({ CRON_SECRET: 'cron-secret' }, quiet(async () => {
        cfbd = cfbdUp;
        const noAuth = await fetch(`${base}/api/push/poll`);
        assert.equal(noAuth.status, 401);
        const wrong = await fetch(`${base}/api/push/poll`, { headers: bearer('nope') });
        assert.equal(wrong.status, 401);

        const get = await fetch(`${base}/api/push/poll`, { headers: bearer('cron-secret') });
        assert.equal(get.status, 200);
        assert.equal(get.headers.get('cache-control'), 'no-store');
        const first = await get.json();
        assert.equal(first.ok, true);
        assert.equal(first.seeded, true);
        assert.equal(first.pushEnabled, false);

        const post = await fetch(`${base}/api/push/poll`, { method: 'POST', headers: bearer('cron-secret') });
        assert.equal(post.status, 200);
        const second = await post.json();
        assert.equal(second.seeded, false);
        assert.equal(second.eventsDetected, 0);

        for (const method of ['GET', 'POST']) {
            const digests = await fetch(`${base}/api/push/digests`, { method, headers: bearer('cron-secret') });
            assert.equal(digests.status, 200);
            assert.equal((await digests.json()).ok, true);
        }
        assert.equal((await fetch(`${base}/api/push/digests`)).status, 401);
    })));

test('the poll is skipped when the season/cycle lookup is degraded',
    withEnv({ CRON_SECRET: 'cron-secret' }, quiet(async () => {
        // CFBD down: resolveCycles guesses the cycle.
        const res = await fetch(`${base}/api/push/poll`, { headers: bearer('cron-secret') });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.skipped, 'degraded');
    })));

test('production without CRON_SECRET refuses the cron routes with 503 instead of leaving them open',
    withEnv({ VERCEL_ENV: 'production', CRON_SECRET: null, REFRESH_SECRET: 'refresh' }, quiet(async () => {
        for (const path of ['/api/push/poll', '/api/push/digests']) {
            const res = await fetch(`${base}${path}`, { headers: bearer('refresh') });
            assert.equal(res.status, 503);
            assert.deepEqual(await res.json(), { error: 'cron not configured' });
        }
    })));

test('production on the memory fallback store answers 503 for register, poll and digests',
    withEnv({ VERCEL_ENV: 'production', CRON_SECRET: 'cron-secret' }, quiet(async () => {
        const reg = await fetch(`${base}/api/push/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.50' },
            body: JSON.stringify({ deviceId: 'device-prod-test-1', apnsToken: 'ab'.repeat(32), preferences: { isEnabled: true } })
        });
        assert.equal(reg.status, 503);
        assert.deepEqual(await reg.json(), { error: 'push store not configured' });

        for (const path of ['/api/push/poll', '/api/push/digests']) {
            const res = await fetch(`${base}${path}`, { headers: bearer('cron-secret') });
            assert.equal(res.status, 503);
            assert.deepEqual(await res.json(), { error: 'push store not configured' });
        }
        // Unauthenticated callers still learn nothing about the store.
        assert.equal((await fetch(`${base}/api/push/poll`)).status, 401);
    })));

test('/api/seasons and /api/teams carry features.push, true only when push is deliverable', quiet(async () => {
    const off = await (await fetch(`${base}/api/seasons`)).json();
    assert.deepEqual(off.features, { push: false });
    assert.ok(off.images);
    const teamsOff = await (await fetch(`${base}/api/teams`)).json();
    assert.deepEqual(teamsOff.features, { push: false });

    await withEnv({
        ENABLE_PUSH: 'true',
        APNS_KEY_ID: 'KEY1234567',
        APNS_TEAM_ID: 'TEAM123456',
        APNS_PRIVATE_KEY: 'test-key',
        UPSTASH_REDIS_REST_URL: null,
        UPSTASH_REDIS_REST_TOKEN: null
    }, async () => {
        // APNs ready but no durable store: still off.
        assert.deepEqual((await (await fetch(`${base}/api/seasons`)).json()).features, { push: false });
        process.env.UPSTASH_REDIS_REST_URL = 'https://example.upstash.io';
        process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
        assert.deepEqual((await (await fetch(`${base}/api/seasons`)).json()).features, { push: true });
        assert.deepEqual((await (await fetch(`${base}/api/teams`)).json()).features, { push: true });
    })();
}));

test('the website server\'s x-portal-internal-key skips the per-IP limiter; other callers are limited', quiet(async () => {
    // Invalid bodies answer 400 without touching storage; the limiter runs first.
    const register = headers => fetch(`${base}/api/push/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ deviceId: 'x' })
    });
    const vercelIP = { 'x-real-ip': '76.76.21.99' };
    assert.equal((await register(vercelIP)).status, 400);
    assert.equal((await register(vercelIP)).status, 400);
    assert.equal((await register(vercelIP)).status, 429);

    for (let i = 0; i < 5; i += 1) {
        const res = await register({ ...vercelIP, 'x-portal-internal-key': 'test-internal-key' });
        assert.equal(res.status, 400);
    }
    assert.equal((await register({ ...vercelIP, 'x-portal-internal-key': 'wrong' })).status, 429);

    // A different real client behind a spoofed x-forwarded-for is still keyed by x-real-ip.
    assert.equal((await register({ ...vercelIP, 'x-forwarded-for': '1.1.1.1' })).status, 429);
    assert.equal((await register({ 'x-real-ip': '76.76.21.100' })).status, 400);
}));
