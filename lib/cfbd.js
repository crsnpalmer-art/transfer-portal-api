// CollegeFootballData (CFBD) client with a request timeout and a small
// in-memory cache. The memory cache only lives as long as one serverless
// instance; the CDN cache headers set in api/index.js do most of the work.

const { waitUntil } = require('@vercel/functions');
const { createSharedCache } = require('./sharedCache');

let sharedCache = createSharedCache();
function setSharedCache(next) {
    sharedCache = next || createSharedCache({});
}
function getSharedCache() {
    return sharedCache;
}

const CFBD_BASE_URL = 'https://api.collegefootballdata.com';
const DEFAULT_TIMEOUT_MS = 9000;

function isConfigured() {
    return !!process.env.CFBD_API_KEY;
}

// CFBD rejects bursts with 429, so calls go through a small queue and a
// rate-limited or failed call is retried a couple of times before giving up.
//
// Slow, optional loads (the 30,000-row roster, a full recruiting class) ask
// for `priority: 'low'`: they may hold at most MAX_LOW of the slots, and a
// waiting normal call always goes first, so they can never starve the calls a
// response actually needs.
const MAX_CONCURRENT = 4;
const MAX_LOW = 2;
const RETRY_DELAYS_MS = [600, 1800];
let active = 0;
let activeLow = 0;
const waiting = { high: [], low: [] };

// Hands free slots to waiting calls: normal ones first, then low ones while
// they are under their share. Counters are taken here, on the caller's behalf.
function dispatch() {
    while (active < MAX_CONCURRENT) {
        if (waiting.high.length) {
            active += 1;
            waiting.high.shift()();
        } else if (waiting.low.length && activeLow < MAX_LOW) {
            active += 1;
            activeLow += 1;
            waiting.low.shift()();
        } else {
            break;
        }
    }
}

async function withSlot(task, low = false) {
    await new Promise(resolve => {
        (low ? waiting.low : waiting.high).push(resolve);
        dispatch();
    });
    try {
        return await task();
    } finally {
        active -= 1;
        if (low) activeLow -= 1;
        dispatch();
    }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestOnce(url, endpoint, timeoutMs) {
    try {
        // Node's built-in fetch (Node 18+). AbortSignal.timeout cancels a slow call.
        const response = await fetch(url, {
            headers: {
                'Authorization': `Bearer ${process.env.CFBD_API_KEY}`,
                'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(timeoutMs)
        });

        if (!response.ok) {
            const error = new Error(`CFBD API error: ${response.status} ${response.statusText}`);
            error.retryable = response.status === 429 || response.status >= 500;
            const retryAfter = Number(response.headers.get('retry-after'));
            if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = Math.min(retryAfter * 1000, 5000);
            throw error;
        }

        return await response.json();
    } catch (error) {
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
            const timeout = new Error(`CFBD timed out after ${timeoutMs}ms: ${endpoint}`);
            timeout.timedOut = true;
            throw timeout;
        }
        throw error;
    }
}

// Every error thrown here is marked `upstream` (CFBD failed, timed out or was
// unreachable) so routes can answer 503 rather than 500. A timed-out call is
// retried only when the caller asks (`timeoutRetries`), since each try can
// take the whole `timeoutMs`.
async function fetchFromCFBD(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS, timeoutRetries = 0, priority = 'high' } = {}) {
    const url = `${CFBD_BASE_URL}${endpoint}`;
    const low = priority === 'low';
    console.log(`📡 Fetching from CFBD: ${url}`);

    // Each attempt takes its own slot; the wait between attempts holds none.
    let timeoutsLeft = timeoutRetries;
    for (let attempt = 0; ; attempt++) {
        try {
            return await withSlot(() => requestOnce(url, endpoint, timeoutMs), low);
        } catch (error) {
            if (error.timedOut && timeoutsLeft > 0) {
                timeoutsLeft -= 1;
                console.warn(`⏱️ ${error.message}; retrying`);
                continue;
            }
            if (!error.retryable || attempt >= RETRY_DELAYS_MS.length) {
                error.upstream = true;
                throw error;
            }
            await sleep(error.retryAfterMs || RETRY_DELAYS_MS[attempt]);
        }
    }
}

// ── In-memory cache ──────────────────────────────────────────────────────────
// cached(key, ttl, loader) returns the cached value while it is fresh, shares
// one in-flight load between concurrent callers, and falls back to the last
// good value if a reload fails. `ttl` may be a number of milliseconds or a
// function of the loaded value (so a degraded result can be kept for less time).

