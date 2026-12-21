// Zero-dependency Apple Push Notification service (APNs) HTTP/2 sender.
//
// Protected by an explicit kill switch (`ENABLE_PUSH=true`). Until ENABLE_PUSH
// is set to `true` and APNS_PRIVATE_KEY / APNS_KEY_ID / APNS_TEAM_ID are
// configured, sends are a safe dry-run and open zero sockets.
//
// A job opens one sender with createApnsSender(), sends every push through it
// (one HTTP/2 session per APNs host, reused for the whole run), and closes it
// in `finally`.

const crypto = require('node:crypto');
const http2 = require('node:http2');

const DEFAULT_BUNDLE_ID = 'ACP-Designs.-026-Transfer-Portal';
const JWT_TTL_MS = 45 * 60 * 1000; // APNs tokens valid for 60 min; refresh at 45 min

let cachedJWT = null;
let cachedJWTAt = 0;

function isPushEnabled(env = process.env) {
    const flag = String(env.ENABLE_PUSH || '').trim().toLowerCase();
    if (!['true', '1', 'yes', 'on'].includes(flag)) return false;
    return !!(env.APNS_PRIVATE_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);
}

function base64Url(input) {
    return Buffer.from(input)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function normalizePrivateKey(raw) {
    return String(raw || '').replace(/\\n/g, '\n').trim();
}

function buildProviderJWT({ keyId, teamId, privateKey, nowSeconds = Math.floor(Date.now() / 1000) }) {
    const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId }));
    const claims = base64Url(JSON.stringify({ iss: teamId, iat: nowSeconds }));
    const unsigned = `${header}.${claims}`;

    const sign = crypto.createSign('SHA256');
    sign.update(unsigned);
    sign.end();
    const signature = sign.sign({
        key: normalizePrivateKey(privateKey),
        dsaEncoding: 'ieee-p1363'
    });

    return `${unsigned}.${base64Url(signature)}`;
}

function clearProviderJWT(expectedJwt = null) {
    if (expectedJwt && cachedJWT !== expectedJwt) return;
    cachedJWT = null;
    cachedJWTAt = 0;
}

function getProviderJWT(env = process.env) {
    const now = Date.now();
    if (cachedJWT && now - cachedJWTAt < JWT_TTL_MS) return cachedJWT;
    cachedJWT = buildProviderJWT({
        keyId: env.APNS_KEY_ID,
        teamId: env.APNS_TEAM_ID,
        privateKey: env.APNS_PRIVATE_KEY
    });
    cachedJWTAt = now;
    return cachedJWT;
}

function buildAPNsPayload(notification) {
    return {
        aps: {
            alert: {
                title: notification.title,
                body: notification.body
            },
            sound: 'default'
        },
        ...(notification.userInfo || {})
    };
}

function apnsHost(environment) {
    return environment === 'sandbox'
        ? 'https://api.sandbox.push.apple.com'
        : 'https://api.push.apple.com';
}

function interpretResponse({ status, reason }) {
    if (status >= 200 && status < 300) {
        return { sent: true, status, reason: null, invalidToken: false };
    }
    const why = reason || (status ? `http_${status}` : 'apns_error');
    const invalidToken = status === 410 || why === 'BadDeviceToken' || why === 'Unregistered';
    return { sent: false, status, reason: why, invalidToken };
}

/**
 * Creates a sender that reuses one HTTP/2 session per APNs host.
 *
 *   const sender = createApnsSender();
 *   try { await sender.send({ apnsToken, environment, notification }); }
 *   finally { await sender.close(); }
 *
 * `send` resolves `{ sent, status, reason, invalidToken }` and never throws on
 * APNs errors. A 403 ExpiredProviderToken clears the cached JWT and retries
 * once. `transport` (tests) replaces the network call: it receives
 * `{ host, apnsToken, environment, topic, payload, collapseId, jwt }` and
 * resolves `{ status, reason }`.
 */
