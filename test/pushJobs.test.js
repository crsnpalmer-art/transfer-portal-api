// Push store layout (hash, lists, TTL keys, locks) and the poll/digest jobs:
// locking, persist-before-send, bounded concurrency, catch-up summaries, and
// the daily cap on the device's local date. No network: memory store, fake
// sender, and a fake fetch for the Upstash command shapes.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createMemoryStore,
    createUpstashStore,
    createPushStore,
    DIGEST_QUEUE_MAX,
    DEDUPE_TTL_SECONDS,
    COUNT_TTL_SECONDS
} = require('../lib/pushStore');
const { runPoll, runDigests, mapLimit, POLL_LOCK, DIGEST_LOCK, SEND_CONCURRENCY } = require('../lib/pushJobs');

const quietLog = { warn() {}, log() {}, error() {} };

function memoryStore(clock = { t: Date.parse('2027-01-03T12:00:00Z') }) {
    const store = createPushStore({}, { backend: createMemoryStore({ now: () => clock.t }) });
    return { store, clock };
}

function device(id, prefs = {}, extra = {}) {
    return {
        deviceId: id,
        apnsToken: `${id.replace(/[^a-f0-9]/g, '').padEnd(64, 'a')}`.slice(0, 64),
        environment: 'production',
        favoriteTeams: ['Alabama'],
        watchedPlayers: [],
        followedConferences: [],
        followedPositions: [],
        preferences: {
            isEnabled: true,
            deliveryMode: 'instant',
            quietHoursEnabled: false,
            quietStartHour: 22,
            quietEndHour: 8,
            dailyCap: 5,
            watchedPlayerMoves: true,
            favoriteTeamMoves: true,
            teamCommitsOnly: false,
            topRatedMoves: false,
            trendsEnabled: false,
            timeZoneIdentifier: 'UTC',
            ...prefs
        },
        ...extra
    };
}

// Snapshot entries as buildSnapshot emits them.
function entry(name, status = 'Entered', destination = null, origin = 'Alabama') {
    const id = `${origin}-${name}`;
    return { [id]: { id, name, position: 'WR', rating: 85, stars: 4, status, origin, destination, involvesFBS: true } };
}

function fakeSender(onSend = async () => ({ sent: true, status: 200, reason: null, invalidToken: false })) {
    const sent = [];
    return {
        sent,
        async send(args) {
            sent.push(args);
            return onSend(args);
        },
        async close() {}
    };
}

// ── Store ────────────────────────────────────────────────────────────────────

test('devices live in one hash: concurrent registrations do not clobber each other', async () => {
    const { store } = memoryStore();
    await Promise.all([
        store.upsertDevice(device('device-aaaa-0001')),
        store.upsertDevice(device('device-bbbb-0002')),
        store.upsertDevice(device('device-cccc-0003'))
    ]);
    assert.deepEqual((await store.listDevices()).map(d => d.deviceId).sort(),
        ['device-aaaa-0001', 'device-bbbb-0002', 'device-cccc-0003']);

    // A prune only removes the device if it still has the rejected token.
    assert.equal(await store.removeDeviceIfToken('device-aaaa-0001', 'f'.repeat(64)), false);
    const a = await store.getDevice('device-aaaa-0001');
    assert.equal(await store.removeDeviceIfToken('device-aaaa-0001', a.apnsToken), true);
    assert.equal(await store.removeDevice('device-aaaa-0001'), false);
    assert.equal(await store.removeDevice('device-bbbb-0002'), true);
    assert.equal((await store.listDevices()).length, 1);
});