// Two pools, each capped and evicted least-recently-used first. Keys built
// from user input (search text, player names, team pairs) go in the `user`
// pool, so a burst of distinct searches can only push out other searches,
// never the season, portal and roster datasets every page needs. An entry
// with a load in flight is never evicted.
const DEFAULT_MAX_ENTRIES = 500;
const USER_MAX_ENTRIES = 1000;
const pools = {
    core: { store: new Map(), maxEntries: DEFAULT_MAX_ENTRIES },
    user: { store: new Map(), maxEntries: USER_MAX_ENTRIES }
};

// After a failed reload the last good value is served, and the next reload is
// not tried for this long, so a CFBD outage is not hit by every request.
const STALE_RETRY_MS = 60 * 1000;
// On a cold miss during an upstream outage, remember the failure briefly so
// concurrent/burst callers don't hammer CFBD with retries on every request.
const COLD_ERROR_BACKOFF_MS = 15 * 1000;
let loadSeq = 0;

function poolFor(name) {
    const pool = pools[name || 'core'];
    if (!pool) throw new Error(`Unknown cache pool: ${name}`);
    return pool;
}

// With no pool named, applies to every pool.
function setMaxCacheEntries(n, poolName) {
    for (const pool of poolName ? [poolFor(poolName)] : Object.values(pools)) {
        pool.maxEntries = n;
        evictExcess(pool);
    }
}

function cacheSize(poolName) {
    if (poolName) return poolFor(poolName).store.size;
    return Object.values(pools).reduce((sum, pool) => sum + pool.store.size, 0);
}

function findEntry(key) {
    for (const pool of Object.values(pools)) {
        if (pool.store.has(key)) return pool.store.get(key);
    }
    return undefined;
}

function hasCached(key) {
    return findEntry(key) !== undefined;
}

function hasFreshCached(key) {
    const hit = findEntry(key);
    return !!(hit && hit.hasValue && Date.now() < hit.expires && !hit.pending);
}

// Writing an entry also moves it to the newest end of the map.
function putEntry(pool, key, entry) {
    pool.store.delete(key);
    pool.store.set(key, entry);
    evictExcess(pool);
}

function evictExcess(pool) {
    if (pool.store.size <= pool.maxEntries) return;
    for (const [key, entry] of pool.store) {
        if (pool.store.size <= pool.maxEntries) break;
        if (!entry.pending) pool.store.delete(key);
    }
}

// Thrown when a cacheOnly lookup misses both L1 memory and L2 shared cache
// (used by the critical-quota circuit breaker to protect live portal updates).
class QuotaCircuitOpenError extends Error {
    constructor(key) {
        super(`Quota conservation active: cache miss for ${key}`);
        this.name = 'QuotaCircuitOpenError';
        this.code = 'QUOTA_CIRCUIT_OPEN';
        this.status = 503;
        this.upstream = true;
    }
}

