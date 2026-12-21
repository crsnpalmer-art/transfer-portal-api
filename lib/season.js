// Turns CFBD's season datasets (records, polls, ratings, team stats, games)
// into the per-team season picture the app shows: record, conference standing,
// poll ranks, power ratings and nationally ranked stats.
//
// Everything here is a pure function of the rows passed in, so it can be
// tested without the network.

// ── Small helpers ────────────────────────────────────────────────────────────

function num(value) {
    const n = Number(value);
    return value != null && Number.isFinite(n) ? n : null;
}

function ratio(a, b) {
    return a != null && b != null && b !== 0 ? a / b : null;
}

function winPct(wins, losses, ties = 0) {
    const games = wins + losses + ties;
    return games > 0 ? (wins + ties * 0.5) / games : null;
}

function roundTo(value, places) {
    if (value == null) return null;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
}

// Assigns competition ranks (1, 2, 2, 4) to `items` already sorted best-first.
// `sameAs(a, b)` says whether two neighbours are tied.
function assignRanks(items, sameAs) {
    const ranks = [];
    for (let i = 0; i < items.length; i++) {
        if (i > 0 && sameAs(items[i - 1], items[i])) {
            ranks.push(ranks[i - 1]);
        } else {
            ranks.push(i + 1);
        }
    }
    return ranks;
}

// ── Polls ────────────────────────────────────────────────────────────────────

const POLL_NAMES = {
    ap: 'AP Top 25',
    coaches: 'Coaches Poll',
    cfp: 'Playoff Committee Rankings'
};

function weekOrder(week) {
    return (week.seasonType === 'postseason' ? 1000 : 0) + (Number(week.week) || 0);
}

// For each poll, the most recent week it was published.
function latestPolls(rankings, canonical = n => n) {
    const weeks = [...(rankings || [])].sort((a, b) => weekOrder(b) - weekOrder(a));
    const result = {};
    for (const [key, pollName] of Object.entries(POLL_NAMES)) {
        result[key] = null;
        for (const week of weeks) {
            const poll = (week.polls || []).find(p => p.poll === pollName && (p.ranks || []).length > 0);
            if (!poll) continue;
            result[key] = {
                poll: pollName,
                week: Number(week.week) || null,
                seasonType: week.seasonType || 'regular',
                ranks: [...poll.ranks]
                    .sort((a, b) => a.rank - b.rank)
                    .map(r => ({
                        rank: r.rank,
                        team: canonical(r.school),
                        firstPlaceVotes: r.firstPlaceVotes || 0,
                        points: r.points || 0
                    }))
            };
            break;
        }
    }
    return result;
}

function pollRanksByTeam(polls) {
    const byTeam = new Map();
    for (const [key, poll] of Object.entries(polls || {})) {
        if (!poll) continue;
        for (const entry of poll.ranks) {
            if (!byTeam.has(entry.team)) byTeam.set(entry.team, { ap: null, coaches: null, cfp: null });
            byTeam.get(entry.team)[key] = entry.rank;
        }
    }
    return byTeam;
}

// ── Records and standings ────────────────────────────────────────────────────

function split(part) {
    return {
        games: num(part && part.games) || 0,
        wins: num(part && part.wins) || 0,
        losses: num(part && part.losses) || 0,
        ties: num(part && part.ties) || 0
    };
}

function recordsByTeam(records, directory) {
    const byTeam = new Map();
    for (const row of records || []) {
        const team = directory.canonical(row.team);
        if (!directory.isFbs(team)) continue;
        byTeam.set(team, {
            ...split(row.total),
            conference: split(row.conferenceGames),
            home: split(row.homeGames),
            away: split(row.awayGames),
            neutral: split(row.neutralSiteGames),
            postseason: split(row.postseason),
            expectedWins: roundTo(num(row.expectedWins), 1)
        });
    }
    return byTeam;
}

const CONFERENCE_ORDER = [
    'SEC', 'Big Ten', 'Big 12', 'ACC', 'Pac-12', 'American', 'Mountain West',
    'Sun Belt', 'MAC', 'Conference USA', 'Independent'
];

function conferenceSortKey(name) {
    const index = CONFERENCE_ORDER.indexOf(name);
    return index === -1 ? CONFERENCE_ORDER.length : index;
}

