// Portal bookkeeping shared by the transfer routes: manual returnee
// corrections and the in/out counts.

// Manually-corrected returnees. CFBD sometimes never flags a player who entered
// the portal but withdrew and returned to their team, leaving them stuck as an
// outgoing transfer. List them here (name + their team + the portal cycle year
// they entered in) to force Withdrawn for that cycle only.
// Add entries as they're spotted; remove once CFBD/rosters reflect the return.
const RETURNED_TO_TEAM = [
    // Added 2026-06-09, during the 2026 cycle (the one feeding the 2026 season).
    { name: "Rico Scott", team: "Alabama", year: 2026 }
];

function isKnownReturnee(playerName, teamName, year, entries = RETURNED_TO_TEAM) {
    const n = (playerName || '').toLowerCase().trim();
    const t = (teamName || '').toLowerCase().trim();
    return entries.some(r =>
        r.year === year &&
        r.name.toLowerCase() === n && r.team.toLowerCase() === t
    );
}

// The lists keep withdrawn players (clients hide them by status), but counts
// leave them out: a player who withdrew did not move.
function activeCounts(teamData) {
    const live = list => (list || []).filter(p => p.status !== 'Withdrawn').length;
    const playersIn = live(teamData.playersIn);
    const playersOut = live(teamData.playersOut);
    return { playersIn, playersOut, netChange: playersIn - playersOut };
}

function totalsFor(teams) {
    let totalPlayersOut = 0;
    let totalPlayersIn = 0;
    for (const team of Object.values(teams)) {
        const counts = activeCounts(team);
        totalPlayersOut += counts.playersOut;
        totalPlayersIn += counts.playersIn;
    }
    return { totalPlayers: totalPlayersOut, totalMovement: totalPlayersOut + totalPlayersIn };
}

module.exports = { RETURNED_TO_TEAM, isKnownReturnee, activeCounts, totalsFor };
