const test = require('node:test');
const assert = require('node:assert/strict');
const { safeDecode, queryString } = require('../lib/params');
const { normalizeTeamName } = require('../lib/teams');

test('safeDecode leaves a literal percent sign alone', () => {
    assert.equal(safeDecode('100%'), '100%');
    assert.equal(safeDecode('%E0%A4%A'), '%E0%A4%A');
});

test('safeDecode undoes a second encoding', () => {
    assert.equal(safeDecode('Texas%20A%26M'), 'Texas A&M');
    assert.equal(safeDecode('Alabama'), 'Alabama');
});

test('safeDecode passes non-strings through', () => {
    assert.equal(safeDecode(undefined), undefined);
});

test('queryString handles strings, arrays, objects and missing values', () => {
    assert.equal(queryString('a'), 'a');
    assert.equal(queryString(['a', 'b']), 'a');
    assert.equal(queryString({ x: '1' }), undefined);
    assert.equal(queryString([{ x: '1' }]), undefined);
    assert.equal(queryString([]), undefined);
    assert.equal(queryString(undefined), undefined);
});

test('normalizeTeamName returns null for non-string input', () => {
    assert.equal(normalizeTeamName(['a']), null);
    assert.equal(normalizeTeamName({}), null);
    assert.equal(normalizeTeamName(5), null);
    assert.equal(normalizeTeamName('pitt'), 'Pittsburgh');
});
