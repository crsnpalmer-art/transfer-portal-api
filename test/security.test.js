const test = require('node:test');
const assert = require('node:assert/strict');
const {
    parseAllowedOrigins,
    isOriginAllowed,
    buildCorsOptions,
    clientIP,
    createRateLimiter,
    safeEqual,
    isTrustedInternalCaller,
    checkCronAuth
} = require('../lib/security');

test('CORS allows native requests (no Origin), official site, localhost, and ALLOWED_ORIGINS', () => {
    const allowed = parseAllowedOrigins({ ALLOWED_ORIGINS: 'https://preview.example.com' });
    assert.equal(isOriginAllowed(undefined, allowed), true);
    assert.equal(isOriginAllowed('https://ncaatransferportal.app', allowed), true);
    assert.equal(isOriginAllowed('https://www.ncaatransferportal.app', allowed), true);
    assert.equal(isOriginAllowed('https://preview.example.com', allowed), true);
    assert.equal(isOriginAllowed('http://localhost:3000', allowed), true);
    assert.equal(isOriginAllowed('https://evil-scraper.example.net', allowed), false);
});

test('L4: CORS allows DELETE in addition to GET, POST, and OPTIONS', () => {
    const opts = buildCorsOptions({});
    assert.deepEqual(opts.methods, ['GET', 'POST', 'DELETE', 'OPTIONS']);
});

test('clientIP extracts first x-forwarded-for address and falls back to req.ip', () => {
    assert.equal(clientIP({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' } }), '203.0.113.5');
    assert.equal(clientIP({ headers: {}, ip: '198.51.100.7' }), '198.51.100.7');
});

test('rate limiter blocks excess requests with 429 and resets after window', () => {
    let clock = 1_000_000;
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2, now: () => clock });

    const run = ip => {
        const headers = {};
        let status = 200;
        let body = null;
        let nextCalled = false;
        const req = { headers: { 'x-forwarded-for': ip }, path: '/api/players/search' };
        const res = {
            set(k, v) { headers[k] = v; },
            status(s) { status = s; return this; },
            json(payload) { body = payload; return this; }
        };
        limiter(req, res, () => { nextCalled = true; });
        return { status, body, headers, nextCalled };
    };

    assert.equal(run('1.2.3.4').nextCalled, true);
    assert.equal(run('1.2.3.4').nextCalled, true);

    const blocked = run('1.2.3.4');
    assert.equal(blocked.nextCalled, false);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers['Retry-After']) >= 1);
    assert.equal(blocked.headers['Cache-Control'], 'no-store');
    assert.match(blocked.body.error, /Too many requests/i);

    // Different IP is unaffected
    assert.equal(run('5.6.7.8').nextCalled, true);

    // After window passes, original IP is allowed again
    clock += 61_000;
    assert.equal(run('1.2.3.4').nextCalled, true);
});

// Runs one request through a limiter and reports what happened.
function runLimiter(limiter, headers) {
    let status = 200;
    let nextCalled = false;
    const req = { headers, path: '/api/players/search' };
    const res = {
        set() {},
        status(s) { status = s; return this; },
        json() { return this; }
    };
    limiter(req, res, () => { nextCalled = true; });
    return { status, nextCalled };
}

test('clientIP prefers Vercel-set x-real-ip and x-vercel-forwarded-for over a spoofable x-forwarded-for', () => {
    assert.equal(clientIP({ headers: {
        'x-real-ip': '198.51.100.1',
        'x-vercel-forwarded-for': '198.51.100.2',
        'x-forwarded-for': '6.6.6.6, 198.51.100.1'
    } }), '198.51.100.1');
    assert.equal(clientIP({ headers: {
        'x-vercel-forwarded-for': '198.51.100.2, 10.0.0.1',
        'x-forwarded-for': '6.6.6.6'
    } }), '198.51.100.2');
    assert.equal(clientIP({ headers: { 'x-real-ip': ['198.51.100.9'] } }), '198.51.100.9');
    assert.equal(clientIP({ headers: { 'x-real-ip': '  ' }, ip: '198.51.100.7' }), '198.51.100.7');
});

test('safeEqual compares strings exactly and rejects non-strings', () => {
    assert.equal(safeEqual('abc', 'abc'), true);
    assert.equal(safeEqual('abc', 'abd'), false);
    assert.equal(safeEqual('abc', 'abcd'), false);
    assert.equal(safeEqual(undefined, 'abc'), false);
});

test('x-portal-internal-key matching INTERNAL_API_KEY skips the rate limiter; wrong or unset keys do not', () => {
    const env = { INTERNAL_API_KEY: 'web-server-key-123' };
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 0, env });
    const shared = { 'x-real-ip': '76.76.21.21' };

    assert.equal(runLimiter(limiter, shared).nextCalled, true);
    assert.equal(runLimiter(limiter, shared).status, 429);

    // The website server, behind the same Vercel IP, is never limited.
    for (let i = 0; i < 5; i += 1) {
        assert.equal(runLimiter(limiter, { ...shared, 'x-portal-internal-key': 'web-server-key-123' }).nextCalled, true);
    }
    // A wrong key is limited like anyone else.
    assert.equal(runLimiter(limiter, { ...shared, 'x-portal-internal-key': 'guess' }).status, 429);

    assert.equal(isTrustedInternalCaller({ headers: { 'x-portal-internal-key': 'web-server-key-123' } }, env), true);
    assert.equal(isTrustedInternalCaller({ headers: { 'x-portal-internal-key': 'x' } }, env), false);
    assert.equal(isTrustedInternalCaller({ headers: {} }, env), false);
    // An empty INTERNAL_API_KEY never trusts anyone, even an empty header.
    assert.equal(isTrustedInternalCaller({ headers: { 'x-portal-internal-key': '' } }, { INTERNAL_API_KEY: '' }), false);
    assert.equal(isTrustedInternalCaller({ headers: { 'x-portal-internal-key': '   ' } }, { INTERNAL_API_KEY: '   ' }), false);
});

test('checkCronAuth requires CRON_SECRET in production and a matching bearer everywhere', () => {
    const req = auth => ({ headers: auth ? { authorization: auth } : {} });

    // Production without CRON_SECRET is refused (not left open), even with REFRESH_SECRET.
    assert.deepEqual(checkCronAuth(req('Bearer x'), { VERCEL_ENV: 'production' }),
        { ok: false, status: 503, error: 'cron not configured' });
    assert.equal(checkCronAuth(req('Bearer r'), { VERCEL_ENV: 'production', REFRESH_SECRET: 'r' }).status, 503);

    const prod = { VERCEL_ENV: 'production', CRON_SECRET: 'cron-secret' };
    assert.equal(checkCronAuth(req(null), prod).status, 401);
    assert.equal(checkCronAuth(req('Bearer wrong'), prod).status, 401);
    assert.equal(checkCronAuth(req('cron-secret'), prod).status, 401);
    assert.deepEqual(checkCronAuth(req('Bearer cron-secret'), prod), { ok: true });

    // Outside production: hidden when nothing is set, REFRESH_SECRET still works as a fallback.
    assert.equal(checkCronAuth(req('Bearer x'), {}).status, 404);
    assert.deepEqual(checkCronAuth(req('Bearer r'), { REFRESH_SECRET: 'r' }), { ok: true });
    assert.equal(checkCronAuth(req('Bearer r'), { CRON_SECRET: 'c', REFRESH_SECRET: 'r' }).status, 401);
});
