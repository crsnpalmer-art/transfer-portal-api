const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.REFRESH_SECRET;

// Any CFBD call would be a bug in these tests; make it fail loudly instead of
// reaching the network.
const realFetch = global.fetch;
const localOrigins = [];
global.fetch = (url, ...rest) => {
    if (localOrigins.some(origin => String(url).startsWith(origin))) return realFetch(url, ...rest);
    return Promise.reject(new Error(`unexpected network call: ${url}`));
};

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

const quiet = fn => async () => {
    const err = console.error;
    const log = console.log;
    const warn = console.warn;
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally {
        console.error = err; console.log = log; console.warn = warn;
    }
};

test('POST /api/refresh is disabled (404) when REFRESH_SECRET is unset', async () => {
    delete process.env.REFRESH_SECRET;
    const res = await fetch(`${base}/api/refresh`, { method: 'POST' });
    assert.equal(res.status, 404);
});

test('POST /api/refresh rejects missing and wrong tokens (401)', async () => {
    process.env.REFRESH_SECRET = 'correct-secret';
    try {
        const none = await fetch(`${base}/api/refresh`, { method: 'POST' });
        assert.equal(none.status, 401);
        const wrong = await fetch(`${base}/api/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer wrong' }
        });
        assert.equal(wrong.status, 401);
        const short = await fetch(`${base}/api/refresh`, {
            method: 'POST',
            headers: { Authorization: 'Bearer x' }
        });
        assert.equal(short.status, 401);
    } finally {
        delete process.env.REFRESH_SECRET;
    }
});

test('a literal % in a path param does not fail on decoding', quiet(async () => {
    const res = await fetch(`${base}/api/stats/100%25`);
    const body = await res.json();
    assert.ok(!/URI malformed/i.test(JSON.stringify(body)));
}));

test('a repeated or object query param does not crash', quiet(async () => {
    for (const path of [
        '/api/player?name=Ty&name=Sim&team=a&team=b',
        '/api/player?name[x]=1',
        '/api/players/search?q=a&q=b',
        '/api/career/Bob?team[x]=1',
        '/api/career/Bob?team=a&team=b'
    ]) {
        const res = await fetch(`${base}${path}`);
        const text = await res.text();
        assert.ok(!/URI malformed|TypeError/.test(text), `${path}: ${text}`);
    }
}));

test('input validation answers 400 for bad query shapes', quiet(async () => {
    const player = await fetch(`${base}/api/player?name[x]=1`);
    assert.equal(player.status, 400);
    const career = await fetch(`${base}/api/career/Bob?team[x]=1`);
    assert.equal(career.status, 400);
    const search = await fetch(`${base}/api/players/search?q[x]=1`);
    assert.equal(search.status, 400);
}));