test('dedupe keys expire after ~45 days and daily counts after ~3 days', async () => {
    const { store, clock } = memoryStore();
    const first = await store.claimDedupeKeys(['2027:a:Entered:', '2027:b:Entered:', '2027:a:Entered:']);
    assert.deepEqual([...first].sort(), ['2027:a:Entered:', '2027:b:Entered:']);
    assert.equal((await store.claimDedupeKeys(['2027:a:Entered:'])).size, 0);
    clock.t += DEDUPE_TTL_SECONDS * 1000;
    assert.equal((await store.claimDedupeKeys(['2027:a:Entered:'])).size, 1);
    assert.equal(DEDUPE_TTL_SECONDS, 45 * 24 * 3600);

    await store.incrementDailyCount('device-aaaa-0001', '2027-01-03');
    await store.incrementDailyCount('device-aaaa-0001', '2027-01-03');
    const counts = await store.getDailyCounts([
        { deviceId: 'device-aaaa-0001', day: '2027-01-03' },
        { deviceId: 'device-bbbb-0002', day: '2027-01-03' }
    ]);
    assert.equal(counts.get('device-aaaa-0001'), 2);
    assert.equal(counts.get('device-bbbb-0002'), 0);
    clock.t += COUNT_TTL_SECONDS * 1000;
    const later = await store.getDailyCounts([{ deviceId: 'device-aaaa-0001', day: '2027-01-03' }]);
    assert.equal(later.get('device-aaaa-0001'), 0);
});

test('digest queues are per device, capped at 100, and consuming keeps items appended since the read', async () => {
    const { store } = memoryStore();
    const events = n => Array.from({ length: n }, (_, i) => ({ playerId: `p${i}`, name: `P${i}` }));
    await store.enqueueDigests(new Map([['device-aaaa-0001', events(150)], ['device-bbbb-0002', events(2)]]));
    const queues = await store.getDigestQueues(['device-aaaa-0001', 'device-bbbb-0002', 'device-cccc-0003']);
    assert.equal(queues.get('device-aaaa-0001').length, DIGEST_QUEUE_MAX);
    assert.equal(queues.get('device-aaaa-0001')[0].playerId, 'p50');
    assert.equal(queues.has('device-cccc-0003'), false);

    // A poll appends while the digest job is between its read and its trim.
    await store.enqueueDigests({ 'device-bbbb-0002': [{ playerId: 'late', name: 'Late' }] });
    await store.consumeDigestQueues(new Map([['device-bbbb-0002', 2]]));
    const after = await store.getDigestQueues(['device-bbbb-0002']);
    assert.deepEqual(after.get('device-bbbb-0002').map(e => e.playerId), ['late']);

    // Removing a device drops its queue too.
    await store.upsertDevice(device('device-aaaa-0001'));
    await store.removeDevice('device-aaaa-0001');
    assert.equal((await store.getDigestQueues(['device-aaaa-0001'])).size, 0);
});

test('locks: SET NX with a TTL, released only by the owner', async () => {
    const { store, clock } = memoryStore();
    const token = await store.acquireLock('poll', 120);
    assert.ok(token);
    assert.equal(await store.acquireLock('poll', 120), null);
    assert.ok(await store.acquireLock('digests', 120));
    assert.equal(await store.releaseLock('poll', 'not-the-owner'), false);
    assert.equal(await store.acquireLock('poll', 120), null);

    // Expired lock taken by another run: the first run must not delete it.
    clock.t += 121 * 1000;
    const other = await store.acquireLock('poll', 120);
    assert.ok(other);
    assert.equal(await store.releaseLock('poll', token), false);
    assert.equal(await store.acquireLock('poll', 120), null);
    assert.equal(await store.releaseLock('poll', other), true);
    assert.ok(await store.acquireLock('poll', 120));
});

