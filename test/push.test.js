const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const {
    buildSnapshot,
    dedupeKey,
    diffSnapshots,
    detectTrends,
    MISSING_GRACE_MS
} = require('../lib/pushDiff');
const {
    isInQuietHours,
    matchesDevice,
    formatBatchedMoves,
    routeEventsForDevice,
    buildDigestNotification,
    isDigestDue
} = require('../lib/pushRouter');
const {
    isPushEnabled,
    buildProviderJWT,
    buildAPNsPayload,
    sendNotification,
    createApnsSender,
    clearProviderJWT
} = require('../lib/apns');
const {
    validateRegistrationPayload,
    normalizeTimeZone,
    resolveRedisConfig,
    isDurableStoreConfigured,
    createPushStore
} = require('../lib/pushStore');
const { isPushDeliverable, featureFlags } = require('../lib/features');

// Fake 64-char hex device tokens for fixtures (not real APNs tokens).
const FAKE_HEX = 'abcdef0123456789';
const FAKE_HEX_UPPER = FAKE_HEX.toUpperCase();
const FAKE_HEX_DIGITS_FIRST = '0123456789abcdef';

test('diffSnapshots seeds baseline silently on first run, then detects immediate forward moves', () => {
    const initial = buildSnapshot({
        year: 2027,
        teams: {
            Alabama: {
                playersOut: [{ name: 'Ty Simpson', position: 'QB', rating: 93, stars: 4, status: 'Entered', origin: 'Alabama', destination: null }],
                playersIn: []
            }
        }
    });

    const seeded = diffSnapshots({ previous: null, current: initial, cycle: 2027 });
    assert.equal(seeded.seeded, true);
    assert.equal(seeded.events.length, 0);

    // Next poll: Ty Simpson commits to Texas + new player enters from Georgia
    const next = buildSnapshot({
        year: 2027,
        teams: {
            Alabama: {
                playersOut: [{ name: 'Ty Simpson', position: 'QB', rating: 93, stars: 4, status: 'Committed', origin: 'Alabama', destination: 'Texas' }],
                playersIn: []
            },
            Texas: {
                playersOut: [],
                playersIn: [{ name: 'Ty Simpson', position: 'QB', rating: 93, stars: 4, status: 'Committed', origin: 'Alabama', destination: 'Texas' }]
            },
            Georgia: {
                playersOut: [{ name: 'Nate Frazier', position: 'RB', rating: 94, stars: 5, status: 'Entered', origin: 'Georgia', destination: null }],
                playersIn: []
            }
        }
    });

    const diff = diffSnapshots({ previous: seeded.nextSnapshot, pending: seeded.nextPending, current: next, cycle: 2027 });
    assert.equal(diff.seeded, false);
    assert.equal(diff.events.length, 2);

    const commit = diff.events.find(e => e.name === 'Ty Simpson');
    assert.equal(commit.type, 'player_committed');
    assert.equal(commit.destination, 'Texas');
    assert.equal(commit.isTopRated, true);

    const entry = diff.events.find(e => e.name === 'Nate Frazier');
    assert.equal(entry.type, 'player_entered');
    assert.equal(entry.isTopRated, true);

    // Dedupe key prevents re-firing the same event
    const replay = diffSnapshots({
        previous: seeded.nextSnapshot,
        current: next,
        cycle: 2027,
        sentDedupeKeys: new Set(diff.events.map(e => e.dedupeKey))
    });
    assert.equal(replay.events.length, 0);
});

test('2-poll flap guard holds Withdrawals and destination flips until confirmed twice, ignoring single-poll glitches', () => {
    const base = buildSnapshot({
        year: 2027,
        teams: {
            Alabama: {
                playersOut: [{ name: 'Rico Scott', position: 'WR', rating: 88, status: 'Entered', origin: 'Alabama', destination: null }],
                playersIn: []
            }
        }
    });

    const withdrawn = buildSnapshot({
        year: 2027,
        teams: {
            Alabama: {
                playersOut: [{ name: 'Rico Scott', position: 'WR', rating: 88, status: 'Withdrawn', origin: 'Alabama', destination: null }],
                playersIn: []
            }
        }
    });

    // Poll 1: candidate held in pending, zero alerts fired
    const poll1 = diffSnapshots({ previous: base, pending: {}, current: withdrawn, cycle: 2027 });
    assert.equal(poll1.events.length, 0);
    assert.ok(poll1.nextPending['Alabama-Rico Scott']);

    // If Poll 2 flaps BACK to Entered, zero alerts fire and pending clears
    const flapBack = diffSnapshots({ previous: poll1.nextSnapshot, pending: poll1.nextPending, current: base, cycle: 2027 });
    assert.equal(flapBack.events.length, 0);
    assert.equal(Object.keys(flapBack.nextPending).length, 0);

    // If Poll 2 CONFIRMS Withdrawn, event fires cleanly
    const poll2 = diffSnapshots({ previous: poll1.nextSnapshot, pending: poll1.nextPending, current: withdrawn, cycle: 2027 });
    assert.equal(poll2.events.length, 1);
    assert.equal(poll2.events[0].type, 'player_withdrawn');
});

