// Shapes CFBD player stat rows into the per-player objects the iOS app reads.

// A player's key: the CFBD athlete id when there is one, so two players who
// share a name stay separate; otherwise the name.
function playerKey(id, name) {
    if (id != null && id !== '') return `id:${id}`;
    return `name:${name}`;
}

// Sets one stat, creating the category object only when there is a stat to put
// in it. Returns true when the stat was recognised.
function setStat(player, category, statTypes, key, statType, value) {
    if (!statTypes.includes(statType)) return false;
    if (!player[category]) player[category] = {};
    player[category][key] = value;
    return true;
}

// Each category maps an output field to the CFBD stat types that feed it.
const STAT_FIELDS = {
    passing: {
        completions: ['completions', 'comp'],
        attempts: ['att', 'attempts'],
        yards: ['yds', 'yards'],
        touchdowns: ['td', 'touchdowns'],
        interceptions: ['int', 'interceptions'],
        qbr: ['qbr'],
        rating: ['passer_rating', 'rating']
    },
    rushing: {
        carries: ['car', 'carries', 'att'],
        yards: ['yds', 'yards'],
        touchdowns: ['td', 'touchdowns'],
        yardsPerCarry: ['avg', 'ypc'],
        long: ['long', 'longest']
    },
    receiving: {
        receptions: ['rec', 'receptions'],
        yards: ['yds', 'yards'],
        touchdowns: ['td', 'touchdowns'],
        yardsPerReception: ['avg', 'ypr'],
        long: ['long', 'longest']
    },
    defensive: {
        tackles: ['tot', 'tackles', 'total'],
        soloTackles: ['solo'],
        assistedTackles: ['ast', 'assists'],
        tacklesForLoss: ['tfl', 'tackles_for_loss'],
        sacks: ['sacks', 'sack'],
        interceptions: ['int', 'interceptions'],
        passesDefended: ['pd', 'passes_defended'],
        forcedFumbles: ['ff', 'forced_fumbles'],
        fumbleRecoveries: ['fr', 'fumble_recoveries']
    },
    kicking: {
        fieldGoalsMade: ['fgm', 'field_goals_made'],
        fieldGoalsAttempted: ['fga', 'field_goals_attempted'],
        extraPointsMade: ['xpm', 'extra_points_made'],
        extraPointsAttempted: ['xpa', 'extra_points_attempted'],
        points: ['pts', 'points'],
        long: ['long', 'longest']
    },
    punting: {
        punts: ['no', 'punts'],
        yards: ['yds', 'yards'],
        average: ['avg', 'average'],
        touchbacks: ['tb', 'touchbacks'],
        inside20: ['in20', 'inside_20'],
        long: ['long', 'longest']
    }
};

// CFBD category name -> [our category, field table]. Defensive INTs and fumble
// recoveries arrive under their own categories but land on `defensive`.
const CATEGORY_FIELDS = {
    passing: ['passing', STAT_FIELDS.passing],
    rushing: ['rushing', STAT_FIELDS.rushing],
    receiving: ['receiving', STAT_FIELDS.receiving],
    defensive: ['defensive', STAT_FIELDS.defensive],
    defense: ['defensive', STAT_FIELDS.defensive],
    interceptions: ['defensive', { interceptions: ['int'] }],
    fumbles: ['defensive', { fumbleRecoveries: ['rec'] }],
    kicking: ['kicking', STAT_FIELDS.kicking],
    punting: ['punting', STAT_FIELDS.punting]
};

const RETURN_FIELDS = {
    kickreturns: { kickReturns: ['no', 'returns'], kickReturnYards: ['yds', 'yards'], kickReturnTouchdowns: ['td', 'touchdowns'] },
    puntreturns: { puntReturns: ['no', 'returns'], puntReturnYards: ['yds', 'yards'], puntReturnTouchdowns: ['td', 'touchdowns'] }
};

