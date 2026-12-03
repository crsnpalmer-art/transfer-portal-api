const test = require('node:test');
const assert = require('node:assert/strict');
const {
    footballSeasonYear, targetPortalCycle, chooseDefaultCycle,
    cycleStatus, statsYears, parseYear
} = require('../lib/seasons');

const utc = (y, m, d, h = 12) => new Date(Date.UTC(y, m - 1, d, h));

test('footballSeasonYear: Aug 1 rolls the season, Jul 31 does not', () => {
    assert.equal(footballSeasonYear(utc(2026, 7, 31, 23)), 2025);
    assert.equal(footballSeasonYear(utc(2026, 8, 1, 0)), 2026);
});

test('footballSeasonYear: evaluated in UTC, not local time', () => {
    // 23:59:59 UTC on Jul 31 is still July regardless of the machine zone.
    assert.equal(footballSeasonYear(new Date('2026-07-31T23:59:59Z')), 2025);
    assert.equal(footballSeasonYear(new Date('2026-08-01T00:00:00Z')), 2026);
    // A timestamp that is Aug 1 in UTC+ zones but Jul 31 in UTC.
    assert.equal(footballSeasonYear(new Date('2026-07-31T22:00:00-05:00')), 2026);
});

test('footballSeasonYear: Aug-Dec use this year, Jan-Jul use last year', () => {
    assert.equal(footballSeasonYear(utc(2026, 12, 1)), 2026);
    assert.equal(footballSeasonYear(utc(2026, 12, 31, 23)), 2026);
    assert.equal(footballSeasonYear(utc(2027, 1, 1, 0)), 2026);
    assert.equal(footballSeasonYear(utc(2027, 1, 15)), 2026);
    assert.equal(footballSeasonYear(utc(2027, 7, 15)), 2026);
});

test('targetPortalCycle: Dec 1 2026 -> season 2026, cycle 2027', () => {
    const d = utc(2026, 12, 1);
    assert.equal(footballSeasonYear(d), 2026);
    assert.equal(targetPortalCycle(d), 2027);
});

test('targetPortalCycle: stays on the same cycle from Aug through the next Jul', () => {
    assert.equal(targetPortalCycle(utc(2026, 8, 1, 0)), 2027);
    assert.equal(targetPortalCycle(utc(2027, 1, 20)), 2027);
    assert.equal(targetPortalCycle(utc(2027, 7, 31, 23)), 2027);
    assert.equal(targetPortalCycle(utc(2027, 8, 1, 0)), 2028);
    assert.equal(targetPortalCycle(utc(2026, 7, 31, 23)), 2026);
});

test('chooseDefaultCycle: threshold exactly at minEntries picks the target', () => {
    const base = { target: 2027, minEntries: 50 };
    assert.equal(chooseDefaultCycle({ ...base, targetEntries: 50 }), 2027);
    assert.equal(chooseDefaultCycle({ ...base, targetEntries: 49 }), 2026);
    assert.equal(chooseDefaultCycle({ ...base, targetEntries: 0 }), 2026);
    assert.equal(chooseDefaultCycle({ ...base, targetEntries: 5000 }), 2027);
});

test('cycleStatus: past, future, upcoming, active', () => {
    const ctx = { target: 2027, targetEntries: 10, minEntries: 50 };
    assert.equal(cycleStatus(2026, ctx), 'completed');
    assert.equal(cycleStatus(2020, ctx), 'completed');
    assert.equal(cycleStatus(2028, ctx), 'future');
    assert.equal(cycleStatus(2027, ctx), 'upcoming');
    assert.equal(cycleStatus(2027, { ...ctx, targetEntries: 50 }), 'active');
    assert.equal(cycleStatus(2027, { ...ctx, targetEntries: 49 }), 'upcoming');
    assert.equal(cycleStatus(2027, { ...ctx, targetEntries: 51 }), 'active');
});

test('cycleStatus agrees with chooseDefaultCycle at the threshold', () => {
    for (const targetEntries of [0, 49, 50, 51]) {
        const ctx = { target: 2027, targetEntries, minEntries: 50 };
        const def = chooseDefaultCycle(ctx);
        assert.equal(cycleStatus(def, ctx), def === 2027 ? 'active' : 'completed');
    }
});

test('statsYears: current season and four before it', () => {
    assert.deepEqual(statsYears(utc(2026, 12, 1)), [2026, 2025, 2024, 2023, 2022]);
    assert.deepEqual(statsYears(utc(2027, 3, 1)), [2026, 2025, 2024, 2023, 2022]);
    assert.deepEqual(statsYears(utc(2026, 7, 31, 23)), [2025, 2024, 2023, 2022, 2021]);
    assert.deepEqual(statsYears(utc(2026, 8, 1, 0)), [2026, 2025, 2024, 2023, 2022]);
});

test('parseYear: valid values', () => {
    const now = utc(2026, 12, 1); // target cycle 2027, latest allowed 2028
    assert.equal(parseYear('2026', 1, now), 2026);
    assert.equal(parseYear(2027, 1, now), 2027);
    assert.equal(parseYear('2000', 1, now), 2000);
    assert.equal(parseYear('2028', 1, now), 2028);
});

test('parseYear: out-of-range and garbage fall back', () => {
    const now = utc(2026, 12, 1);
    assert.equal(parseYear('1999', 'fb', now), 'fb');
    assert.equal(parseYear('2029', 'fb', now), 'fb');
    assert.equal(parseYear('abc', 'fb', now), 'fb');
    assert.equal(parseYear('', 'fb', now), 'fb');
    assert.equal(parseYear(undefined, 'fb', now), 'fb');
    assert.equal(parseYear(null, 'fb', now), 'fb');
    assert.equal(parseYear(NaN, 'fb', now), 'fb');
    assert.equal(parseYear('-2026', 'fb', now), 'fb');
    assert.equal(parseYear('1e10', 'fb', now), 'fb');
    assert.equal(parseYear({}, 'fb', now), 'fb');
});

test('parseYear: upper bound moves with the date', () => {
    assert.equal(parseYear('2028', 0, utc(2026, 12, 1)), 2028);
    assert.equal(parseYear('2028', 0, utc(2026, 7, 31, 23)), 0); // target 2026 -> max 2027
    assert.equal(parseYear('2028', 0, utc(2027, 8, 1, 0)), 2028);
});

test('parseYear: only a bare four-digit year is accepted', () => {
    const now = new Date(Date.UTC(2026, 11, 1));
    for (const junk of ['2026abc', '2026.9', '2026-12-01', ' ', '20266']) {
        assert.equal(parseYear(junk, 1999, now), 1999, `"${junk}" should fall back`);
    }
    assert.equal(parseYear(' 2025 ', 1999, now), 2025);
    assert.equal(parseYear(2027, 1999, now), 2027);
});

test('parseYear: object and repeated params fall back instead of throwing', () => {
    const now = new Date(Date.UTC(2026, 11, 3));
    assert.equal(parseYear({ toString: '1' }, 2026, now), 2026);
    assert.equal(parseYear({}, 2026, now), 2026);
    assert.equal(parseYear(['2024', '2025'], 2026, now), 2024);
    assert.equal(parseYear([{ x: 1 }], 2026, now), 2026);
});