test('detectTrends flags team spikes and elite position runs with cooldowns', () => {
    const now = new Date('2027-01-03T18:00:00Z');
    const events = [
        // 5 incoming commits to Oregon (net +5)
        ...Array.from({ length: 5 }, (_, i) => ({
            type: 'player_committed',
            origin: `School${i}`,
            destination: 'Oregon',
            position: 'WR',
            rating: 86,
            involvesFBS: true,
            detectedAt: now.toISOString()
        })),
        // 3 elite QBs entering portal
        ...Array.from({ length: 3 }, (_, i) => ({
            type: 'player_entered',
            origin: `Team${i}`,
            destination: null,
            position: 'QB',
            rating: 91,
            stars: 4,
            involvesFBS: true,
            detectedAt: now.toISOString()
        }))
    ];

    const first = detectTrends({ recentEvents24h: events, cooldowns: {}, now });
    assert.ok(first.trends.some(t => t.type === 'team_spike' && t.team === 'Oregon'));
    assert.ok(first.trends.some(t => t.type === 'position_run' && t.position === 'QB'));

    // Cooldown suppresses immediate duplicate trend alerts
    const second = detectTrends({ recentEvents24h: events, cooldowns: first.nextCooldowns, now });
    assert.equal(second.trends.length, 0);
});

test('routeEventsForDevice batches bursts, enforces quiet hours and daily cap, and builds digests', () => {
    const device = {
        deviceId: 'device-test-1234',
        apnsToken: 'a'.repeat(64),
        favoriteTeams: ['Alabama'],
        watchedPlayers: ['Georgia-Nate Frazier'],
        preferences: {
            isEnabled: true,
            deliveryMode: 'instant',
            quietHoursEnabled: true,
            quietStartHour: 22,
            quietEndHour: 8,
            dailyCap: 5,
            watchedPlayerMoves: true,
            favoriteTeamMoves: true,
            teamCommitsOnly: false,
            topRatedMoves: true,
            timeZoneIdentifier: 'UTC'
        }
    };

    const twoBamaMoves = [
        { type: 'player_committed', playerId: 'USC-Player A', name: 'Player A', position: 'WR', origin: 'USC', destination: 'Alabama', rating: 90 },
        { type: 'player_entered', playerId: 'Alabama-Player B', name: 'Player B', position: 'CB', origin: 'Alabama', destination: null, rating: 87 }
    ];

    // Daytime (14:00 UTC): batched into 1 clean Alabama notification
    const dayRoute = routeEventsForDevice({
        device,
        events: twoBamaMoves,
        sentToday: 0,
        now: new Date('2027-01-03T14:00:00Z')
    });
    assert.equal(dayRoute.immediate.length, 1);
    assert.match(dayRoute.immediate[0].title, /Alabama: 2 Portal Moves/);
    assert.equal(dayRoute.immediate[0].userInfo.type, 'team');

    // Quiet hours (23:00 UTC): deferred to digest queue instead of waking user
    const nightRoute = routeEventsForDevice({
        device,
        events: twoBamaMoves,
        sentToday: 0,
        now: new Date('2027-01-03T23:00:00Z')
    });
    assert.equal(nightRoute.immediate.length, 0);
    assert.equal(nightRoute.queueForDigest.length, 2);

    // Over daily cap: deferred to digest queue
    const cappedRoute = routeEventsForDevice({
        device,
        events: twoBamaMoves,
        sentToday: 5,
        now: new Date('2027-01-03T14:00:00Z')
    });
    assert.equal(cappedRoute.immediate.length, 0);
    assert.equal(cappedRoute.queueForDigest.length, 2);

    // Digest formatting + due check
    const digestDevice = {
        ...device,
        preferences: { ...device.preferences, deliveryMode: 'daily_digest', digestHour: 20 }
    };
    assert.equal(isDigestDue(digestDevice, new Date('2027-01-03T20:15:00Z')), true);
    assert.equal(isDigestDue(digestDevice, new Date('2027-01-03T19:15:00Z')), false);

    const digest = buildDigestNotification({ device: digestDevice, queuedEvents: twoBamaMoves });
    assert.equal(digest.title, 'Daily Portal Digest');
    assert.match(digest.body, /Alabama: \+1 in, -1 out/);
    assert.equal(digest.userInfo.type, 'digest');
    assert.equal(isInQuietHours(device.preferences, 23), true);
    assert.equal(isInQuietHours(device.preferences, 12), false);
});

