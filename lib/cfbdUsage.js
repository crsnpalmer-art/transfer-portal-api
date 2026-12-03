// CFBD account quota for /api/health. GET /info has the monthly limit and the
// calls left; GET /info/usage has the last seven days by endpoint. Neither call
// counts against the quota.

const USAGE_TTL_MS = 15 * 60 * 1000;
const USAGE_DEGRADED_TTL_MS = 5 * 60 * 1000;
const TOP_ENDPOINTS = 5;

const num = value => (Number.isFinite(value) ? value : null);

// Shapes the two CFBD answers into what health reports. Either may be null
// (that call failed); the result says which part is missing.
function summarizeUsage(info, usage) {
    const quota = info ? {
        tier: info.tierName ?? null,
        monthlyLimit: num(info.monthlyLimit),
        used: num(info.usedCalls),
        remaining: num(info.remainingCalls),
        percentUsed: num(info.monthlyLimit) && num(info.usedCalls) !== null
            ? Math.round((info.usedCalls / info.monthlyLimit) * 1000) / 10
            : null,
        resetsAt: info.resetAt ?? null
    } : null;

    const lastSevenDays = usage ? {
        start: usage.window?.start ?? null,
        end: usage.window?.end ?? null,
        requests: num(usage.totals?.requests),
        topEndpoints: (Array.isArray(usage.topEndpoints) ? usage.topEndpoints : [])
            .slice(0, TOP_ENDPOINTS)
            .map(row => ({ endpoint: row.endpoint, requests: num(row.requests) }))
    } : null;

    return { quota, lastSevenDays, degraded: !quota || !lastSevenDays };
}

// Loads both calls. Throws only when both fail, so cached() keeps nothing (or
// the last good value); a half answer is kept for a minute, a full one for 15.
async function loadUsage(fetchFromCFBD) {
    const [info, usage] = await Promise.allSettled([
        fetchFromCFBD('/info', { timeoutMs: 5000 }),
        fetchFromCFBD('/info/usage', { timeoutMs: 8000 })
    ]);
    if (info.status === 'rejected') {
        console.warn(`⚠️ CFBD /info failed: ${info.reason?.message || info.reason}`);
    }
    if (usage.status === 'rejected') {
        console.warn(`⚠️ CFBD /info/usage failed: ${usage.reason?.message || usage.reason}`);
    }
    if (info.status === 'rejected' && usage.status === 'rejected') {
        throw info.reason;
    }
    return summarizeUsage(
        info.status === 'fulfilled' ? info.value : null,
        usage.status === 'fulfilled' ? usage.value : null
    );
}

const usageTTL = summary => (summary.degraded ? USAGE_DEGRADED_TTL_MS : USAGE_TTL_MS);

module.exports = { summarizeUsage, loadUsage, usageTTL, USAGE_TTL_MS, USAGE_DEGRADED_TTL_MS };