test('Upstash backend sends the same Redis commands over REST (pipeline, SET NX EX, EVAL, HSET)', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, body, auth: init.headers.Authorization });
        const reply = url.endsWith('/pipeline')
            ? body.map(cmd => ({ result: cmd[0] === 'SET' ? 'OK' : 1 }))
            : { result: body[0] === 'HGETALL' ? ['device-aaaa-0001', JSON.stringify(device('device-aaaa-0001'))] : (body[0] === 'EVAL' ? 1 : 'OK') };
        return new Response(JSON.stringify(reply), { status: 200 });
    };
    const backend = createUpstashStore('https://example.upstash.io/', 'test-token', { fetchImpl });
    const store = createPushStore({}, { backend });
    assert.equal(store.durable, true);

    const token = await store.acquireLock('poll', 120);
    assert.deepEqual(calls[0].body, ['SET', 'pt:push:lock:poll', token, 'NX', 'EX', '120']);
    assert.equal(calls[0].url, 'https://example.upstash.io');
    assert.equal(calls[0].auth, 'Bearer test-token');

    assert.equal(await store.releaseLock('poll', token), true);
    assert.equal(calls[1].body[0], 'EVAL');
    assert.deepEqual(calls[1].body.slice(2), ['1', 'pt:push:lock:poll', token]);

    await store.claimDedupeKeys(['2027:x:Entered:']);
    assert.equal(calls[2].url, 'https://example.upstash.io/pipeline');
    assert.deepEqual(calls[2].body, [['SET', 'pt:push:dedupe:2027:x:Entered:', '1', 'NX', 'EX', String(45 * 24 * 3600)]]);

    await store.upsertDevice(device('device-aaaa-0001'));
    assert.deepEqual(calls[3].body.slice(0, 3), ['HSET', 'pt:push:devices', 'device-aaaa-0001']);
    assert.equal((await store.listDevices())[0].deviceId, 'device-aaaa-0001');

    await store.enqueueDigests({ 'device-aaaa-0001': [{ playerId: 'x' }] });
    const pipe = calls[calls.length - 1];
    assert.deepEqual(pipe.body.map(c => c[0]), ['RPUSH', 'LTRIM', 'EXPIRE']);
    assert.deepEqual(pipe.body[1], ['LTRIM', 'pt:push:digest:device-aaaa-0001', '-100', '-1']);
});

// ── Poll job ─────────────────────────────────────────────────────────────────

test('runPoll: first poll is a silent baseline; the next sends once, after state is persisted', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001'));
    const base = { ...entry('Ty Simpson'), ...entry('Other Guy', 'Entered', null, 'Georgia') };

    const sender = fakeSender();
    const seeded = await runPoll({ store, sender, cycle: 2027, current: base, log: quietLog });
    assert.equal(seeded.seeded, true);
    assert.equal(sender.sent.length, 0);

    const moved = { ...base, ...entry('Ty Simpson', 'Committed', 'Texas') };
    let stateAtSend = null;
    const checking = fakeSender(async () => {
        stateAtSend = {
            snapshot: (await store.getPollState(2027)).snapshot['Alabama-Ty Simpson'],
            dedupeAlreadyClaimed: (await store.claimDedupeKeys(['2027:Alabama-Ty Simpson:Committed:Texas'])).size === 0
        };
        return { sent: true, status: 200, reason: null, invalidToken: false };
    });
    const result = await runPoll({ store, sender: checking, cycle: 2027, current: moved, log: quietLog });
    assert.equal(result.eventsDetected, 1);
    assert.equal(result.sent, 1);
    assert.deepEqual(stateAtSend, {
        snapshot: { status: 'Committed', destination: 'Texas' },
        dedupeAlreadyClaimed: true
    });

    // Lock was released: a re-run proceeds, and sends nothing new.
    const again = await runPoll({ store, sender: checking, cycle: 2027, current: moved, log: quietLog });
    assert.equal(again.skipped, null);
    assert.equal(again.sent, 0);
});

test('runPoll: an overlapping run is skipped with skipped: locked and sends nothing', async () => {
    const { store } = memoryStore();
    const held = await store.acquireLock(POLL_LOCK, 120);
    const sender = fakeSender();
    const result = await runPoll({ store, sender, cycle: 2027, current: entry('A'), log: quietLog });
    assert.deepEqual(result, { ok: true, skipped: 'locked' });
    assert.equal(sender.sent.length, 0);
    assert.equal((await store.getPollState(2027)).snapshot, null);
    await store.releaseLock(POLL_LOCK, held);

    const digestHeld = await store.acquireLock(DIGEST_LOCK, 120);
    assert.deepEqual(await runDigests({ store, sender, log: quietLog }), { ok: true, skipped: 'locked' });
    await store.releaseLock(DIGEST_LOCK, digestHeld);
});

test('runPoll: a run interrupted mid-send does not resend on the next poll, and frees its lock', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001'));
    await store.upsertDevice(device('device-bbbb-0002'));
    const base = entry('Ty Simpson');
    await runPoll({ store, sender: fakeSender(), cycle: 2027, current: base, log: quietLog });

    const moved = entry('Ty Simpson', 'Committed', 'Texas');
    const crashing = fakeSender(async () => { throw new Error('function killed'); });
    await assert.rejects(runPoll({ store, sender: crashing, cycle: 2027, current: moved, log: quietLog }), /function killed/);

    const retry = fakeSender();
    const result = await runPoll({ store, sender: retry, cycle: 2027, current: moved, log: quietLog });
    assert.equal(result.skipped, null);
    assert.equal(retry.sent.length, 0);
});