test('APNs kill switch blocks sends by default and ES256 JWT signs cleanly with P-256 key', async () => {
    assert.equal(isPushEnabled({}), false);
    const dry = await sendNotification({
        apnsToken: 'a'.repeat(64),
        notification: { title: 'Test', body: 'Hello' },
        env: {}
    });
    assert.equal(dry.sent, false);
    assert.equal(dry.reason, 'push_disabled');

    // Generate an ephemeral test EC P-256 keypair in memory (never a real secret)
    const { privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const jwt = buildProviderJWT({ keyId: 'KEY1234567', teamId: '5KWCVSFSL8', privateKey, nowSeconds: 1700000000 });
    assert.equal(jwt.split('.').length, 3);

    const payload = buildAPNsPayload({ title: 'Commit', body: 'Player committed', userInfo: { type: 'player', playerId: 'A-B' } });
    assert.equal(payload.aps.alert.title, 'Commit');
    assert.equal(payload.type, 'player');
});

test('validateRegistrationPayload sanitizes valid devices and rejects bad tokens', () => {
    const bad = validateRegistrationPayload({ deviceId: 'short', apnsToken: 'not-hex' });
    assert.ok(bad.error);

    const good = validateRegistrationPayload({
        deviceId: 'device-12345678',
        apnsToken: FAKE_HEX_UPPER.repeat(4),
        environment: 'sandbox',
        favoriteTeams: ['Alabama', 'Alabama', ''],
        preferences: { isEnabled: true, dailyCap: 10, quietStartHour: 22, quietEndHour: 7 }
    });
    assert.equal(good.error, undefined);
    assert.deepEqual(good.value.favoriteTeams, ['Alabama']);
    assert.equal(good.value.preferences.dailyCap, 10);
});

test('POST /api/push/register and DELETE /api/push/register/:deviceId round-trip cleanly', async () => {
    const app = require('../api/index.js');
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const reg = await fetch(`${base}/api/push/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                deviceId: 'device-route-test-1',
                apnsToken: FAKE_HEX_DIGITS_FIRST.repeat(4),
                environment: 'sandbox',
                favoriteTeams: ['Alabama'],
                preferences: { isEnabled: true }
            })
        });
        assert.equal(reg.status, 200);
        const regBody = await reg.json();
        assert.equal(regBody.ok, true);
        assert.equal(regBody.pushEnabled, false);

        const del = await fetch(`${base}/api/push/register/device-route-test-1`, { method: 'DELETE' });
        assert.equal(del.status, 200);
        const delBody = await del.json();
        assert.equal(delBody.removed, true);

        // /api/push/poll returns 404 when CRON_SECRET and REFRESH_SECRET are unset
        delete process.env.CRON_SECRET;
        delete process.env.REFRESH_SECRET;
        const poll = await fetch(`${base}/api/push/poll`, { method: 'POST' });
        assert.equal(poll.status, 404);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

// ── Snapshot diff: baseline, missing players, shrink guard, reappearance ─────

// `n` players entered from distinct schools, as buildSnapshot would emit them.
function feed(n, overrides = {}) {
    const snap = {};
    for (let i = 0; i < n; i += 1) {
        const id = `School${i}-Player ${i}`;
        snap[id] = {
            id, name: `Player ${i}`, position: 'WR', rating: 80, stars: 3,
            status: 'Entered', origin: `School${i}`, destination: null, involvesFBS: true,
            ...(overrides[id] || {})
        };
    }
    return snap;
}

function without(snap, ids) {
    const out = { ...snap };
    for (const id of ids) delete out[id];
    return out;
}

test('first poll for a cycle sets a baseline and emits zero events, whatever the feed holds', () => {
    const first = diffSnapshots({ previous: null, current: feed(4500), cycle: 2027 });
    assert.equal(first.seeded, true);
    assert.equal(first.events.length, 0);
    assert.equal(Object.keys(first.nextSnapshot).length, 4500);
    // The stored snapshot only keeps what the next diff compares.
    assert.deepEqual(first.nextSnapshot['School0-Player 0'], { status: 'Entered', destination: null });
});

test('players missing from a partial feed are kept with missingSince and come back silently', () => {
    const full = feed(100);
    const base = diffSnapshots({ previous: null, current: full, cycle: 2027 }).nextSnapshot;
    const t1 = new Date('2027-01-05T12:00:00Z');

    // 30% of players missing (not enough to trip the shrink guard).
    const missingIds = Object.keys(full).slice(0, 30);
    const partial = diffSnapshots({ previous: base, current: without(full, missingIds), cycle: 2027, now: t1 });
    assert.equal(partial.skipped, null);
    assert.equal(partial.events.length, 0);
    assert.equal(partial.nextSnapshot[missingIds[0]].missingSince, t1.toISOString());
    assert.equal(Object.keys(partial.nextSnapshot).length, 100);

    // Full feed again: nobody looks brand new, no flood.
    const t2 = new Date('2027-01-05T12:10:00Z');
    const back = diffSnapshots({ previous: partial.nextSnapshot, pending: partial.nextPending, current: full, cycle: 2027, now: t2 });
    assert.equal(back.events.length, 0);
    assert.equal(Object.keys(back.nextPending).length, 0);
    assert.equal(back.nextSnapshot[missingIds[0]].missingSince, undefined);

    // Still missing: the original missingSince is kept (the grace clock does not reset).
    const stillMissing = diffSnapshots({ previous: partial.nextSnapshot, current: without(full, missingIds), cycle: 2027, now: t2 });
    assert.equal(stillMissing.nextSnapshot[missingIds[0]].missingSince, t1.toISOString());
});

test('missing players are pruned only after the 14-day grace period', () => {
    const full = feed(10);
    const base = diffSnapshots({ previous: null, current: full, cycle: 2027 }).nextSnapshot;
    const t0 = new Date('2027-01-01T00:00:00Z');
    const gone = 'School0-Player 0';
    const first = diffSnapshots({ previous: base, current: without(full, [gone]), cycle: 2027, now: t0 });
    assert.ok(first.nextSnapshot[gone].missingSince);

    const day13 = new Date(t0.getTime() + MISSING_GRACE_MS - 60 * 60 * 1000);
    const kept = diffSnapshots({ previous: first.nextSnapshot, current: without(full, [gone]), cycle: 2027, now: day13 });
    assert.ok(kept.nextSnapshot[gone]);

    const day14 = new Date(t0.getTime() + MISSING_GRACE_MS);
    const pruned = diffSnapshots({ previous: kept.nextSnapshot, current: without(full, [gone]), cycle: 2027, now: day14 });
    assert.equal(pruned.nextSnapshot[gone], undefined);
});

test('a feed that shrinks below half of the last present count is skipped entirely', () => {
    const full = feed(100);
    const base = diffSnapshots({ previous: null, current: full, cycle: 2027 }).nextSnapshot;
    const pending = { 'School1-Player 1': { status: 'Withdrawn', destination: null, firstSeenAt: '2027-01-01T00:00:00Z' } };

    // 40 of 100, one of which even changed: no events, previous snapshot and pending untouched.
    const shrunkFeed = feed(40, { 'School0-Player 0': { status: 'Committed', destination: 'Texas' } });
    const shrunk = diffSnapshots({ previous: base, pending, current: shrunkFeed, cycle: 2027 });
    assert.equal(shrunk.skipped, 'shrunk');
    assert.equal(shrunk.events.length, 0);
    assert.equal(shrunk.nextSnapshot, base);
    assert.equal(shrunk.nextPending, pending);
    assert.equal(shrunk.previousCount, 100);
    assert.equal(shrunk.currentCount, 40);

    // Exactly half is allowed through (the remaining players are marked missing).
    const half = diffSnapshots({ previous: base, current: feed(50), cycle: 2027 });
    assert.equal(half.skipped, null);

    // Small snapshots (< 50 present) never trip the guard.
    const small = diffSnapshots({ previous: diffSnapshots({ previous: null, current: feed(40), cycle: 2027 }).nextSnapshot, current: feed(5), cycle: 2027 });
    assert.equal(small.skipped, null);

    // Only present entries count: 100 remembered, 60 of them missing -> 40 present.
    const mostlyMissing = diffSnapshots({ previous: base, current: feed(40), cycle: 2027, now: new Date('2027-01-02T00:00:00Z') });
    assert.equal(mostlyMissing.skipped, 'shrunk');
});

test('a reappearing player whose status changed needs two polls before alerting', () => {
    const full = feed(10);
    const base = diffSnapshots({ previous: null, current: full, cycle: 2027 }).nextSnapshot;
    const id = 'School0-Player 0';
    const gap = diffSnapshots({ previous: base, current: without(full, [id]), cycle: 2027, now: new Date('2027-01-05T00:00:00Z') });

    // Back as Committed (normally a first-poll forward move): held once.
    const committed = feed(10, { [id]: { status: 'Committed', destination: 'Texas' } });
    const poll1 = diffSnapshots({ previous: gap.nextSnapshot, pending: gap.nextPending, current: committed, cycle: 2027 });
    assert.equal(poll1.events.length, 0);
    assert.deepEqual({ status: poll1.nextPending[id].status, destination: poll1.nextPending[id].destination },
        { status: 'Committed', destination: 'Texas' });

    // Confirmed on the next poll: one commit event.
    const poll2 = diffSnapshots({ previous: poll1.nextSnapshot, pending: poll1.nextPending, current: committed, cycle: 2027 });
    assert.equal(poll2.events.length, 1);
    assert.equal(poll2.events[0].type, 'player_committed');
    assert.equal(poll2.events[0].destination, 'Texas');
    assert.equal(poll2.nextSnapshot[id].missingSince, undefined);
});

// ── APNs sender ──────────────────────────────────────────────────────────────

function testApnsEnv() {
    const { privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    return { ENABLE_PUSH: 'true', APNS_KEY_ID: 'KEY1234567', APNS_TEAM_ID: 'TEAM123456', APNS_PRIVATE_KEY: privateKey };
}

test('APNs sender clears the JWT and retries once on 403 ExpiredProviderToken', async () => {
    clearProviderJWT();
    const env = testApnsEnv();
    const jwts = [];
    const replies = [{ status: 403, reason: 'ExpiredProviderToken' }, { status: 200, reason: null }];
    const sender = createApnsSender({ env, transport: async req => { jwts.push(req.jwt); return replies.shift(); } });
    const result = await sender.send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal(result.sent, true);
    assert.equal(jwts.length, 2);
    assert.notEqual(jwts[0], jwts[1]);

    // A second expiry in a row is reported, not retried forever.
    let calls = 0;
    const stubborn = createApnsSender({ env, transport: async () => { calls += 1; return { status: 403, reason: 'ExpiredProviderToken' }; } });
    const failed = await stubborn.send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal(calls, 2);
    assert.equal(failed.sent, false);
    assert.equal(failed.reason, 'ExpiredProviderToken');
    assert.equal(failed.invalidToken, false);
});

test('APNs sender marks 410 Unregistered and 400 BadDeviceToken as invalid tokens', async () => {
    const env = testApnsEnv();
    const send = reply => createApnsSender({ env, transport: async () => reply })
        .send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal((await send({ status: 410, reason: 'Unregistered' })).invalidToken, true);
    assert.equal((await send({ status: 400, reason: 'BadDeviceToken' })).invalidToken, true);
    assert.equal((await send({ status: 429, reason: 'TooManyRequests' })).invalidToken, false);
    assert.equal((await send({ status: 0, reason: 'socket hang up' })).invalidToken, false);
});

test('APNs sender reuses one HTTP/2 session per host for a whole run', async () => {
    const http2 = require('node:http2');
    const server = http2.createServer();
    let sessions = 0;
    const seen = [];
    server.on('session', () => { sessions += 1; });
    server.on('stream', (stream, headers) => {
        seen.push({ path: headers[':path'], auth: headers.authorization, topic: headers['apns-topic'] });
        stream.on('data', () => {});
        stream.on('end', () => {
            if (headers[':path'].endsWith('dead')) {
                stream.respond({ ':status': 410 });
                stream.end(JSON.stringify({ reason: 'Unregistered' }));
            } else {
                stream.respond({ ':status': 200 });
                stream.end();
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const host = `http://127.0.0.1:${server.address().port}`;
    const sender = createApnsSender({ env: testApnsEnv(), hostFor: () => host });
    try {
        const notification = { title: 'T', body: 'B', collapseId: 'move:x' };
        const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
            sender.send({ apnsToken: `${'b'.repeat(63)}${i}`, notification })));
        results.push(await sender.send({ apnsToken: 'dead', notification }));
        assert.deepEqual(results.slice(0, 6).map(r => r.sent), [true, true, true, true, true, true]);
        assert.equal(results[6].invalidToken, true);
        assert.equal(sessions, 1);
        assert.equal(sender.openSessions, 1);
        assert.ok(seen.every(r => /^bearer .+\..+\..+$/.test(r.auth)));
    } finally {
        await sender.close();
        await new Promise(resolve => server.close(resolve));
    }
    assert.equal(sender.openSessions, 0);
});

