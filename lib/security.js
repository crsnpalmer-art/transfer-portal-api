// CORS allowlist and per-IP rate limiting to protect CFBD monthly quota.
//
// Native iOS clients send no Origin header and are always allowed through CORS.
// Browser requests are restricted to the official site, configured preview
// origins (ALLOWED_ORIGINS), and localhost for local development.

const crypto = require('node:crypto');

const DEFAULT_ALLOWED_ORIGINS = [
    'https://ncaatransferportal.app',
    'https://www.ncaatransferportal.app'
];

const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function parseAllowedOrigins(env = process.env) {
    const extra = String(env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    return new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra]);
}

function isOriginAllowed(origin, allowedSet) {
    if (!origin) return true; // Native iOS / server-to-server requests
    if (allowedSet.has(origin)) return true;
    if (LOCAL_ORIGIN_RE.test(origin)) return true;
    return false;
}

function buildCorsOptions(env = process.env) {
    const allowed = parseAllowedOrigins(env);
    return {
        origin(origin, callback) {
            callback(null, isOriginAllowed(origin, allowed));
        },
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS']
    };
}

// Constant-time string comparison. Both sides are hashed first so neither
// their length nor their content leaks through timing.
function safeEqual(given, wanted) {
    if (typeof given !== 'string' || typeof wanted !== 'string') return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(wanted).digest();
    return crypto.timingSafeEqual(a, b);
}

function firstHeaderValue(value) {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string') return '';
    return raw.split(',')[0].trim();
}

// The visitor's address. On Vercel, `x-real-ip` and `x-vercel-forwarded-for`
// are set by the edge (a client cannot forge them), so they win over the
// first `x-forwarded-for` hop, which the caller controls.
function clientIP(req) {
    const headers = (req && req.headers) || {};
    for (const name of ['x-real-ip', 'x-vercel-forwarded-for', 'x-forwarded-for']) {
        const value = firstHeaderValue(headers[name]);
        if (value) return value;
    }
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// True when the request carries `x-portal-internal-key` matching
// INTERNAL_API_KEY: the website's own server, which fronts every visitor from
// a handful of Vercel IPs and would otherwise trip the per-IP limits.
const INTERNAL_KEY_HEADER = 'x-portal-internal-key';
function isTrustedInternalCaller(req, env = process.env) {
    const wanted = String(env.INTERNAL_API_KEY || '').trim();
    if (!wanted) return false;
    const given = firstHeaderValue(req && req.headers && req.headers[INTERNAL_KEY_HEADER]);
    if (!given) return false;
    return safeEqual(given, wanted);
}

// Cron endpoints (`/api/push/poll`, `/api/push/digests`). Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET`. In production CRON_SECRET is required
// (503 when unset, so a missing secret never leaves the jobs callable); in
// other environments REFRESH_SECRET is accepted as a fallback and the routes
// are hidden (404) when neither is set.
function checkCronAuth(req, env = process.env) {
    const production = env.VERCEL_ENV === 'production';
    const secret = production
        ? String(env.CRON_SECRET || '')
        : String(env.CRON_SECRET || env.REFRESH_SECRET || '');
    if (!secret) {
        return production
            ? { ok: false, status: 503, error: 'cron not configured' }
            : { ok: false, status: 404, error: 'Not found' };
    }
    const header = req && req.headers && req.headers.authorization;
    const match = /^Bearer (.+)$/.exec(typeof header === 'string' ? header : '');
    if (!match || !safeEqual(match[1], secret)) {
        return { ok: false, status: 401, error: 'Unauthorized' };
    }
    return { ok: true };
}

function createRateLimiter({
    windowMs = 60 * 1000,
    max = 120,
    maxKeys = 10000,
    skip = null,
    now = () => Date.now(),
    env = process.env
} = {}) {
    const buckets = new Map();

    function sweep(currentTime) {
        if (buckets.size <= maxKeys) return;
        for (const [key, bucket] of buckets) {
            if (currentTime >= bucket.resetAt) buckets.delete(key);
        }
        // If still over cap after dropping expired buckets, evict oldest entries.
        while (buckets.size > maxKeys) {
            const oldestKey = buckets.keys().next().value;
            buckets.delete(oldestKey);
        }
    }

    function middleware(req, res, next) {
        if (env.RATE_LIMIT_DISABLED === 'true') return next();
        if (skip && skip(req)) return next();
        if (isTrustedInternalCaller(req, env)) return next();

        const currentTime = now();
        const key = clientIP(req);
        let bucket = buckets.get(key);
        if (!bucket || currentTime >= bucket.resetAt) {
            bucket = { count: 0, resetAt: currentTime + windowMs };
            buckets.set(key, bucket);
            sweep(currentTime);
        }

        bucket.count += 1;
        const remaining = Math.max(0, max - bucket.count);
        const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - currentTime) / 1000));

        res.set('RateLimit-Limit', String(max));
        res.set('RateLimit-Remaining', String(remaining));

        if (bucket.count > max) {
            res.set('Cache-Control', 'no-store');
            res.set('Retry-After', String(retryAfterSeconds));
            return res.status(429).json({
                error: 'Too many requests. Please try again shortly.'
            });
        }
        next();
    }

    middleware.reset = () => buckets.clear();
    return middleware;
}

module.exports = {
    DEFAULT_ALLOWED_ORIGINS,
    parseAllowedOrigins,
    isOriginAllowed,
    buildCorsOptions,
    safeEqual,
    clientIP,
    INTERNAL_KEY_HEADER,
    isTrustedInternalCaller,
    checkCronAuth,
    createRateLimiter
};
