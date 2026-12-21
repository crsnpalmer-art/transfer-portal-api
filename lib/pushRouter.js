// Audience matching, quiet hours, daily frequency caps, burst batching, and digest formatting.

const { normalizeTeamName } = require('./teams');
const { positionGroup } = require('./pushDiff');

function canonicalTeamSet(list) {
    const set = new Set();
    for (const item of list || []) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const canonical = normalizeTeamName(item) || item.trim();
        set.add(canonical);
    }
    return set;
}

// Supports both bare `<origin>-<name>` IDs and iOS disambiguated `<origin>-<name>#<playerId>` IDs.
function watchedPlayerSet(list) {
    const set = new Set();
    for (const item of list || []) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const trimmed = item.trim();
        set.add(trimmed);
        const hashIdx = trimmed.indexOf('#');
        if (hashIdx > 0) set.add(trimmed.slice(0, hashIdx));
    }
    return set;
}

function localHourInTimeZone(date, timeZone = 'America/Chicago') {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hour: 'numeric',
            hour12: false
        }).formatToParts(date);
        const hourPart = parts.find(p => p.type === 'hour');
        const parsed = hourPart ? Number(hourPart.value) : date.getUTCHours();
        return parsed === 24 ? 0 : parsed;
    } catch {
        return date.getUTCHours();
    }
}

function localDayOfWeek(date, timeZone = 'America/Chicago') {
    try {
        const weekday = new Intl.DateTimeFormat('en-US', {
            timeZone,
            weekday: 'short'
        }).format(date);
        return weekday; // 'Sun', 'Mon', ...
    } catch {
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getUTCDay()];
    }
}

// The device's local calendar date ('YYYY-MM-DD'), so the daily cap resets at
// the user's midnight rather than UTC midnight.
function localDateKey(date, timeZone = 'America/Chicago') {
    try {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).formatToParts(date);
        const get = type => (parts.find(p => p.type === type) || {}).value;
        const y = get('year');
        const m = get('month');
        const d = get('day');
        if (y && m && d) return `${y}-${m}-${d}`;
    } catch {}
    return date.toISOString().slice(0, 10);
}

function isInQuietHours(prefs, localHour) {
    if (!prefs || !prefs.quietHoursEnabled) return false;
    const start = Number(prefs.quietStartHour ?? 22);
    const end = Number(prefs.quietEndHour ?? 8);
    if (start === end) return false;
    if (start < end) return localHour >= start && localHour < end;
    return localHour >= start || localHour < end;
}

function matchesDevice(device, event) {
    const prefs = device.preferences || {};
    if (!prefs.isEnabled) return null;

    const watchedSet = watchedPlayerSet(device.watchedPlayers);
    const teamSet = canonicalTeamSet(device.favoriteTeams);

    if (prefs.watchedPlayerMoves !== false && watchedSet.has(event.playerId)) {
        return 'watched_player';
    }

    if (prefs.favoriteTeamMoves !== false && teamSet.size > 0) {
        const isCommit = event.type === 'player_committed' || event.type === 'player_flipped';
        if (!prefs.teamCommitsOnly || isCommit) {
            if (event.destination && teamSet.has(event.destination)) return 'favorite_team_in';
            if (event.origin && teamSet.has(event.origin)) return 'favorite_team_out';
        }
        // Losing a commit matters as much as gaining one, so the school that lost
        // the player hears about it even on "commitments only".
        if (event.type === 'player_decommitted' && event.previousDestination &&
            teamSet.has(event.previousDestination)) return 'favorite_team_decommit';
    }

    if (prefs.topRatedMoves && event.isTopRated && event.type !== 'player_withdrawn') {
        return 'top_rated';
    }

    return null;
}

function formatSingleMove(event, reason) {
    const ratingTag = event.rating ? ` (${event.rating})` : '';
    const pos = event.position && event.position !== 'Unknown' ? `${event.position} ` : '';
    let title = 'Portal Update';
    let body = `${pos}${event.name}${ratingTag}`;
    let userInfo = { type: 'player', playerId: event.playerId };

    if (event.type === 'player_committed' || event.type === 'player_flipped') {
        const verb = event.type === 'player_flipped' ? 'flipped to' : 'committed to';
        title = event.destination ? `${event.destination} Transfer Commit` : 'Portal Commit';
        body = `${pos}${event.name}${ratingTag} ${verb} ${event.destination || 'a new school'}${event.origin ? ` from ${event.origin}` : ''}.`;
    } else if (event.type === 'player_withdrawn') {
        title = `${event.name} Withdrew`;
        body = `${pos}${event.name} withdrew from the transfer portal${event.origin ? ` (${event.origin})` : ''}.`;
    } else if (event.type === 'player_decommitted') {
        const from = event.previousDestination;
        title = from ? `${from} Decommitment` : `${event.name} Decommitted`;
        body = `${pos}${event.name}${ratingTag} decommitted${from ? ` from ${from}` : ''} and is back in the transfer portal.`;
    } else {
        title = event.isTopRated && reason === 'top_rated'
            ? 'Top-Rated Portal Entry'
            : (event.origin ? `${event.origin} Portal Entry` : 'New Portal Entry');
        body = `${pos}${event.name}${ratingTag} entered the transfer portal${event.origin ? ` from ${event.origin}` : ''}.`;
    }

    return {
        title,
        body,
        userInfo,
        collapseId: `move:${event.playerId}`
    };
}