// ── Registration validation and feature flag ─────────────────────────────────

test('registration drops uid, caps list sizes and string lengths, and validates the time zone', () => {
    const many = n => Array.from({ length: n }, (_, i) => `Team ${i}`);
    const parsed = validateRegistrationPayload({
        deviceId: 'device-12345678',
        apnsToken: FAKE_HEX.repeat(4),
        uid: 'firebase-user-123',
        favoriteTeams: many(150),
        watchedPlayers: [...many(120), 'x'.repeat(101)],
        followedConferences: many(40),
        followedPositions: many(40),
        preferences: { isEnabled: true, timeZoneIdentifier: 'America/New_York' }
    });
    assert.equal(parsed.error, undefined);
    assert.equal('uid' in parsed.value, false);
    assert.equal(parsed.value.favoriteTeams.length, 100);
    assert.equal(parsed.value.watchedPlayers.length, 100);
    assert.ok(parsed.value.watchedPlayers.every(p => p.length <= 100));
    assert.ok(parsed.value.followedConferences.length <= 100);
    assert.ok(parsed.value.followedPositions.length <= 100);
    assert.equal(parsed.value.preferences.timeZoneIdentifier, 'America/New_York');

    assert.equal(normalizeTimeZone('Not/AZone'), 'UTC');
    assert.equal(normalizeTimeZone('UTC'), 'UTC');
    assert.equal(normalizeTimeZone('Asia/Tokyo'), 'Asia/Tokyo');
    assert.equal(normalizeTimeZone(undefined), 'America/Chicago');
    const bad = validateRegistrationPayload({
        deviceId: 'device-12345678',
        apnsToken: FAKE_HEX.repeat(4),
        preferences: { timeZoneIdentifier: 'Mars/Olympus_Mons' }
    });
    assert.equal(bad.value.preferences.timeZoneIdentifier, 'UTC');
});

