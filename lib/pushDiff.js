// Portal snapshot differ with 2-poll flap guard, dedupe keys, and trend detection.
//
// Compares consecutive transfer-feed snapshots to emit immutable move events:
//   - Clear forward moves (Entered, Committed) confirm on the first poll.
//   - High-noise/reversals (Withdrawn, destination flips, Committed -> Entered)
//     must appear on 2 consecutive polls before alerting, preventing false pushes
//     from transient CFBD glitches.

const TOP_RATED_THRESHOLD = 92;
const TOP_STARS_THRESHOLD = 5;

function playerID(origin, name) {
    return `${origin || 'Unknown'}-${name || 'Unknown'}`;
}

// `rev` counts how often this player has backed out of a committed or withdrawn
// state. Without it a decommitment would reuse the key of the original portal
// entry and be dropped as already sent. 0 keeps the original key format.
function dedupeKey(cycle, id, status, destination, rev = 0) {
    const base = `${cycle}:${id}:${status}:${destination || ''}`;
    return rev > 0 ? `${base}:r${rev}` : base;
}

// After this many reversals the key stops changing, so a source that keeps
// flapping between two states goes quiet instead of alerting forever.
const MAX_REV = 5;

// The revision of the state a player is moving to: one more than the state
// being left, unless that was plain "Entered" (the normal way forward).
function nextRev(prev) {
    if (!prev) return 0;
    const rev = prev.rev || 0;
    return prev.status === 'Entered' ? rev : Math.min(rev + 1, MAX_REV);
}

/**
 * Normalizes a `/api/transfers` internal dataset (`{ year, teams, nonFbsEntries }`)
 * into a flat map keyed by `<origin>-<name>`.
 */
function buildSnapshot(transfers) {
    const entries = {};
    const teams = (transfers && transfers.teams) || {};

    for (const [teamName, data] of Object.entries(teams)) {
        for (const p of (data.playersOut || [])) {
            const origin = p.origin || teamName;
            const id = playerID(origin, p.name);
            entries[id] = {
                id,
                name: p.name,
                position: p.position || 'Unknown',
                rating: p.rating ?? null,
                stars: p.stars ?? null,
                status: p.status || 'Entered',
                origin,
                destination: p.destination || null,
                involvesFBS: true
            };
        }
        for (const p of (data.playersIn || [])) {
            const origin = p.origin || 'Unknown';
            const id = playerID(origin, p.name);
            // Incoming entry confirms the destination school.
            entries[id] = {
                id,
                name: p.name,
                position: p.position || 'Unknown',
                rating: p.rating ?? null,
                stars: p.stars ?? null,
                status: p.status || 'Committed',
                origin,
                destination: teamName,
                involvesFBS: true
            };
        }
    }

    for (const p of ((transfers && transfers.nonFbsEntries) || [])) {
        if (!p.origin) continue;
        const id = playerID(p.origin, p.name);
        if (entries[id]) continue;
        entries[id] = {
            id,
            name: p.name,
            position: p.position || 'Unknown',
            rating: p.rating ?? null,
            stars: p.stars ?? null,
            status: p.status || 'Entered',
            origin: p.origin,
            destination: p.destination || null,
            involvesFBS: false
        };
    }

    return entries;
}

function isTopRated(entry) {
    return (entry.rating != null && entry.rating >= TOP_RATED_THRESHOLD) ||
        (entry.stars != null && entry.stars >= TOP_STARS_THRESHOLD);
}

/**
 * Returns true when a transition is prone to upstream CFBD flapping and should
 * require 2 consecutive polls before firing a push alert.
 */
function requiresTwoPollConfirmation(prev, curr) {
    if (!prev) {
        // Brand-new Withdrawn entry should still confirm on 2 polls (rare noise).
        return curr.status === 'Withdrawn';
    }
    if (curr.status === 'Withdrawn' && prev.status !== 'Withdrawn') return true;
    // Destination flip (Committed TeamA -> Committed TeamB)
    if (prev.status === 'Committed' && curr.status === 'Committed' &&
        prev.destination && curr.destination && prev.destination !== curr.destination) {
        return true;
    }
    // Reversal: back in the portal after committing or withdrawing
    if (prev.status !== 'Entered' && curr.status === 'Entered') return true;
    return false;
}

function classifyEventType(prev, curr) {
    if (curr.status === 'Withdrawn') return 'player_withdrawn';
    if (curr.status === 'Committed' || curr.status === 'Signed') {
        if (prev && prev.status === 'Committed' && prev.destination && prev.destination !== curr.destination) {
            return 'player_flipped';
        }
        return 'player_committed';
    }
    if (prev && (prev.status === 'Committed' || prev.status === 'Signed')) return 'player_decommitted';
    return 'player_entered';
}

