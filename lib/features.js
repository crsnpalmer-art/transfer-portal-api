// Server-side feature flags the apps read from /api/seasons and /api/teams.

const { isPushEnabled } = require('./apns');
const { isDurableStoreConfigured } = require('./pushStore');

// Push is only offered when an alert can actually reach the phone: the kill
// switch is on with APNs credentials (ENABLE_PUSH + APNS_*), and registrations
// survive across serverless runs (Upstash configured). The iOS app hides its
// notification permission prompt unless this is true.
function isPushDeliverable(env = process.env) {
    return isPushEnabled(env) && isDurableStoreConfigured(env);
}

function featureFlags(env = process.env) {
    return { push: isPushDeliverable(env) };
}

module.exports = { isPushDeliverable, featureFlags };
