const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeUsage, loadUsage, usageTTL, USAGE_TTL_MS, USAGE_DEGRADED_TTL_MS } = require('../lib/cfbdUsage');

const INFO = {
    patronLevel: 3, tierName: 'Tier 3', monthlyLimit: 75000, remainingCalls: 72535,
    usedCalls: 2465, resetAt: '2027-01-01T00:00:00.000Z', sharedPool: true
};
const USAGE = {
    window: { start: '2026-11-25T00:00:00.000Z', end: '2026-12-02T00:00:00.000Z' },
    totals: { requests: 2728 },
    topEndpoints: Array.from({ length: 8 }, (_, i) => ({ api: 'cfb', endpoint: `/e${i}`, requests: 100 - i, lastUsedAt: 'x' })),
    recentRequests: [{ path: '/player/search?searchTerm=someone' }]
};

test('summarizes the monthly quota and the top endpoints', () => {
    const summary = summarizeUsage(INFO, USAGE);
    assert.deepEqual(summary.quota, {
        tier: 'Tier 3', monthlyLimit: 75000, used: 2465, remaining: 72535,
        percentUsed: 3.3, resetsAt: '2027-01-01T00:00:00.000Z'
    });
    assert.equal(summary.lastSevenDays.requests, 2728);
    assert.equal(summary.lastSevenDays.topEndpoints.length, 5);
    assert.deepEqual(summary.lastSevenDays.topEndpoints[0], { endpoint: '/e0', requests: 100 });
    assert.equal(summary.degraded, false);
    // Request paths (which can hold search text) are never passed through.
    assert.ok(!JSON.stringify(summary).includes('searchTerm'));
});

test('a missing half is reported and cached briefly', () => {
    const summary = summarizeUsage(INFO, null);
    assert.equal(summary.quota.remaining, 72535);
    assert.equal(summary.lastSevenDays, null);
    assert.equal(summary.degraded, true);
    assert.equal(usageTTL(summary), USAGE_DEGRADED_TTL_MS);
    assert.equal(usageTTL(summarizeUsage(INFO, USAGE)), USAGE_TTL_MS);
});

test('loadUsage keeps a half answer and throws when both calls fail', async () => {
    const warn = console.warn;
    const warnings = [];
    console.warn = msg => warnings.push(msg);
    try {
        const half = await loadUsage(async path => {
            if (path === '/info') return INFO;
            throw new Error('down');
        });
        assert.equal(half.quota.used, 2465);
        assert.equal(half.degraded, true);
        assert.ok(warnings.some(w => w.includes('/info/usage')));

        await assert.rejects(loadUsage(async () => { throw new Error('down'); }), /down/);
    } finally {
        console.warn = warn;
    }
});
