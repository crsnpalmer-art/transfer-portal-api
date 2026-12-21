// Pluggable storage and validation for push device registrations, portal snapshots,
// dedupe history, daily send counts, digest queues, and job locks.
//
// Uses Upstash Redis REST API when UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
// (or the KV_REST_API_URL + KV_REST_API_TOKEN pair that Vercel Storage adds when
// an Upstash database is linked) are set (zero external npm packages, stateless
// across Vercel serverless runs),
// and falls back to an in-memory store for local dev and unit tests. Both
// backends take the same Redis command arrays, so the store logic above them
// is shared and the memory store behaves like the real one.
//
// Layout (no read-modify-write of shared blobs):
//   pt:push:devices                 hash, field = deviceId, value = device JSON
//   pt:push:digest:<deviceId>       list of held events (capped at 100, 30-day TTL)
//   pt:push:state:<cycle>           poll state JSON (snapshot, pending, trends)
//   pt:push:dedupe:<dedupeKey>      sent marker, 45-day TTL
//   pt:push:count:<deviceId>:<day>  sends on the device's local date, 3-day TTL
//   pt:push:lock:<name>             job lock (SET NX EX), released by owner only

const crypto = require('node:crypto');
const { normalizeTeamName } = require('./teams');

const HEX_TOKEN_RE = /^[a-f0-9]{32,512}$/i;
const DEVICE_ID_RE = /^[a-z0-9._-]{8,128}$/i;
const VALID_DELIVERY_MODES = new Set(['instant', 'daily_digest', 'weekly_digest']);

function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) return fallback;
    return n;
}

const MAX_LIST_ITEMS = 100;
const MAX_STRING_LENGTH = 100;

function sanitizeStringList(list, maxItems = MAX_LIST_ITEMS) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || trimmed.length > MAX_STRING_LENGTH || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
        if (out.length >= maxItems) break;
    }
    return out;
}

function sanitizeTeamList(list, maxItems = MAX_LIST_ITEMS) {
    const raw = sanitizeStringList(list, maxItems);
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const canonical = normalizeTeamName(item) || item;
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        out.push(canonical);
    }
    return out;
}

// A time zone the runtime accepts; an invalid one becomes UTC, a missing one
// keeps the app's historical default (US Central).
function normalizeTimeZone(value) {
    if (typeof value !== 'string' || !value.trim()) return 'America/Chicago';
    const tz = value.trim().slice(0, 64);
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return tz;
    } catch {
        return 'UTC';
    }
}

function validateRegistrationPayload(body) {
    if (!body || typeof body !== 'object') {
        return { error: 'Invalid JSON body' };
    }
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (!DEVICE_ID_RE.test(deviceId)) {
        return { error: 'Invalid deviceId' };
    }
    const apnsToken = typeof body.apnsToken === 'string' ? body.apnsToken.trim().toLowerCase() : '';
    if (!HEX_TOKEN_RE.test(apnsToken)) {
        return { error: 'Invalid apnsToken' };
    }
    const environment = body.environment === 'sandbox' ? 'sandbox' : 'production';
    // `uid` is accepted for older app builds but deliberately not stored.

    const rawPrefs = (body.preferences && typeof body.preferences === 'object') ? body.preferences : {};
    const deliveryMode = VALID_DELIVERY_MODES.has(rawPrefs.deliveryMode) ? rawPrefs.deliveryMode : 'instant';
    const tz = normalizeTimeZone(rawPrefs.timeZoneIdentifier);

    const preferences = {
        isEnabled: Boolean(rawPrefs.isEnabled),
        deliveryMode,
        digestHour: clampInt(rawPrefs.digestHour, 0, 23, 20),
        quietHoursEnabled: rawPrefs.quietHoursEnabled !== false,
        quietStartHour: clampInt(rawPrefs.quietStartHour, 0, 23, 22),
        quietEndHour: clampInt(rawPrefs.quietEndHour, 0, 23, 8),
        dailyCap: clampInt(rawPrefs.dailyCap, 0, 50, 5),
        watchedPlayerMoves: rawPrefs.watchedPlayerMoves !== false,
        favoriteTeamMoves: rawPrefs.favoriteTeamMoves !== false,
        teamCommitsOnly: Boolean(rawPrefs.teamCommitsOnly),
        topRatedMoves: rawPrefs.topRatedMoves !== false,
        portalWindowReminders: rawPrefs.portalWindowReminders !== false,
        trendsEnabled: Boolean(rawPrefs.trendsEnabled),
        timeZoneIdentifier: tz
    };

    return {
        value: {
            deviceId,
            apnsToken,
            environment,
            favoriteTeams: sanitizeTeamList(body.favoriteTeams, MAX_LIST_ITEMS),
            watchedPlayers: sanitizeStringList(body.watchedPlayers, MAX_LIST_ITEMS),
            followedConferences: sanitizeStringList(body.followedConferences, 20),
            followedPositions: sanitizeStringList(body.followedPositions, 30),
            preferences,
            updatedAt: new Date().toISOString()
        }
    };
}