test('features.push is true only with ENABLE_PUSH, APNs credentials, and a durable store', () => {
    const apns = { ENABLE_PUSH: 'true', APNS_KEY_ID: 'k', APNS_TEAM_ID: 't', APNS_PRIVATE_KEY: 'p' };
    const upstash = { UPSTASH_REDIS_REST_URL: 'https://example.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'tok' };
    assert.equal(isPushDeliverable({}), false);
    assert.equal(isPushDeliverable(apns), false);
    assert.equal(isPushDeliverable(upstash), false);
    assert.equal(isPushDeliverable({ ...apns, ...upstash, ENABLE_PUSH: 'false' }), false);
    assert.equal(isPushDeliverable({ ...apns, APNS_PRIVATE_KEY: '', ...upstash }), false);
    assert.equal(isPushDeliverable({ ...apns, ...upstash, UPSTASH_REDIS_REST_TOKEN: '' }), false);
    assert.equal(isPushDeliverable({ ...apns, ...upstash }), true);
    assert.deepEqual(featureFlags({ ...apns, ...upstash }), { push: true });
    assert.deepEqual(featureFlags({}), { push: false });
    // Vercel Storage names for a linked Upstash database count too.
    const kv = { KV_REST_API_URL: 'https://kv.example.upstash.io', KV_REST_API_TOKEN: 'kv-tok' };
    assert.equal(isPushDeliverable({ ...apns, ...kv }), true);
    assert.equal(isPushDeliverable({ ...apns, ...kv, KV_REST_API_TOKEN: '' }), false);
});

test('Redis credentials: UPSTASH_REDIS_REST_* first, KV_REST_API_* fallback, never mixed', () => {
    const upstash = { UPSTASH_REDIS_REST_URL: 'https://u.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'u-tok' };
    const kv = { KV_REST_API_URL: 'https://kv.upstash.io', KV_REST_API_TOKEN: 'kv-tok' };

    assert.equal(resolveRedisConfig({}), null);
    assert.equal(isDurableStoreConfigured({}), false);
    assert.deepEqual(resolveRedisConfig(kv), { url: 'https://kv.upstash.io', token: 'kv-tok', source: 'KV_REST_API_URL' });
    assert.deepEqual(resolveRedisConfig({ ...upstash, ...kv }), { url: 'https://u.upstash.io', token: 'u-tok', source: 'UPSTASH_REDIS_REST_URL' });
    // A half-set pair falls through to the other complete pair, never a URL/token mix.
    assert.deepEqual(resolveRedisConfig({ UPSTASH_REDIS_REST_URL: 'https://u.upstash.io', ...kv }).url, 'https://kv.upstash.io');
    assert.equal(resolveRedisConfig({ UPSTASH_REDIS_REST_URL: 'https://u.upstash.io', KV_REST_API_TOKEN: 'kv-tok' }), null);
    assert.equal(resolveRedisConfig({ KV_REST_API_URL: '  ', KV_REST_API_TOKEN: 'kv-tok' }), null);

    // createPushStore picks the durable backend from KV names alone (no network at construction).
    const store = createPushStore(kv);
    assert.equal(store.kind, 'upstash');
    assert.equal(store.durable, true);
    assert.equal(createPushStore({}).durable, false);
});

// ── Audit regression tests (M3, M4, M5, L2, L3, L4) ──────────────────────────

test('M3: followedPositions normalize via positionGroup and #suffix watchedPlayers match base playerId', () => {
    const dev = {
        deviceId: 'device-m3-test-1',
        apnsToken: 'a'.repeat(64),
        favoriteTeams: [],
        watchedPlayers: ['Alabama-Cam Calhoun#4891234', 'Texas-Exact Match'],
        followedPositions: ['OT', 'cb', 'DE', 'qb'],
        preferences: {
            isEnabled: true,
            deliveryMode: 'instant',
            quietHoursEnabled: false,
            dailyCap: 10,
            watchedPlayerMoves: true,
            favoriteTeamMoves: false,
            topRatedMoves: false,
            trendsEnabled: true,
            timeZoneIdentifier: 'UTC'
        }
    };

    const watchedEvent = {
        type: 'player_committed',
        playerId: 'Alabama-Cam Calhoun',
        name: 'Cam Calhoun',
        position: 'CB',
        origin: 'Alabama',
        destination: 'Utah',
        rating: 88
    };
    assert.equal(matchesDevice(dev, watchedEvent), 'watched_player');

    const digest = buildDigestNotification({
        device: { ...dev, preferences: { ...dev.preferences, deliveryMode: 'daily_digest' } },
        queuedEvents: [watchedEvent]
    });
    assert.match(digest.body, /1 watched player updated/);

    const trends = [
        { type: 'position_run', position: 'OL', title: 'OL Portal Wave', body: '8 OLs' },
        { type: 'position_run', position: 'DB', title: 'DB Portal Wave', body: '8 DBs' },
        { type: 'position_run', position: 'DL', title: 'DL Portal Wave', body: '8 DLs' },
        { type: 'position_run', position: 'QB', title: 'QB Portal Wave', body: '8 QBs' },
        { type: 'position_run', position: 'WR', title: 'WR Portal Wave', body: '8 WRs' }
    ];
    const routed = routeEventsForDevice({
        device: dev,
        events: [],
        trends,
        now: new Date('2027-01-03T15:00:00Z')
    });
    assert.deepEqual(
        routed.immediate.map(n => n.title),
        ['OL Portal Wave', 'DB Portal Wave', 'DL Portal Wave', 'QB Portal Wave']
    );
});

test('M4: concurrent 403 ExpiredProviderToken retries regenerate at most one provider JWT', async () => {
    clearProviderJWT();
    const env = testApnsEnv();
    const firstJwts = new Set();
    const retryJwts = new Set();
    let releaseFirstWave;
    let arrived = 0;
    const waveReady = new Promise(resolve => { releaseFirstWave = resolve; });

    const sender = createApnsSender({
        env,
        transport: async req => {
            if (firstJwts.size === 0 || firstJwts.has(req.jwt)) {
                firstJwts.add(req.jwt);
                arrived += 1;
                if (arrived === 10) releaseFirstWave();
                await waveReady;
                return { status: 403, reason: 'ExpiredProviderToken' };
            }
            retryJwts.add(req.jwt);
            return { status: 200, reason: null };
        }
    });

    const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        sender.send({ apnsToken: `${'c'.repeat(63)}${i}`, notification: { title: 'T', body: 'B' } })));
    assert.ok(results.every(r => r.sent));
    assert.equal(firstJwts.size, 1);
    assert.equal(retryJwts.size, 1, `expected 1 regenerated JWT across 10 concurrent retries, got ${retryJwts.size}`);
});

