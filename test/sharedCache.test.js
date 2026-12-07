const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createSharedCache, encodePayload, decodePayload
} = require('../lib/sharedCache');
const { createMemoryStore, validateRegistrationPayload } = require('../lib/pushStore');
const {
    cached, clearCached, expireCached, setSharedCache
} = require('../lib/cfbd');
const { buildTeamDirectory, serializeTeamDirectory, hydrateTeamDirectory } = require('../lib/teams');
const { buildSeasonModel, serializeSeasonModel, deserializeSeasonModel, seasonSummary } = require('../lib/season');
const { matchesDevice, routeEventsForDevice, buildDigestNotification } = require('../lib/pushRouter');

test.afterEach(() => {
    clearCached('');
    setSharedCache(null);
});

test('sharedCache compresses, round-trips, and rejects oversized payloads', async () => {
    const raw = encodePayload({ v: { hello: 'world', list: [1, 2, 3] }, t: 12345 });
    assert.ok(raw && raw.startsWith('gz1:'));
    assert.deepEqual(decodePayload(raw), { value: { hello: 'world', list: [1, 2, 3] }, loadedAt: 12345 });

    // Random-ish high-entropy string over tiny cap is rejected cleanly.
    const big = Array.from({ length: 4000 }, (_, i) => `${i}:${(i * 2654435761) >>> 0}`).join(',');
    assert.equal(encodePayload({ v: big, t: 1 }, 512), null);
    assert.equal(decodePayload('not-gzip'), null);
    assert.equal(decodePayload('gz1:!!!invalid!!!'), null);
});

test('sharedCache uses backend with TTL and fails open when backend throws', async () => {
    let clock = 1000;
    const mem = createMemoryStore({ now: () => clock });
    const cache = createSharedCache({}, { backend: mem, log: { warn() {} } });
    assert.equal(cache.enabled, true);

    assert.equal(await cache.get('k1'), null);
    assert.equal(await cache.set('k1', { ok: true }, 5000, clock), true);
    assert.deepEqual(await cache.get('k1'), { value: { ok: true }, loadedAt: 1000 });

    clock += 6000;
    assert.equal(await cache.get('k1'), null);

    const broken = createSharedCache({}, {
        backend: {
            kind: 'broken',
            async command() { throw new Error('redis down'); }
        },
        log: { warn() {} }
    });
    assert.equal(await broken.get('x'), null);
    assert.equal(await broken.set('x', 1, 5000), false);
    assert.equal(await broken.del('x'), false);
});

test('cached() serves from shared L2 across cold starts and refreshes L2 after expireCached', async () => {
    const mem = createMemoryStore();
    setSharedCache(createSharedCache({}, { backend: mem, log: { warn() {} } }));

    let loads = 0;
    const v1 = await cached('portal:2027', 60000, async () => {
        loads += 1;
        return [{ name: 'Ace Hodges' }];
    }, { shared: true });
    assert.equal(loads, 1);
    assert.deepEqual(v1, [{ name: 'Ace Hodges' }]);

    // Wait a tick for the keepAlive write to land.
    await new Promise(r => setImmediate(r));

    // Simulate a cold serverless instance by clearing L1 memory.
    clearCached('');
    const v2 = await cached('portal:2027', 60000, async () => {
        loads += 1;
        return [{ name: 'Should Not Run' }];
    }, { shared: true });
    assert.equal(loads, 1);
    assert.deepEqual(v2, [{ name: 'Ace Hodges' }]);

    // Explicit expireCached bypasses L2 read and overwrites L2 with fresh data.
    expireCached('portal:');
    const v3 = await cached('portal:2027', 60000, async () => {
        loads += 1;
        return [{ name: 'Updated Player' }];
    }, { shared: true });
    assert.equal(loads, 2);
    assert.deepEqual(v3, [{ name: 'Updated Player' }]);

    await new Promise(r => setImmediate(r));
    clearCached('');
    const v4 = await cached('portal:2027', 60000, async () => {
        loads += 1;
        return [];
    }, { shared: true });
    assert.equal(loads, 2);
    assert.deepEqual(v4, [{ name: 'Updated Player' }]);
});

