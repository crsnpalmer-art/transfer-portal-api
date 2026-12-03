// History data: all-time matchups, College Football Playoff brackets,
// conference affiliations and NFL draft picks. Pure functions over CFBD rows;
// api/index.js does the loading and caching.

const toNumber = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

// ── All-time matchups ────────────────────────────────────────────────────────

// A game counts as played once both scores are in.
const isPlayed = game => toNumber(game.homeScore) !== null && toNumber(game.awayScore) !== null;

// `/teams/matchup` for team1 vs team2: the series record, the current streak,
// and every game (most recent first). `canonical` maps CFBD school names to
// this API's names.
function matchupSummary(row, team1, team2, canonical = name => name) {
    const games = (Array.isArray(row && row.games) ? row.games : [])
        .map(game => {
            const homeTeam = canonical(game.homeTeam);
            const awayTeam = canonical(game.awayTeam);
            const played = isPlayed(game);
            const homeScore = toNumber(game.homeScore);
            const awayScore = toNumber(game.awayScore);
            let winner = null;
            if (played && homeScore !== awayScore) winner = homeScore > awayScore ? homeTeam : awayTeam;
            return {
                season: game.season,
                week: game.week ?? null,
                seasonType: game.seasonType || null,
                date: game.date || null,
                neutralSite: !!game.neutralSite,
                venue: game.venue || null,
                homeTeam,
                homeScore,
                awayTeam,
                awayScore,
                winner,
                tie: played && homeScore === awayScore
            };
        })
        .sort((a, b) => String(b.date || b.season).localeCompare(String(a.date || a.season)));

    // Counted from the games so the totals always match the list (and the
    // names) this API serves.
    const played = games.filter(g => g.winner || g.tie);
    const record = { [team1]: 0, [team2]: 0, ties: 0 };
    for (const game of played) {
        if (game.tie) record.ties += 1;
        else if (game.winner === team1 || game.winner === team2) record[game.winner] += 1;
    }

    let streak = null;
    if (played.length) {
        const latest = played[0];
        const holder = latest.tie ? null : latest.winner;
        let count = 0;
        for (const game of played) {
            if ((holder === null && game.tie) || (holder !== null && game.winner === holder)) count += 1;
            else break;
        }
        streak = { team: holder, count };
    }

    const seasons = played.map(g => g.season).filter(Number.isFinite);
    return {
        team1,
        team2,
        team1Wins: record[team1],
        team2Wins: record[team2],
        ties: record.ties,
        gamesPlayed: played.length,
        firstSeason: seasons.length ? Math.min(...seasons) : null,
        lastSeason: seasons.length ? Math.max(...seasons) : null,
        streak,
        lastMeeting: played[0] || null,
        games
    };
}

// ── College Football Playoff ─────────────────────────────────────────────────

// The first season with a College Football Playoff.
const FIRST_CFP_SEASON = 2014;

// `/playoffs/cfp` for one season, with school names mapped to this API's
// names and each matchup's winner worked out.
function playoffBracket(row, canonical = name => name) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if (row.season == null && !Array.isArray(row.rounds) && !Array.isArray(row.participants)) return null;
    const team = t => (t && t.school ? canonical(t.school) : null);

    const participants = (row.participants || [])
        .map(p => ({
            team: team(p.team),
            conference: (p.team && p.team.conference) || null,
            seed: toNumber(p.seed),
            committeeRank: toNumber(p.committeeRank),
            bidType: p.bidType || null,
            conferenceChampion: !!p.conferenceChampion,
            qualifyingConference: p.qualifyingConference || null,
            firstRoundBye: !!p.firstRoundBye,
            outcome: p.outcome || null,
            eliminatedRound: p.eliminatedRound || null
        }))
        .sort((a, b) => (a.seed ?? Infinity) - (b.seed ?? Infinity));

    const rounds = (row.rounds || [])
        .map(round => ({
            code: round.code,
            name: round.name,
            order: round.order,
            matchups: (round.matchups || [])
                .map(m => {
                    const game = m.game || null;
                    const home = game ? { team: team(game.homeTeam), points: toNumber(game.homePoints) } : null;
                    const away = game ? { team: team(game.awayTeam), points: toNumber(game.awayPoints) } : null;
                    let winner = null;
                    if (game && game.completed && home.points !== null && away.points !== null && home.points !== away.points) {
                        winner = home.points > away.points ? home.team : away.team;
                    }
                    return {
                        id: m.id,
                        slot: m.bracketSlot,
                        order: m.matchupOrder,
                        startDate: m.startDate || (game && game.startDate) || null,
                        bowlName: m.bowlName || null,
                        teams: (m.slots || [])
                            .map(s => ({ position: s.position, seed: toNumber(s.seed), team: team(s.participant) }))
                            .sort((a, b) => a.position - b.position),
                        game: game ? {
                            completed: !!game.completed,
                            home,
                            away,
                            venue: game.venue || null
                        } : null,
                        winner,
                        advancesTo: m.advancesTo ? { slot: m.advancesTo.bracketSlot, position: m.advancesTo.position } : null
                    };
                })
                .sort((a, b) => a.order - b.order)
        }))
        .sort((a, b) => a.order - b.order);

    return {
        season: row.season,
        format: row.format || null,
        teamCount: toNumber(row.teamCount),
        status: row.status || null,
        champion: team(row.champion),
        participants,
        rounds
    };
}