function createApnsSender({
    env = process.env,
    transport = null,
    hostFor = apnsHost,
    connect = (host) => http2.connect(host),
    timeoutMs = 10000
} = {}) {
    const sessions = new Map();

    function sessionFor(host) {
        const existing = sessions.get(host);
        if (existing && !existing.closed && !existing.destroyed) return existing;
        const session = connect(host);
        // Errors reach the request in flight; this only stops them crashing the process.
        session.on('error', () => {});
        session.on('goaway', () => {
            if (sessions.get(host) === session) sessions.delete(host);
        });
        session.on('close', () => {
            if (sessions.get(host) === session) sessions.delete(host);
        });
        sessions.set(host, session);
        return session;
    }

    function requestOnce({ host, apnsToken, topic, payload, collapseId, jwt }) {
        return new Promise(resolve => {
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                resolve(result);
            };

            let session;
            try {
                session = sessionFor(host);
            } catch (err) {
                return finish({ status: 0, reason: err.message });
            }

            const headers = {
                ':method': 'POST',
                ':path': `/3/device/${encodeURIComponent(apnsToken)}`,
                'authorization': `bearer ${jwt}`,
                'apns-topic': topic,
                'apns-push-type': 'alert',
                'apns-priority': '10'
            };
            if (collapseId) headers['apns-collapse-id'] = String(collapseId).slice(0, 64);

            let req;
            try {
                req = session.request(headers);
            } catch (err) {
                return finish({ status: 0, reason: err.message });
            }
            req.setTimeout(timeoutMs, () => {
                try { req.close(); } catch {}
                finish({ status: 0, reason: 'apns_timeout' });
            });

            let status = 0;
            let body = '';
            req.on('response', resHeaders => {
                status = Number(resHeaders[':status'] || 0);
            });
            req.setEncoding('utf8');
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                let reason = null;
                try {
                    const parsed = JSON.parse(body);
                    if (parsed && parsed.reason) reason = parsed.reason;
                } catch {}
                finish({ status, reason });
            });
            req.on('error', err => finish({ status: 0, reason: err.message }));
            req.on('close', () => {
                let reason = null;
                try {
                    const parsed = JSON.parse(body);
                    if (parsed && parsed.reason) reason = parsed.reason;
                } catch {}
                finish({ status, reason: reason || (status ? null : 'apns_stream_closed') });
            });
            req.end(JSON.stringify(payload));
        });
    }

    async function send({ apnsToken, environment = 'production', notification }) {
        if (!isPushEnabled(env)) {
            return { sent: false, status: 0, reason: 'push_disabled', invalidToken: false };
        }
        if (!apnsToken) {
            return { sent: false, status: 0, reason: 'missing_token', invalidToken: true };
        }

        const request = {
            host: hostFor(environment),
            apnsToken,
            environment,
            topic: env.APNS_BUNDLE_ID || DEFAULT_BUNDLE_ID,
            payload: buildAPNsPayload(notification),
            collapseId: notification.collapseId
        };

        for (let attempt = 0; ; attempt += 1) {
            let raw;
            let jwt = null;
            try {
                jwt = getProviderJWT(env);
                raw = typeof transport === 'function'
                    ? await transport({ ...request, jwt })
                    : await requestOnce({ ...request, jwt });
            } catch (err) {
                raw = { status: 0, reason: err && err.message ? err.message : 'apns_error' };
            }
            if (raw && raw.status === 403 && raw.reason === 'ExpiredProviderToken' && attempt === 0) {
                clearProviderJWT(jwt);
                continue;
            }
            return interpretResponse(raw || {});
        }
    }

    async function close() {
        const open = [...sessions.values()];
        sessions.clear();
        await Promise.all(open.map(session => new Promise(resolve => {
            if (session.closed || session.destroyed) return resolve();
            const timer = setTimeout(() => {
                try { session.destroy(); } catch {}
                resolve();
            }, 2000);
            session.close(() => {
                clearTimeout(timer);
                resolve();
            });
        })));
    }

    return {
        send,
        close,
        get openSessions() {
            return sessions.size;
        }
    };
}

/**
 * Sends one push over a short-lived sender (opens and closes its own session).
 * Jobs that send many pushes should use createApnsSender() instead.
 */
async function sendNotification({
    apnsToken,
    environment = 'production',
    notification,
    env = process.env,
    transport = null
}) {
    const sender = createApnsSender({ env, transport });
    try {
        return await sender.send({ apnsToken, environment, notification });
    } finally {
        await sender.close();
    }
}

module.exports = {
    DEFAULT_BUNDLE_ID,
    isPushEnabled,
    buildProviderJWT,
    buildAPNsPayload,
    apnsHost,
    clearProviderJWT,
    createApnsSender,
    sendNotification
};