const HOUR_MS = 60 * 60 * 1000;
// True from a few hours before a kickoff until a day after it: the only time
// records, ratings and team stats move.
function hasGamesAround(games, now = Date.now()) {
    return (games || []).some(game => {
        const start = Date.parse(game && game.startDate);
        return start > now - 24 * HOUR_MS && start < now + 4 * HOUR_MS;
    });
}

// Conference tables ordered by conference record, then overall record.
// Independents have no conference games, so they are ordered by overall record.
// A conference team with no conference games yet (early in a season) is still
// ranked by its conference record, so those teams share a rank until one is played.
// Ties are reported as ties: real tiebreakers (head-to-head and so on) are not
// applied.
function buildStandings(records, directory) {
    const groups = new Map();
    for (const name of directory.names) {
        const info = directory.teams[name];
        const record = records.get(name);
        if (!record) continue;
        const conference = info.conference || 'Independent';
        if (!groups.has(conference)) groups.set(conference, []);

        const independent = conference === 'Independent';
        const primary = independent ? record : record.conference;
        groups.get(conference).push({
            team: name,
            wins: record.wins, losses: record.losses, ties: record.ties,
            confWins: record.conference.wins,
            confLosses: record.conference.losses,
            confTies: record.conference.ties,
            _pct: winPct(primary.wins, primary.losses, primary.ties),
            _wins: primary.wins,
            _overall: winPct(record.wins, record.losses, record.ties)
        });
    }

    const tables = [];
    for (const [conference, rows] of groups) {
        rows.sort((a, b) =>
            ((b._pct ?? 0.5) - (a._pct ?? 0.5)) ||
            (b._wins - a._wins) ||
            ((b._overall ?? 0.5) - (a._overall ?? 0.5)) ||
            a.team.localeCompare(b.team)
        );
        const ranks = assignRanks(rows, (a, b) => a._pct === b._pct && a._wins === b._wins);
        const teams = rows.map((row, i) => {
            const { _pct, _wins, _overall, ...publicRow } = row;
            const tied = ranks.filter(r => r === ranks[i]).length > 1;
            return { ...publicRow, rank: ranks[i], tied };
        });
        tables.push({ conference, teams });
    }

    tables.sort((a, b) =>
        (conferenceSortKey(a.conference) - conferenceSortKey(b.conference)) ||
        a.conference.localeCompare(b.conference)
    );
    return tables;
}

function standingsByTeam(tables) {
    const byTeam = new Map();
    for (const table of tables) {
        for (const row of table.teams) {
            byTeam.set(row.team, {
                conference: table.conference,
                rank: row.rank,
                of: table.teams.length,
                tied: row.tied
            });
        }
    }
    return byTeam;
}

// ── Games: scoring and schedules ─────────────────────────────────────────────

function pointsByTeam(games, directory) {
    const byTeam = new Map();
    const add = (team, scored, allowed) => {
        if (!directory.isFbs(team)) return;
        const row = byTeam.get(team) || { games: 0, pointsFor: 0, pointsAgainst: 0 };
        row.games += 1;
        row.pointsFor += scored;
        row.pointsAgainst += allowed;
        byTeam.set(team, row);
    };
    for (const game of games || []) {
        const home = num(game.homePoints);
        const away = num(game.awayPoints);
        if (!game.completed || home == null || away == null) continue;
        add(directory.canonical(game.homeTeam), home, away);
        add(directory.canonical(game.awayTeam), away, home);
    }
    return byTeam;
}

