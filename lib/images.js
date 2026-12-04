// Server-controlled image URL templates and remote kill switches.
//
// Lets the iOS app and website switch image providers or disable team logos /
// player headshots remotely via Vercel environment variables, with no App Store
// update required.

const DEFAULT_TEAM_LOGO_TEMPLATE = 'https://a.espncdn.com/i/teamlogos/ncaa/500/{id}.png';
const DEFAULT_TEAM_LOGO_DARK_TEMPLATE = 'https://a.espncdn.com/i/teamlogos/ncaa/500-dark/{id}.png';
const DEFAULT_PLAYER_HEADSHOT_TEMPLATE = 'https://a.espncdn.com/i/headshots/college-football/players/full/{id}.png';

function envFlag(value, defaultValue = true) {
    if (value == null || value === '') return defaultValue;
    const normalized = String(value).trim().toLowerCase();
    if (['0', 'false', 'off', 'no'].includes(normalized)) return false;
    if (['1', 'true', 'on', 'yes'].includes(normalized)) return true;
    return defaultValue;
}

function normalizeTemplate(value, fallback) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    return trimmed ? trimmed : fallback;
}

function upgradeHttps(url) {
    if (typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    return trimmed.replace(/^http:\/\//i, 'https://');
}

function imageConfig(env = process.env) {
    const teamLogos = envFlag(env.ENABLE_TEAM_LOGOS, true);
    const playerHeadshots = envFlag(env.ENABLE_PLAYER_HEADSHOTS, true);

    return {
        teamLogos,
        playerHeadshots,
        teamLogoTemplate: teamLogos ? normalizeTemplate(env.TEAM_LOGO_TEMPLATE, DEFAULT_TEAM_LOGO_TEMPLATE) : null,
        teamLogoDarkTemplate: teamLogos ? normalizeTemplate(env.TEAM_LOGO_DARK_TEMPLATE, DEFAULT_TEAM_LOGO_DARK_TEMPLATE) : null,
        playerHeadshotTemplate: playerHeadshots ? normalizeTemplate(env.PLAYER_HEADSHOT_TEMPLATE, DEFAULT_PLAYER_HEADSHOT_TEMPLATE) : null
    };
}

module.exports = {
    DEFAULT_TEAM_LOGO_TEMPLATE,
    DEFAULT_TEAM_LOGO_DARK_TEMPLATE,
    DEFAULT_PLAYER_HEADSHOT_TEMPLATE,
    envFlag,
    upgradeHttps,
    imageConfig
};
