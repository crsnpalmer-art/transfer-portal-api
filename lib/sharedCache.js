// Shared cross-instance L2 cache backed by Upstash Redis REST API.
//
// Serverless instances lose their in-memory LRU cache on cold starts and across
// regions. This module shares JSON-serializable CFBD responses and derived
// datasets across every Vercel instance using the already-linked Upstash store
// (UPSTASH_REDIS_REST_* or KV_REST_API_*), with gzip compression and a hard
// payload size cap so it never approaches Upstash's 1 MB REST request limit.
//
// Always fails open: when Upstash is unconfigured (local dev, unit tests) or
// transiently unreachable, callers fall back seamlessly to L1 memory + CFBD.

const zlib = require('node:zlib');
const { resolveRedisConfig, createUpstashStore } = require('./pushStore');

const KEY_PREFIX = 'pt:cache:';
const ENVELOPE_PREFIX = 'gz1:';
// Keep comfortably below Upstash's 1 MB single-request limit (base64 + JSON).
const DEFAULT_MAX_ENCODED_BYTES = 750 * 1024;
const MIN_TTL_MS = 1000;

function encodePayload(payload, maxBytes = DEFAULT_MAX_ENCODED_BYTES) {
    const json = JSON.stringify(payload);
    if (!json) return null;
    const compressed = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 6 });
    const encoded = `${ENVELOPE_PREFIX}${compressed.toString('base64')}`;
    if (encoded.length > maxBytes) return null;
    return encoded;
}

function decodePayload(raw) {
    if (typeof raw !== 'string' || !raw.startsWith(ENVELOPE_PREFIX)) return null;
    try {
        const buf = Buffer.from(raw.slice(ENVELOPE_PREFIX.length), 'base64');
        const json = zlib.gunzipSync(buf).toString('utf8');
        const parsed = JSON.parse(json);
        if (!parsed || typeof parsed !== 'object' || !('v' in parsed)) return null;
        return {
            value: parsed.v,
            loadedAt: Number.isFinite(parsed.t) ? parsed.t : Date.now()
        };
    } catch {
        return null;
    }
}

function createSharedCache(env = process.env, {
    backend = null,
    maxEncodedBytes = DEFAULT_MAX_ENCODED_BYTES,
    keyPrefix = KEY_PREFIX,
    log = console
} = {}) {
    const redis = backend ? null : resolveRedisConfig(env);
    const store = backend || (redis ? createUpstashStore(redis.url, redis.token) : null);

    if (!store) {
        return {
            enabled: false,
            kind: 'none',
            async get() { return null; },
            async set() { return false; },
            async del() { return false; },
            async spend() { return false; }
        };
    }

    return {
        enabled: true,
        kind: store.kind || 'upstash',

        async get(key) {
            try {
                const raw = await store.command(['GET', `${keyPrefix}${key}`]);
                if (raw == null) return null;
                return decodePayload(raw);
            } catch (error) {
                log.warn(`⚠️ Shared cache read failed for ${key}: ${error.message}`);
                return null;
            }
        },

        async set(key, value, ttlMs, loadedAt = Date.now()) {
            const px = Math.floor(Number(ttlMs) || 0);
            if (px < MIN_TTL_MS) return false;
            try {
                const encoded = encodePayload({ v: value, t: loadedAt }, maxEncodedBytes);
                if (!encoded) {
                    log.warn(`⚠️ Shared cache skipped oversized entry ${key}`);
                    return false;
                }
                const ok = await store.command(['SET', `${keyPrefix}${key}`, encoded, 'PX', String(px)]);
                return ok === 'OK';
            } catch (error) {
                log.warn(`⚠️ Shared cache write failed for ${key}: ${error.message}`);
                return false;
            }
        },

        async del(key) {
            try {
                await store.command(['DEL', `${keyPrefix}${key}`]);
                return true;
            } catch (error) {
                log.warn(`⚠️ Shared cache delete failed for ${key}: ${error.message}`);
                return false;
            }
        },

        // Takes `cost` from an allowance shared by every instance. The first
        // caller fixes the allowance for `key` at `limit`; later callers use
        // that figure. Resolves true when the cost fits. Unlike the cache
        // methods this fails closed: when the counter can't be read, no spend.
        async spend(key, cost, limit, ttlSeconds) {
            const limitKey = `${keyPrefix}${key}:limit`;
            const usedKey = `${keyPrefix}${key}:used`;
            try {
                const [, fixed] = await store.pipeline([
                    ['SET', limitKey, String(limit), 'NX', 'EX', String(ttlSeconds)],
                    ['GET', limitKey]
                ]);
                const allowance = Number(fixed);
                const used = Number(await store.command(['GET', usedKey])) || 0;
                if (!Number.isFinite(allowance) || used + cost > allowance) return false;
                const replies = await store.pipeline([
                    ...Array.from({ length: cost }, () => ['INCR', usedKey]),
                    ['EXPIRE', usedKey, ttlSeconds]
                ]);
                return Number(replies[cost - 1]) <= allowance;
            } catch (error) {
                log.warn(`⚠️ Shared allowance check failed for ${key}: ${error.message}`);
                return false;
            }
        }
    };
}

module.exports = {
    KEY_PREFIX,
    ENVELOPE_PREFIX,
    DEFAULT_MAX_ENCODED_BYTES,
    encodePayload,
    decodePayload,
    createSharedCache
};