function scheduleForTeam(games, team, directory, pollRanks = new Map()) {
    const rows = [];
    for (const game of games || []) {
        const home = directory.canonical(game.homeTeam);
        const away = directory.canonical(game.awayTeam);
        if (home !== team && away !== team) continue;

        const isHome = home === team;
        const opponent = isHome ? away : home;
        const pointsFor = num(isHome ? game.homePoints : game.awayPoints);
        const pointsAgainst = num(isHome ? game.awayPoints : game.homePoints);
        const played = !!game.completed && pointsFor != null && pointsAgainst != null;

        let result = null;
        if (played) result = pointsFor > pointsAgainst ? 'W' : pointsFor < pointsAgainst ? 'L' : 'T';

        const opponentRanks = pollRanks.get(opponent);
        rows.push({
            id: game.id != null ? String(game.id) : null,
            week: num(game.week),
            seasonType: game.seasonType || 'regular',
            date: game.startDate || null,
            completed: !!game.completed,
            opponent,
            opponentRank: opponentRanks ? (opponentRanks.cfp || opponentRanks.ap || null) : null,
            location: game.neutralSite ? 'neutral' : (isHome ? 'home' : 'away'),
            conferenceGame: !!game.conferenceGame,
            result,
            pointsFor: played ? pointsFor : null,
            pointsAgainst: played ? pointsAgainst : null,
            venue: game.venue || null,
            notes: game.notes || null
        });
    }
    rows.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
    return rows;
}

// ── Power ratings ────────────────────────────────────────────────────────────

function rankDescending(rows, valueOf) {
    const sorted = rows.filter(r => valueOf(r) != null).sort((a, b) => valueOf(b) - valueOf(a));
    const ranks = assignRanks(sorted, (a, b) => valueOf(a) === valueOf(b));
    return new Map(sorted.map((row, i) => [row, ranks[i]]));
}

function buildRatings({ sp, fpi, elo, talent }, directory) {
    const byTeam = new Map();
    const entry = team => {
        if (!byTeam.has(team)) byTeam.set(team, { sp: null, fpi: null, elo: null, talent: null });
        return byTeam.get(team);
    };
    const fbsRows = rows => (rows || [])
        .map(row => ({ row, team: directory.canonical(row.team) }))
        .filter(item => directory.isFbs(item.team));

    for (const { row, team } of fbsRows(sp)) {
        entry(team).sp = {
            rating: roundTo(num(row.rating), 1),
            rank: num(row.ranking),
            offense: { rating: roundTo(num(row.offense && row.offense.rating), 1), rank: num(row.offense && row.offense.ranking) },
            defense: { rating: roundTo(num(row.defense && row.defense.rating), 1), rank: num(row.defense && row.defense.ranking) },
            specialTeams: { rating: roundTo(num(row.specialTeams && row.specialTeams.rating), 1) }
        };
    }

    for (const { row, team } of fbsRows(fpi)) {
        const resume = row.resumeRanks || {};
        const eff = row.efficiencies || {};
        entry(team).fpi = {
            rating: roundTo(num(row.fpi), 1),
            rank: num(resume.fpi),
            strengthOfRecordRank: num(resume.strengthOfRecord),
            strengthOfScheduleRank: num(resume.strengthOfSchedule),
            gameControlRank: num(resume.gameControl),
            averageWinProbabilityRank: num(resume.averageWinProbability),
            efficiencies: {
                overall: roundTo(num(eff.overall), 1),
                offense: roundTo(num(eff.offense), 1),
                defense: roundTo(num(eff.defense), 1),
                specialTeams: roundTo(num(eff.specialTeams), 1)
            }
        };
    }

    const eloRows = fbsRows(elo);
    const eloRanks = rankDescending(eloRows, item => num(item.row.elo));
    for (const item of eloRows) {
        entry(item.team).elo = { rating: num(item.row.elo), rank: eloRanks.get(item) || null };
    }

    const talentRows = fbsRows(talent);
    const talentRanks = rankDescending(talentRows, item => num(item.row.talent));
    for (const item of talentRows) {
        entry(item.team).talent = { rating: roundTo(num(item.row.talent), 1), rank: talentRanks.get(item) || null };
    }

    return byTeam;
}

// ── Team stats ───────────────────────────────────────────────────────────────

function rawStatsByTeam(statRows, directory) {
    const byTeam = new Map();
    for (const row of statRows || []) {
        const team = directory.canonical(row.team);
        if (!directory.isFbs(team)) continue;
        if (!byTeam.has(team)) byTeam.set(team, {});
        byTeam.get(team)[row.statName] = num(row.statValue);
    }
    return byTeam;
}

// CFBD naming, checked against a full season of data:
//   turnovers            = giveaways (fumblesLost + interceptions thrown)
//   interceptions        = interceptions THROWN by this team
//   passesIntercepted    = interceptions MADE by this team's defense
//   sacks/tacklesForLoss = made by this team's defense
//   sacksOpponent        = sacks this team allowed
// `s` is the raw stat object, `p` the scoring totals from completed games.
const perGame = (total, s) => ratio(total, s.games);