/**
 * Collapses >=2 events from one poll cycle into a single grouped push notification
 * so busy January portal bursts don't spam the lock screen.
 */
function formatBatchedMoves(matchedItems, favoriteTeams = null) {
    if (matchedItems.length === 1) {
        return formatSingleMove(matchedItems[0].event, matchedItems[0].reason);
    }

    const events = matchedItems.map(m => m.event);
    // Check if every move touches the same team (e.g., 3 Alabama moves at once)
    const teamCounts = {};
    for (const ev of events) {
        if (ev.destination) teamCounts[ev.destination] = (teamCounts[ev.destination] || 0) + 1;
        if (ev.origin && ev.origin !== ev.destination) {
            teamCounts[ev.origin] = (teamCounts[ev.origin] || 0) + 1;
        }
    }
    const dominantTeams = Object.entries(teamCounts)
        .filter(([, count]) => count === events.length)
        .map(([team]) => team);
    const favSet = favoriteTeams instanceof Set ? favoriteTeams : canonicalTeamSet(favoriteTeams);
    const dominantTeam = dominantTeams.find(team => favSet.has(team)) || dominantTeams[0];

    const names = events.slice(0, 3).map(e => `${e.name} (${e.position})`).join(', ');
    const more = events.length > 3 ? ` +${events.length - 3} more` : '';

    if (dominantTeam) {
        return {
            title: `${dominantTeam}: ${events.length} Portal Moves`,
            body: `${names}${more}.`,
            userInfo: { type: 'team', teamName: dominantTeam },
            collapseId: `team:${dominantTeam}`
        };
    }

    return {
        title: `${events.length} New Portal Moves`,
        body: `${names}${more}.`,
        userInfo: { type: 'following' },
        collapseId: 'portal:batch'
    };
}

/**
 * Decides what to send immediately vs. queue for digest/quiet-hours catch-up for one device.
 */
function routeEventsForDevice({
    device,
    events = [],
    trends = [],
    sentToday = 0,
    now = new Date()
}) {
    const prefs = device.preferences || {};
    if (!prefs.isEnabled) {
        return { immediate: [], queueForDigest: [] };
    }

    const matched = [];
    for (const event of events) {
        const reason = matchesDevice(device, event);
        if (reason) matched.push({ event, reason });
    }

    const favTeams = canonicalTeamSet(device.favoriteTeams);
    const matchedTrends = [];
    if (prefs.trendsEnabled) {
        const favPos = new Set(
            (device.followedPositions || [])
                .filter(p => typeof p === 'string' && p.trim())
                .map(p => positionGroup(p.trim()))
        );
        for (const trend of trends) {
            if (trend.type === 'team_spike' && (favTeams.size === 0 || favTeams.has(trend.team))) {
                matchedTrends.push(trend);
            } else if (trend.type === 'position_run' && (favPos.size === 0 || favPos.has(positionGroup(trend.position)))) {
                matchedTrends.push(trend);
            }
        }
    }

    if (matched.length === 0 && matchedTrends.length === 0) {
        return { immediate: [], queueForDigest: [] };
    }

    const mode = prefs.deliveryMode || 'instant';
    const localHour = localHourInTimeZone(now, prefs.timeZoneIdentifier);
    const quiet = isInQuietHours(prefs, localHour);
    const cap = Number(prefs.dailyCap ?? 5);
    const overCap = cap > 0 && sentToday >= cap;

    if (mode !== 'instant' || quiet || overCap) {
        return {
            immediate: [],
            queueForDigest: matched.map(m => m.event)
        };
    }

    const immediate = [];
    if (matched.length > 0) {
        immediate.push(formatBatchedMoves(matched, favTeams));
    }
    for (const trend of matchedTrends) {
        if (cap > 0 && sentToday + immediate.length >= cap) break;
        immediate.push({
            title: trend.title,
            body: trend.body,
            userInfo: trend.type === 'team_spike'
                ? { type: 'team', teamName: trend.team }
                : { type: 'trend' },
            collapseId: `trend:${trend.type}:${trend.team || trend.position}`
        });
    }

    return { immediate, queueForDigest: [] };
}