test('TeamDirectory and SeasonModel serialize/deserialize cleanly across L2', () => {
    const dir = buildTeamDirectory([
        { id: 25, school: 'California', conference: 'ACC', classification: 'fbs' },
        { id: 333, school: 'Alabama', conference: 'SEC', classification: 'fbs' }
    ]);
    const dirWire = serializeTeamDirectory(dir);
    assert.ok(dirWire && dirWire.source === 'cfbd');
    const dirHydrated = hydrateTeamDirectory(dirWire);
    assert.equal(dirHydrated.canonical('Cal'), 'California');
    assert.equal(dirHydrated.isFbs('Alabama'), true);
    assert.equal(dirHydrated.isFbs('Stetson'), false);

    // Built-in fallback directory is never persisted to shared L2.
    assert.equal(serializeTeamDirectory(buildTeamDirectory([])), undefined);

    const model = buildSeasonModel(2026, dir, {
        records: [{ team: 'Alabama', total: { games: 12, wins: 10, losses: 2, ties: 0 }, conferenceGames: { games: 8, wins: 6, losses: 2, ties: 0 } }],
        rankings: [], sp: [], fpi: [], elo: [], talent: [], teamStats: [], games: []
    });
    const wire = JSON.parse(JSON.stringify(serializeSeasonModel(model)));
    const restored = deserializeSeasonModel(wire, dirHydrated);
    assert.equal(restored.records instanceof Map, true);
    assert.equal(restored.ratings instanceof Map, true);
    assert.equal(seasonSummary(restored).teams.Alabama.record.wins, 10);
});

test('push registration and routing canonicalize Cal, Pitt, and Florida Atlantic aliases', () => {
    const parsed = validateRegistrationPayload({
        deviceId: 'device-alias-test-1',
        apnsToken: 'ab'.repeat(32),
        favoriteTeams: ['Cal', 'Pitt', 'Florida Atlantic', 'California'],
        preferences: { isEnabled: true, favoriteTeamMoves: true, trendsEnabled: true }
    });
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.value.favoriteTeams, ['California', 'Pittsburgh', 'FAU']);

    // Existing devices stored before canonicalization still match API canonical event teams.
    const legacyDevice = {
        deviceId: 'legacy-device-1',
        apnsToken: 'cd'.repeat(32),
        favoriteTeams: ['Cal', 'Pitt', 'Florida Atlantic'],
        watchedPlayers: [],
        followedPositions: [],
        preferences: {
            isEnabled: true,
            deliveryMode: 'instant',
            quietHoursEnabled: false,
            favoriteTeamMoves: true,
            trendsEnabled: true,
            dailyCap: 10
        }
    };

    const calEvent = {
        type: 'player_entered',
        playerId: 'California-Nainoa Lopes',
        name: 'Nainoa Lopes',
        position: 'QB',
        origin: 'California',
        destination: null,
        rating: 88,
        stars: 4,
        involvesFBS: true
    };
    const pittCommit = {
        type: 'player_committed',
        playerId: 'Alabama-Test Player',
        name: 'Test Player',
        position: 'WR',
        origin: 'Alabama',
        destination: 'Pittsburgh',
        rating: 90,
        stars: 4,
        involvesFBS: true
    };
    assert.equal(matchesDevice(legacyDevice, calEvent), 'favorite_team_out');
    assert.equal(matchesDevice(legacyDevice, pittCommit), 'favorite_team_in');

    const routed = routeEventsForDevice({
        device: legacyDevice,
        events: [],
        trends: [{ type: 'team_spike', team: 'FAU', title: 'FAU Portal Surge', body: '8 moves' }],
        now: new Date('2026-12-07T18:00:00Z')
    });
    assert.equal(routed.immediate.length, 1);
    assert.equal(routed.immediate[0].title, 'FAU Portal Surge');

    const digest = buildDigestNotification({
        device: { ...legacyDevice, preferences: { ...legacyDevice.preferences, deliveryMode: 'daily_digest' } },
        queuedEvents: [calEvent, pittCommit]
    });
    assert.ok(digest.body.includes('California'));
    assert.ok(digest.body.includes('Pittsburgh'));
});
