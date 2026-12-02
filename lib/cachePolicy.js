// CDN cache lengths. A degraded answer (a fallback, or data missing because
// CFBD failed) is cached briefly so the CDN retries soon instead of holding
// the gap for hours.

const DEGRADED_SECONDS = 60;
const DEGRADED_STALE_SECONDS = 300;

// Returns { seconds, stale } for a response: the normal lengths, or the short
// ones when `degraded` is true (never longer than the normal ones).
function cacheSecondsFor(degraded, seconds, stale = seconds * 12) {
    if (!degraded) return { seconds, stale };
    return {
        seconds: Math.min(seconds, DEGRADED_SECONDS),
        stale: Math.min(stale, DEGRADED_STALE_SECONDS)
    };
}

module.exports = { cacheSecondsFor, DEGRADED_SECONDS, DEGRADED_STALE_SECONDS };