// A player missing from the feed is remembered (marked `missingSince`) for this
// long before being forgotten, so a partial CFBD answer followed by a full one
// does not make every dropped player look brand new.
const MISSING_GRACE_MS = 14 * 24 * 60 * 60 * 1000;
// If the feed suddenly holds fewer than this share of the players we last saw
// (and we last saw at least SHRINK_MIN_PREVIOUS), treat it as a bad upstream
// answer and skip the poll entirely.
const SHRINK_RATIO = 0.5;
const SHRINK_MIN_PREVIOUS = 50;

function sameState(a, b) {
    return a.status === b.status && (a.destination || null) === (b.destination || null);
}

// What the next poll needs to remember about a player: just the state the diff
// compares, which keeps the stored snapshot small (see README for its size).
function compactEntry(entry, missingSince = null, rev = entry.rev || 0) {
    const out = { status: entry.status, destination: entry.destination || null };
    if (rev > 0) out.rev = rev;
    if (missingSince) out.missingSince = missingSince;
    return out;
}

function presentCount(snapshot) {
    let n = 0;
    for (const entry of Object.values(snapshot || {})) {
        if (!entry.missingSince) n += 1;
    }
    return n;
}

/**
 * Diffs `previous` snapshot against `current` snapshot.
 *
 * - First run for a cycle (`previous == null`): seeds the baseline and emits
 *   zero events so initializing never blasts 4,500 alerts.
 * - Feed shrank below SHRINK_RATIO of the last present count: returns
 *   `skipped: 'shrunk'`, no events, and the previous snapshot/pending unchanged.
 * - Players missing from `current` are kept with `missingSince` and pruned
 *   after `missingGraceMs`. One who reappears with the remembered status and
 *   destination emits nothing; one who reappears changed needs 2-poll
 *   confirmation.
 */
function diffSnapshots({
    previous = null,
    pending = {},
    current = {},
    cycle,
    sentDedupeKeys = new Set(),
    now = new Date(),
    missingGraceMs = MISSING_GRACE_MS,
    shrinkRatio = SHRINK_RATIO,
    shrinkMinPrevious = SHRINK_MIN_PREVIOUS
}) {
    const timestamp = now.toISOString();

    if (!previous) {
        const baseline = {};
        for (const [id, entry] of Object.entries(current)) baseline[id] = compactEntry(entry);
        return {
            events: [],
            nextSnapshot: baseline,
            nextPending: {},
            seeded: true,
            skipped: null
        };
    }

    const previousPresent = presentCount(previous);
    const currentCount = Object.keys(current).length;
    if (previousPresent >= shrinkMinPrevious && currentCount < previousPresent * shrinkRatio) {
        return {
            events: [],
            nextSnapshot: previous,
            nextPending: pending || {},
            seeded: false,
            skipped: 'shrunk',
            previousCount: previousPresent,
            currentCount
        };
    }

    const sentSet = sentDedupeKeys instanceof Set ? sentDedupeKeys : new Set(sentDedupeKeys);
    const priorPendingMap = pending || {};
    const events = [];
    const nextPending = {};
    const nextSnapshot = {};

    for (const [id, curr] of Object.entries(current)) {
        const prev = previous[id] || null;
        const reappeared = !!(prev && prev.missingSince);

        if (prev && sameState(prev, curr)) {
            // Unchanged (including a player back from a gap with the same state).
            nextSnapshot[id] = compactEntry(curr, null, prev.rev);
            continue;
        }

        const rev = nextRev(prev);
        const key = dedupeKey(cycle, id, curr.status, curr.destination, rev);
        if (sentSet.has(key)) {
            nextSnapshot[id] = compactEntry(curr, null, rev);
            continue;
        }

        const needsSecondPoll = reappeared || requiresTwoPollConfirmation(prev, curr);
        if (needsSecondPoll) {
            const priorPending = priorPendingMap[id];
            const confirmed = priorPending && sameState(priorPending, curr);
            if (!confirmed) {
                nextPending[id] = {
                    status: curr.status,
                    destination: curr.destination || null,
                    firstSeenAt: timestamp
                };
                // Keep the previous state (or nothing, for a new player) so the
                // next poll still sees the transition.
                if (prev) nextSnapshot[id] = prev;
                continue;
            }
        }

        nextSnapshot[id] = compactEntry(curr, null, rev);
        events.push({
            dedupeKey: key,
            cycle,
            type: classifyEventType(prev, curr),
            playerId: id,
            name: curr.name,
            position: curr.position,
            rating: curr.rating,
            stars: curr.stars,
            status: curr.status,
            previousStatus: prev ? prev.status : null,
            origin: curr.origin,
            destination: curr.destination,
            previousDestination: prev ? prev.destination : null,
            involvesFBS: !!curr.involvesFBS,
            isTopRated: isTopRated(curr),
            detectedAt: timestamp
        });
    }

    // Players missing from this feed: remember them for the grace period.
    const nowMs = now.getTime();
    for (const [id, prev] of Object.entries(previous)) {
        if (current[id]) continue;
        if (prev.missingSince) {
            const since = Date.parse(prev.missingSince);
            if (Number.isFinite(since) && nowMs - since >= missingGraceMs) continue;
            nextSnapshot[id] = prev;
        } else {
            nextSnapshot[id] = compactEntry(prev, timestamp);
        }
    }

    return {
        events,
        nextSnapshot,
        nextPending,
        seeded: false,
        skipped: null
    };
}