// ── Storage backends ──────────────────────────────────────────────────────────
//
// A backend runs Redis commands given as arrays of strings:
//   command(args) -> result, pipeline([args, ...]) -> [result, ...],
//   compareAndDelete(key, value) -> boolean.

// In-memory subset of Redis with the same reply shapes as Upstash REST.
function createMemoryStore({ now = () => Date.now() } = {}) {
    const data = new Map(); // key -> { type, value, expiresAt }

    function live(key) {
        const entry = data.get(key);
        if (!entry) return null;
        if (entry.expiresAt != null && now() >= entry.expiresAt) {
            data.delete(key);
            return null;
        }
        return entry;
    }

    function ofType(key, type, create) {
        let entry = live(key);
        if (entry && entry.type !== type) {
            throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
        }
        if (!entry && create) {
            entry = { type, value: type === 'hash' ? new Map() : type === 'list' ? [] : '', expiresAt: null };
            data.set(key, entry);
        }
        return entry;
    }

    function dropIfEmpty(key, entry) {
        if (!entry) return;
        if ((entry.type === 'hash' && entry.value.size === 0) || (entry.type === 'list' && entry.value.length === 0)) {
            data.delete(key);
        }
    }

    function listIndex(len, i) {
        const n = Number(i);
        return n < 0 ? len + n : n;
    }

    function exec(args) {
        const [rawCmd, ...rest] = args.map(a => String(a));
        const cmd = rawCmd.toUpperCase();
        switch (cmd) {
            case 'GET': {
                const entry = ofType(rest[0], 'string', false);
                return entry ? entry.value : null;
            }
            case 'MGET':
                return rest.map(k => {
                    const entry = live(k);
                    return entry && entry.type === 'string' ? entry.value : null;
                });
            case 'SET': {
                const [key, value, ...opts] = rest;
                let nx = false;
                let ttlMs = null;
                for (let i = 0; i < opts.length; i += 1) {
                    const o = opts[i].toUpperCase();
                    if (o === 'NX') nx = true;
                    else if (o === 'EX') ttlMs = Number(opts[++i]) * 1000;
                    else if (o === 'PX') ttlMs = Number(opts[++i]);
                }
                if (nx && live(key)) return null;
                data.set(key, { type: 'string', value, expiresAt: ttlMs != null ? now() + ttlMs : null });
                return 'OK';
            }
            case 'DEL': {
                let n = 0;
                for (const k of rest) if (live(k) && data.delete(k)) n += 1;
                return n;
            }
            case 'INCR': {
                const entry = ofType(rest[0], 'string', true);
                const next = (Number(entry.value) || 0) + 1;
                entry.value = String(next);
                return next;
            }
            case 'EXPIRE': {
                const entry = live(rest[0]);
                if (!entry) return 0;
                entry.expiresAt = now() + Number(rest[1]) * 1000;
                return 1;
            }
            case 'HSET': {
                const entry = ofType(rest[0], 'hash', true);
                let added = 0;
                for (let i = 1; i + 1 < rest.length; i += 2) {
                    if (!entry.value.has(rest[i])) added += 1;
                    entry.value.set(rest[i], rest[i + 1]);
                }
                return added;
            }
            case 'HGET': {
                const entry = ofType(rest[0], 'hash', false);
                return entry && entry.value.has(rest[1]) ? entry.value.get(rest[1]) : null;
            }
            case 'HMGET': {
                const entry = ofType(rest[0], 'hash', false);
                return rest.slice(1).map(f => (entry && entry.value.has(f) ? entry.value.get(f) : null));
            }
            case 'HGETALL': {
                const entry = ofType(rest[0], 'hash', false);
                if (!entry) return [];
                const flat = [];
                for (const [f, v] of entry.value) flat.push(f, v);
                return flat;
            }
            case 'HDEL': {
                const entry = ofType(rest[0], 'hash', false);
                if (!entry) return 0;
                let n = 0;
                for (const f of rest.slice(1)) if (entry.value.delete(f)) n += 1;
                dropIfEmpty(rest[0], entry);
                return n;
            }
            case 'RPUSH': {
                const entry = ofType(rest[0], 'list', true);
                entry.value.push(...rest.slice(1));
                return entry.value.length;
            }
            case 'LRANGE': {
                const entry = ofType(rest[0], 'list', false);
                if (!entry) return [];
                const len = entry.value.length;
                const start = Math.max(0, listIndex(len, rest[1]));
                const stop = Math.min(len - 1, listIndex(len, rest[2]));
                return start > stop ? [] : entry.value.slice(start, stop + 1);
            }
            case 'LTRIM': {
                const entry = ofType(rest[0], 'list', false);
                if (!entry) return 'OK';
                const len = entry.value.length;
                const start = Math.max(0, listIndex(len, rest[1]));
                const stop = Math.min(len - 1, listIndex(len, rest[2]));
                entry.value = start > stop ? [] : entry.value.slice(start, stop + 1);
                dropIfEmpty(rest[0], entry);
                return 'OK';
            }
            default:
                throw new Error(`memory store: unsupported command ${cmd}`);
        }
    }

    return {
        kind: 'memory',
        async command(args) {
            return exec(args);
        },
        async pipeline(list) {
            return list.map(exec);
        },
        async compareAndDelete(key, value) {
            const entry = live(key);
            if (!entry || entry.type !== 'string' || entry.value !== String(value)) return false;
            data.delete(key);
            return true;
        },
        async popLists(keys) {
            return keys.map(key => {
                const entry = ofType(key, 'list', false);
                if (!entry) return [];
                const items = entry.value.slice();
                data.delete(key);
                return items;
            });
        }
    };
}

