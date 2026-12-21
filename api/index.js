const express = require('express');
const cors = require('cors');

const { fetchFromCFBD, cached, hasFreshCached, cacheLoadedAt, cacheVersion, expireCached, withBudget, keepAlive, isConfigured, getSharedCache } = require('../lib/cfbd');
const crypto = require('crypto');
const { safeDecode, queryString } = require('../lib/params');
const { LEGAL_URLS } = require('../lib/legal');
const { imageConfig } = require('../lib/images');
const { buildTeamDirectory, hydrateTeamDirectory, serializeTeamDirectory } = require('../lib/teams');
const seasons = require('../lib/seasons');
const players = require('../lib/players');
const seasonData = require('../lib/season');
const { groupPlayerStats, mergeAdvancedStats } = require('../lib/playerStats');
const { cacheSecondsFor } = require('../lib/cachePolicy');
const { loadUsage, usageTTL } = require('../lib/cfbdUsage');
const offseason = require('../lib/offseason');
const history = require('../lib/history');
const { RETURNED_TO_TEAM, isKnownReturnee, activeCounts, totalsFor } = require('../lib/transfers');
const { buildCorsOptions, createRateLimiter, checkCronAuth } = require('../lib/security');
const { buildSnapshot } = require('../lib/pushDiff');
const { isPushEnabled, createApnsSender } = require('../lib/apns');
const { DEVICE_ID_RE, validateRegistrationPayload, createPushStore } = require('../lib/pushStore');
const { runPoll, runDigests } = require('../lib/pushJobs');
const { featureFlags } = require('../lib/features');
const { getPlayerArchive } = require('../lib/playerArchive');

const app = express();
app.disable('x-powered-by');
app.use(cors(buildCorsOptions()));
app.use(express.json({ limit: '32kb' }));

let pushStore = createPushStore();

const generalLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: Number(process.env.RATE_LIMIT_MAX) || 120,
    skip: req => req.path === '/health' || req.path === '/api/health'
});
const lookupLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: Number(process.env.SEARCH_RATE_LIMIT_MAX) || 30
});

app.use('/api', generalLimiter);
app.use('/api', (_req, _res, next) => {
    // Non-blocking passive sync from shared L2 cache (0 CFBD calls).
    syncObservedQuotaFromShared().finally(() => next());
});
app.use(['/api/players/search', '/api/player', '/api/career', '/api/matchup', '/api/coach'], lookupLimiter);

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const PORTAL_TTL = 9 * MINUTE;        // transfer feed: fresh for every 10-minute alert poll
const PORTAL_CONSERVE_TTL = 15 * MINUTE;
const SEASON_TTL = 30 * MINUTE;       // records, polls, ratings, team stats around games
const SEASON_CONSERVE_TTL = 4 * HOUR;
const STATS_TTL = 30 * MINUTE;        // per-team player stats and rosters
const STATS_CONSERVE_TTL = 4 * HOUR;
const DIRECTORY_TTL = 24 * HOUR;      // team list and conferences
const ROSTER_INDEX_TTL = 24 * HOUR;   // league-wide roster used for player bios
const PORTAL_BIOS_TTL = 6 * HOUR;     // compact matched-bio map shared across instances
const PLAYER_TTL = 24 * HOUR;         // player search results
const COLD_TTL = 24 * HOUR;           // coaches, recruiting, returning production
const FROZEN_TTL = 7 * 24 * HOUR;     // recruiting classes already signed
const EMPTY_TTL = 12 * HOUR;          // unpublished future datasets wait 12h instead of hammering hourly

// Quota conservation & critical circuit-breaker:
// - At >=85% monthly CFBD usage (`isConservingQuota`), stretches TTLs and skips
//   optional unpublished enrichments.
// - At >=90% monthly CFBD usage (`isQuotaCritical`), protects the final 10% for
//   live Transfer Portal & push updates. Long-tail lookups (player search and
//   careers, coach careers, matchups, past seasons) come from cache first, and
//   a miss may only spend from a daily allowance (`lookupAllowance`).
const QUOTA_CONSERVE_DEFAULT_PERCENT = 85;
const QUOTA_CRITICAL_DEFAULT_PERCENT = 90;
const QUOTA_SYNC_INTERVAL_MS = 5 * MINUTE;
// CFBD calls a day kept back for the live feed, season pages and push polls
// while the quota is critical (about 90 portal loads plus season and roster data).
const QUOTA_LIVE_RESERVE_DEFAULT_PER_DAY = 300;
const DAY_MS = 24 * HOUR;
let observedQuotaPercent = null;
let observedQuota = null; // { remaining, resetsAt } from the same reading
let lastQuotaSyncAt = 0;

function quotaConserveThreshold() {
    const raw = Number(process.env.QUOTA_CONSERVE_PERCENT);
    return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : QUOTA_CONSERVE_DEFAULT_PERCENT;
}

function quotaCriticalThreshold() {
    const raw = Number(process.env.QUOTA_CRITICAL_PERCENT);
    return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : QUOTA_CRITICAL_DEFAULT_PERCENT;
}

function isConservingQuota() {
    const manual = String(process.env.CFBD_CONSERVE_QUOTA || '').trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(manual)) return true;
    if (['false', '0', 'no', 'off'].includes(manual)) return false;
    return observedQuotaPercent !== null && observedQuotaPercent >= quotaConserveThreshold();
}

function isQuotaCritical() {
    const manual = String(process.env.CFBD_CRITICAL_QUOTA || '').trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(manual)) return true;
    if (['false', '0', 'no', 'off'].includes(manual)) return false;
    return observedQuotaPercent !== null && observedQuotaPercent >= quotaCriticalThreshold();
}

function recordObservedQuota(usage) {
    const pct = usage && usage.quota && Number.isFinite(usage.quota.percentUsed)
        ? usage.quota.percentUsed
        : null;
    if (pct !== null) observedQuotaPercent = pct;
    if (usage && usage.quota && Number.isFinite(usage.quota.remaining)) {
        observedQuota = { remaining: usage.quota.remaining, resetsAt: Date.parse(usage.quota.resetsAt) };
    }
}

function liveReservePerDay() {
    const raw = Number(process.env.QUOTA_LIVE_RESERVE_PER_DAY);
    return Number.isFinite(raw) && raw >= 0 && process.env.QUOTA_LIVE_RESERVE_PER_DAY ? raw : QUOTA_LIVE_RESERVE_DEFAULT_PER_DAY;
}

// How many CFBD calls today may go to long-tail lookups while the quota is
// critical: what is left after holding back the live reserve for every day
// until the reset, split evenly over those days. 0 when the quota is unknown.
function lookupAllowance(now = Date.now()) {
    if (!observedQuota) return 0;
    const today = new Date(now);
    const resetsAt = Number.isFinite(observedQuota.resetsAt) && observedQuota.resetsAt > now
        ? observedQuota.resetsAt
        : Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1);
    const days = Math.max(1, Math.ceil((resetsAt - now) / DAY_MS));
    return Math.max(0, Math.floor((observedQuota.remaining - liveReservePerDay() * days) / days));
}

// Takes `cost` calls from today's shared allowance. False (serve cache only)
// when it is used up, or when there is no shared store to count in.
async function spendLookupAllowance(cost) {
    const allowance = lookupAllowance();
    if (allowance < cost) return false;
    const shared = getSharedCache();
    if (!shared || !shared.enabled) return false;
    const day = new Date().toISOString().slice(0, 10);
    return shared.spend(`lookupAllowance:${day}`, cost, allowance, 2 * 24 * 3600);
}

// Passively syncs observed monthly CFBD quota from the shared Upstash L2 cache
// (0 CFBD calls) so cold serverless instances honor conservation/critical modes
// even if nobody hits /api/health on that instance.
async function syncObservedQuotaFromShared() {
    const now = Date.now();
    if (now - lastQuotaSyncAt < QUOTA_SYNC_INTERVAL_MS) return;
    lastQuotaSyncAt = now;
    const shared = getSharedCache();
    if (!shared || !shared.enabled) return;
    const remote = await shared.get('cfbd:usage').catch(() => null);
    if (remote && remote.value) recordObservedQuota(remote.value);
}

const effectivePortalTTL = () => (isConservingQuota() ? PORTAL_CONSERVE_TTL : PORTAL_TTL);
const effectiveSeasonTTL = () => (isConservingQuota() ? SEASON_CONSERVE_TTL : SEASON_TTL);
const effectiveStatsTTL = () => (isConservingQuota() ? STATS_CONSERVE_TTL : STATS_TTL);
const portalEdgeSeconds = () => (isConservingQuota() ? 900 : 300);

// CDN cache lengths ([s-maxage, stale-while-revalidate] in seconds).
const SEASON_EDGE = [3600, 24 * 3600];               // the season in progress
const FROZEN_EDGE = [7 * 24 * 3600, 30 * 24 * 3600]; // completed seasons, past brackets
const LIVE_EDGE = [900, 3600];                       // a playoff bracket being played

// Cache entries keyed by user input or high-cardinality per-team/year lookups
// go in the `user` pool so they can never evict shared core datasets.
const SHARED_CORE = { shared: true };
const USER_POOL = { pool: 'user', shared: true };
// `cost` is how many CFBD calls the loader makes.
const userPoolOptions = (cacheOnly = isQuotaCritical(), cost = 1) => (cacheOnly
    ? { ...USER_POOL, cacheOnly: true, allowLoad: () => spendLookupAllowance(cost) }
    : USER_POOL);

// CFBD's transfer portal data starts with the 2021 cycle.
const FIRST_PORTAL_CYCLE = 2021;

// The target cycle becomes the default once the source lists this many entries.
const PORTAL_MIN_ENTRIES = Number(process.env.PORTAL_MIN_ENTRIES) || 25;

// How long /api/transfers waits for the league-wide roster before answering
// without player bios (they are added on a later request once it has loaded).
const ENRICH_BUDGET_MS = 7000;

// Minimum gap between forced refreshes via POST /api/refresh.
const REFRESH_COOLDOWN_MS = MINUTE;
let lastForcedRefresh = 0;

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

// Lets Vercel's CDN answer repeat requests without running this function.
function edgeCache(res, seconds, staleSeconds = seconds * 12) {
    res.set('Cache-Control', `public, s-maxage=${seconds}, stale-while-revalidate=${staleSeconds}`);
}

function convertRatingToScale(rating) {
    // CFBD returns rating as 0-1 decimal, convert to 0-100 scale
    if (!rating) return null;
    return Math.round(rating * 100);
}

// Same as edgeCache, but a degraded answer (a fallback, or data left out
// because CFBD failed) gets a short cache so the CDN retries soon.
function edgeCacheFor(res, degraded, seconds, staleSeconds) {
    const cache = cacheSecondsFor(degraded, seconds, staleSeconds);
    edgeCache(res, cache.seconds, cache.stale);
}