function groupPlayerStats(stats, teamName, year) {
    if (!Array.isArray(stats)) return [];
    // Group stats by player (athlete id when there is one, else name)
    const playerStatsMap = new Map();

    for (const stat of stats) {
        const key = playerKey(stat.playerId, stat.player);
        if (!playerStatsMap.has(key)) {
            playerStatsMap.set(key, {
                id: String(stat.playerId || ''),
                name: stat.player || 'Unknown',
                team: teamName,
                position: stat.position || '',
                year: year,
                passing: null,
                rushing: null,
                receiving: null,
                defensive: null,
                kicking: null,
                punting: null,
                returns: null
            });
        }

        const player = playerStatsMap.get(key);
        const category = (stat.category || '').toLowerCase();
        const statType = (stat.statType || stat.stat_type || '').toLowerCase();
        const value = parseFloat(stat.stat) || 0;

        // A category object is only created when one of its stats is recorded.
        const target = CATEGORY_FIELDS[category];
        if (target) {
            const [name, fields] = target;
            for (const [field, types] of Object.entries(fields)) {
                setStat(player, name, types, field, statType, value);
            }
        } else if (RETURN_FIELDS[category]) {
            for (const [field, types] of Object.entries(RETURN_FIELDS[category])) {
                setStat(player, 'returns', types, field, statType, value);
            }
        }
    }

    // Convert to array and filter out players with no stats
    return [...playerStatsMap.values()].filter(p =>
        p.passing || p.rushing || p.receiving || p.defensive || p.kicking || p.punting || p.returns
    );
}

function mergeAdvancedStats(ppaData, usageData, teamName, year) {
    // Merge PPA and usage data by athlete id (name when a row has no id)
    const playerStatsMap = new Map();

    // Process PPA data
    for (const ppa of Array.isArray(ppaData) ? ppaData : []) {
        const playerName = ppa.name || ppa.player;
        if (!playerName) continue;
        
        const key = playerKey(ppa.id, playerName);
        if (!playerStatsMap.has(key)) {
            playerStatsMap.set(key, {
                id: String(ppa.id || ''),
                name: playerName,
                team: teamName,
                position: ppa.position || '',
                year: year,
                ppa: null,
                usage: null
            });
        }

        playerStatsMap.get(key).ppa = {
            total: ppa.averagePPA?.all || ppa.average_ppa?.all || 0,
            passing: ppa.averagePPA?.pass || ppa.average_ppa?.pass || 0,
            rushing: ppa.averagePPA?.rush || ppa.average_ppa?.rush || 0,
            totalPPA: ppa.totalPPA?.all || ppa.total_ppa?.all || 0,
            passingPPA: ppa.totalPPA?.pass || ppa.total_ppa?.pass || 0,
            rushingPPA: ppa.totalPPA?.rush || ppa.total_ppa?.rush || 0
        };
    }
    
    // Process usage data
    for (const usage of Array.isArray(usageData) ? usageData : []) {
        const playerName = usage.name || usage.player;
        if (!playerName) continue;
        
        const key = playerKey(usage.id, playerName);
        if (!playerStatsMap.has(key)) {
            playerStatsMap.set(key, {
                id: String(usage.id || ''),
                name: playerName,
                team: teamName,
                position: usage.position || '',
                year: year,
                ppa: null,
                usage: null
            });
        }

        playerStatsMap.get(key).usage = {
            overall: usage.usage?.overall || 0,
            passing: usage.usage?.pass || 0,
            rushing: usage.usage?.rush || 0,
            firstDown: usage.usage?.firstDown || 0,
            secondDown: usage.usage?.secondDown || 0,
            thirdDown: usage.usage?.thirdDown || 0,
            standardDowns: usage.usage?.standardDowns || 0,
            passingDowns: usage.usage?.passingDowns || 0
        };
    }
    
    // Convert to array and filter out players with no advanced stats
    const players = [...playerStatsMap.values()].filter(p => p.ppa || p.usage);

    return players;
}

module.exports = { groupPlayerStats, mergeAdvancedStats };