const STAT_CATALOG = [
    // Offense
    { key: 'pointsPerGame', label: 'Points per game', group: 'offense', format: 'decimal1', higherIsBetter: true,
      value: (s, p) => (p ? ratio(p.pointsFor, p.games) : null) },
    { key: 'totalYardsPerGame', label: 'Total yards per game', group: 'offense', format: 'decimal1', higherIsBetter: true,
      value: s => perGame(s.totalYards, s) },
    { key: 'passingYardsPerGame', label: 'Passing yards per game', group: 'offense', format: 'decimal1', higherIsBetter: true,
      value: s => perGame(s.netPassingYards, s) },
    { key: 'rushingYardsPerGame', label: 'Rushing yards per game', group: 'offense', format: 'decimal1', higherIsBetter: true,
      value: s => perGame(s.rushingYards, s) },
    { key: 'yardsPerPlay', label: 'Yards per play', group: 'offense', format: 'decimal2', higherIsBetter: true,
      value: s => ratio(s.totalYards, (s.passAttempts || 0) + (s.rushingAttempts || 0)) },
    { key: 'yardsPerPassAttempt', label: 'Yards per pass attempt', group: 'offense', format: 'decimal2', higherIsBetter: true,
      value: s => ratio(s.netPassingYards, s.passAttempts) },
    { key: 'yardsPerRush', label: 'Yards per rush', group: 'offense', format: 'decimal2', higherIsBetter: true,
      value: s => ratio(s.rushingYards, s.rushingAttempts) },
    { key: 'completionPct', label: 'Completion percentage', group: 'offense', format: 'percent', higherIsBetter: true,
      value: s => ratio(s.passCompletions, s.passAttempts) },
    { key: 'passingTouchdowns', label: 'Passing touchdowns', group: 'offense', format: 'integer', higherIsBetter: true,
      value: s => s.passingTDs ?? null },
    { key: 'rushingTouchdowns', label: 'Rushing touchdowns', group: 'offense', format: 'integer', higherIsBetter: true,
      value: s => s.rushingTDs ?? null },
    { key: 'firstDownsPerGame', label: 'First downs per game', group: 'offense', format: 'decimal1', higherIsBetter: true,
      value: s => perGame(s.firstDowns, s) },
    { key: 'thirdDownPct', label: 'Third-down conversions', group: 'offense', format: 'percent', higherIsBetter: true,
      value: s => ratio(s.thirdDownConversions, s.thirdDowns) },
    { key: 'fourthDownPct', label: 'Fourth-down conversions', group: 'offense', format: 'percent', higherIsBetter: true,
      value: s => ratio(s.fourthDownConversions, s.fourthDowns) },
    { key: 'sacksAllowed', label: 'Sacks allowed', group: 'offense', format: 'integer', higherIsBetter: false,
      value: s => s.sacksOpponent ?? null },
    { key: 'giveaways', label: 'Turnovers lost', group: 'offense', format: 'integer', higherIsBetter: false,
      value: s => s.turnovers ?? null },
    { key: 'timeOfPossession', label: 'Time of possession', group: 'offense', format: 'clock', higherIsBetter: true,
      value: s => perGame(s.possessionTime, s) },

    // Defense
    { key: 'pointsAllowedPerGame', label: 'Points allowed per game', group: 'defense', format: 'decimal1', higherIsBetter: false,
      value: (s, p) => (p ? ratio(p.pointsAgainst, p.games) : null) },
    { key: 'yardsAllowedPerGame', label: 'Yards allowed per game', group: 'defense', format: 'decimal1', higherIsBetter: false,
      value: s => perGame(s.totalYardsOpponent, s) },
    { key: 'passingYardsAllowedPerGame', label: 'Passing yards allowed per game', group: 'defense', format: 'decimal1', higherIsBetter: false,
      value: s => perGame(s.netPassingYardsOpponent, s) },
    { key: 'rushingYardsAllowedPerGame', label: 'Rushing yards allowed per game', group: 'defense', format: 'decimal1', higherIsBetter: false,
      value: s => perGame(s.rushingYardsOpponent, s) },
    { key: 'yardsPerPlayAllowed', label: 'Yards per play allowed', group: 'defense', format: 'decimal2', higherIsBetter: false,
      value: s => ratio(s.totalYardsOpponent, (s.passAttemptsOpponent || 0) + (s.rushingAttemptsOpponent || 0)) },
    { key: 'thirdDownPctAllowed', label: 'Third downs allowed', group: 'defense', format: 'percent', higherIsBetter: false,
      value: s => ratio(s.thirdDownConversionsOpponent, s.thirdDownsOpponent) },
    { key: 'sacks', label: 'Sacks', group: 'defense', format: 'integer', higherIsBetter: true,
      value: s => s.sacks ?? null },
    { key: 'tacklesForLoss', label: 'Tackles for loss', group: 'defense', format: 'integer', higherIsBetter: true,
      value: s => s.tacklesForLoss ?? null },
    { key: 'interceptions', label: 'Interceptions', group: 'defense', format: 'integer', higherIsBetter: true,
      value: s => s.passesIntercepted ?? null },
    { key: 'takeaways', label: 'Takeaways', group: 'defense', format: 'integer', higherIsBetter: true,
      value: s => s.turnoversOpponent ?? null },

    // Overall
    { key: 'scoringMargin', label: 'Scoring margin per game', group: 'overall', format: 'signed1', higherIsBetter: true,
      value: (s, p) => (p ? ratio(p.pointsFor - p.pointsAgainst, p.games) : null) },
    { key: 'turnoverMargin', label: 'Turnover margin', group: 'overall', format: 'signed0', higherIsBetter: true,
      value: s => (s.turnoversOpponent != null && s.turnovers != null ? s.turnoversOpponent - s.turnovers : null) },
    { key: 'penaltiesPerGame', label: 'Penalties per game', group: 'overall', format: 'decimal1', higherIsBetter: false,
      value: s => perGame(s.penalties, s) },
    { key: 'penaltyYardsPerGame', label: 'Penalty yards per game', group: 'overall', format: 'decimal1', higherIsBetter: false,
      value: s => perGame(s.penaltyYards, s) },

    // Special teams
    { key: 'kickReturnAverage', label: 'Kick return average', group: 'specialTeams', format: 'decimal1', higherIsBetter: true,
      value: s => ratio(s.kickReturnYards, s.kickReturns) },
    { key: 'puntReturnAverage', label: 'Punt return average', group: 'specialTeams', format: 'decimal1', higherIsBetter: true,
      value: s => ratio(s.puntReturnYards, s.puntReturns) }
];