// The detail goes to the server log only; clients get the generic message.
// A CFBD failure or timeout (`error.upstream`, set by fetchFromCFBD) is a 503
// with Retry-After so clients and the CDN treat it as temporary; anything else
// is a 500. Neither is cached.
const UPSTREAM_RETRY_AFTER_SECONDS = 30;
const isUpstream = error => !!(error && error.upstream);
function sendError(res, where, error, message) {
    res.set('Cache-Control', 'no-store');
    if (error && error.code === 'QUOTA_CIRCUIT_OPEN') {
        res.set('Retry-After', '300');
        return res.status(503).json({
            error: 'Temporarily paused to preserve live Transfer Portal updates.',
            quotaLimited: true
        });
    }
    if (isUpstream(error)) {
        console.error(`Upstream (CFBD) failure in ${where}:`, error);
        res.set('Retry-After', String(UPSTREAM_RETRY_AFTER_SECONDS));
        return res.status(503).json({ error: message });
    }
    console.error(`Error in ${where}:`, error);
    res.status(500).json({ error: message });
}

// ═══════════════════════════════════════════════════════════════════════════════
// DATA LOADERS
// ═══════════════════════════════════════════════════════════════════════════════

// Team list for a season, straight from CFBD so conferences and new FBS
// members are always current. Falls back to the built-in list if CFBD fails.
// Clamps future portal-cycle years (e.g. 2027 in Dec 2026) to the current
// football season so we never waste an empty `/teams/fbs?year=2027` call.
async function getDirectory(year) {
    const directoryYear = Math.min(year, seasons.footballSeasonYear());
    try {
        return await cached(`directory:${directoryYear}`, DIRECTORY_TTL, async () => {
            let rows = await fetchFromCFBD(`/teams/fbs?year=${directoryYear}`);
            if (!Array.isArray(rows) || rows.length === 0) {
                // A season CFBD has not published yet: use the one before it.
                rows = await fetchFromCFBD(`/teams/fbs?year=${directoryYear - 1}`);
            }
            if (!Array.isArray(rows) || rows.length === 0) {
                throw new Error(`CFBD returned no FBS teams for ${directoryYear}`);
            }
            return buildTeamDirectory(rows);
        }, {
            shared: true,
            serialize: serializeTeamDirectory,
            deserialize: hydrateTeamDirectory
        });
    } catch (error) {
        console.warn(`⚠️ Using built-in team list for ${directoryYear}: ${error.message}`);
        return buildTeamDirectory([]);
    }
}

// The name CFBD knows a team by (this API calls Florida Atlantic "FAU", etc.).
function cfbdSchool(directory, team) {
    const info = directory.teams[team];
    return info ? info.school : team;
}

function loadPortalRows(year, { forceReload = false } = {}) {
    const ttl = year < seasons.targetPortalCycle() ? COLD_TTL : effectivePortalTTL();
    return cached(
        `portal:${year}`,
        ttl,
        async () => {
            const rows = await fetchFromCFBD(`/player/portal?year=${year}`);
            // CFBD sometimes answers 200 with an empty list. Once a cycle has
            // opened that is a failed call, not an empty portal.
            if ((!Array.isArray(rows) || rows.length === 0) && await hasCycleOpened(year)) {
                const error = new Error(`CFBD returned no portal entries for ${year}`);
                error.upstream = true;
                throw error;
            }
            return rows;
        },
        forceReload ? { ...SHARED_CORE, forceReload: true } : SHARED_CORE
    );
}

// Remembers, across instances, that a cycle has reached PORTAL_MIN_ENTRIES.
const CYCLE_OPEN_TTL = 300 * 24 * HOUR;
const cycleOpenKey = year => `cycleOpen:${year}`;
function rememberCycleOpen(year) {
    return cached(cycleOpenKey(year), CYCLE_OPEN_TTL, async () => true, SHARED_CORE);
}

function hasCycleOpened(year) {
    return cached(cycleOpenKey(year), CYCLE_OPEN_TTL, async () => true, { ...SHARED_CORE, cacheOnly: true })
        .catch(() => false);
}

// Used only when the cycle can't be checked: it opened earlier, or it is past
// the point in the year (December to July) when every cycle has opened.
async function isCycleKnownOpen(year, now) {
    return now.getTime() >= Date.UTC(year - 1, 11, 1) || hasCycleOpened(year);
}

// Which portal cycle to serve by default, and what state each cycle is in.
async function resolveCycles(now = new Date(), { forceReload = false } = {}) {
    const target = seasons.targetPortalCycle(now);
    let targetEntries = 0;
    let degraded = false;
    try {
        const rows = await loadPortalRows(target, { forceReload });
        targetEntries = Array.isArray(rows) ? rows.length : 0;
        if (targetEntries >= PORTAL_MIN_ENTRIES) await rememberCycleOpen(target);
    } catch (error) {
        degraded = true;
        console.warn(`⚠️ Could not check the ${target} cycle: ${error.message}`);
        // A cycle that has opened stays open. Falling back to last year's would
        // show every player as already transferred, so keep the target and let
        // the feed itself fail: the apps then keep showing their saved copy.
        if (await isCycleKnownOpen(target, now)) targetEntries = PORTAL_MIN_ENTRIES;
    }
    const context = { target, targetEntries, minEntries: PORTAL_MIN_ENTRIES };
    return {
        ...context,
        // True when CFBD failed and the default cycle is a guess; responses
        // built on it get a short cache.
        degraded,
        defaultCycle: seasons.chooseDefaultCycle(context),
        statusOf: year => seasons.cycleStatus(year, context)
    };
}

// League-wide roster for one season, indexed by team and name. Large (about
// 30,000 players), so it is loaded once and kept for a day.
function getRosterIndex(season) {
    return cached(`rosterIndex:${season}`, ROSTER_INDEX_TTL, async () => {
        const directory = await getDirectory(season);
        const roster = await fetchFromCFBD(`/roster?year=${season}`, { timeoutMs: 25000, priority: 'low' });
        if (!Array.isArray(roster) || roster.length === 0) {
            throw new Error(`CFBD returned no roster for ${season}`);
        }
        return players.buildRosterIndex(roster, directory.canonical);
    });
}

// Where one portal row goes and what state it is in. CFBD's "eligibility"
// field is the portal STATUS (Immediate / Withdrawn / TBD / PendingAppeal),
// not a class year: a withdrawal wins, otherwise a destination means
// committed, otherwise the player is still in the portal. A row whose
// destination is the school they left is a player who went back: withdrawn,
// and not an incoming transfer.
function classifyTransfer(transfer, directory, year) {
    const fromTeam = directory.canonical(transfer.origin);
    let toTeam = directory.canonical(transfer.destination);
    const playerName = [transfer.firstName, transfer.lastName].filter(Boolean).join(' ').trim() || 'Unknown';

    let status;
    if (transfer.eligibility === 'Withdrawn') {
        status = 'Withdrawn';
        toTeam = null;
    } else if (fromTeam && toTeam && fromTeam === toTeam) {
        status = 'Withdrawn';
        toTeam = null;
    } else if (toTeam) {
        status = 'Committed';
    } else {
        status = 'Entered';
    }

    // Manual correction for players CFBD never flagged as returned.
    if (isKnownReturnee(playerName, fromTeam, year)) {
        status = 'Withdrawn';
        toTeam = null;
    }
    return { fromTeam, toTeam, playerName, status };
}

// A completed cycle no longer changes, so it is kept for a day.
function transfersTTL(year) {
    return year < seasons.targetPortalCycle() ? COLD_TTL : effectivePortalTTL();
}

function bioCacheKey(fromTeam, transfer) {
    return `${fromTeam || ''}|${transfer.firstName || ''}|${transfer.lastName || ''}|${transfer.position || ''}`;
}

// Compact bio map for one cycle's portal entries, shared across serverless
// instances for 6h (24h under quota conservation or completed cycles) so cold
// instances don't re-download the 30,000-row CFBD /roster on every refresh.
async function resolvePortalBios(year, safeRows, directory, { forceReload = false } = {}) {
    const rosterSeason = year - 1;
    const mapFromRoster = rosterIndex => {
        const bios = {};
        for (const transfer of safeRows) {
            const fromTeam = directory.canonical(transfer.origin);
            const rosterRow = players.matchRosterPlayer(rosterIndex, fromTeam, transfer);
            if (rosterRow) {
                bios[bioCacheKey(fromTeam, transfer)] = players.bioFromRoster(rosterRow, rosterSeason);
            }
        }
        return bios;
    };

    const ttl = (year < seasons.targetPortalCycle() || isConservingQuota()) ? COLD_TTL : PORTAL_BIOS_TTL;
    const biosKey = `portalBios:${year}`;
    if (hasFreshCached(`rosterIndex:${rosterSeason}`)) {
        const rosterIndex = await getRosterIndex(rosterSeason).catch(() => null);
        if (rosterIndex) {
            const fresh = { included: true, bios: mapFromRoster(rosterIndex) };
            // Keep L1 + shared L2 portalBios warm so cold instances reuse bios without /roster.
            if (forceReload || !hasFreshCached(biosKey)) {
                await cached(biosKey, ttl, async () => fresh, {
                    shared: true,
                    sharedTtl: ttl,
                    forceReload: true
                }).catch(() => {});
            }
            return fresh;
        }
    }

    try {
        const result = await cached(biosKey, r => (r && r.included ? ttl : 30 * 1000), async () => {
            const rosterIndex = await withBudget(
                getRosterIndex(rosterSeason).catch(error => {
                    console.warn(`⚠️ No roster index for ${rosterSeason}: ${error.message}`);
                    return null;
                }),
                ENRICH_BUDGET_MS,
                null
            );
            if (!rosterIndex) return { included: false, bios: {} };
            return { included: true, bios: mapFromRoster(rosterIndex) };
        }, {
            shared: true,
            sharedTtl: r => (r && r.included ? ttl : 0),
            ...(forceReload ? { forceReload: true } : {})
        });
        return result || { included: false, bios: {} };
    } catch (error) {
        console.warn(`⚠️ Could not load portal bios for ${year}: ${error.message}`);
        return { included: false, bios: {} };
    }
}

function assembleTransfers(year, safeRows, directory, { included = false, bios = {} } = {}) {
    const teams = {};
    const teamEntry = name => {
        if (!teams[name]) teams[name] = { playersOut: [], playersIn: [] };
        return teams[name];
    };

    const nonFbsEntries = [];
    let matched = 0;
    let latestEntryDate = null;

    for (const transfer of safeRows) {
        const { fromTeam, toTeam, playerName, status } = classifyTransfer(transfer, directory, year);
        const bio = included ? (bios[bioCacheKey(fromTeam, transfer)] || null) : null;
        if (bio) matched += 1;

        if (transfer.transferDate && (!latestEntryDate || transfer.transferDate > latestEntryDate)) {
            latestEntryDate = transfer.transferDate;
        }

        const playerData = {
            name: playerName,
            firstName: transfer.firstName,
            lastName: transfer.lastName,
            position: transfer.position || 'Unknown',
            rating: convertRatingToScale(transfer.rating),
            stars: transfer.stars,
            year: null, // CFBD has no reliable class year (see lib/players.js)
            transferDate: transfer.transferDate,
            status: status,
            origin: fromTeam,
            careerHistory: [], // Fetched lazily when viewing player
            playerId: bio ? bio.playerId : null,
            bio: bio
        };

        const fromFbs = !!fromTeam && directory.isFbs(fromTeam);
        const toFbs = !!toTeam && directory.isFbs(toTeam);
        if (fromFbs) {
            teamEntry(fromTeam).playersOut.push({ ...playerData, from: null, destination: toTeam });
        }
        if (toFbs) {
            teamEntry(toTeam).playersIn.push({ ...playerData, from: fromTeam, destination: null });
        }
        // Neither school is FBS (FCS, D2, D3, JUCO): kept out of `teams` so every
        // team list and count stays FBS-only. A row with no origin has no stable
        // player identity (`<origin>-<name>`), so it is left out.
        if (!fromFbs && !toFbs && fromTeam) {
            nonFbsEntries.push({ ...playerData, from: null, destination: toTeam });
        }
    }

    return {
        year,
        teams,
        nonFbsEntries,
        entries: safeRows.length,
        latestEntryDate,
        enriched: included,
        matched,
        loadedAt: Date.now()
    };
}

