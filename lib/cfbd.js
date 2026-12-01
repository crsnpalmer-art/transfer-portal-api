// CollegeFootballData (CFBD) client with a request timeout and a small
// in-memory cache. The memory cache only lives as long as one serverless
// instance; the CDN cache headers set in api/index.js do most of the work.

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
            throw new Error(`CFBD timed out after ${timeoutMs}ms: ${endpoint}`);
        }
        throw error;
    }
}

async function fetchFromCFBD(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const url = `${CFBD_BASE_URL}${endpoint}`;
    console.log(`📡 Fetching from CFBD: ${url}`);

    return withSlot(async () => {
        for (let attempt = 0; ; attempt++) {
            try {
                return await requestOnce(url, endpoint, timeoutMs);
            } catch (error) {
                if (!error.retryable || attempt >= RETRY_DELAYS_MS.length) throw error;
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

async function cached(key, ttl, loader) {
    const hit = store.get(key);
    if (hit && hit.hasValue && Date.now() < hit.expires) {
        return hit.value;
    }
    if (hit && hit.pending) {
        return hit.pending;
    }

    const pending = (async () => {
        try {
            const value = await loader();
            const ttlMs = typeof ttl === 'function' ? ttl(value) : ttl;
            store.set(key, { hasValue: true, value, loadedAt: Date.now(), expires: Date.now() + ttlMs });
            return value;
        } catch (error) {
            if (hit && hit.hasValue) {
                console.warn(`⚠️ Reload failed for ${key}; serving last good value: ${error.message}`);
                store.set(key, { ...hit, pending: undefined });
                return hit.value;
            }
            store.delete(key);
            throw error;
        }
    })();

    store.set(key, { ...(hit || {}), pending });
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

// Resolves with the promise's value, or with `fallback` if it takes longer than
// `ms`. The original promise keeps running so a later caller can use its result.
function withBudget(promise, ms, fallback = null) {
    let timer;
    const timeout = new Promise(resolve => {
        timer = setTimeout(() => resolve(fallback), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = { fetchFromCFBD, cached, cacheLoadedAt, clearCached, withBudget, isConfigured };
