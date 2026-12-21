const test = require('node:test');
const assert = require('node:assert/strict');
const {
    cached, expireCached, clearCached, setMaxCacheEntries, cacheSize, hasCached, hasFreshCached, withBudget,
    QuotaCircuitOpenError, setSharedCache
} = require('../lib/cfbd');
const { createSharedCache } = require('../lib/sharedCache');
const { createMemoryStore } = require('../lib/pushStore');

test.beforeEach(() => {
    clearCached('');
    setSharedCache(null);
    setMaxCacheEntries(500);
});

const quiet = fn => async () => {
    const warn = console.warn;
    console.warn = () => {};
    try { return await fn(); } finally { console.warn = warn; }
};

test('expireCached keeps the last good value when the reload fails', quiet(async () => {
    await cached('t:a', 60000, async () => 'good');
    expireCached('t:');
    const value = await cached('t:a', 60000, async () => { throw new Error('CFBD down'); });
    assert.equal(value, 'good');
}));

test('expireCached makes the next call reload', async () => {
    await cached('t:b', 60000, async () => 'old');
    expireCached('t:');
    assert.equal(await cached('t:b', 60000, async () => 'new'), 'new');
});

test('expireCached only touches matching keys', async () => {
    await cached('t:c', 60000, async () => 'one');
    await cached('other:c', 60000, async () => 'two');
    expireCached('t:');
    assert.equal(await cached('other:c', 60000, async () => 'changed'), 'two');
});

test('the cache cap evicts the least recently used entries', async () => {
    setMaxCacheEntries(3);
    for (const k of ['k1', 'k2', 'k3']) await cached(k, 60000, async () => k);
    await cached('k1', 60000, async () => 'x'); // touch k1
    await cached('k4', 60000, async () => 'k4');
    assert.equal(cacheSize(), 3);
    assert.equal(hasCached('k1'), true);
    assert.equal(hasCached('k2'), false);
    assert.equal(hasCached('k4'), true);
});

test('the cache cap never evicts an entry with a load in flight', async () => {
    setMaxCacheEntries(2);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const slow = cached('slow', 60000, async () => { await gate; return 'done'; });
    await cached('f1', 60000, async () => 1);
    await cached('f2', 60000, async () => 2);
    await cached('f3', 60000, async () => 3);
    assert.equal(hasCached('slow'), true);
    release();
    assert.equal(await slow, 'done');
    assert.ok(cacheSize() <= 2);
});

test('withBudget works without a Vercel request context', async () => {
    assert.equal(await withBudget(new Promise(() => {}), 10, 'fallback'), 'fallback');
    assert.equal(await withBudget(Promise.resolve('fast'), 1000, 'fallback'), 'fast');
});

test('a flood of user-pool entries never evicts core datasets', async () => {
    setMaxCacheEntries(3);
    await cached('season:2025', 60000, async () => 'core');
    for (let i = 0; i < 10; i++) {
        await cached(`playerSearch:${i}`, 60000, async () => i, { pool: 'user' });
    }
    assert.equal(hasCached('season:2025'), true);
    assert.equal(cacheSize('user'), 3);
    assert.equal(hasCached('playerSearch:9'), true);
    assert.equal(hasCached('playerSearch:0'), false);
});

test('clearCached and expireCached reach the user pool too', async () => {
    await cached('u:a', 60000, async () => 'old', { pool: 'user' });
    expireCached('u:');
    assert.equal(await cached('u:a', 60000, async () => 'new', { pool: 'user' }), 'new');
    clearCached('u:');
    assert.equal(hasCached('u:a'), false);
});

test('after a failed reload the stale value is kept without retrying for a while', quiet(async () => {
    await cached('t:stale', 60000, async () => 'good');
    expireCached('t:');
    let loads = 0;
    const failing = async () => { loads += 1; throw new Error('CFBD down'); };
    assert.equal(await cached('t:stale', 60000, failing), 'good');
    assert.equal(await cached('t:stale', 60000, failing), 'good');
    assert.equal(await cached('t:stale', 60000, failing), 'good');
    assert.equal(loads, 1);
}));