// Transfer feed for one cycle, organised by team (with roster bios).
function getTransfers(year, { forceReload = false, forceReloadPortal = false } = {}) {
    const fullTTL = transfersTTL(year);
    return cached(`transfers:${year}`, result => (result.enriched ? fullTTL : 30 * 1000), async () => {
        const [rows, directory] = await Promise.all([
            loadPortalRows(year, { forceReload: forceReloadPortal }),
            getDirectory(year)
        ]);
        const safeRows = Array.isArray(rows) ? rows : [];
        const bioResult = await resolvePortalBios(year, safeRows, directory, { forceReload });
        const built = assembleTransfers(year, safeRows, directory, bioResult);
        console.log(`✅ Processed ${safeRows.length} transfers for ${Object.keys(built.teams).length} teams (${built.matched} with bios)`);
        return built;
    }, {
        shared: true,
        sharedTtl: result => (result.enriched ? fullTTL : 0),
        ...(forceReload ? { forceReload: true } : {})
    });
}

// Lightweight transfer dataset for /api/push/poll: builds the exact same team
// and non-FBS lists without touching the 30,000-row /roster endpoint (snapshot
// diffing never reads player bios).
async function getTransfersForPoll(year) {
    const [rows, directory] = await Promise.all([loadPortalRows(year), getDirectory(year)]);
    const safeRows = Array.isArray(rows) ? rows : [];
    return assembleTransfers(year, safeRows, directory, { included: false, bios: {} });
}

// Per-team portal counts for one cycle, built from the portal feed alone. The
// season pages only need counts and ratings, so this never waits on (or
// downloads) the 30,000-row roster that /api/transfers uses for bios.
function getPortalSummary(year, { forceReload = false } = {}) {
    return cached(`portalSummary:${year}`, transfersTTL(year), async () => {
        const [rows, directory] = await Promise.all([loadPortalRows(year), getDirectory(year)]);
        const teams = {};
        const teamEntry = name => {
            if (!teams[name]) teams[name] = { playersOut: [], playersIn: [] };
            return teams[name];
        };
        for (const transfer of Array.isArray(rows) ? rows : []) {
            const { fromTeam, toTeam, status } = classifyTransfer(transfer, directory, year);
            const entry = { status, rating: convertRatingToScale(transfer.rating) };
            if (fromTeam && directory.isFbs(fromTeam)) teamEntry(fromTeam).playersOut.push(entry);
            if (toTeam && directory.isFbs(toTeam)) teamEntry(toTeam).playersIn.push(entry);
        }
        return portalSummaryByTeam({ year, teams });
    }, forceReload ? { ...SHARED_CORE, forceReload: true } : SHARED_CORE);
}

// Portal activity per team, for the season summary.
function portalSummaryByTeam(transfers) {
    const summary = {};
    for (const [team, data] of Object.entries(transfers.teams)) {
        const incoming = data.playersIn.filter(p => p.status !== 'Withdrawn');
        const outgoing = data.playersOut.filter(p => p.status !== 'Withdrawn');
        const rated = incoming.filter(p => p.rating != null);
        summary[team] = {
            cycle: transfers.year,
            in: incoming.length,
            out: outgoing.length,
            net: incoming.length - outgoing.length,
            averageIncomingRating: rated.length
                ? Math.round(rated.reduce((sum, p) => sum + p.rating, 0) / rated.length * 10) / 10
                : null
        };
    }
    return summary;
}

// Records, polls, ratings, team stats and games for one season, combined.
// `model.incomplete` is true when any CFBD call failed; such a model is never
// given the long cache a completed season otherwise gets.
const SEASON_MODEL_CALLS = 10;
function getSeasonModel(year) {
    const keep = model => {
        if (model.incomplete) return 2 * MINUTE;
        if (year < seasons.footballSeasonYear()) return COLD_TTL;
        // Records and ratings only move when games are played.
        return seasonData.hasGamesAround(model.games) ? effectiveSeasonTTL() : SEASON_CONSERVE_TTL;
    };
    return cached(`season:${year}`, keep, async () => {
        const directory = await getDirectory(year);
        let failures = 0;
        const load = (endpoint, options) => fetchFromCFBD(endpoint, options).catch(error => {
            failures += 1;
            console.warn(`⚠️ ${endpoint} unavailable: ${error.message}`);
            return null;
        });
        const both = async endpoint => {
            const [regular, postseason] = await Promise.all([
                load(`${endpoint}&seasonType=regular`),
                load(`${endpoint}&seasonType=postseason`)
            ]);
            if (!regular && !postseason) return null;
            return [...(regular || []), ...(postseason || [])];
        };

        const [records, rankings, sp, fpi, elo, talent, teamStats, games] = await Promise.all([
            load(`/records?year=${year}`),
            both(`/rankings?year=${year}`),
            load(`/ratings/sp?year=${year}`),
            load(`/ratings/fpi?year=${year}`),
            load(`/ratings/elo?year=${year}`),
            load(`/talent?year=${year}`),
            load(`/stats/season?year=${year}`),
            both(`/games?year=${year}&classification=fbs`)
        ]);

        const datasets = { records, rankings, sp, fpi, elo, talent, teamStats, games };
        if (Object.values(datasets).every(rows => !rows)) {
            const error = new Error(`No season data available from CFBD for ${year}`);
            // Every call failed: an outage (503), not a bug.
            error.upstream = failures > 0;
            throw error;
        }
        const model = seasonData.buildSeasonModel(year, directory, datasets);
        model.incomplete = failures > 0 || directory.source !== 'cfbd';
        return model;
    }, {
        shared: true,
        cacheOnly: year < seasons.footballSeasonYear() && isQuotaCritical(),
        allowLoad: () => spendLookupAllowance(SEASON_MODEL_CALLS),
        serialize: seasonData.serializeSeasonModel,
        deserialize: async wire => seasonData.deserializeSeasonModel(wire, await getDirectory(year)),
        sharedTtl: model => (model.incomplete ? 0 : keep(model))
    });
}

// The portal cycle that follows a season, summarised by team. A completed
// season always pairs with the cycle after it (the 2024 season with the 2025
// cycle); the season in progress uses the cycle being served now. Seasons
// before CFBD's portal data have none (not a failure).
async function portalForSeason(year) {
    if (year < seasons.footballSeasonYear()) {
        const cycle = year + 1;
        if (cycle < FIRST_PORTAL_CYCLE) return { cycle: null, byTeam: null, degraded: false };
        return { cycle, byTeam: await getPortalSummary(cycle), degraded: false };
    }
    const cycles = await resolveCycles();
    return {
        cycle: cycles.defaultCycle,
        byTeam: await getPortalSummary(cycles.defaultCycle),
        degraded: cycles.degraded
    };
}

// Season-based answers: a completed season with everything loaded is frozen
// at the CDN for a week; the season in progress for an hour; degraded ones
// for a minute.
function seasonEdgeCache(res, year, model, degraded) {
    const isDegraded = degraded || !!model.incomplete || (!!model.directory && model.directory.source !== 'cfbd');
    const frozen = year < seasons.footballSeasonYear() && !isDegraded;
    edgeCacheFor(res, isDegraded, ...(frozen ? FROZEN_EDGE : SEASON_EDGE));
}

async function getTeamPlayerStats(directory, team, year) {
    const saved = await getPlayerArchive().teamStats(cfbdSchool(directory, team), year, seasons.footballSeasonYear());
    if (saved) return saved.map(player => ({ ...player, team }));
    const ttl = year < seasons.footballSeasonYear() ? FROZEN_TTL : effectiveStatsTTL();
    return cached(`playerStats:${team}:${year}`, ttl, async () => {
        const school = cfbdSchool(directory, team);
        const rows = await fetchFromCFBD(`/stats/player/season?team=${encodeURIComponent(school)}&year=${year}`);
        return groupPlayerStats(rows, team, year);
    }, userPoolOptions());
}

// ── Offseason loaders (Phase 2) ──────────────────────────────────────────────
// Each is cached for a day in memory (an empty answer for an hour) and is
// attached to responses with optional(), so a slow or failed load leaves the
// field null and marks the response degraded instead of failing it.

const isEmpty = value => value == null ||
    (Array.isArray(value) ? value.length === 0 : typeof value === 'object' && Object.keys(value).length === 0);
const coldTTL = value => (isEmpty(value) ? EMPTY_TTL : COLD_TTL);

// Optional enrichments on /api/team and /api/season must not push those past
// the website's 10 s fetch timeout; a cold load that misses this keeps running
// and is in the cache for the next request.
const ENRICH_MS = 5000;

// Resolves to { value, ok } within `ms`; a failure or a timeout gives ok: false.
async function optional(promise, ms, label) {
    const FAILED = Symbol('failed');
    const value = await withBudget(Promise.resolve(promise).catch(error => {
        console.warn(`⚠️ ${label} unavailable: ${error.message}`);
        return FAILED;
    }), ms, FAILED);
    return value === FAILED ? { value: null, ok: false } : { value, ok: true };
}

// The high-school class signing during a football season (class of 2027 in
// the 2026 season).
function currentClassYear(now = new Date()) {
    return seasons.footballSeasonYear(now) + 1;
}

// Every head coach a team has had, with their seasons at that school.
function getTeamCoaches(directory, team) {
    const school = cfbdSchool(directory, team);
    return cached(`coaches:${team}`, coldTTL, () => fetchFromCFBD(`/coaches?team=${encodeURIComponent(school)}`), userPoolOptions());
}

// FBS head coaches this season and last, to find a coach by id.
function getCoachIndex(season) {
    return cached(`coachIndex:${season}`, coldTTL, () =>
        fetchFromCFBD(`/coaches?minYear=${season - 1}&maxYear=${season}`, { timeoutMs: 15000 }), SHARED_CORE);
}