// ── Trend Detection (Spikes & Position Runs) ──────────────────────────────────

const POSITION_GROUPS = {
    OT: 'OL',
    IOL: 'OL',
    OG: 'OL',
    C: 'OL',
    OL: 'OL',
    DE: 'DL',
    DT: 'DL',
    DL: 'DL',
    CB: 'DB',
    S: 'DB',
    DB: 'DB'
};

function positionGroup(pos) {
    const key = String(pos || 'Unknown').toUpperCase();
    return POSITION_GROUPS[key] || key;
}

/**
 * Detects notable 24h team movement spikes and position entry waves with cooldowns.
 */
function detectTrends({
    recentEvents24h = [],
    cooldowns = {},
    now = new Date(),
    teamTotalThreshold = 8,
    teamNetThreshold = 5,
    positionRunThreshold = 8,
    elitePositionRunThreshold = 3
}) {
    const nowMs = now.getTime();
    const TEAM_COOLDOWN_MS = 24 * 60 * 60 * 1000;
    const POS_COOLDOWN_MS = 48 * 60 * 60 * 1000;

    const teamCounts = {};
    const posEntries = {};

    for (const ev of recentEvents24h) {
        if (!ev.involvesFBS) continue;

        if (ev.type === 'player_entered' && ev.origin) {
            teamCounts[ev.origin] = teamCounts[ev.origin] || { in: 0, out: 0 };
            teamCounts[ev.origin].out += 1;

            const grp = positionGroup(ev.position);
            posEntries[grp] = posEntries[grp] || { total: 0, elite: 0 };
            posEntries[grp].total += 1;
            if ((ev.rating != null && ev.rating >= 88) || (ev.stars != null && ev.stars >= 4)) {
                posEntries[grp].elite += 1;
            }
        } else if ((ev.type === 'player_committed' || ev.type === 'player_flipped') && ev.destination) {
            teamCounts[ev.destination] = teamCounts[ev.destination] || { in: 0, out: 0 };
            teamCounts[ev.destination].in += 1;
        }
    }

    const trends = [];
    const nextCooldowns = { ...cooldowns };

    for (const [team, c] of Object.entries(teamCounts)) {
        const net = c.in - c.out;
        const total = c.in + c.out;
        if (Math.abs(net) < teamNetThreshold && total < teamTotalThreshold) continue;

        const key = `team:${team}`;
        if (cooldowns[key] && nowMs - cooldowns[key] < TEAM_COOLDOWN_MS) continue;

        nextCooldowns[key] = nowMs;
        trends.push({
            type: 'team_spike',
            team,
            incoming: c.in,
            outgoing: c.out,
            net,
            total,
            title: `${team} Portal Surge`,
            body: `${team} has ${c.in} in and ${c.out} out (${net >= 0 ? `+${net}` : net} net) in the last 24 hours.`,
            detectedAt: now.toISOString()
        });
    }

    for (const [pos, c] of Object.entries(posEntries)) {
        if (c.total < positionRunThreshold && c.elite < elitePositionRunThreshold) continue;

        const key = `pos:${pos}`;
        if (cooldowns[key] && nowMs - cooldowns[key] < POS_COOLDOWN_MS) continue;

        nextCooldowns[key] = nowMs;
        const detail = c.elite >= elitePositionRunThreshold
            ? `${c.total} ${pos}s entered in 24h, including ${c.elite} rated 4★/88+.`
            : `${c.total} FBS ${pos}s entered the transfer portal in the last 24 hours.`;
        trends.push({
            type: 'position_run',
            position: pos,
            total: c.total,
            elite: c.elite,
            title: `${pos} Portal Wave`,
            body: detail,
            detectedAt: now.toISOString()
        });
    }

    return { trends, nextCooldowns };
}

module.exports = {
    MISSING_GRACE_MS,
    SHRINK_RATIO,
    SHRINK_MIN_PREVIOUS,
    compactEntry,
    TOP_RATED_THRESHOLD,
    TOP_STARS_THRESHOLD,
    playerID,
    dedupeKey,
    buildSnapshot,
    requiresTwoPollConfirmation,
    diffSnapshots,
    positionGroup,
    detectTrends
};
