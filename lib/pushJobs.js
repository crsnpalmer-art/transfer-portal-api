// The two push cron jobs, independent of Express so they can be tested with a
// memory store and a fake sender.
//
// Both take a store lock first (an overlapping or retried run returns
// `{ skipped: 'locked' }`), persist everything that decides "was this already
// handled?" BEFORE sending (so an interrupted run never sends twice), send
// with bounded concurrency through one APNs sender, and release the lock only
// if they still own it.

const { diffSnapshots, detectTrends } = require('./pushDiff');
const {
    localDateKey,
    routeEventsForDevice,
    buildDigestNotification,
    isDigestDue,
    isCatchUpDue,
    buildCatchUpNotification
} = require('./pushRouter');

const POLL_LOCK = 'poll';
const DIGEST_LOCK = 'digests';
// Longer than the function's 60 s maxDuration, shorter than the 10-minute cron.
const LOCK_TTL_SECONDS = 120;
const SEND_CONCURRENCY = 10;

async function mapLimit(items, limit, fn) {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            await fn(items[index], index);
        }
    });
    await Promise.all(workers);
}

function deviceTimeZone(device) {
    return (device.preferences && device.preferences.timeZoneIdentifier) || 'America/Chicago';
}

async function withLock(store, name, log, fn) {
    const token = await store.acquireLock(name, LOCK_TTL_SECONDS);
    if (!token) return { ok: true, skipped: 'locked' };
    try {
        return await fn();
    } finally {
        try {
            await store.releaseLock(name, token);
        } catch (error) {
            log.warn(`push: could not release ${name} lock: ${error.message}`);
        }
    }
}

async function localCounts(store, devices, now) {
    const days = new Map(devices.map(d => [d.deviceId, localDateKey(now, deviceTimeZone(d))]));
    const counts = await store.getDailyCounts(devices.map(d => ({ deviceId: d.deviceId, day: days.get(d.deviceId) })));
    return { days, counts };
}

/**
 * Diffs `current` (from buildSnapshot) against the stored snapshot for `cycle`
 * and sends or holds the resulting alerts.
 */
async function runPoll({ store, sender, cycle, current, now = new Date(), log = console }) {
    return withLock(store, POLL_LOCK, log, async () => {
        const prevState = await store.getPollState(cycle);
        const diff = diffSnapshots({
            previous: prevState.snapshot,
            pending: prevState.pending,
            current,
            cycle,
            now
        });

        if (diff.skipped) {
            return {
                ok: true,
                cycle,
                skipped: diff.skipped,
                previousCount: diff.previousCount,
                currentCount: diff.currentCount,
                eventsDetected: 0
            };
        }

        // 1. Claim dedupe keys: an event another run already claimed is dropped.
        const claimed = diff.events.length > 0
            ? await store.claimDedupeKeys(diff.events.map(e => e.dedupeKey))
            : new Set();
        const events = diff.events.filter(e => claimed.has(e.dedupeKey));

        const nextRecent = [...(prevState.recentEvents24h || []), ...events];
        const { trends, nextCooldowns } = detectTrends({
            recentEvents24h: nextRecent,
            cooldowns: prevState.trendCooldowns,
            now
        });

        // 2. Persist the new snapshot, pending confirmations and trend cooldowns.
        await store.savePollState(cycle, {
            snapshot: diff.nextSnapshot,
            pending: diff.nextPending,
            recentEvents24h: nextRecent,
            trendCooldowns: nextCooldowns
        }, now);

        const summary = {
            ok: true,
            cycle,
            seeded: diff.seeded,
            skipped: null,
            eventsDetected: events.length,
            duplicatesDropped: diff.events.length - events.length,
            pendingConfirmation: Object.keys(diff.nextPending).length,
            trendsDetected: trends.length,
            devices: 0,
            attempted: 0,
            sent: 0,
            failed: 0,
            queued: 0,
            prunedTokens: 0
        };

        if (diff.seeded || (events.length === 0 && trends.length === 0)) return summary;

        const devices = await store.listDevices();
        summary.devices = devices.length;
        const { days, counts } = await localCounts(store, devices, now);

        const held = new Map();
        const outbox = [];
        for (const device of devices) {
            const routed = routeEventsForDevice({
                device,
                events,
                trends,
                sentToday: counts.get(device.deviceId) || 0,
                now
            });
            if (routed.queueForDigest.length > 0) {
                held.set(device.deviceId, routed.queueForDigest);
                summary.queued += routed.queueForDigest.length;
            }
            if (routed.immediate.length > 0) outbox.push({ device, notifications: routed.immediate });
        }

        // 3. Persist held alerts (quiet hours, daily cap, digest modes).
        await store.enqueueDigests(held);

        // 4. Send.
        await mapLimit(outbox, SEND_CONCURRENCY, async ({ device, notifications }) => {
            for (const notification of notifications) {
                summary.attempted += 1;
                const result = await sender.send({
                    apnsToken: device.apnsToken,
                    environment: device.environment,
                    notification
                });
                if (result.sent) {
                    summary.sent += 1;
                    await store.incrementDailyCount(device.deviceId, days.get(device.deviceId));
                } else if (result.invalidToken) {
                    if (await store.removeDeviceIfToken(device.deviceId, device.apnsToken)) {
                        summary.prunedTokens += 1;
                    }
                    break;
                } else {
                    summary.failed += 1;
                }
            }
        });

        return summary;
    });
}

