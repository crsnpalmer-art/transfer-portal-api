const test = require('node:test');
const assert = require('node:assert/strict');
const { cacheSecondsFor } = require('../lib/cachePolicy');
const { RETURNED_TO_TEAM, isKnownReturnee, activeCounts, totalsFor } = require('../lib/transfers');

// ── Cache lengths ────────────────────────────────────────────────────────────

test('cacheSecondsFor: normal responses keep their lengths', () => {
    assert.deepEqual(cacheSecondsFor(false, 3600, 24 * 3600), { seconds: 3600, stale: 24 * 3600 });
    assert.deepEqual(cacheSecondsFor(false, 300), { seconds: 300, stale: 3600 });
});

test('cacheSecondsFor: degraded responses get a short cache', () => {
    assert.deepEqual(cacheSecondsFor(true, 3600, 24 * 3600), { seconds: 60, stale: 300 });
    assert.deepEqual(cacheSecondsFor(true, 300, 3600), { seconds: 60, stale: 300 });
});

test('cacheSecondsFor: degraded never lengthens an already short cache', () => {
    assert.deepEqual(cacheSecondsFor(true, 30, 100), { seconds: 30, stale: 100 });
});

// ── Returnee corrections ─────────────────────────────────────────────────────

test('isKnownReturnee: only applies in the entry\'s own cycle', () => {
    const entries = [{ name: 'Rico Scott', team: 'Alabama', year: 2026 }];
    assert.equal(isKnownReturnee('Rico Scott', 'Alabama', 2026, entries), true);
    assert.equal(isKnownReturnee('rico scott ', 'alabama', 2026, entries), true);
    assert.equal(isKnownReturnee('Rico Scott', 'Alabama', 2025, entries), false);
    assert.equal(isKnownReturnee('Rico Scott', 'Alabama', 2027, entries), false);
    assert.equal(isKnownReturnee('Rico Scott', 'Auburn', 2026, entries), false);
});

test('RETURNED_TO_TEAM: every entry names a cycle year', () => {
    assert.ok(RETURNED_TO_TEAM.length > 0);
    for (const entry of RETURNED_TO_TEAM) {
        assert.ok(Number.isInteger(entry.year), `${entry.name} has no year`);
    }
});

test('isKnownReturnee: the built-in list is scoped to its cycle', () => {
    const entry = RETURNED_TO_TEAM[0];
    assert.equal(isKnownReturnee(entry.name, entry.team, entry.year), true);
    assert.equal(isKnownReturnee(entry.name, entry.team, entry.year + 1), false);
});

// ── Counts ───────────────────────────────────────────────────────────────────

const p = status => ({ status });

test('activeCounts: withdrawn players are left out of in, out and net', () => {
    const team = {
        playersIn: [p('Committed'), p('Withdrawn')],
        playersOut: [p('Entered'), p('Withdrawn'), p('Withdrawn')]
    };
    assert.deepEqual(activeCounts(team), { playersIn: 1, playersOut: 1, netChange: 0 });
});

test('activeCounts: tolerates missing lists', () => {
    assert.deepEqual(activeCounts({}), { playersIn: 0, playersOut: 0, netChange: 0 });
});

test('totalsFor: totals agree with the per-team counts', () => {
    const teams = {
        Alabama: { playersIn: [p('Committed')], playersOut: [p('Entered'), p('Withdrawn')] },
        Auburn: { playersIn: [p('Withdrawn')], playersOut: [p('Committed')] }
    };
    assert.deepEqual(totalsFor(teams), { totalPlayers: 2, totalMovement: 3 });
    const net = Object.values(teams).reduce((sum, t) => sum + activeCounts(t).netChange, 0);
    // One active player in, two out, so the team nets add up to -1.
    assert.equal(net, -1);
});