test('runPoll: a shrunken feed is skipped and leaves the stored snapshot untouched', async () => {
    const { store } = memoryStore();
    const big = {};
    for (let i = 0; i < 60; i += 1) Object.assign(big, entry(`P${i}`, 'Entered', null, `School${i}`));
    await runPoll({ store, sender: fakeSender(), cycle: 2027, current: big, log: quietLog });
    const before = JSON.stringify((await store.getPollState(2027)).snapshot);

    const small = {};
    for (let i = 0; i < 10; i += 1) Object.assign(small, entry(`P${i}`, 'Committed', 'Texas', `School${i}`));
    const sender = fakeSender();
    const result = await runPoll({ store, sender, cycle: 2027, current: small, log: quietLog });
    assert.equal(result.skipped, 'shrunk');
    assert.equal(result.previousCount, 60);
    assert.equal(result.currentCount, 10);
    assert.equal(sender.sent.length, 0);
    assert.equal(JSON.stringify((await store.getPollState(2027)).snapshot), before);
});

test('runPoll: sends with bounded concurrency and prunes rejected tokens', async () => {
    const { store } = memoryStore();
    for (let i = 0; i < 25; i += 1) await store.upsertDevice(device(`device-${String(i).padStart(4, '0')}-x`));
    await runPoll({ store, sender: fakeSender(), cycle: 2027, current: entry('A'), log: quietLog });

    const deadToken = (await store.getDevice('device-0003-x')).apnsToken;
    let inFlight = 0;
    let peak = 0;
    const sender = fakeSender(async ({ apnsToken }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 5));
        inFlight -= 1;
        return apnsToken === deadToken
            ? { sent: false, status: 410, reason: 'Unregistered', invalidToken: true }
            : { sent: true, status: 200, reason: null, invalidToken: false };
    });
    const result = await runPoll({ store, sender, cycle: 2027, current: entry('A', 'Committed', 'Texas'), log: quietLog });
    assert.equal(result.attempted, 25);
    assert.equal(result.sent, 24);
    assert.equal(result.prunedTokens, 1);
    assert.ok(peak <= SEND_CONCURRENCY, `peak ${peak}`);
    assert.ok(peak > 1);
    assert.equal(await store.getDevice('device-0003-x'), null);
});

test('mapLimit never runs more than the limit at once', async () => {
    let active = 0;
    let peak = 0;
    const done = [];
    await mapLimit([...Array(30).keys()], 4, async i => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 1));
        active -= 1;
        done.push(i);
    });
    assert.equal(done.length, 30);
    assert.equal(peak, 4);
});

// ── Daily cap on the local date, held alerts, catch-up and digests ──────────

test('the daily cap resets at the device\'s local midnight, not UTC midnight', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001', { dailyCap: 1, timeZoneIdentifier: 'America/Los_Angeles' }));
    let feedState = entry('Base');
    await runPoll({ store, sender: fakeSender(), cycle: 2027, current: feedState, log: quietLog });

    const step = async (name, iso) => {
        feedState = { ...feedState, ...entry(name, 'Committed', 'Texas') };
        const sender = fakeSender();
        const r = await runPoll({ store, sender, cycle: 2027, current: feedState, now: new Date(iso), log: quietLog });
        return { sent: r.sent, queued: r.queued };
    };

    // 02:00Z Jan 4 = 18:00 Jan 3 in Los Angeles: first send of the local day.
    assert.deepEqual(await step('One', '2027-01-04T02:00:00Z'), { sent: 1, queued: 0 });
    // 05:00Z Jan 4 = 21:00 Jan 3 local: over the cap, held.
    assert.deepEqual(await step('Two', '2027-01-04T05:00:00Z'), { sent: 0, queued: 1 });
    // 09:00Z Jan 4 = 01:00 Jan 4 local: new local day (still Jan 4 in UTC, like the first send).
    assert.deepEqual(await step('Three', '2027-01-04T09:00:00Z'), { sent: 1, queued: 0 });
});