// Stats included in the league-wide summary (the rest are in team detail).
const HEADLINE_STATS = [
    'pointsPerGame', 'pointsAllowedPerGame', 'totalYardsPerGame',
    'yardsAllowedPerGame', 'scoringMargin', 'turnoverMargin'
];

function formatStat(value, format) {
    if (value == null) return null;
    const signed = n => (n > 0 ? `+${n}` : `${n}`);
    switch (format) {
        case 'integer': return String(Math.round(value));
        case 'decimal1': return value.toFixed(1);
        case 'decimal2': return value.toFixed(2);
        case 'percent': return `${(value * 100).toFixed(1)}%`;
        case 'signed0': return signed(Math.round(value));
        case 'signed1': return signed(Number(value.toFixed(1)));
        case 'clock': {
            const total = Math.round(value);
            return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
        }
        default: return String(value);
    }
}

// Returns Map(team → { key → { value, rank, of } }) with national ranks.
function rankedStatsByTeam(rawStats, points) {
    const result = new Map();
    for (const team of rawStats.keys()) result.set(team, {});

    for (const stat of STAT_CATALOG) {
        const rows = [];
        for (const [team, raw] of rawStats) {
            const value = stat.value(raw, points.get(team));
            if (value != null && Number.isFinite(value)) rows.push({ team, value });
        }
        rows.sort((a, b) => (stat.higherIsBetter ? b.value - a.value : a.value - b.value));
        const ranks = assignRanks(rows, (a, b) => Math.abs(a.value - b.value) < 1e-9);
        rows.forEach((row, i) => {
            result.get(row.team)[stat.key] = { value: row.value, rank: ranks[i], of: rows.length };
        });
    }
    return result;
}