// One class of high-school recruits, trimmed to the fields served. A class
// that has already signed changes rarely and is kept for a week. The full
// class is a large CFBD answer that can take over 15 s on a cold call, so it
// gets 25 s and one retry on timeout (within the 60 s maxDuration).
const RECRUITS_TIMEOUT_MS = 25000;
function getRecruits(year) {
    const keep = year < currentClassYear() ? FROZEN_TTL : COLD_TTL;
    return cached(`recruits:${year}`, rows => (rows.length ? keep : EMPTY_TTL), async () => {
        const directory = await getDirectory(seasons.footballSeasonYear());
        const rows = await fetchFromCFBD(`/recruiting/players?year=${year}&classification=HighSchool`, {
            timeoutMs: RECRUITS_TIMEOUT_MS,
            timeoutRetries: 1,
            priority: 'low'
        });
        return (Array.isArray(rows) ? rows : []).map(row => offseason.slimRecruit(row, directory.canonical));
    }, SHARED_CORE);
}

// CFBD's team class rankings; empty until a class has signed.
function getRecruitingRankings(year) {
    return cached(`recruitRankings:${year}`, coldTTL, async () => {
        const directory = await getDirectory(seasons.footballSeasonYear());
        const rows = await fetchFromCFBD(`/recruiting/teams?year=${year}`);
        return (Array.isArray(rows) ? rows : []).map(row => ({ ...row, team: directory.canonical(row.team) }));
    }, SHARED_CORE);
}

// Recruits plus the team table for a class. Rankings are optional: without
// them teams are ordered by average rating (`rankingSource: 'averageRating'`).
async function getRecruitingClass(year, directory) {
    const [recruits, rankings] = await Promise.all([
        getRecruits(year),
        optional(getRecruitingRankings(year), 4000, `recruiting rankings ${year}`)
    ]);
    const classes = offseason.recruitingClasses(recruits, rankings.value, name => directory.isFbs(name));
    return { recruits, classes, degraded: !rankings.ok };
}

// Share of last season's production each team has back, ranked nationally.
// Team names are matched with the directory given (or the current season's),
// so asking for next season never loads a directory CFBD hasn't published.
function getReturning(year, directory = null) {
    return cached(`returning:${year}`, coldTTL, async () => {
        if (!directory) directory = await getDirectory(seasons.footballSeasonYear());
        const rows = await fetchFromCFBD(`/player/returning?year=${year}`);
        return offseason.rankReturning(offseason.returningByTeam(rows, directory.canonical));
    }, SHARED_CORE);
}

// Longest player name or search accepted.
const MAX_NAME_LENGTH = 60;

// A name with at least three letters once punctuation and suffixes are
// dropped, so "..." or "Jr." never reaches CFBD or shares a cache entry.
function usableName(name) {
    return players.normalizeName(name).replace(/ /g, '').length >= 3;
}

async function searchPlayers(name) {
    return await getPlayerArchive().search(name, seasons.footballSeasonYear()) || searchPlayersLive(name);
}

function searchPlayersLive(name) {
    const key = players.normalizeName(name);
    return cached(`playerSearch:${key}`, PLAYER_TTL, () =>
        fetchFromCFBD(`/player/search?searchTerm=${encodeURIComponent(key)}`, { timeoutMs: 15000 }),
    userPoolOptions());
}

// Player search limited to one season's rosters (the current players).
async function searchPlayersInSeason(term, year) {
    const saved = await getPlayerArchive().search(term, year, { currentOnly: true });
    if (saved) return saved;
    const key = players.normalizeName(term);
    return cached(`playerSearch:${year}:${key}`, PLAYER_TTL, () =>
        fetchFromCFBD(`/player/search?searchTerm=${encodeURIComponent(key)}&year=${year}`, { timeoutMs: 15000 }),
    userPoolOptions());
}

// ═══════════════════════════════════════════════════════════════════════════════
// API ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// Legal pages: the policy and terms live on the website. The iOS app links
// here, so these routes stay and send people on.
app.get('/legal/terms', (req, res) => {
    edgeCache(res, 3600);
    res.redirect(302, LEGAL_URLS.terms);
});

app.get('/legal/privacy', (req, res) => {
    edgeCache(res, 3600);
    res.redirect(302, LEGAL_URLS.privacy);
});

// Index
app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Transfer Portal API',
        version: '2.0.0',
        endpoints: [
            'GET /api/seasons - Current football season and portal cycles',
            'GET /api/transfers - Transfer portal entries by team (?year= for a specific cycle)',
            'GET /api/transfers/:team - Transfer data for one team',
            'GET /api/data-quality - Feed coverage diagnostics',
            'GET /api/teams - FBS teams with conference, colors and logos',
            'GET /api/season - Records, standings, polls, ratings and headline stats for every team',
            'GET /api/team/:team - One team: record, standing, ratings, ranked stats, schedule',
            'GET /api/player?name=&team= - Player bio, career, season stats, recruiting and draft',
            'GET /api/players/search?q= - Find any player by name (current players first)',
            'GET /api/stats/:team - Player season stats for a team',
            'GET /api/advanced-stats/:team - Player PPA and usage for a team',
            'GET /api/roster/:team - Team roster',
            'GET /api/recruiting?year= - High-school class for every FBS team, plus the top recruits',
            'GET /api/recruiting/:team?year= - One team\'s high-school class',
            'GET /api/coach/:id?team= - A head coach\'s career',
            'GET /api/matchup?team1=&team2= - All-time series between two FBS teams',
            'GET /api/playoffs?year= - College Football Playoff bracket for a season',
            'GET /api/team/:team/conferences - A team\'s conference history',
            'GET /api/draft/:team - NFL draft picks from a school, by year',
            'GET /api/career/:playerName?team= - Career history (legacy shape)',
            'GET /api/health - Health check with cache status and CFBD monthly quota'
        ]
    });
});

// Health check with cache info
app.get('/api/health', async (req, res) => {
    const now = new Date();
    const target = seasons.targetPortalCycle(now);
    const loadedAt = cacheLoadedAt(`transfers:${target}`) || cacheLoadedAt(`transfers:${target - 1}`);

    // CFBD quota: cached 15 minutes (5 minutes when half of it failed). Health
    // still answers if CFBD is slow or down; `cfbd.error` says so.
    let cfbd = null;
    if (isConfigured()) {
        try {
            cfbd = await withBudget(cached('cfbd:usage', usageTTL, () => loadUsage(fetchFromCFBD), SHARED_CORE), 9000);
            if (!cfbd) cfbd = { error: 'CFBD usage timed out' };
            else recordObservedQuota(cfbd);
        } catch (error) {
            console.warn(`⚠️ CFBD usage unavailable: ${error.message}`);
            cfbd = { error: 'CFBD usage unavailable' };
        }
    }

    res.set('Cache-Control', 'no-store');
    res.json({
        status: 'ok',
        cache: {
            hasData: !!loadedAt,
            ageSeconds: loadedAt ? Math.round((Date.now() - loadedAt) / 1000) : null
        },
        footballSeason: seasons.footballSeasonYear(now),
        targetPortalCycle: target,
        cfbdConfigured: isConfigured(),
        quotaConservation: isConservingQuota(),
        quotaCritical: isQuotaCritical(),
        lookupAllowanceToday: isQuotaCritical() ? lookupAllowance() : null,
        savedPlayers: await getPlayerArchive().status(seasons.footballSeasonYear(now)),
        cfbd
    });
});

// What "now" is: the football season in progress (or just finished) and the
// state of each portal cycle. The app uses this to label data correctly.
app.get('/api/seasons', async (req, res) => {
    try {
        const now = new Date();
        const cycles = await resolveCycles(now);

        let incomplete = cycles.degraded;
        const describe = async year => {
            let entries = null;
            let latestEntryDate = null;
            try {
                const rows = await loadPortalRows(year);
                entries = rows.length;
                for (const row of rows) {
                    if (row.transferDate && (!latestEntryDate || row.transferDate > latestEntryDate)) {
                        latestEntryDate = row.transferDate;
                    }
                }
            } catch (error) {
                incomplete = true;
                console.warn(`⚠️ Could not describe the ${year} cycle: ${error.message}`);
            }
            return { year, status: cycles.statusOf(year), entries, latestEntryDate, isDefault: year === cycles.defaultCycle };
        };

        const portalCycles = await Promise.all([cycles.target, cycles.target - 1].map(describe));
        edgeCacheFor(res, incomplete, 300);
        res.json({
            footballSeason: seasons.footballSeasonYear(now),
            statsYears: seasons.statsYears(now),
            defaultPortalCycle: cycles.defaultCycle,
            targetPortalCycle: cycles.target,
            minEntriesToSwitch: PORTAL_MIN_ENTRIES,
            portalCycles,
            images: imageConfig(),
            features: featureFlags()
        });
    } catch (error) {
        sendError(res, '/api/seasons', error, 'Failed to resolve seasons');
    }
});

// Available years (iOS stats/year picker expects { years: [Int] })
app.get('/api/years', (req, res) => {
    edgeCache(res, 3600);
    res.json({ years: seasons.statsYears() });
});

// List all teams
app.get('/api/teams', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, seasons.footballSeasonYear());
        const directory = await getDirectory(year);
        // The built-in list is a fallback; do not let the CDN hold it for long.
        edgeCacheFor(res, directory.source !== 'cfbd', 3600);
        const images = imageConfig();
        const teamsList = directory.names.map(name => {
            const team = directory.teams[name];
            return images.teamLogos ? team : { ...team, logo: null, logoDark: null };
        });
        res.json({
            season: year,
            count: directory.names.length,
            source: directory.source,
            images,
            features: featureFlags(),
            teams: teamsList
        });
    } catch (error) {
        sendError(res, '/api/teams', error, 'Failed to list teams');
    }
});

// Get all transfers (main endpoint for iOS app)
app.get('/api/transfers', async (req, res) => {
    try {
        const cycles = await resolveCycles();
        const year = seasons.parseYear(req.query.year, cycles.defaultCycle);
        const transfers = await getTransfers(year);

        // Totals leave out withdrawn players (the lists still carry them).
        const totals = totalsFor(transfers.teams);

        edgeCacheFor(res, !transfers.enriched || cycles.degraded, portalEdgeSeconds(), 3600);
        res.json({
            teams: transfers.teams,
            // Added in 2.1: portal players outside FBS on both ends. Optional for clients;
            // `teams` and every total stay FBS-only.
            nonFbsEntries: transfers.nonFbsEntries || [],
            totalPlayers: totals.totalPlayers,
            totalMovement: totals.totalMovement,
            lastUpdated: new Date(transfers.loadedAt).toISOString(),
            season: year,
            cycle: {
                year,
                status: cycles.statusOf(year),
                isDefault: year === cycles.defaultCycle,
                entries: transfers.entries,
                latestEntryDate: transfers.latestEntryDate,
                bios: { included: transfers.enriched, matched: transfers.matched, rosterSeason: year - 1 }
            }
        });
    } catch (error) {
        sendError(res, '/api/transfers', error, 'Failed to fetch transfer data');
    }
});

