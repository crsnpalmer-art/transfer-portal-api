const test = require('node:test');
const assert = require('node:assert/strict');
const { LEGAL_URLS } = require('../lib/legal');

test('legal links point at the website over https', () => {
    assert.deepEqual(Object.keys(LEGAL_URLS).sort(), ['privacy', 'terms']);
    for (const [name, value] of Object.entries(LEGAL_URLS)) {
        const url = new URL(value);
        assert.equal(url.protocol, 'https:');
        assert.equal(url.hostname, 'ncaatransferportal.app');
        assert.equal(url.pathname, `/legal/${name}`);
    }
});