const COMPARE_AND_DELETE_LUA =
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
const POP_LIST_LUA =
    "local items = redis.call('lrange', KEYS[1], 0, -1); if #items > 0 then redis.call('del', KEYS[1]) end; return items";

function createUpstashStore(url, token, { fetchImpl = (...a) => fetch(...a) } = {}) {
    const base = url.replace(/\/+$/, '');

    async function post(path, body) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
        return res.json();
    }

    const stringify = args => args.map(a => String(a));

    return {
        kind: 'upstash',
        async command(args) {
            const json = await post('', stringify(args));
            if (json && json.error) throw new Error(`Upstash: ${json.error}`);
            return json.result;
        },
        async pipeline(list) {
            if (list.length === 0) return [];
            const json = await post('/pipeline', list.map(stringify));
            if (!Array.isArray(json)) throw new Error('Upstash: unexpected pipeline reply');
            return json.map(item => {
                if (item && item.error) throw new Error(`Upstash: ${item.error}`);
                return item ? item.result : null;
            });
        },
        async compareAndDelete(key, value) {
            const json = await post('', ['EVAL', COMPARE_AND_DELETE_LUA, '1', String(key), String(value)]);
            if (json && json.error) throw new Error(`Upstash: ${json.error}`);
            return Number(json.result) === 1;
        },
        async popLists(keys) {
            if (keys.length === 0) return [];
            const commands = keys.map(key => ['EVAL', POP_LIST_LUA, '1', String(key)]);
            const results = await this.pipeline(commands);
            return results.map(r => (Array.isArray(r) ? r : []));
        }
    };
}

