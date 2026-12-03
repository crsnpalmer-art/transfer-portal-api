// fetchFromCFBD timeouts and retries, with fetch stubbed.

const test = require('node:test');
const assert = require('node:assert/strict');

const realFetch = global.fetch;
let handler = () => Promise.reject(new Error('no handler'));
let calls = 0;
global.fetch = (url, options = {}) => {
    calls += 1;
    return handler(calls, options);
};
test.after(() => { global.fetch = realFetch; });

const { fetchFromCFBD } = require('../lib/cfbd');

const quiet = fn => async () => {
    const saved = [console.log, console.warn];
    console.log = console.warn = () => {};
    try { return await fn(); } finally { [console.log, console.warn] = saved; }
};

// Never answers; rejects the way fetch does when its AbortSignal times out.
// AbortSignal.timeout's timer doesn't hold the event loop open, so a
// referenced timer stands in for the pending socket a real fetch would have.
const hang = options => new Promise((resolve, reject) => {
    const socket = setTimeout(() => {}, 10000);
    options.signal.addEventListener('abort', () => {
        clearTimeout(socket);
        reject(options.signal.reason);
    });
});
const ok = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

test.beforeEach(() => { calls = 0; });

test('a timed-out call is retried once when the caller asks', quiet(async () => {
    handler = (n, options) => (n === 1 ? hang(options) : ok([{ id: 1 }]));
    const rows = await fetchFromCFBD('/recruiting/players?year=2027', { timeoutMs: 30, timeoutRetries: 1 });
    assert.deepEqual(rows, [{ id: 1 }]);
    assert.equal(calls, 2);
}));

test('a second timeout gives up and is marked upstream', quiet(async () => {
    handler = (n, options) => hang(options);
    await assert.rejects(
        fetchFromCFBD('/recruiting/players?year=2027', { timeoutMs: 30, timeoutRetries: 1 }),
        error => error.upstream === true && error.timedOut === true && /timed out after 30ms/.test(error.message)
    );
    assert.equal(calls, 2);
}));

test('timeouts are not retried by default', quiet(async () => {
    handler = (n, options) => hang(options);
    await assert.rejects(fetchFromCFBD('/coaches?team=Alabama', { timeoutMs: 30 }), error => error.upstream === true);
    assert.equal(calls, 1);
}));

test('an unreachable CFBD is marked upstream', quiet(async () => {
    handler = () => Promise.reject(new TypeError('fetch failed'));
    await assert.rejects(fetchFromCFBD('/teams/fbs'), error => error.upstream === true);
    assert.equal(calls, 1);
}));

test('low-priority calls hold at most two slots, and a normal call is never stuck behind them', quiet(async () => {
    const pending = [];
    handler = () => new Promise(resolve => pending.push(resolve));
    const respond = () => pending.shift()(new Response('[]', { status: 200 }));
    const tick = () => new Promise(resolve => setImmediate(resolve));

    const slow = [1, 2, 3, 4].map(i => fetchFromCFBD(`/roster?year=${i}`, { priority: 'low' }));
    await tick();
    assert.equal(calls, 2);

    const needed = fetchFromCFBD('/records?year=2025');
    await tick();
    assert.equal(calls, 3);

    // Finish everything in arrival order; the queued low calls then run.
    while (calls < 5 || pending.length) {
        if (pending.length) respond();
        await tick();
    }
    assert.deepEqual(await needed, []);
    for (const call of slow) assert.deepEqual(await call, []);
    assert.equal(calls, 5);
}));
