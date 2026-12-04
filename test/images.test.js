const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_TEAM_LOGO_TEMPLATE,
    DEFAULT_TEAM_LOGO_DARK_TEMPLATE,
    DEFAULT_PLAYER_HEADSHOT_TEMPLATE,
    imageConfig,
    upgradeHttps
} = require('../lib/images');

test('imageConfig defaults to enabled with default templates', () => {
    const cfg = imageConfig({});
    assert.equal(cfg.teamLogos, true);
    assert.equal(cfg.playerHeadshots, true);
    assert.equal(cfg.teamLogoTemplate, DEFAULT_TEAM_LOGO_TEMPLATE);
    assert.equal(cfg.teamLogoDarkTemplate, DEFAULT_TEAM_LOGO_DARK_TEMPLATE);
    assert.equal(cfg.playerHeadshotTemplate, DEFAULT_PLAYER_HEADSHOT_TEMPLATE);
});

test('imageConfig kill switches null out disabled templates', () => {
    const cfg = imageConfig({
        ENABLE_TEAM_LOGOS: 'false',
        ENABLE_PLAYER_HEADSHOTS: '0'
    });
    assert.equal(cfg.teamLogos, false);
    assert.equal(cfg.playerHeadshots, false);
    assert.equal(cfg.teamLogoTemplate, null);
    assert.equal(cfg.teamLogoDarkTemplate, null);
    assert.equal(cfg.playerHeadshotTemplate, null);
});

test('imageConfig accepts custom provider templates when enabled', () => {
    const cfg = imageConfig({
        TEAM_LOGO_TEMPLATE: 'https://cdn.example.com/logos/{id}.webp',
        TEAM_LOGO_DARK_TEMPLATE: 'https://cdn.example.com/logos-dark/{id}.webp',
        PLAYER_HEADSHOT_TEMPLATE: 'https://cdn.example.com/players/{id}.webp'
    });
    assert.equal(cfg.teamLogos, true);
    assert.equal(cfg.teamLogoTemplate, 'https://cdn.example.com/logos/{id}.webp');
    assert.equal(cfg.teamLogoDarkTemplate, 'https://cdn.example.com/logos-dark/{id}.webp');
    assert.equal(cfg.playerHeadshotTemplate, 'https://cdn.example.com/players/{id}.webp');
});

test('upgradeHttps upgrades http URLs and preserves https URLs', () => {
    assert.equal(upgradeHttps('http://a.espncdn.com/i/teamlogos/ncaa/500/333.png'), 'https://a.espncdn.com/i/teamlogos/ncaa/500/333.png');
    assert.equal(upgradeHttps('https://cdn.example.com/logo.png'), 'https://cdn.example.com/logo.png');
    assert.equal(upgradeHttps(null), null);
});