test('M5: APNs HTTP/2 sender evicts sessions on GOAWAY and settles promptly on abrupt stream close', async () => {
    const { EventEmitter } = require('node:events');

    // 1. GOAWAY evicts the session so the next send opens a fresh session.
    const created = [];
    const makeFakeSession = () => {
        const sess = new EventEmitter();
        sess.closed = false;
        sess.destroyed = false;
        sess.close = cb => { sess.closed = true; if (cb) cb(); };
        sess.destroy = () => { sess.destroyed = true; };
        sess.request = () => {
            const req = new EventEmitter();
            req.setTimeout = () => {};
            req.setEncoding = () => {};
            req.close = () => {};
            req.end = () => {
                setImmediate(() => {
                    req.emit('response', { ':status': 200 });
                    req.emit('end');
                });
            };
            return req;
        };
        created.push(sess);
        return sess;
    };

    const sender = createApnsSender({ env: testApnsEnv(), connect: makeFakeSession });
    const r1 = await sender.send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal(r1.sent, true);
    assert.equal(created.length, 1);
    assert.equal(sender.openSessions, 1);

    created[0].emit('goaway');
    assert.equal(sender.openSessions, 0);

    const r2 = await sender.send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal(r2.sent, true);
    assert.equal(created.length, 2);
    await sender.close();

    // 2. Abrupt stream close without 'end' or 'error' resolves immediately with apns_stream_closed.
    const abruptSender = createApnsSender({
        env: testApnsEnv(),
        timeoutMs: 5000,
        connect: () => {
            const sess = new EventEmitter();
            sess.closed = false;
            sess.destroyed = false;
            sess.close = cb => { sess.closed = true; if (cb) cb(); };
            sess.destroy = () => { sess.destroyed = true; };
            sess.request = () => {
                const req = new EventEmitter();
                req.setTimeout = () => {};
                req.setEncoding = () => {};
                req.close = () => {};
                req.end = () => { setImmediate(() => req.emit('close')); };
                return req;
            };
            return sess;
        }
    });
    const t0 = Date.now();
    const abrupt = await abruptSender.send({ apnsToken: 'a'.repeat(64), notification: { title: 'T', body: 'B' } });
    assert.equal(abrupt.sent, false);
    assert.equal(abrupt.reason, 'apns_stream_closed');
    assert.ok(Date.now() - t0 < 1000, 'should settle immediately instead of waiting for 5s timeout');
    await abruptSender.close();
});