// Get transfers for a specific team
app.get('/api/transfers/:team', async (req, res) => {
    try {
        const cycles = await resolveCycles();
        const year = seasons.parseYear(req.query.year, cycles.defaultCycle);
        const directory = await getDirectory(year);
        const teamName = directory.canonical(safeDecode(req.params.team));

        if (!directory.isFbs(teamName)) {
            return res.status(404).json({
                error: 'Team not found',
                team: req.params.team,
                suggestion: 'Check /api/teams for valid team names'
            });
        }

        const transfers = await getTransfers(year);
        const teamData = transfers.teams[teamName] || { playersOut: [], playersIn: [] };

        edgeCacheFor(res, !transfers.enriched || cycles.degraded, portalEdgeSeconds(), 3600);
        res.json({
            team: teamName,
            info: directory.teams[teamName],
            season: year,
            ...teamData,
            // Withdrawn players are not counted, matching what the apps show.
            netChange: activeCounts(teamData).netChange
        });
    } catch (error) {
        sendError(res, '/api/transfers/:team', error, 'Failed to fetch team data');
    }
});

// Data-quality report — surfaces likely-stale entries for human review so issues
// like "returned player still listed as outgoing" get caught on purpose instead
// of by accident.
app.get('/api/data-quality', async (req, res) => {
    try {
        const cycles = await resolveCycles();
        const year = seasons.parseYear(req.query.year, cycles.defaultCycle);
        const transfers = await getTransfers(year);

        const out = [];
        const inc = [];
        for (const [team, td] of Object.entries(transfers.teams)) {
            for (const p of td.playersOut) out.push({ ...p, team });
            for (const p of td.playersIn) inc.push({ ...p, team });
        }

        const countStatus = s => out.filter(p => p.status === s).length;

        // Still-in-portal players, highest-rated first: a top-rated player still
        // "available" after the window closes is the most likely stale entry.
        const stillInPortal = out
            .filter(p => p.status === 'Entered')
            .sort((a, b) => (b.rating || 0) - (a.rating || 0))
            .map(p => ({
                name: p.name, team: p.team, position: p.position,
                rating: p.rating, stars: p.stars, transferDate: p.transferDate
            }));

        // Same name appearing in multiple outgoing records (possible dup or
        // distinct same-named players — worth an eyeball).
        const nameCount = {};
        for (const p of out) nameCount[p.name] = (nameCount[p.name] || 0) + 1;
        const duplicateNames = Object.entries(nameCount)
            .filter(([, c]) => c > 1)
            .map(([name, count]) => ({
                name, count,
                teams: out.filter(p => p.name === name).map(p => p.team)
            }));

        edgeCacheFor(res, !transfers.enriched || cycles.degraded, portalEdgeSeconds(), 3600);
        res.json({
            generatedAt: new Date().toISOString(),
            dataLastUpdated: new Date(transfers.loadedAt).toISOString(),
            season: year,
            cycleStatus: cycles.statusOf(year),
            summary: {
                sourceEntries: transfers.entries,
                teams: Object.keys(transfers.teams).length,
                outgoing: out.length,
                incoming: inc.length,
                committed: countStatus('Committed'),
                inPortal: countStatus('Entered'),
                withdrawn: countStatus('Withdrawn'),
                withBio: out.filter(p => p.bio).length
            },
            overridesActive: RETURNED_TO_TEAM.filter(r => r.year === year),
            flags: {
                stillInPortalCount: stillInPortal.length,
                stillInPortalTopRated: stillInPortal.slice(0, 50),
                duplicateNames,
                missingPosition: out.filter(p => !p.position || p.position === 'Unknown').length,
                committedMissingDestination: out.filter(p => p.status === 'Committed' && !p.destination).length
            }
        });
    } catch (error) {
        sendError(res, '/api/data-quality', error, 'Failed to build data-quality report');
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SEASON ENDPOINTS (records, standings, polls, ratings, team stats)
// ═══════════════════════════════════════════════════════════════════════════════

// Every team's season at a glance, plus the poll and conference tables.
app.get('/api/season', async (req, res) => {
    try {
        const currentSeason = seasons.footballSeasonYear();
        const parsedYear = seasons.parseYear(req.query.year, currentSeason);
        const year = parsedYear > currentSeason ? currentSeason : parsedYear;
        const model = await getSeasonModel(year);

        // Returning production entering this season and (once CFBD has it)
        // next, loaded alongside the portal data. Next season is usually not
        // published yet, so its failure does not mark the answer degraded.
        const returningLoads = Promise.all([
            optional(getReturning(year, model.directory), ENRICH_MS, `returning production ${year}`),
            isConservingQuota()
                ? Promise.resolve({ value: null, ok: true })
                : optional(getReturning(year + 1, model.directory), ENRICH_MS, `returning production ${year + 1}`)
        ]);

        // Portal activity (the cycle after this season) is attached when it
        // can be loaded; the season data is still returned if it cannot.
        let portal = null;
        let degraded = false;
        try {
            const loaded = await portalForSeason(year);
            degraded = loaded.degraded;
            portal = loaded.byTeam;
        } catch (error) {
            degraded = true;
            console.warn(`⚠️ Season summary without portal data: ${error.message}`);
        }

        const [returning, returningNext] = await returningLoads;
        if (!returning.ok) degraded = true;
        const brief = r => (r ? { percentPPA: r.percentPPA, usage: r.usage, rank: r.rank } : null);

        const summary = seasonData.seasonSummary(model, portal);
        for (const [name, team] of Object.entries(summary.teams)) {
            team.returning = brief(returning.value && returning.value[name]);
            team.returningNext = brief(returningNext.value && returningNext.value[name]);
        }

        seasonEdgeCache(res, year, model, degraded);
        res.json({
            ...summary,
            lastUpdated: new Date(cacheLoadedAt(`season:${year}`) || Date.now()).toISOString()
        });
    } catch (error) {
        sendError(res, '/api/season', error, 'Failed to fetch season data');
    }
});

// One team's season in full.
app.get('/api/team/:team', async (req, res) => {
    try {
        const currentSeason = seasons.footballSeasonYear();
        const parsedYear = seasons.parseYear(req.query.year, currentSeason);
        const year = parsedYear > currentSeason ? currentSeason : parsedYear;
        // Check the team against the (one-call) directory before the season's
        // eleven CFBD calls, so a bad name costs nothing.
        const teamDirectory = await getDirectory(year);
        const teamName = teamDirectory.canonical(safeDecode(req.params.team));
        if (!teamDirectory.isFbs(teamName)) {
            return res.status(404).json({
                error: 'Team not found',
                team: req.params.team,
                suggestion: 'Check /api/teams for valid team names'
            });
        }
        const model = await getSeasonModel(year);
        let degraded = false;
        const effectiveModel = model.directory.teams[teamName]
            ? model
            : (degraded = true, { ...model, directory: teamDirectory });
        const directory = effectiveModel.directory;

        const school = cfbdSchool(directory, teamName);

        // Offseason context: head coach, returning production and the class
        // signing this season. Loaded alongside advanced stats and the portal,
        // each capped at ENRICH_MS and left null if it misses.
        const classYear = year + 1;
        const offseasonLoads = Promise.all([
            optional(getTeamCoaches(directory, teamName), ENRICH_MS, `coaches for ${teamName}`),
            optional(getReturning(year, directory), ENRICH_MS, `returning production ${year}`),
            isConservingQuota()
                ? Promise.resolve({ value: null, ok: true })
                : optional(getReturning(year + 1, directory), ENRICH_MS, `returning production ${year + 1}`),
            optional(getRecruitingClass(classYear, directory), ENRICH_MS, `recruiting class ${classYear}`)
        ]);

        const [advancedRows, portal] = await Promise.all([
            cached(`advancedTeam:${teamName}:${year}`, 6 * HOUR, () =>
                fetchFromCFBD(`/stats/season/advanced?year=${year}&team=${encodeURIComponent(school)}`),
            userPoolOptions()).catch(error => {
                degraded = true;
                console.warn(`⚠️ No advanced stats for ${teamName}: ${error.message}`);
                return null;
            }),
            (async () => {
                const loaded = await portalForSeason(year);
                if (loaded.degraded) degraded = true;
                return loaded.byTeam ? loaded.byTeam[teamName] || null : null;
            })().catch(() => {
                degraded = true;
                return null;
            })
        ]);

        const [coaches, returning, returningNext, recruiting] = await offseasonLoads;
        // Next season's returning production is usually unpublished; its
        // absence doesn't count as degraded.
        if (![coaches, returning, recruiting].every(r => r.ok)) degraded = true;
        if (recruiting.value && recruiting.value.degraded) degraded = true;

        const coachInfo = coaches.value ? offseason.teamCoaches(coaches.value, school, year, directory.canonical) : null;
        const teamRecruits = recruiting.value
            ? offseason.teamClass(recruiting.value.recruits, teamName, recruiting.value.classes)
            : null;

        const detail = seasonData.teamDetail(effectiveModel, teamName, {
            advanced: Array.isArray(advancedRows) ? advancedRows[0] : null,
            portal
        });
        if (!detail) {
            return res.status(404).json({
                error: 'Team not found',
                team: req.params.team,
                suggestion: 'Check /api/teams for valid team names'
            });
        }

        seasonEdgeCache(res, year, effectiveModel, degraded);
        res.json({
            ...detail,
            coach: coachInfo,
            returningProduction: {
                season: (returning.value && returning.value[teamName]) || null,
                next: (returningNext.value && returningNext.value[teamName]) || null
            },
            recruitingClass: teamRecruits ? {
                year: classYear,
                rank: teamRecruits.rank,
                points: teamRecruits.points,
                rankingSource: teamRecruits.rankingSource,
                commits: teamRecruits.commits,
                averageRating: teamRecruits.averageRating,
                stars: teamRecruits.stars
            } : null
        });
    } catch (error) {
        sendError(res, '/api/team/:team', error, 'Failed to fetch team data');
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// OFFSEASON ENDPOINTS (coaches, recruiting)
// ═══════════════════════════════════════════════════════════════════════════════

const COLD_EDGE = [24 * 3600, 48 * 3600];

// Every FBS team's high-school class for a year, plus the top recruits.
// Usage: /api/recruiting?year=2027 (defaults to the class signing now)
app.get('/api/recruiting', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, currentClassYear());
        const directory = await getDirectory(seasons.footballSeasonYear());
        const { recruits, classes, degraded } = await getRecruitingClass(year, directory);

        edgeCacheFor(res, degraded || recruits.length === 0, ...COLD_EDGE);
        res.json({
            year,
            rankingSource: classes.rankingSource,
            recruitCount: recruits.length,
            teams: classes.teams,
            topRecruits: [...recruits]
                .filter(r => r.ranking !== null)
                .sort((a, b) => a.ranking - b.ranking)
                .slice(0, 50)
        });
    } catch (error) {
        sendError(res, '/api/recruiting', error, 'Failed to fetch recruiting data');
    }
});

// One team's high-school class: rank, totals, commits by position, recruits.
// Usage: /api/recruiting/Alabama?year=2027
app.get('/api/recruiting/:team', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, currentClassYear());
        const directory = await getDirectory(seasons.footballSeasonYear());
        const team = directory.canonical(safeDecode(req.params.team));
        if (!directory.isFbs(team)) {
            return res.status(404).json({ error: 'Team not found', team: req.params.team });
        }

        const { recruits, classes, degraded } = await getRecruitingClass(year, directory);
        edgeCacheFor(res, degraded || recruits.length === 0, ...COLD_EDGE);
        res.json({ team, year, ...offseason.teamClass(recruits, team, classes) });
    } catch (error) {
        sendError(res, '/api/recruiting/:team', error, 'Failed to fetch recruiting data');
    }
});