// ── Conference history ───────────────────────────────────────────────────────

// `/conferences/affiliations?team=` rows as a team's conference history, most
// recent first. Back-to-back stints in the same conference (CFBD splits them
// when divisions change) are joined.
function conferenceHistory(rows) {
    const stints = [];
    const sorted = (Array.isArray(rows) ? rows : [])
        .filter(r => r && r.conference && Number.isFinite(r.startYear))
        .sort((a, b) => a.startYear - b.startYear);
    for (const row of sorted) {
        const last = stints[stints.length - 1];
        const endYear = Number.isFinite(row.endYear) ? row.endYear : null;
        if (last && last.conference === row.conference && last.endYear !== null && row.startYear <= last.endYear + 1) {
            last.endYear = endYear === null ? null : Math.max(last.endYear, endYear);
            continue;
        }
        stints.push({
            conference: row.conference,
            abbreviation: row.conferenceAbbreviation || null,
            startYear: row.startYear,
            endYear
        });
    }
    return stints.reverse();
}

// ── NFL draft ────────────────────────────────────────────────────────────────

// The NFL draft is held in late April; from May the year's draft is complete.
const DRAFT_MONTH = 4; // May (0 = January)
function latestDraftYear(now = new Date()) {
    const year = now.getUTCFullYear();
    return now.getUTCMonth() >= DRAFT_MONTH ? year : year - 1;
}

// The fields served for one `/draft/picks` row.
function slimPick(row, canonical = name => name) {
    return {
        year: row.year,
        round: toNumber(row.round),
        pick: toNumber(row.pick),
        overall: toNumber(row.overall),
        name: row.name,
        position: row.position || null,
        nflTeam: row.nflTeam || null,
        collegeTeam: row.collegeTeam ? canonical(row.collegeTeam) : null,
        collegeAthleteId: row.collegeAthleteId != null ? String(row.collegeAthleteId) : null,
        preDraftRanking: toNumber(row.preDraftRanking),
        preDraftGrade: toNumber(row.preDraftGrade)
    };
}

// A school's draft history: totals, first-rounders and picks grouped by year
// (most recent first, each year in draft order).
function draftHistory(picks) {
    const byYear = new Map();
    for (const pick of picks) {
        if (!byYear.has(pick.year)) byYear.set(pick.year, []);
        byYear.get(pick.year).push(pick);
    }
    const years = [...byYear.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([year, list]) => ({
            year,
            count: list.length,
            firstRound: list.filter(p => p.round === 1).length,
            picks: list.sort((a, b) => (a.overall ?? Infinity) - (b.overall ?? Infinity))
        }));
    return {
        totalPicks: picks.length,
        firstRoundPicks: picks.filter(p => p.round === 1).length,
        years
    };
}

// The draft badge for a player: the pick whose college athlete id matches.
function findDraftPick(picks, athleteId) {
    if (athleteId == null) return null;
    const id = String(athleteId);
    const hit = (picks || []).find(p => p.collegeAthleteId === id);
    return hit ? { year: hit.year, round: hit.round, pick: hit.pick, overall: hit.overall, nflTeam: hit.nflTeam } : null;
}

module.exports = {
    matchupSummary,
    FIRST_CFP_SEASON, playoffBracket,
    conferenceHistory,
    latestDraftYear, slimPick, draftHistory, findDraftPick
};