test('L2: formatBatchedMoves headlines and deep-links the favorite team when two teams tie', () => {
    const dev = {
        deviceId: 'device-l2-test-1',
        apnsToken: 'a'.repeat(64),
        favoriteTeams: ['Alabama'],
        watchedPlayers: [],
        preferences: {
            isEnabled: true,
            deliveryMode: 'instant',
            quietHoursEnabled: false,
            favoriteTeamMoves: true,
            dailyCap: 10,
            timeZoneIdentifier: 'UTC'
        }
    };
    const twoCommitsToRival = [
        { type: 'player_committed', playerId: 'Alabama-P1', name: 'P1', position: 'WR', origin: 'Alabama', destination: 'Ohio State', rating: 88 },
        { type: 'player_committed', playerId: 'Alabama-P2', name: 'P2', position: 'CB', origin: 'Alabama', destination: 'Ohio State', rating: 87 }
    ];
    const routed = routeEventsForDevice({
        device: dev,
        events: twoCommitsToRival,
        now: new Date('2027-01-03T14:00:00Z')
    });
    assert.equal(routed.immediate.length, 1);
    assert.equal(routed.immediate[0].title, 'Alabama: 2 Portal Moves');
    assert.deepEqual(routed.immediate[0].userInfo, { type: 'team', teamName: 'Alabama' });

    // Direct helper call also prefers favorite team when passed.
    const batched = formatBatchedMoves(
        twoCommitsToRival.map(event => ({ event, reason: 'favorite_team_out' })),
        ['Alabama']
    );
    assert.equal(batched.userInfo.teamName, 'Alabama');
});