// A head coach's career by CFBD coach id. Coaches from this season and last
// are found directly; for an earlier coach pass ?team= (a school they led).
// Usage: /api/coach/564 or /api/coach/406?team=Alabama
app.get('/api/coach/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '');
        if (!/^\d{1,9}$/.test(id)) {
            return res.status(400).json({ error: 'Coach id must be a number', usage: '/api/coach/564' });
        }

        const season = seasons.footballSeasonYear();
        const directory = await getDirectory(season);
        const sameId = row => row && String(row.id) === id;

        let row = (await getCoachIndex(season) || []).find(sameId) || null;
        const teamHint = queryString(req.query.team);
        if (!row && teamHint) {
            const team = directory.canonical(safeDecode(teamHint));
            if (directory.isFbs(team)) row = (await getTeamCoaches(directory, team) || []).find(sameId) || null;
        }
        if (!row) {
            edgeCacheFor(res, true, ...COLD_EDGE);
            return res.status(404).json({ error: 'Coach not found', id });
        }

        // The full career across schools; the row found above only has the
        // seasons that matched its query.
        const full = await optional(cached(`coach:${id}`, coldTTL, () => fetchFromCFBD(
            `/coaches?firstName=${encodeURIComponent(row.firstName || '')}&lastName=${encodeURIComponent(row.lastName || '')}`
        ), userPoolOptions()), 8000, `coach ${id}`);
        const match = (full.value || []).find(sameId);

        edgeCacheFor(res, !match, ...COLD_EDGE);
        res.json({ coach: offseason.coachProfile(match || row, directory.canonical), complete: !!match });
    } catch (error) {
        sendError(res, '/api/coach/:id', error, 'Failed to fetch coach');
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// HISTORY ENDPOINTS (matchups, playoff brackets, conferences, NFL draft)
// ═══════════════════════════════════════════════════════════════════════════════

const TEAM_HINT = 'Check /api/teams for valid team names';

// Resolves a team name against the FBS directory; null when it isn't FBS.
async function fbsTeam(raw) {
    const directory = await getDirectory(seasons.footballSeasonYear());
    const team = directory.canonical(String(raw || '').trim());
    return { directory, team: directory.isFbs(team) ? team : null };
}

// One draft class, league-wide (about 260 picks), trimmed to the fields
// served. Shared by every /api/player lookup for that year; a past draft never
// changes and is kept for a week.
function getDraftYear(year) {
    const keep = year < history.latestDraftYear() ? FROZEN_TTL : COLD_TTL;
    return cached(`draft:${year}`, rows => (rows.length ? keep : EMPTY_TTL), async () => {
        const directory = await getDirectory(seasons.footballSeasonYear());
        const rows = await fetchFromCFBD(`/draft/picks?year=${year}`);
        return (Array.isArray(rows) ? rows : []).map(row => history.slimPick(row, directory.canonical));
    }, SHARED_CORE);
}

// The all-time series between two FBS teams: record, streak, every game.
// Usage: /api/matchup?team1=Alabama&team2=Auburn
app.get('/api/matchup', async (req, res) => {
    try {
        const raw1 = safeDecode(queryString(req.query.team1));
        const raw2 = safeDecode(queryString(req.query.team2));
        if (!raw1 || !raw2) {
            return res.status(400).json({ error: 'team1 and team2 are required', usage: '/api/matchup?team1=Alabama&team2=Auburn' });
        }

        const [first, second] = await Promise.all([fbsTeam(raw1), fbsTeam(raw2)]);
        const unknown = [[raw1, first.team], [raw2, second.team]].filter(([, team]) => !team).map(([raw]) => raw);
        if (unknown.length) {
            return res.status(404).json({ error: 'Team not found', teams: unknown, suggestion: TEAM_HINT });
        }
        const team1 = first.team;
        const team2 = second.team;
        if (team1 === team2) {
            return res.status(400).json({ error: 'team1 and team2 must be different teams' });
        }

        const directory = first.directory;
        // Sort the pair so (Alabama, Auburn) and (Auburn, Alabama) share one cache entry and one CFBD call.
        const [a, b] = [team1, team2].sort();
        const school1 = encodeURIComponent(cfbdSchool(directory, a));
        const school2 = encodeURIComponent(cfbdSchool(directory, b));
        const row = await cached(`matchup:${a}|${b}`, COLD_TTL, () =>
            fetchFromCFBD(`/teams/matchup?team1=${school1}&team2=${school2}`), userPoolOptions());

        // A new game is added at most weekly, so a day's cache is enough.
        edgeCache(res, COLD_EDGE[0], 7 * 24 * 3600);
        res.json(history.matchupSummary(row, team1, team2, directory.canonical));
    } catch (error) {
        sendError(res, '/api/matchup', error, 'Failed to fetch matchup');
    }
});

// The College Football Playoff bracket for a season: seeds, every matchup
// and result, and the champion.
// Usage: /api/playoffs?year=2024 (defaults to the most recent season)
app.get('/api/playoffs', async (req, res) => {
    try {
        const current = seasons.footballSeasonYear();
        const rawYear = queryString(req.query.year);
        const explicitYear = rawYear && /^\d{4}$/.test(rawYear.trim()) ? Number(rawYear.trim()) : null;
        const year = explicitYear !== null ? explicitYear : seasons.parseYear(req.query.year, current);
        if (year < history.FIRST_CFP_SEASON || year > current) {
            return res.status(404).json({
                error: 'No College Football Playoff for that season',
                year,
                seasons: { first: history.FIRST_CFP_SEASON, latest: current }
            });
        }

        const directory = await getDirectory(current);
        const row = await cached(`playoffs:${year}`, value => (value && value.status === 'completed' ? FROZEN_TTL : effectiveSeasonTTL()), () =>
            fetchFromCFBD(`/playoffs/cfp?year=${year}`), SHARED_CORE);
        const bracket = history.playoffBracket(row, directory.canonical);
        if (!bracket) {
            return res.status(404).json({ error: 'No bracket for that season', year });
        }

        // A finished bracket never changes; one being played updates often.
        const edge = bracket.status === 'completed' ? FROZEN_EDGE
            : bracket.status === 'in_progress' ? LIVE_EDGE : SEASON_EDGE;
        edgeCache(res, ...edge);
        res.json(bracket);
    } catch (error) {
        sendError(res, '/api/playoffs', error, 'Failed to fetch playoff bracket');
    }
});

// A team's conference history, most recent first.
// Usage: /api/team/Texas/conferences
app.get('/api/team/:team/conferences', async (req, res) => {
    try {
        const { directory, team } = await fbsTeam(safeDecode(req.params.team));
        if (!team) {
            return res.status(404).json({ error: 'Team not found', team: req.params.team, suggestion: TEAM_HINT });
        }
        const school = cfbdSchool(directory, team);
        const rows = await cached(`conferences:${team}`, coldTTL, () =>
            fetchFromCFBD(`/conferences/affiliations?team=${encodeURIComponent(school)}`), userPoolOptions());

        edgeCache(res, ...FROZEN_EDGE);
        res.json({ team, conferences: history.conferenceHistory(rows) });
    } catch (error) {
        sendError(res, '/api/team/:team/conferences', error, 'Failed to fetch conference history');
    }
});

// Every NFL draft pick from a school: totals, first-rounders, picks by year.
// Usage: /api/draft/Alabama
app.get('/api/draft/:team', async (req, res) => {
    try {
        const { directory, team } = await fbsTeam(safeDecode(req.params.team));
        if (!team) {
            return res.status(404).json({ error: 'Team not found', team: req.params.team, suggestion: TEAM_HINT });
        }
        const school = cfbdSchool(directory, team);
        const rows = await cached(`draftSchool:${team}`, coldTTL, () =>
            fetchFromCFBD(`/draft/picks?school=${encodeURIComponent(school)}`), userPoolOptions());
        const picks = (Array.isArray(rows) ? rows : []).map(row => history.slimPick(row, directory.canonical));

        // Draft history changes once a year (late April).
        edgeCache(res, ...COLD_EDGE);
        res.json({ team, latestDraft: history.latestDraftYear(), ...history.draftHistory(picks) });
    } catch (error) {
        sendError(res, '/api/draft/:team', error, 'Failed to fetch draft history');
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// PLAYER ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// Looks a player up once and returns { directory, player, career } or null.
async function lookupPlayer(name, teamParam) {
    const season = seasons.footballSeasonYear();
    const directory = await getDirectory(season);
    const knownTeam = teamParam ? directory.canonical(teamParam) : null;
    const pick = rows => players.pickSearchResult(rows, name, knownTeam, directory.canonical);
    const saved = await getPlayerArchive().search(name, season);
    // Someone missing from the saved rosters is still looked up at the source.
    const player = (saved && pick(saved)) || pick(await searchPlayersLive(name));
    if (!player) return { directory, knownTeam, player: null, career: [] };
    // CFBD sometimes merges an older same-named player's seasons into the
    // record; keep the seven seasons up to the most recent one.
    const career = players.careerFromStints(player.teamStints, directory.canonical, season);
    const latest = career.length ? career[0].year : season;
    return {
        directory,
        knownTeam,
        player,
        career: career.filter(stint => stint.year > latest - 7)
    };
}

// CFBD returns at most this many rows for one search.
const SEARCH_SOURCE_CAP = 100;
// Below this many current players, former players are searched as well.
const SEARCH_FEW_RESULTS = 5;

// Find players by name across college football, not only portal entries.
// Current players come first; former players fill in when few are found.
// Usage: /api/players/search?q=arch%20manning
app.get('/api/players/search', async (req, res) => {
    try {
        const query = String(queryString(req.query.q) || '').trim().replace(/\s+/g, ' ').slice(0, MAX_NAME_LENGTH);
        if (!usableName(query)) {
            return res.status(400).json({
                error: 'Search needs at least 3 letters',
                usage: '/api/players/search?q=PlayerName'
            });
        }

        const season = seasons.footballSeasonYear();
        const directory = await getDirectory(season);
        const current = await searchPlayersInSeason(query, season);
        let rows = Array.isArray(current) ? current : [];
        let truncated = rows.length >= SEARCH_SOURCE_CAP;
        let degraded = false;

        if (rows.length < SEARCH_FEW_RESULTS) {
            // A failed second lookup still leaves the current players to show.
            const everyone = await searchPlayers(query).catch(error => {
                degraded = true;
                console.warn(`⚠️ Past-player search failed for "${query}": ${error.message}`);
                return [];
            });
            if (Array.isArray(everyone)) {
                truncated = truncated || everyone.length >= SEARCH_SOURCE_CAP;
                rows = [...rows, ...everyone];
            }
        }

        const results = players.buildSearchResults(rows, query, {
            canonical: directory.canonical,
            isFbs: directory.isFbs,
            season
        });

        edgeCacheFor(res, degraded, 6 * 3600, 24 * 3600);
        res.json({
            query,
            season,
            count: results.length,
            // True when the source had more matches than it returns: a longer
            // search will narrow it down.
            truncated,
            players: results
        });
    } catch (error) {
        sendError(res, '/api/players/search', error, 'Failed to search players');
    }
});

// Player bio, where they have played, and their stats for recent seasons.
// Usage: /api/player?name=Ty%20Simpson&team=Alabama
app.get('/api/player', async (req, res) => {
    try {
        const name = String(queryString(req.query.name) || '').trim().replace(/\s+/g, ' ');
        if (!usableName(name) || name.length > MAX_NAME_LENGTH) {
            return res.status(400).json({
                error: 'Name parameter required',
                usage: '/api/player?name=PlayerName&team=TeamName'
            });
        }

        const teamQuery = queryString(req.query.team);
        const { directory, knownTeam, player, career } = await lookupPlayer(name, teamQuery ? safeDecode(teamQuery) : null);
        if (!player) {
            edgeCacheFor(res, directory.source !== 'cfbd', 300, 900);
            return res.status(404).json({ error: 'Player not found', name, team: knownTeam });
        }

        // Stats for the four most recent seasons (one CFBD call per FBS team-season,
        // shared with /api/stats through the cache). Non-FBS stints skip CFBD.
        const recent = career.slice(0, 4);
        const wanted = players.normalizeName(player.name);
        let coreStatsFailed = false;
        let optionalEnrichFailed = false;

        // High-school recruiting profile, loaded alongside the stats: the class
        // of the first college season, or the one before it (a recruit who
        // enrolled a year late).
        const firstYear = career.length ? Math.min(...career.map(stint => stint.year)) : null;
        const recruitYears = firstYear ? [firstYear, firstYear - 1].filter(y => y >= 2000) : [];
        const recruitLoads = player.id != null && recruitYears.length
            ? Promise.all(recruitYears.map(year => optional(getRecruits(year), ENRICH_MS, `recruits ${year}`)))
            : Promise.resolve(null);

        // NFL draft badge, also loaded alongside the stats: the draft after the
        // player's last college season, plus one year later (players who sat out).
        const lastYear = career.length ? Math.max(...career.map(stint => stint.year)) : null;
        const latestDraft = history.latestDraftYear();
        const draftYears = lastYear
            ? [lastYear + 1, lastYear + 2].filter(y => y >= 2000 && y <= latestDraft)
            : [];
        const draftLoads = player.id != null && draftYears.length
            ? Promise.all(draftYears.map(year => optional(getDraftYear(year), ENRICH_MS, `draft ${year}`)))
            : Promise.resolve(null);

        const seasonsWithStats = await Promise.all(recent.map(async stint => {
            let stats = null;
            if (!stint.team || !directory.isFbs(stint.team)) {
                return { ...stint, stats };
            }
            try {
                const teamPlayers = await getTeamPlayerStats(directory, stint.team, stint.year);
                const playerIdStr = player.id != null && player.id !== '' ? String(player.id) : null;
                const match = (playerIdStr ? teamPlayers.find(p => p.id && p.id === playerIdStr) : null) ||
                    teamPlayers.find(p => (!p.id || !playerIdStr) && players.normalizeName(p.name) === wanted);
                if (match) {
                    // Keep only the stat categories the player actually has.
                    stats = {};
                    for (const key of ['passing', 'rushing', 'receiving', 'defensive', 'kicking', 'punting', 'returns']) {
                        if (match[key]) stats[key] = match[key];
                    }
                }
            } catch (error) {
                coreStatsFailed = true;
                console.warn(`⚠️ No stats for ${stint.team} ${stint.year}: ${error.message}`);
            }
            return { ...stint, stats };
        }));

        let recruiting = null;
        const classes = await recruitLoads;
        if (classes) {
            if (!classes.every(c => c.ok)) optionalEnrichFailed = true;
            const hit = offseason.findRecruit(classes.map(c => c.value), player.id);
            if (hit) {
                recruiting = {
                    year: hit.year,
                    stars: hit.stars,
                    rating: hit.rating,
                    ranking: hit.ranking,
                    position: hit.position,
                    highSchool: hit.highSchool,
                    hometown: hit.hometown,
                    committedTo: hit.committedTo
                };
            }
        }

        let draft = null;
        const draftClasses = await draftLoads;
        if (draftClasses) {
            if (!draftClasses.every(c => c.ok)) optionalEnrichFailed = true;
            for (const c of draftClasses) {
                const hit = history.findDraftPick(c.value, player.id);
                if (hit) { draft = hit; break; }
            }
        }

        // Core season-stats failure gets a short 60s degraded cache; a slow
        // optional recruiting/draft miss keeps a moderate 30m cache instead of
        // churning CFBD every minute.
        if (coreStatsFailed) {
            edgeCacheFor(res, true, 6 * 3600, 24 * 3600);
        } else if (optionalEnrichFailed) {
            edgeCache(res, 1800, 6 * 3600);
        } else {
            edgeCache(res, 6 * 3600, 24 * 3600);
        }
        res.json({
            player: {
                id: player.id != null ? String(player.id) : null,
                name: player.name,
                firstName: player.firstName || null,
                lastName: player.lastName || null,
                position: player.position || null,
                team: directory.canonical(player.team),
                jersey: player.jersey != null ? Number(player.jersey) : null,
                heightInches: player.height != null ? Number(player.height) : null,
                height: players.formatHeight(player.height),
                weight: player.weight != null ? Number(player.weight) : null,
                hometown: player.hometown || null
            },
            recruiting,
            draft,
            career: [...seasonsWithStats, ...career.slice(4).map(stint => ({ ...stint, stats: null }))]
        });
    } catch (error) {
        sendError(res, '/api/player', error, 'Failed to fetch player');
    }
});

// Get career history for a player (legacy response shape, used by older app
// versions). One CFBD search instead of one call per team and season.
// Usage: /api/career/Cam%20Calhoun?team=Alabama
app.get('/api/career/:playerName', async (req, res) => {
    try {
        const playerName = String(safeDecode(req.params.playerName) || '').trim().replace(/\s+/g, ' ');
        if (!usableName(playerName) || playerName.length > MAX_NAME_LENGTH) {
            return res.status(400).json({
                error: 'Player name must have 3 to 60 characters',
                usage: '/api/career/PlayerName?team=TeamName'
            });
        }
        const teamParam = queryString(req.query.team);
        if (!teamParam) {
            return res.status(400).json({
                error: 'Team parameter required',
                usage: '/api/career/PlayerName?team=TeamName'
            });
        }

        const { knownTeam, career } = await lookupPlayer(playerName, safeDecode(teamParam));

        edgeCache(res, 6 * 3600, 24 * 3600);
        res.json({
            player: playerName,
            knownTeam: knownTeam,
            // hasStats is kept for older clients; it now means "on the team that season".
            careerHistory: career.map(stint => ({ team: stint.team, year: stint.year, hasStats: true })),
            teamsSearched: knownTeam ? [knownTeam] : [],
            searchType: 'search'
        });
    } catch (error) {
        sendError(res, '/api/career/:playerName', error, 'Failed to fetch career history');
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// TEAM PLAYER STATS AND ROSTERS
// ═══════════════════════════════════════════════════════════════════════════════

// Get basic player stats for a team
app.get('/api/stats/:team', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, seasons.footballSeasonYear());
        const directory = await getDirectory(year);
        const teamName = directory.canonical(safeDecode(req.params.team));

        if (!directory.isFbs(teamName)) {
            return res.status(404).json({ error: 'Team not found', team: req.params.team });
        }

        const teamPlayers = await getTeamPlayerStats(directory, teamName, year);

        edgeCache(res, 1800, 6 * 3600);
        res.json({
            team: teamName,
            year: year,
            playerCount: teamPlayers.length,
            players: teamPlayers
        });
    } catch (error) {
        sendError(res, '/api/stats/:team', error, 'Failed to fetch stats');
    }
});

// Get advanced player stats (PPA, usage) for a team
app.get('/api/advanced-stats/:team', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, seasons.footballSeasonYear());
        const directory = await getDirectory(year);
        const teamName = directory.canonical(safeDecode(req.params.team));

        if (!directory.isFbs(teamName)) {
            return res.status(404).json({ error: 'Team not found', team: req.params.team });
        }

        // If one CFBD call fails the result is marked incomplete and cached
        // briefly; if both fail, surface a 503 upstream outage.
        const advanced = await cached(
            `advancedPlayers:${teamName}:${year}`,
            result => (result.incomplete ? 30 * 1000 : effectiveStatsTTL()),
            async () => {
                const school = encodeURIComponent(cfbdSchool(directory, teamName));
                let failures = 0;
                let lastError = null;
                const orEmpty = error => {
                    failures += 1;
                    lastError = error;
                    console.warn(`⚠️ Advanced stats call failed for ${teamName}: ${error.message}`);
                    return [];
                };
                // Fetch PPA (Predicted Points Added) and usage stats
                const [ppaData, usageData] = await Promise.all([
                    fetchFromCFBD(`/ppa/players/season?team=${school}&year=${year}`).catch(orEmpty),
                    fetchFromCFBD(`/player/usage?team=${school}&year=${year}`).catch(orEmpty)
                ]);
                if (failures === 2) {
                    throw lastError;
                }
                return { players: mergeAdvancedStats(ppaData, usageData, teamName, year), incomplete: failures > 0 };
            },
            userPoolOptions(isQuotaCritical(), 2)
        );
        const teamPlayers = advanced.players;

        edgeCacheFor(res, advanced.incomplete, 1800, 6 * 3600);
        res.json({
            team: teamName,
            year: year,
            playerCount: teamPlayers.length,
            players: teamPlayers
        });
    } catch (error) {
        sendError(res, '/api/advanced-stats/:team', error, 'Failed to fetch advanced stats');
    }
});

// Get roster for a specific team
app.get('/api/roster/:team', async (req, res) => {
    try {
        const year = seasons.parseYear(req.query.year, seasons.footballSeasonYear());
        const directory = await getDirectory(year);
        const teamName = directory.canonical(safeDecode(req.params.team));

        if (!directory.isFbs(teamName)) {
            return res.status(404).json({
                error: 'Team not found',
                team: req.params.team,
                suggestion: 'Check /api/teams for valid team names'
            });
        }

        const rosterPlayers = await cached(`roster:${teamName}:${year}`, effectiveStatsTTL(), async () => {
            const school = encodeURIComponent(cfbdSchool(directory, teamName));
            const roster = await fetchFromCFBD(`/roster?team=${school}&year=${year}`);

            // Transform roster data (CFBD uses first_name/last_name or firstName/lastName)
            const mapped = (Array.isArray(roster) ? roster : []).map(player => ({
                id: player.id != null ? String(player.id) : null,
                name: `${player.first_name || player.firstName || ''} ${player.last_name || player.lastName || ''}`.trim() || 'Unknown',
                firstName: player.first_name || player.firstName || '',
                lastName: player.last_name || player.lastName || '',
                position: player.position || 'Unknown',
                jersey: player.jersey,
                year: player.year || 'Unknown',
                height: player.height,
                weight: player.weight,
                city: player.home_city || player.homeCity || player.city,
                state: player.home_state || player.homeState || player.state,
                country: player.home_country || player.homeCountry || player.country
            }));

            // Sort by position groups, then by name
            const positionOrder = ['QB', 'RB', 'WR', 'TE', 'OL', 'OT', 'OG', 'C', 'DL', 'DE', 'DT', 'NT', 'LB', 'ILB', 'OLB', 'CB', 'S', 'DB', 'K', 'P', 'LS', 'ATH'];
            mapped.sort((a, b) => {
                const posA = positionOrder.indexOf(a.position);
                const posB = positionOrder.indexOf(b.position);
                if (posA !== posB) {
                    return (posA === -1 ? 999 : posA) - (posB === -1 ? 999 : posB);
                }
                return a.name.localeCompare(b.name);
            });
            return mapped;
        }, userPoolOptions(year < seasons.footballSeasonYear() && isQuotaCritical()));

        edgeCache(res, 1800, 6 * 3600);
        res.json({
            team: teamName,
            info: directory.teams[teamName],
            year: year,
            playerCount: rosterPlayers.length,
            players: rosterPlayers,
            lastUpdated: new Date(cacheLoadedAt(`roster:${teamName}:${year}`) || Date.now()).toISOString()
        });
    } catch (error) {
        sendError(res, '/api/roster/:team', error, 'Failed to fetch roster data');
    }
});

// True when the request carries `Authorization: Bearer <secret>`. Compared in
// constant time so the secret cannot be guessed from response timing.
function hasValidRefreshToken(req, secret) {
    const match = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    if (!match) return false;
    const given = crypto.createHash('sha256').update(match[1]).digest();
    const wanted = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(given, wanted);
}

// Force a fresh transfer feed. Needs REFRESH_SECRET (off when unset) and is
// limited to once a minute so it cannot be used to run up CFBD calls.
app.post('/api/refresh', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const secret = process.env.REFRESH_SECRET;
    if (!secret) return res.status(404).json({ error: 'Not found' });
    if (!hasValidRefreshToken(req, secret)) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    try {
        const now = Date.now();
        if (now - lastForcedRefresh < REFRESH_COOLDOWN_MS) {
            return res.status(429).json({
                success: false,
                error: 'Refreshed moments ago; try again in a minute'
            });
        }

        // Expire rather than clear, so a CFBD outage still serves the last good feed.
        const target = seasons.targetPortalCycle();
        const prevVersions = {
            [target]: cacheVersion(`portal:${target}`),
            [target - 1]: cacheVersion(`portal:${target - 1}`)
        };
        expireCached('portal:');
        expireCached('transfers:');
        expireCached('portalSummary:');
        expireCached('portalBios:');
        const cycles = await resolveCycles(new Date(), { forceReload: true });
        if (cycles.degraded) {
            res.set('Retry-After', String(UPSTREAM_RETRY_AFTER_SECONDS));
            return res.status(503).json({ success: false, error: 'Refresh failed (upstream unavailable)' });
        }
        const transfers = await getTransfers(cycles.defaultCycle, {
            forceReload: true,
            forceReloadPortal: cycles.defaultCycle !== cycles.target
        });
        const beforeVersion = prevVersions[cycles.defaultCycle] || 0;
        if (cacheVersion(`portal:${cycles.defaultCycle}`) <= beforeVersion) {
            res.set('Retry-After', String(UPSTREAM_RETRY_AFTER_SECONDS));
            return res.status(503).json({ success: false, error: 'Refresh failed (upstream unavailable)' });
        }
        const shared = getSharedCache();
        if (shared && shared.enabled) {
            await shared.del(`portalSummary:${cycles.defaultCycle}`);
        }
        await getPortalSummary(cycles.defaultCycle, { forceReload: true }).catch(() => {});
        lastForcedRefresh = now;

        res.json({
            success: true,
            message: 'Cache refreshed',
            season: cycles.defaultCycle,
            teamCount: Object.keys(transfers.teams).length
        });
    } catch (error) {
        console.error('Error in /api/refresh:', error);
        res.set('Cache-Control', 'no-store');
        if (isUpstream(error)) res.set('Retry-After', String(UPSTREAM_RETRY_AFTER_SECONDS));
        res.status(isUpstream(error) ? 503 : 500).json({ success: false, error: 'Refresh failed' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════════
// PUSH NOTIFICATIONS (DEVICE REGISTRATION, SNAPSHOT DIFF POLL & DIGESTS)
// ═══════════════════════════════════════════════════════════════════════════════

// In production a memory store would lose registrations between serverless
// runs and could not lock or dedupe, so push answers 503 instead.
function pushStoreUnavailable(res) {
    if (process.env.VERCEL_ENV === 'production' && !pushStore.durable) {
        res.status(503).json({ error: 'push store not configured' });
        return true;
    }
    return false;
}

// Vercel Cron calls with GET and `Authorization: Bearer $CRON_SECRET`; manual
// runs may POST. See checkCronAuth for the rules.
function cronGuard(req, res) {
    const auth = checkCronAuth(req);
    if (!auth.ok) {
        res.status(auth.status).json({ error: auth.error });
        return false;
    }
    return !pushStoreUnavailable(res);
}

// Register or update an iOS device's APNs token and alert preferences.
app.post('/api/push/register', lookupLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (pushStoreUnavailable(res)) return;
    const parsed = validateRegistrationPayload(req.body);
    if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
    }
    try {
        const saved = await pushStore.upsertDevice(parsed.value);
        res.json({
            ok: true,
            deviceId: saved.deviceId,
            storage: pushStore.kind,
            pushEnabled: isPushEnabled()
        });
    } catch (error) {
        sendError(res, 'POST /api/push/register', error, 'Failed to save push registration');
    }
});

// Unregister an iOS device from push alerts.
app.delete('/api/push/register/:deviceId', lookupLimiter, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (pushStoreUnavailable(res)) return;
    const deviceId = safeDecode(req.params.deviceId || '').trim();
    if (!DEVICE_ID_RE.test(deviceId)) return res.status(400).json({ error: 'Invalid deviceId' });
    try {
        const removed = await pushStore.removeDevice(deviceId);
        res.json({ ok: true, removed });
    } catch (error) {
        sendError(res, 'DELETE /api/push/register', error, 'Failed to remove push registration');
    }
});

// Every 10 minutes (vercel.json crons): diff the transfer feed against the
// stored snapshot and dispatch instant alerts (or hold them for digest/quiet
// hours). Real pushes only when ENABLE_PUSH=true and APNs keys are set.
async function handlePushPoll(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!cronGuard(req, res)) return;

    try {
        const now = new Date();
        const cycles = await resolveCycles(now);
        // A guessed cycle could be diffed against the wrong season's snapshot.
        if (cycles.degraded) {
            console.warn('⚠️ push poll skipped: season/cycle lookup degraded');
            return res.json({ ok: true, skipped: 'degraded', pushEnabled: isPushEnabled() });
        }
        const cycle = cycles.defaultCycle;
        const transfers = await getTransfersForPoll(cycle);
        const portalLoadedAt = cacheLoadedAt(`portal:${cycle}`);
        const current = buildSnapshot(transfers);

        const sender = createApnsSender();
        let result;
        try {
            result = await runPoll({ store: pushStore, sender, cycle, current, portalLoadedAt, now });
        } finally {
            await sender.close();
        }
        if (result.skipped) {
            console.warn(`⚠️ push poll skipped: ${result.skipped}` +
                (result.skipped === 'shrunk' ? ` (${result.currentCount} entries vs ${result.previousCount} last poll)` : ''));
        }
        // Keep shared monthly CFBD quota fresh at most once every 30 min (2 calls/hr)
        // so every serverless instance knows when to activate conservation/critical modes.
        if (isConfigured()) {
            keepAlive(
                cached('cfbd:usage', 30 * MINUTE, () => loadUsage(fetchFromCFBD), SHARED_CORE)
                    .then(usage => recordObservedQuota(usage))
                    .catch(() => {})
            );
        }
        res.json({ ...result, pushEnabled: isPushEnabled() });
    } catch (error) {
        sendError(res, 'GET /api/push/poll', error, 'Failed to poll push events');
    }
}
app.get('/api/push/poll', handlePushPoll);
app.post('/api/push/poll', handlePushPoll);

// Hourly (vercel.json crons): due Daily/Weekly digests, plus catch-up
// summaries for instant-mode devices holding quiet-hours/daily-cap alerts.
async function handlePushDigests(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!cronGuard(req, res)) return;

    try {
        const sender = createApnsSender();
        let result;
        try {
            result = await runDigests({ store: pushStore, sender, now: new Date() });
        } finally {
            await sender.close();
        }
        if (result.skipped) console.warn(`⚠️ push digests skipped: ${result.skipped}`);
        res.json({ ...result, pushEnabled: isPushEnabled() });
    } catch (error) {
        sendError(res, 'GET /api/push/digests', error, 'Failed to dispatch digests');
    }
}
app.get('/api/push/digests', handlePushDigests);
app.post('/api/push/digests', handlePushDigests);

