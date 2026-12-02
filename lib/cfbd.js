// CollegeFootballData (CFBD) client with a request timeout and a small
// in-memory cache. The memory cache only lives as long as one serverless
// instance; the CDN cache headers set in api/index.js do most of the work.

const { waitUntil } = require('@vercel/functions');

const CFBD_BASE_URL = 'https://api.collegefootballdata.com';
const DEFAULT_TIMEOUT_MS = 9000;

function isConfigured() {
    return !!process.env.CFBD_API_KEY;
}

// CFBD rejects bursts with 429, so calls go through a small queue and a
// rate-limited or failed call is retried a couple of times before giving up.
const MAX_CONCURRENT = 4;
const RETRY_DELAYS_MS = [600, 1800];
let active = 0;
const waiting = [];

async function withSlot(task) {
    if (active >= MAX_CONCURRENT) {
        await new Promise(resolve => waiting.push(resolve));
    }
    active += 1;
    try {
        return await task();
    } finally {
        active -= 1;
        const next = waiting.shift();
        if (next) next();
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
async function fetchFromCFBD(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS, timeoutRetries = 0 } = {}) {
    const url = `${CFBD_BASE_URL}${endpoint}`;
    console.log(`📡 Fetching from CFBD: ${url}`);

    return withSlot(async () => {
        let timeoutsLeft = timeoutRetries;
        for (let attempt = 0; ; attempt++) {
            try {
                return await requestOnce(url, endpoint, timeoutMs);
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
    });
}

// ── In-memory cache ──────────────────────────────────────────────────────────
// cached(key, ttl, loader) returns the cached value while it is fresh, shares
// one in-flight load between concurrent callers, and falls back to the last
// good value if a reload fails. `ttl` may be a number of milliseconds or a
// function of the loaded value (so a degraded result can be kept for less time).

const store = new Map();

// Keys come partly from user input (player names, search text), so the map is
// capped. The least recently used entries go first; an entry with a load in
// flight is never evicted.
let maxEntries = 500;

function setMaxCacheEntries(n) {
    maxEntries = n;
    evictExcess();
}

function cacheSize() {
    return store.size;
}

function hasCached(key) {
    return store.has(key);
}

// Writing an entry also moves it to the newest end of the map.
function putEntry(key, entry) {
    store.delete(key);
    store.set(key, entry);
    evictExcess();
}

function evictExcess() {
    if (store.size <= maxEntries) return;
    for (const [key, entry] of store) {
        if (store.size <= maxEntries) break;
        if (!entry.pending) store.delete(key);
    }
}

async function cached(key, ttl, loader) {
    const hit = store.get(key);
    if (hit && hit.hasValue && Date.now() < hit.expires) {
        putEntry(key, hit);
        return hit.value;
    }
    if (hit && hit.pending) {
        return hit.pending;
    }

    const pending = (async () => {
        try {
            const value = await loader();
            const ttlMs = typeof ttl === 'function' ? ttl(value) : ttl;
            putEntry(key, { hasValue: true, value, loadedAt: Date.now(), expires: Date.now() + ttlMs });
            return value;
        } catch (error) {
            if (hit && hit.hasValue) {
                console.warn(`⚠️ Reload failed for ${key}; serving last good value: ${error.message}`);
                putEntry(key, { ...hit, pending: undefined });
                return hit.value;
            }
            store.delete(key);
            throw error;
        }
    })();

    putEntry(key, { ...(hit || {}), pending });
    return pending;
}

function cacheLoadedAt(key) {
    const hit = store.get(key);
    return hit && hit.hasValue ? hit.loadedAt : null;
}

function clearCached(prefix = '') {
    for (const key of [...store.keys()]) {
        if (key.startsWith(prefix)) store.delete(key);
    }
}

// Marks matching entries as expired but keeps their value, so the next
// cached() call reloads and falls back to the last good value if that fails.
function expireCached(prefix = '') {
    for (const [key, entry] of store) {
        if (key.startsWith(prefix)) entry.expires = 0;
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
    fetchFromCFBD, cached, cacheLoadedAt, clearCached, expireCached, withBudget, keepAlive,
    setMaxCacheEntries, cacheSize, hasCached, isConfigured
};