test('alerts held for an instant device during quiet hours are sent as one catch-up summary afterwards', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001', { quietHoursEnabled: true, quietStartHour: 22, quietEndHour: 8 }));
    await runPoll({ store, sender: fakeSender(), cycle: 2027, current: { ...entry('A'), ...entry('B') }, log: quietLog });

    const night = await runPoll({
        store,
        sender: fakeSender(),
        cycle: 2027,
        current: { ...entry('A', 'Committed', 'Texas'), ...entry('B', 'Committed', 'Ohio State') },
        now: new Date('2027-01-03T23:00:00Z'),
        log: quietLog
    });
    assert.equal(night.sent, 0);
    assert.equal(night.queued, 2);

    // Still quiet at 02:00: nothing yet.
    const stillQuiet = fakeSender();
    const early = await runDigests({ store, sender: stillQuiet, now: new Date('2027-01-04T02:00:00Z'), log: quietLog });
    assert.equal(early.attempted, 0);
    assert.equal(stillQuiet.sent.length, 0);

    // 09:00 local: one catch-up summary, queue cleared, counted against the cap.
    const morning = fakeSender();
    const result = await runDigests({ store, sender: morning, now: new Date('2027-01-04T09:00:00Z'), log: quietLog });
    assert.equal(result.catchUps, 1);
    assert.equal(morning.sent.length, 1);
    const n = morning.sent[0].notification;
    assert.equal(n.title, '2 portal moves while you were away');
    assert.deepEqual(n.userInfo, { type: 'following' });
    assert.equal((await store.getDigestQueues(['device-aaaa-0001'])).size, 0);
    const counts = await store.getDailyCounts([{ deviceId: 'device-aaaa-0001', day: '2027-01-04' }]);
    assert.equal(counts.get('device-aaaa-0001'), 1);

    // Next hour: nothing left to send.
    const later = fakeSender();
    await runDigests({ store, sender: later, now: new Date('2027-01-04T10:00:00Z'), log: quietLog });
    assert.equal(later.sent.length, 0);
});

test('a catch-up waits while the device is still at its daily cap', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001', { dailyCap: 1 }));
    await store.enqueueDigests({ 'device-aaaa-0001': [{ playerId: 'x', name: 'X' }] });
    await store.incrementDailyCount('device-aaaa-0001', '2027-01-04');

    const capped = fakeSender();
    await runDigests({ store, sender: capped, now: new Date('2027-01-04T15:00:00Z'), log: quietLog });
    assert.equal(capped.sent.length, 0);
    assert.equal((await store.getDigestQueues(['device-aaaa-0001'])).get('device-aaaa-0001').length, 1);

    const nextDay = fakeSender();
    await runDigests({ store, sender: nextDay, now: new Date('2027-01-05T15:00:00Z'), log: quietLog });
    assert.equal(nextDay.sent.length, 1);
    assert.match(nextDay.sent[0].notification.title, /1 portal move while you were away/);
});

test('daily-digest devices get their digest at digestHour and the queue is consumed before sending', async () => {
    const { store } = memoryStore();
    await store.upsertDevice(device('device-aaaa-0001', { deliveryMode: 'daily_digest', digestHour: 20 }));
    await store.enqueueDigests({ 'device-aaaa-0001': [
        { type: 'player_committed', playerId: 'USC-A', name: 'A', origin: 'USC', destination: 'Alabama' }
    ] });

    const notDue = fakeSender();
    await runDigests({ store, sender: notDue, now: new Date('2027-01-03T19:00:00Z'), log: quietLog });
    assert.equal(notDue.sent.length, 0);

    let queueAtSend = null;
    const due = fakeSender(async () => {
        queueAtSend = (await store.getDigestQueues(['device-aaaa-0001'])).size;
        return { sent: true, status: 200, reason: null, invalidToken: false };
    });
    const result = await runDigests({ store, sender: due, now: new Date('2027-01-03T20:00:00Z'), log: quietLog });
    assert.equal(result.digests, 1);
    assert.equal(due.sent[0].notification.title, 'Daily Portal Digest');
    assert.equal(queueAtSend, 0);
});