// ── Advanced (per-play) numbers for one team ─────────────────────────────────

function trimAdvancedSide(side) {
    if (!side) return null;
    const pick = (part, keys) => {
        if (!part) return null;
        const out = {};
        for (const key of keys) out[key] = roundTo(num(part[key]), 3);
        return out;
    };
    return {
        plays: num(side.plays),
        ppa: roundTo(num(side.ppa), 3),
        successRate: roundTo(num(side.successRate), 3),
        explosiveness: roundTo(num(side.explosiveness), 3),
        powerSuccess: roundTo(num(side.powerSuccess), 3),
        stuffRate: roundTo(num(side.stuffRate), 3),
        lineYards: roundTo(num(side.lineYards), 2),
        pointsPerOpportunity: roundTo(num(side.pointsPerOpportunity), 2),
        havoc: pick(side.havoc, ['total', 'frontSeven', 'db']),
        standardDowns: pick(side.standardDowns, ['rate', 'ppa', 'successRate', 'explosiveness']),
        passingDowns: pick(side.passingDowns, ['rate', 'ppa', 'successRate', 'explosiveness']),
        rushingPlays: pick(side.rushingPlays, ['rate', 'ppa', 'successRate', 'explosiveness']),
        passingPlays: pick(side.passingPlays, ['rate', 'ppa', 'successRate', 'explosiveness'])
    };
}

function trimAdvanced(row) {
    if (!row) return null;
    return { offense: trimAdvancedSide(row.offense), defense: trimAdvancedSide(row.defense) };
}

// ── Assembly ─────────────────────────────────────────────────────────────────

// datasets: { records, rankings, sp, fpi, elo, talent, teamStats, games }.
// Any of them may be missing (null) if the source call failed.
function buildSeasonModel(season, directory, datasets) {
    const polls = latestPolls(datasets.rankings, directory.canonical);
    const records = recordsByTeam(datasets.records, directory);
    const standings = buildStandings(records, directory);
    const points = pointsByTeam(datasets.games, directory);
    const rawStats = rawStatsByTeam(datasets.teamStats, directory);

    // Teams with scores but no stat rows still get the scoring stats.
    for (const team of points.keys()) {
        if (!rawStats.has(team)) rawStats.set(team, {});
    }

    return {
        season,
        directory,
        polls,
        pollRanks: pollRanksByTeam(polls),
        records,
        standings,
        standingByTeam: standingsByTeam(standings),
        ratings: buildRatings(datasets, directory),
        stats: rankedStatsByTeam(rawStats, points),
        games: datasets.games || [],
        available: Object.fromEntries(
            ['records', 'rankings', 'sp', 'fpi', 'elo', 'talent', 'teamStats', 'games']
                .map(key => [key, Array.isArray(datasets[key]) && datasets[key].length > 0])
        )
    };
}

function publicPolls(polls) {
    const out = {};
    for (const [key, poll] of Object.entries(polls)) {
        out[key] = poll;
    }
    return out;
}

function summaryRecord(record) {
    if (!record) return null;
    return {
        wins: record.wins, losses: record.losses, ties: record.ties,
        confWins: record.conference.wins,
        confLosses: record.conference.losses,
        confTies: record.conference.ties
    };
}

// The league-wide payload: every team's record, standing, ranks and headline
// stats, plus the poll and conference tables.
function seasonSummary(model, portalByTeam = null) {
    const teams = {};
    for (const name of model.directory.names) {
        const info = model.directory.teams[name];
        const ratings = model.ratings.get(name) || {};
        const stats = model.stats.get(name) || {};
        const standing = model.standingByTeam.get(name) || null;
        const pollRank = model.pollRanks.get(name) || { ap: null, coaches: null, cfp: null };

        const headline = {};
        for (const key of HEADLINE_STATS) {
            const stat = stats[key];
            headline[key] = stat ? { value: roundTo(stat.value, 2), rank: stat.rank } : null;
        }

        teams[name] = {
            conference: info.conference,
            record: summaryRecord(model.records.get(name)),
            standing: standing ? { rank: standing.rank, of: standing.of, tied: standing.tied } : null,
            polls: pollRank,
            ratings: {
                sp: ratings.sp ? ratings.sp.rank : null,
                spOffense: ratings.sp ? ratings.sp.offense.rank : null,
                spDefense: ratings.sp ? ratings.sp.defense.rank : null,
                fpi: ratings.fpi ? ratings.fpi.rank : null,
                elo: ratings.elo ? ratings.elo.rank : null,
                talent: ratings.talent ? ratings.talent.rank : null
            },
            stats: headline,
            portal: portalByTeam ? (portalByTeam[name] || null) : null
        };
    }

    return {
        season: model.season,
        teamCount: model.directory.names.length,
        polls: publicPolls(model.polls),
        standings: model.standings,
        teams,
        available: model.available
    };
}