/**
 * Formats a Daily or Weekly digest push from queued events.
 */
function buildDigestNotification({ device, queuedEvents = [] }) {
    if (!queuedEvents.length) return null;
    const favTeams = canonicalTeamSet(device.favoriteTeams);
    const watched = watchedPlayerSet(device.watchedPlayers);

    const teamTallies = {};
    const outgoingSeen = new Set();
    let watchedCount = 0;

    for (const ev of queuedEvents) {
        if (watched.has(ev.playerId)) watchedCount += 1;
        if (ev.destination && favTeams.has(ev.destination)) {
            teamTallies[ev.destination] = teamTallies[ev.destination] || { in: 0, out: 0 };
            teamTallies[ev.destination].in += 1;
        }
        if (ev.origin && favTeams.has(ev.origin) &&
            (ev.type === 'player_entered' || ev.type === 'player_committed')) {
            const outKey = ev.playerId ? `${ev.origin}:${ev.playerId}` : null;
            if (!outKey || !outgoingSeen.has(outKey)) {
                if (outKey) outgoingSeen.add(outKey);
                teamTallies[ev.origin] = teamTallies[ev.origin] || { in: 0, out: 0 };
                teamTallies[ev.origin].out += 1;
            }
        }
    }

    const parts = Object.entries(teamTallies)
        .slice(0, 3)
        .map(([team, t]) => `${team}: +${t.in} in, -${t.out} out`);

    if (watchedCount > 0) {
        parts.push(`${watchedCount} watched ${watchedCount === 1 ? 'player' : 'players'} updated`);
    }
    if (parts.length === 0) {
        parts.push(`${queuedEvents.length} portal ${queuedEvents.length === 1 ? 'move' : 'moves'} since your last summary`);
    }

    const isWeekly = device.preferences && device.preferences.deliveryMode === 'weekly_digest';
    return {
        title: isWeekly ? 'Weekly Portal Recap' : 'Daily Portal Digest',
        body: parts.join(' · '),
        userInfo: { type: 'digest' },
        collapseId: isWeekly ? 'digest:weekly' : 'digest:daily'
    };
}

function isDigestDue(device, now = new Date()) {
    const prefs = device.preferences || {};
    if (!prefs.isEnabled) return false;
    const mode = prefs.deliveryMode || 'instant';
    if (mode !== 'daily_digest' && mode !== 'weekly_digest') return false;

    const tz = prefs.timeZoneIdentifier || 'America/Chicago';
    const hour = localHourInTimeZone(now, tz);
    if (hour !== Number(prefs.digestHour ?? 20)) return false;
    if (mode === 'weekly_digest' && localDayOfWeek(now, tz) !== 'Sun') return false;
    return true;
}

/**
 * For instant-mode devices: alerts held back by quiet hours or the daily cap
 * are sent as one catch-up summary once the device is out of quiet hours and
 * under its cap again (checked hourly by the digests job).
 */
function isCatchUpDue(device, { now = new Date(), sentToday = 0 } = {}) {
    const prefs = device.preferences || {};
    if (!prefs.isEnabled) return false;
    if ((prefs.deliveryMode || 'instant') !== 'instant') return false;
    const localHour = localHourInTimeZone(now, prefs.timeZoneIdentifier);
    if (isInQuietHours(prefs, localHour)) return false;
    const cap = Number(prefs.dailyCap ?? 5);
    if (cap > 0 && sentToday >= cap) return false;
    return true;
}

function buildCatchUpNotification({ queuedEvents = [] }) {
    if (!queuedEvents.length) return null;
    const n = queuedEvents.length;
    const names = queuedEvents.slice(0, 3).map(e => e.name).filter(Boolean).join(', ');
    const more = n > 3 ? ` +${n - 3} more` : '';
    return {
        title: `${n} portal ${n === 1 ? 'move' : 'moves'} while you were away`,
        body: names ? `${names}${more}.` : 'Catch up on the moves you follow.',
        userInfo: { type: 'following' },
        collapseId: 'portal:catchup'
    };
}

module.exports = {
    localHourInTimeZone,
    localDateKey,
    localDayOfWeek,
    isInQuietHours,
    matchesDevice,
    formatSingleMove,
    formatBatchedMoves,
    routeEventsForDevice,
    buildDigestNotification,
    isDigestDue,
    isCatchUpDue,
    buildCatchUpNotification
};
