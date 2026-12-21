const test = require('node:test');
const assert = require('node:assert/strict');
const { groupPlayerStats, mergeAdvancedStats } = require('../lib/playerStats');

const stat = (playerId, player, category, statType, value) =>
    ({ playerId, player, category, statType, stat: String(value), position: 'QB' });

test('groupPlayerStats: an offensive fumble does not create an empty defensive object', () => {
    const [player] = groupPlayerStats([
        stat('1', 'Sam Q', 'passing', 'YDS', 300),
        stat('1', 'Sam Q', 'fumbles', 'LOST', 1),
        stat('1', 'Sam Q', 'fumbles', 'FUM', 2)
    ], 'Alabama', 2025);
    assert.equal(player.passing.yards, 300);
    assert.equal(player.defensive, null);
});

test('groupPlayerStats: a fumble recovery still lands on defensive', () => {
    const [player] = groupPlayerStats([stat('2', 'Dee F', 'fumbles', 'REC', 2)], 'Alabama', 2025);
    assert.deepEqual(player.defensive, { fumbleRecoveries: 2 });
});

test('groupPlayerStats: a player with only unrecognised stats is dropped', () => {
    const rows = [stat('3', 'Nope N', 'fumbles', 'LOST', 1), stat('3', 'Nope N', 'passing', 'WEIRD', 4)];
    assert.deepEqual(groupPlayerStats(rows, 'Alabama', 2025), []);
});

test('groupPlayerStats: categories are only created when they hold a stat', () => {
    const [player] = groupPlayerStats([
        stat('4', 'Rex R', 'rushing', 'YDS', 100),
        stat('4', 'Rex R', 'rushing', 'CAR', 20),
        stat('4', 'Rex R', 'kickReturns', 'NO', 3)
    ], 'Alabama', 2025);
    assert.deepEqual(player.rushing, { yards: 100, carries: 20 });
    assert.deepEqual(player.returns, { kickReturns: 3 });
    for (const key of ['passing', 'receiving', 'defensive', 'kicking', 'punting']) {
        assert.equal(player[key], null, key);
    }
});

test('groupPlayerStats: same-named players with different ids stay separate', () => {
    const players = groupPlayerStats([
        stat('10', 'Chris Jones', 'rushing', 'YDS', 100),
        stat('11', 'Chris Jones', 'rushing', 'YDS', 40)
    ], 'Alabama', 2025);
    assert.equal(players.length, 2);
    assert.deepEqual(players.map(p => [p.id, p.rushing.yards]).sort(), [['10', 100], ['11', 40]]);
});

test('groupPlayerStats: rows without an id fall back to the name', () => {
    const players = groupPlayerStats([
        stat(undefined, 'No Id', 'rushing', 'YDS', 10),
        stat(undefined, 'No Id', 'rushing', 'CAR', 2)
    ], 'Alabama', 2025);
    assert.equal(players.length, 1);
    assert.deepEqual(players[0].rushing, { yards: 10, carries: 2 });
});

test('groupPlayerStats: a name like __proto__ does not break grouping', () => {
    const players = groupPlayerStats([stat(undefined, '__proto__', 'rushing', 'YDS', 1)], 'Alabama', 2025);
    assert.equal(players.length, 1);
});

test('mergeAdvancedStats: same-named players with different ids stay separate', () => {
    const merged = mergeAdvancedStats(
        [
            { id: 1, name: 'Chris Jones', averagePPA: { all: 0.5 }, totalPPA: { all: 10 } },
            { id: 2, name: 'Chris Jones', averagePPA: { all: 0.1 }, totalPPA: { all: 2 } }
        ],
        [{ id: 2, name: 'Chris Jones', usage: { overall: 0.3 } }],
        'Alabama', 2025
    );
    assert.equal(merged.length, 2);
    const two = merged.find(p => p.id === '2');
    assert.equal(two.ppa.total, 0.1);
    assert.equal(two.usage.overall, 0.3);
    assert.equal(merged.find(p => p.id === '1').usage, null);
});

test('mergeAdvancedStats: PPA and usage for one id merge into a single player', () => {
    const merged = mergeAdvancedStats(
        [{ id: 7, name: 'A B', averagePPA: { all: 1 } }],
        [{ id: 7, name: 'A B', usage: { overall: 0.2 } }],
        'Alabama', 2025
    );
    assert.equal(merged.length, 1);
    assert.ok(merged[0].ppa && merged[0].usage);
});

test('M7: groupPlayerStats and mergeAdvancedStats guard against non-array inputs', () => {
    assert.deepEqual(groupPlayerStats(null, 'Alabama', 2025), []);
    assert.deepEqual(groupPlayerStats(undefined, 'Alabama', 2025), []);
    assert.deepEqual(groupPlayerStats({ not: 'an array' }, 'Alabama', 2025), []);
    assert.deepEqual(mergeAdvancedStats(null, undefined, 'Alabama', 2025), []);
});