// Twice an hour (vercel.json crons): download whatever changed into our saved
// copy of rosters and player stats. Most runs find nothing to do and make no
// CFBD call (see lib/playerArchive.js).
const BACKFILL_MIN_REMAINING = 1000;
async function handleArchiveRefresh(req, res) {
    res.set('Cache-Control', 'no-store');
    if (!cronGuard(req, res)) return;
    if (!isConfigured()) return res.status(503).json({ error: 'CFBD not configured' });
    try {
        res.json(await getPlayerArchive().run({
            season: seasons.footballSeasonYear(),
            fetchFromCFBD,
            allowPast: !observedQuota || observedQuota.remaining >= BACKFILL_MIN_REMAINING
        }));
    } catch (error) {
        sendError(res, 'GET /api/archive/refresh', error, 'Failed to refresh saved player data');
    }
}
app.get('/api/archive/refresh', handleArchiveRefresh);
app.post('/api/archive/refresh', handleArchiveRefresh);

// Always respond with JSON + no-store for unmatched routes and middleware errors.
app.use((req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, _next) => {
    console.error('Unhandled request error:', err);
    res.set('Cache-Control', 'no-store');
    const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status < 500 ? 'Invalid request' : 'Internal server error' });
});

// ═══════════════════════════════════════════════════════════════════════════════
// START SERVER (for local development)
// ═══════════════════════════════════════════════════════════════════════════════

const PORT = process.env.PORT || 3001;

// Only start server if running directly (not on Vercel)
if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`🏈 Transfer Portal API running at http://localhost:${PORT}`);
    });
}

// Export for Vercel
module.exports = app;