// `options.pool` is 'core' (the default) or 'user'; a key always uses the same one.
// `options.shared` enables the cross-instance Upstash L2 cache (JSON-safe values,
// or supply `serialize`/`deserialize` hooks for objects containing Maps/functions).
// `options.cacheOnly` serves L1 (even stale) or L2 hits and throws QuotaCircuitOpenError
// on miss without calling `loader()`, unless `options.allowLoad` (async, asked only
// on a miss) resolves true for that one load.
// `options.forceReload` bypasses fresh L1 and L2 reads so an explicit refresh always
// hits `loader()` (even on a cold instance), falling back to stale L1 if `loader()` fails.
async function cached(key, ttl, loader, options = {}) {
    const pool = poolFor(options.pool);
    const hit = pool.store.get(key);
    const cacheOnly = !!options.cacheOnly;
    const forceReload = !!options.forceReload && !cacheOnly;
    if (!forceReload && hit && hit.hasValue && (Date.now() < hit.expires || cacheOnly)) {
        putEntry(pool, key, hit);
        return hit.value;
    }
    if (!forceReload && hit && hit.failedError && Date.now() < hit.expires && (!cacheOnly || options.allowLoad)) {
        throw hit.failedError;
    }
    if (!forceReload && hit && hit.pending) {
        return hit.pending;
    }

    const useShared = !!options.shared && sharedCache && sharedCache.enabled;
    const skipSharedRead = (forceReload || !!(hit && hit.forceReload)) && !cacheOnly;

    let settled = false;
    let pending;
    pending = (async () => {
        let remoteFallback = null;
        try {
            if (useShared && !skipSharedRead) {
                const remote = await sharedCache.get(key);
                if (remote != null) {
                    try {
                        const value = options.deserialize
                            ? await options.deserialize(remote.value)
                            : remote.value;
                        if (value !== undefined) {
                            const ttlMs = typeof ttl === 'function' ? ttl(value) : ttl;
                            const age = Math.max(0, Date.now() - remote.loadedAt);
                            const remaining = ttlMs - age;
                            if (remaining > 0 || cacheOnly) {
                                const localTtl = remaining > 0 ? remaining : Math.min(ttlMs, 5000);
                                putEntry(pool, key, {
                                    hasValue: true,
                                    value,
                                    loadedAt: remote.loadedAt,
                                    version: hit && hit.hasValue ? (hit.version || 0) : 0,
                                    expires: Date.now() + localTtl
                                });
                                return value;
                            }
                            remoteFallback = { value, loadedAt: remote.loadedAt };
                        }
                    } catch (error) {
                        console.warn(`⚠️ Shared cache deserialize failed for ${key}: ${error.message}`);
                    }
                }
            }

            if (cacheOnly && !(options.allowLoad && await options.allowLoad())) {
                throw new QuotaCircuitOpenError(key);
            }

            try {
                const value = await loader();
                const ttlMs = typeof ttl === 'function' ? ttl(value) : ttl;
                const now = Date.now();
                loadSeq += 1;
                putEntry(pool, key, { hasValue: true, value, loadedAt: now, version: loadSeq, expires: now + ttlMs });
                if (useShared) {
                    const remoteTtl = typeof options.sharedTtl === 'function'
                        ? options.sharedTtl(value)
                        : (options.sharedTtl ?? ttlMs);
                    try {
                        const wire = options.serialize ? options.serialize(value) : value;
                        if (wire !== undefined) {
                            keepAlive(sharedCache.set(key, wire, remoteTtl, now));
                        }
                    } catch (error) {
                        console.warn(`⚠️ Shared cache serialize failed for ${key}: ${error.message}`);
                    }
                }
                return value;
            } catch (error) {
                const fallback = (hit && hit.hasValue) ? hit : (remoteFallback ? {
                    hasValue: true,
                    value: remoteFallback.value,
                    loadedAt: remoteFallback.loadedAt,
                    version: 0
                } : null);
                if (fallback) {
                    console.warn(`⚠️ Reload failed for ${key}; serving last good value: ${error.message}`);
                    putEntry(pool, key, { ...fallback, pending: undefined, forceReload: undefined, expires: Date.now() + STALE_RETRY_MS });
                    return fallback.value;
                }
                if (error && error.upstream) {
                    putEntry(pool, key, { hasValue: false, failedError: error, expires: Date.now() + COLD_ERROR_BACKOFF_MS });
                } else {
                    pool.store.delete(key);
                }
                throw error;
            }
        } finally {
            settled = true;
            const current = pool.store.get(key);
            if (pending && current && current.pending === pending) {
                if (hit && hit.hasValue) {
                    putEntry(pool, key, { ...hit, pending: undefined });
                } else if (hit && hit.failedError && Date.now() < hit.expires) {
                    putEntry(pool, key, { ...hit, pending: undefined });
                } else {
                    pool.store.delete(key);
                }
            }
        }
    })();

    if (!settled) {
        putEntry(pool, key, { ...(hit && hit.hasValue ? hit : {}), pending });
    }
    return pending;
}

function cacheLoadedAt(key) {
    const hit = findEntry(key);
    return hit && hit.hasValue ? hit.loadedAt : null;
}

function cacheVersion(key) {
    const hit = findEntry(key);
    return hit && hit.hasValue ? (hit.version || 0) : 0;
}

function clearCached(prefix = '') {
    for (const pool of Object.values(pools)) {
        for (const key of [...pool.store.keys()]) {
            if (key.startsWith(prefix)) pool.store.delete(key);
        }
    }
}

// Marks matching entries as expired but keeps their value, so the next
// cached() call reloads and falls back to the last good value if that fails.
function expireCached(prefix = '') {
    for (const pool of Object.values(pools)) {
        for (const [key, entry] of [...pool.store.entries()]) {
            if (!key.startsWith(prefix)) continue;
            if (entry.failedError && !entry.hasValue) pool.store.delete(key);
            else {
                entry.expires = 0;
                entry.forceReload = true;
            }
        }
    }
}

// Asks the host to keep the function alive until the promise settles. On Vercel
// the function can be frozen once the response is sent; elsewhere (local runs,
// tests) there is no request context and waitUntil does nothing.
function keepAlive(promise) {
    try {
        waitUntil(Promise.resolve(promise).catch(() => {}));
    } catch (error) {
        // No host support; the promise just keeps running on its own.
    }
}

// Resolves with the promise's value, or with `fallback` if it takes longer than
// `ms`. The original promise keeps running so a later caller can use its result.
function withBudget(promise, ms, fallback = null) {
    keepAlive(promise);
    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve(fallback), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = {
    fetchFromCFBD, cached, cacheLoadedAt, cacheVersion, clearCached, expireCached, withBudget, keepAlive,
    setMaxCacheEntries, cacheSize, hasCached, hasFreshCached, isConfigured, setSharedCache, getSharedCache, STALE_RETRY_MS,
    QuotaCircuitOpenError
};