// Upstash REST credentials, taken as a pair: UPSTASH_REDIS_REST_* first, then
// the KV_REST_API_* names Vercel Storage sets for a linked Upstash database.
// A URL from one pair is never combined with a token from the other.
const REDIS_ENV_PAIRS = [
    ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
    ['KV_REST_API_URL', 'KV_REST_API_TOKEN']
];
function resolveRedisConfig(env = process.env) {
    for (const [urlName, tokenName] of REDIS_ENV_PAIRS) {
        const url = String(env[urlName] || '').trim();
        const token = String(env[tokenName] || '').trim();
        if (url && token) return { url, token, source: urlName };
    }
    return null;
}

// True when a durable (Upstash) store is configured.
function isDurableStoreConfigured(env = process.env) {
    return resolveRedisConfig(env) !== null;
}

const DAY_SECONDS = 24 * 60 * 60;
const DEDUPE_TTL_SECONDS = 45 * DAY_SECONDS;
const COUNT_TTL_SECONDS = 3 * DAY_SECONDS;
const DIGEST_TTL_SECONDS = 30 * DAY_SECONDS;
const DIGEST_QUEUE_MAX = 100;
const RECENT_EVENTS_MAX = 5000;
const PIPELINE_CHUNK = 500;

function chunk(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

function parseJSON(raw) {
    if (raw == null) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

// The fields detectTrends reads; keeps the 24h event window small.
function compactRecentEvent(e) {
    return {
        type: e.type,
        origin: e.origin || null,
        destination: e.destination || null,
        position: e.position || null,
        rating: e.rating ?? null,
        stars: e.stars ?? null,
        involvesFBS: !!e.involvesFBS,
        detectedAt: e.detectedAt
    };
}

const COOLDOWN_TTL_MS = 2 * DAY_SECONDS * 1000;

function createPushStore(env = process.env, { backend = null, maxStateBytes = null } = {}) {
    const redis = resolveRedisConfig(env);
    const store = backend || (redis
        ? createUpstashStore(redis.url, redis.token)
        : createMemoryStore());

    const DEVICES_KEY = 'pt:push:devices';
    const STATE_KEY = cycle => `pt:push:state:${cycle}`;
    const DIGEST_KEY = deviceId => `pt:push:digest:${deviceId}`;
    const COUNT_KEY = (deviceId, day) => `pt:push:count:${deviceId}:${day}`;
    const DEDUPE_KEY = key => `pt:push:dedupe:${key}`;
    const LOCK_KEY = name => `pt:push:lock:${name}`;

    async function pipelineChunked(commands) {
        const results = [];
        for (const part of chunk(commands, PIPELINE_CHUNK)) {
            results.push(...(await store.pipeline(part)));
        }
        return results;
    }

    return {
        kind: store.kind,
        durable: store.kind === 'upstash',

        async listDevices() {
            const flat = (await store.command(['HGETALL', DEVICES_KEY])) || [];
            const devices = [];
            for (let i = 0; i + 1 < flat.length; i += 2) {
                const device = parseJSON(flat[i + 1]);
                if (device && device.deviceId) devices.push(device);
            }
            return devices;
        },

        async getDevice(deviceId) {
            return parseJSON(await store.command(['HGET', DEVICES_KEY, deviceId]));
        },

        async upsertDevice(device) {
            await store.command(['HSET', DEVICES_KEY, device.deviceId, JSON.stringify(device)]);
            return device;
        },

        async removeDevice(deviceId) {
            const [removed] = await store.pipeline([
                ['HDEL', DEVICES_KEY, deviceId],
                ['DEL', DIGEST_KEY(deviceId)]
            ]);
            return Number(removed) > 0;
        },

        // Prunes a device APNs rejected, unless it re-registered with a new
        // token since the job read it.
        async removeDeviceIfToken(deviceId, apnsToken) {
            const current = await this.getDevice(deviceId);
            if (!current || current.apnsToken !== apnsToken) return false;
            return this.removeDevice(deviceId);
        },

        async getPollState(cycle) {
            const raw = await store.command(['GET', STATE_KEY(cycle)]);
            const { decodePayload } = require('./sharedCache');
            const decoded = decodePayload(raw);
            const state = decoded ? decoded.value : parseJSON(raw);
            return {
                snapshot: (state && state.snapshot) || null,
                pending: (state && state.pending) || {},
                recentEvents24h: (state && state.recentEvents24h) || [],
                trendCooldowns: (state && state.trendCooldowns) || {},
                lastPortalLoadedAt: (state && Number.isFinite(state.lastPortalLoadedAt))
                    ? state.lastPortalLoadedAt
                    : null
            };
        },

        async savePollState(cycle, state, now = new Date()) {
            const nowMs = now.getTime();
            const cutoff = nowMs - DAY_SECONDS * 1000;
            const cooldownCutoff = nowMs - COOLDOWN_TTL_MS;
            const recent = (state.recentEvents24h || [])
                .filter(e => {
                    const t = Date.parse(e.detectedAt);
                    return Number.isFinite(t) && t >= cutoff;
                })
                .slice(-RECENT_EVENTS_MAX)
                .map(compactRecentEvent);
            const cooldowns = {};
            for (const [key, ts] of Object.entries(state.trendCooldowns || {})) {
                if (Number.isFinite(ts) && ts >= cooldownCutoff) {
                    cooldowns[key] = ts;
                }
            }
            const payload = {
                snapshot: state.snapshot,
                pending: state.pending || {},
                recentEvents24h: recent,
                trendCooldowns: cooldowns,
                lastPortalLoadedAt: Number.isFinite(state.lastPortalLoadedAt)
                    ? state.lastPortalLoadedAt
                    : null
            };
            const { encodePayload, DEFAULT_MAX_ENCODED_BYTES } = require('./sharedCache');
            const cap = maxStateBytes || DEFAULT_MAX_ENCODED_BYTES;
            let encoded = encodePayload({ v: payload, t: nowMs }, cap);
            while (!encoded && payload.recentEvents24h.length > 0) {
                const nextLen = payload.recentEvents24h.length <= 1
                    ? 0
                    : Math.floor(payload.recentEvents24h.length / 2);
                payload.recentEvents24h = nextLen > 0 ? payload.recentEvents24h.slice(-nextLen) : [];
                encoded = encodePayload({ v: payload, t: nowMs }, cap);
            }
            if (!encoded) {
                encoded = encodePayload({ v: payload, t: nowMs }, Infinity);
            }
            await store.command(['SET', STATE_KEY(cycle), encoded]);
        },

        // Marks each dedupe key as sent (SET NX, 45-day TTL). Returns the keys
        // this call claimed; keys claimed earlier are left out.
        async claimDedupeKeys(keys) {
            const unique = [...new Set(keys)];
            const results = await pipelineChunked(
                unique.map(k => ['SET', DEDUPE_KEY(k), '1', 'NX', 'EX', DEDUPE_TTL_SECONDS])
            );
            const claimed = new Set();
            unique.forEach((k, i) => { if (results[i] === 'OK') claimed.add(k); });
            return claimed;
        },

        // `pairs`: [{ deviceId, day }] -> Map(deviceId -> sends that local day)
        async getDailyCounts(pairs) {
            const counts = new Map();
            for (const part of chunk(pairs, PIPELINE_CHUNK)) {
                if (part.length === 0) continue;
                const values = await store.command(['MGET', ...part.map(p => COUNT_KEY(p.deviceId, p.day))]);
                part.forEach((p, i) => counts.set(p.deviceId, Number((values || [])[i]) || 0));
            }
            return counts;
        },

        async incrementDailyCount(deviceId, day) {
            const [value] = await store.pipeline([
                ['INCR', COUNT_KEY(deviceId, day)],
                ['EXPIRE', COUNT_KEY(deviceId, day), COUNT_TTL_SECONDS]
            ]);
            return Number(value) || 0;
        },

        // `queues`: Map or object deviceId -> [event]. Appends atomically per
        // device and keeps the newest DIGEST_QUEUE_MAX.
        async enqueueDigests(queues) {
            const entries = queues instanceof Map ? [...queues] : Object.entries(queues);
            const commands = [];
            for (const [deviceId, events] of entries) {
                if (!events || events.length === 0) continue;
                const key = DIGEST_KEY(deviceId);
                commands.push(['RPUSH', key, ...events.map(e => JSON.stringify(e))]);
                commands.push(['LTRIM', key, -DIGEST_QUEUE_MAX, -1]);
                commands.push(['EXPIRE', key, DIGEST_TTL_SECONDS]);
            }
            await pipelineChunked(commands);
        },

        async getDigestQueues(deviceIds) {
            const results = await pipelineChunked(deviceIds.map(id => ['LRANGE', DIGEST_KEY(id), 0, -1]));
            const queues = new Map();
            deviceIds.forEach((id, i) => {
                const items = (results[i] || []).map(parseJSON).filter(Boolean);
                if (items.length) queues.set(id, items);
            });
            return queues;
        },

        // `counts`: Map or object deviceId -> number of items just read. Drops
        // those from the head of each queue, keeping anything a poll appended since.
        async consumeDigestQueues(counts) {
            const entries = counts instanceof Map ? [...counts] : Object.entries(counts);
            await pipelineChunked(entries
                .filter(([, count]) => count > 0)
                .map(([deviceId, count]) => ['LTRIM', DIGEST_KEY(deviceId), count, -1]));
        },

        // Atomically reads and clears each requested device's digest queue so a
        // concurrent poll's RPUSH + LTRIM cannot shift indices and drop new events.
        async popDigestQueues(deviceIds) {
            const queues = new Map();
            if (!deviceIds || deviceIds.length === 0) return queues;
            if (typeof store.popLists === 'function') {
                for (const part of chunk(deviceIds, PIPELINE_CHUNK)) {
                    const results = await store.popLists(part.map(DIGEST_KEY));
                    part.forEach((id, i) => {
                        const items = (results[i] || []).map(parseJSON).filter(Boolean);
                        if (items.length) queues.set(id, items);
                    });
                }
                return queues;
            }
            const existing = await this.getDigestQueues(deviceIds);
            if (existing.size > 0) {
                await this.consumeDigestQueues(new Map([...existing].map(([id, items]) => [id, items.length])));
            }
            return existing;
        },

        async acquireLock(name, ttlSeconds) {
            const token = crypto.randomUUID();
            const ok = await store.command(['SET', LOCK_KEY(name), token, 'NX', 'EX', ttlSeconds]);
            return ok === 'OK' ? token : null;
        },

        async releaseLock(name, token) {
            if (!token) return false;
            return store.compareAndDelete(LOCK_KEY(name), token);
        }
    };
}

module.exports = {
    DEVICE_ID_RE,
    MAX_LIST_ITEMS,
    DEDUPE_TTL_SECONDS,
    COUNT_TTL_SECONDS,
    DIGEST_QUEUE_MAX,
    normalizeTimeZone,
    validateRegistrationPayload,
    createMemoryStore,
    createUpstashStore,
    isDurableStoreConfigured,
    resolveRedisConfig,
    createPushStore
};