test('a cold-miss upstream error backs off briefly instead of hammering CFBD', async () => {
    let loads = 0;
    const upstreamErr = Object.assign(new Error('CFBD down'), { upstream: true });
    const failing = async () => { loads += 1; throw upstreamErr; };
    await assert.rejects(cached('t:cold-err', 60000, failing), /CFBD down/);
    await assert.rejects(cached('t:cold-err', 60000, failing), /CFBD down/);
    assert.equal(loads, 1);
    expireCached('t:');
    assert.equal(await cached('t:cold-err', 60000, async () => 'recovered'), 'recovered');
});

test('C1: cacheOnly misses clean up L1 and never poison keys or collapse LRU capacity', async () => {
    setMaxCacheEntries(3, 'user');
    // Without shared L2 (synchronous rejection path inside cached IIFE)
    for (let i = 0; i < 6; i++) {
        await assert.rejects(
            cached(`miss:${i}`, 60000, async () => `val-${i}`, { pool: 'user', cacheOnly: true }),
            QuotaCircuitOpenError
        );
        assert.equal(hasCached(`miss:${i}`), false);
    }
    assert.equal(cacheSize('user'), 0);

    // Once quota recovers, previously missed keys load normally.
    assert.equal(await cached('miss:0', 60000, async () => 'recovered-0', { pool: 'user' }), 'recovered-0');

    // With shared L2 enabled (async miss path)
    setSharedCache(createSharedCache({}, { backend: createMemoryStore(), log: { warn() {} } }));
    for (let i = 0; i < 6; i++) {
        await assert.rejects(
            cached(`l2miss:${i}`, 60000, async () => `val-${i}`, { pool: 'user', shared: true, cacheOnly: true }),
            QuotaCircuitOpenError
        );
        assert.equal(hasCached(`l2miss:${i}`), false);
    }
    // LRU pool still holds 3 usable entries (was not collapsed by leaked pending slots).
    await cached('u1', 60000, async () => 1, { pool: 'user' });
    await cached('u2', 60000, async () => 2, { pool: 'user' });
    await cached('u3', 60000, async () => 3, { pool: 'user' });
    assert.equal(cacheSize('user'), 3);
    assert.equal(await cached('l2miss:0', 60000, async () => 'recovered-l2', { pool: 'user', shared: true }), 'recovered-l2');
});

test('C1: synchronous throws from loader clean up properly without leaving a rejected pending promise', quiet(async () => {
    // Non-upstream sync throw deletes key so next call retries immediately.
    await assert.rejects(cached('sync:err', 60000, () => { throw new Error('sync boom'); }), /sync boom/);
    assert.equal(hasCached('sync:err'), false);
    assert.equal(await cached('sync:err', 60000, () => 'ok-after-sync'), 'ok-after-sync');

    // Stale reload sync throw returns stale value and does not poison with pending.
    expireCached('sync:');
    assert.equal(await cached('sync:err', 60000, () => { throw new Error('sync reload fail'); }), 'ok-after-sync');
    assert.equal(hasFreshCached('sync:err'), true);
}));

test('H5: hasFreshCached is true only for unexpired, settled entries with values', async () => {
    assert.equal(hasFreshCached('fresh:k'), false);

    // Pending entry is cached, but NOT fresh.
    let release;
    const gate = new Promise(r => { release = r; });
    const inFlight = cached('fresh:pending', 60000, async () => { await gate; return 'ready'; });
    assert.equal(hasCached('fresh:pending'), true);
    assert.equal(hasFreshCached('fresh:pending'), false);
    release();
    await inFlight;
    assert.equal(hasFreshCached('fresh:pending'), true);

    // Expired entry is cached, but NOT fresh.
    expireCached('fresh:');
    assert.equal(hasCached('fresh:pending'), true);
    assert.equal(hasFreshCached('fresh:pending'), false);

    // Failed upstream error backoff entry is cached, but NOT fresh.
    const upErr = Object.assign(new Error('down'), { upstream: true });
    await assert.rejects(cached('fresh:err', 60000, async () => { throw upErr; }), /down/);
    assert.equal(hasCached('fresh:err'), true);
    assert.equal(hasFreshCached('fresh:err'), false);
});