test('L3: buildDigestNotification counts outgoing player_committed moves without double-counting entered+committed', () => {
    const dev = {
        deviceId: 'device-l3-test-1',
        apnsToken: 'a'.repeat(64),
        favoriteTeams: ['Alabama'],
        watchedPlayers: [],
        preferences: { isEnabled: true, deliveryMode: 'daily_digest', teamCommitsOnly: true }
    };

    // Outgoing commit only (e.g. teamCommitsOnly user) must tally -1 out for Alabama.
    const commitOnly = buildDigestNotification({
        device: dev,
        queuedEvents: [
            { type: 'player_committed', playerId: 'Alabama-Ty', name: 'Ty', origin: 'Alabama', destination: 'Texas' }
        ]
    });
    assert.match(commitOnly.body, /Alabama: \+0 in, -1 out/);

    // Same player entering AND committing in the same digest queue must count as -1 out, not -2.
    const both = buildDigestNotification({
        device: dev,
        queuedEvents: [
            { type: 'player_entered', playerId: 'Alabama-Ty', name: 'Ty', origin: 'Alabama', destination: null },
            { type: 'player_committed', playerId: 'Alabama-Ty', name: 'Ty', origin: 'Alabama', destination: 'Texas' },
            { type: 'player_committed', playerId: 'USC-In', name: 'In', origin: 'USC', destination: 'Alabama' }
        ]
    });
    assert.match(both.body, /Alabama: \+1 in, -1 out/);
});

test('L4: DELETE /api/push/register/:deviceId validates deviceId format', async () => {
    const app = require('../api/index.js');
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const short = await fetch(`${base}/api/push/register/abc`, { method: 'DELETE' });
        assert.equal(short.status, 400);
        assert.deepEqual(await short.json(), { error: 'Invalid deviceId' });

        const badChars = await fetch(`${base}/api/push/register/bad%20device!id`, { method: 'DELETE' });
        assert.equal(badChars.status, 400);
        assert.deepEqual(await badChars.json(), { error: 'Invalid deviceId' });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});

test('a decommitment alerts once, naming the school the player left, and a later recommit alerts too', () => {
    const feed = (status, destination) => ({
        'Alabama-Ty Simpson': {
            id: 'Alabama-Ty Simpson', name: 'Ty Simpson', position: 'QB', rating: 93, stars: 4,
            status, destination, origin: 'Alabama', involvesFBS: true
        }
    });
    const sent = new Set();
    let state = { nextSnapshot: {}, nextPending: {} };
    // One poll, dropping keys already claimed exactly as runPoll does.
    const poll = (status, destination) => {
        state = diffSnapshots({
            previous: state.nextSnapshot, pending: state.nextPending,
            current: feed(status, destination), cycle: 2027
        });
        const fresh = state.events.filter(e => !sent.has(e.dedupeKey));
        fresh.forEach(e => sent.add(e.dedupeKey));
        return fresh.map(e => e.type);
    };

    assert.deepEqual(poll('Entered', null), ['player_entered']);
    assert.deepEqual(poll('Committed', 'Texas'), ['player_committed']);
    assert.deepEqual(poll('Entered', null), [], 'a one-poll glitch stays quiet');
    assert.deepEqual(poll('Entered', null), ['player_decommitted']);
    const decommit = state.events[0];
    assert.equal(decommit.previousDestination, 'Texas');
    assert.deepEqual(poll('Entered', null), []);
    assert.deepEqual(poll('Committed', 'Texas'), ['player_committed']);

    const device = favoriteTeams => ({
        deviceId: 'device-1', favoriteTeams, watchedPlayers: [],
        preferences: { isEnabled: true, teamCommitsOnly: true, topRatedMoves: false, quietHoursEnabled: false }
    });
    const routed = routeEventsForDevice({ device: device(['Texas']), events: [decommit] });
    assert.equal(routed.immediate.length, 1);
    assert.equal(routed.immediate[0].title, 'Texas Decommitment');
    assert.match(routed.immediate[0].body, /Ty Simpson \(93\) decommitted from Texas and is back in the transfer portal\./);
    assert.equal(routeEventsForDevice({ device: device(['Ohio State']), events: [decommit] }).immediate.length, 0);
});

test('re-running a poll whose state was not saved produces the same decommitment key', () => {
    const previous = { a: { status: 'Committed', destination: 'Texas' } };
    const pending = { a: { status: 'Entered', destination: null } };
    const current = { a: { id: 'a', name: 'A', status: 'Entered', destination: null, origin: 'Alabama' } };
    const keys = [1, 2].map(() => diffSnapshots({ previous, pending, current, cycle: 2027 }).events[0].dedupeKey);
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[0], dedupeKey(2027, 'a', 'Entered', null));
});