/**
 * Hourly: sends due Daily/Weekly digests, and one catch-up summary to
 * instant-mode devices holding alerts (quiet hours or daily cap) once they are
 * out of quiet hours and under their cap.
 */
async function runDigests({ store, sender, now = new Date(), log = console }) {
    return withLock(store, DIGEST_LOCK, log, async () => {
        const devices = (await store.listDevices())
            .filter(d => d.preferences && d.preferences.isEnabled);
        const queues = await store.getDigestQueues(devices.map(d => d.deviceId));
        const withQueue = devices.filter(d => queues.has(d.deviceId));
        const { days, counts } = await localCounts(store, withQueue, now);

        const outbox = [];
        for (const device of withQueue) {
            const queuedEvents = queues.get(device.deviceId);
            const mode = device.preferences.deliveryMode || 'instant';
            let notification = null;
            let kind = null;
            if (mode === 'instant') {
                if (isCatchUpDue(device, { now, sentToday: counts.get(device.deviceId) || 0 })) {
                    notification = buildCatchUpNotification({ device, queuedEvents });
                    kind = 'catchUp';
                }
            } else if (isDigestDue(device, now)) {
                notification = buildDigestNotification({ device, queuedEvents });
                kind = 'digest';
            }
            if (notification) outbox.push({ device, notification, kind, consumed: queuedEvents.length });
        }

        // Take the items off the queues before sending so an interrupted or
        // repeated run cannot send them twice.
        await store.consumeDigestQueues(new Map(outbox.map(o => [o.device.deviceId, o.consumed])));

        const summary = {
            ok: true,
            skipped: null,
            devicesWithQueue: withQueue.length,
            attempted: 0,
            sent: 0,
            digests: 0,
            catchUps: 0,
            failed: 0,
            prunedTokens: 0
        };

        await mapLimit(outbox, SEND_CONCURRENCY, async ({ device, notification, kind }) => {
            summary.attempted += 1;
            const result = await sender.send({
                apnsToken: device.apnsToken,
                environment: device.environment,
                notification
            });
            if (result.sent) {
                summary.sent += 1;
                summary[kind === 'catchUp' ? 'catchUps' : 'digests'] += 1;
                if (kind === 'catchUp') {
                    await store.incrementDailyCount(device.deviceId, days.get(device.deviceId));
                }
            } else if (result.invalidToken) {
                if (await store.removeDeviceIfToken(device.deviceId, device.apnsToken)) {
                    summary.prunedTokens += 1;
                }
            } else {
                summary.failed += 1;
            }
        });

        return summary;
    });
}

module.exports = {
    POLL_LOCK,
    DIGEST_LOCK,
    LOCK_TTL_SECONDS,
    SEND_CONCURRENCY,
    mapLimit,
    runPoll,
    runDigests
};