// Everything about one team for one season.
function teamDetail(model, team, { advanced = null, portal = null } = {}) {
    const info = model.directory.teams[team];
    if (!info) return null;

    const standing = model.standingByTeam.get(team) || null;
    const table = standing
        ? (model.standings.find(t => t.conference === standing.conference) || { teams: [] }).teams
        : [];
    const ranked = model.stats.get(team) || {};
    const pollRank = model.pollRanks.get(team) || { ap: null, coaches: null, cfp: null };

    const polls = {};
    for (const key of Object.keys(POLL_NAMES)) {
        const poll = model.polls[key];
        polls[key] = poll ? { rank: pollRank[key] || null, week: poll.week, seasonType: poll.seasonType } : null;
    }

    return {
        team,
        season: model.season,
        info,
        record: model.records.get(team) || null,
        standing: standing ? { ...standing, table } : null,
        polls,
        ratings: model.ratings.get(team) || { sp: null, fpi: null, elo: null, talent: null },
        stats: STAT_CATALOG
            .filter(stat => ranked[stat.key])
            .map(stat => ({
                key: stat.key,
                label: stat.label,
                group: stat.group,
                value: roundTo(ranked[stat.key].value, 4),
                display: formatStat(ranked[stat.key].value, stat.format),
                rank: ranked[stat.key].rank,
                of: ranked[stat.key].of,
                higherIsBetter: stat.higherIsBetter
            })),
        advanced: trimAdvanced(advanced),
        schedule: scheduleForTeam(model.games, team, model.directory, model.pollRanks),
        portal,
        available: model.available
    };
}

function serializeSeasonModel(model) {
    if (!model) return undefined;
    return {
        season: model.season,
        polls: model.polls,
        pollRanks: Object.fromEntries(model.pollRanks || []),
        records: Object.fromEntries(model.records || []),
        standings: model.standings,
        standingByTeam: Object.fromEntries(model.standingByTeam || []),
        ratings: Object.fromEntries(model.ratings || []),
        stats: Object.fromEntries(model.stats || []),
        games: model.games || [],
        available: model.available,
        incomplete: !!model.incomplete
    };
}

function deserializeSeasonModel(wire, directory) {
    if (!wire || typeof wire !== 'object' || !directory) return undefined;
    return {
        season: wire.season,
        directory,
        polls: wire.polls || {},
        pollRanks: new Map(Object.entries(wire.pollRanks || {})),
        records: new Map(Object.entries(wire.records || {})),
        standings: wire.standings || [],
        standingByTeam: new Map(Object.entries(wire.standingByTeam || {})),
        ratings: new Map(Object.entries(wire.ratings || {})),
        stats: new Map(Object.entries(wire.stats || {})),
        games: wire.games || [],
        available: wire.available || {},
        incomplete: !!wire.incomplete
    };
}

module.exports = {
    hasGamesAround,
    POLL_NAMES,
    STAT_CATALOG,
    HEADLINE_STATS,
    assignRanks,
    winPct,
    latestPolls,
    pollRanksByTeam,
    recordsByTeam,
    buildStandings,
    standingsByTeam,
    pointsByTeam,
    scheduleForTeam,
    buildRatings,
    rawStatsByTeam,
    rankedStatsByTeam,
    formatStat,
    trimAdvanced,
    buildSeasonModel,
    serializeSeasonModel,
    deserializeSeasonModel,
    seasonSummary,
    teamDetail
};
