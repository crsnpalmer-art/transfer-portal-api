// Offseason data: head coaches, high-school recruiting classes and returning
// production. Pure functions over CFBD rows; api/index.js does the loading
// and caching.

const round = (value, places = 3) => {
    if (!Number.isFinite(value)) return null;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
};
const toNumber = value => {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};
const coachName = row => [row.firstName, row.lastName].filter(Boolean).join(' ');

// ── Coaches ──────────────────────────────────────────────────────────────────

// CFBD lists a season row before the games are counted (games 0), so records
// only add up seasons that have games.
function addRecord(total, season) {
    if (!(season.games > 0)) return total;
    total.wins += season.wins || 0;
    total.losses += season.losses || 0;
    total.ties += season.ties || 0;
    total.seasons += 1;
    return total;
}

const emptyRecord = () => ({ wins: 0, losses: 0, ties: 0, seasons: 0 });

// One team's head coaches from `/coaches?team=` rows: who has the job in
// `year`, and the coaches before them (most recent first). Historical views
// cap seasons at `year` so future coaches and wins never leak backwards.
function teamCoaches(rows, school, year, canonical = name => name) {
    if (!Array.isArray(rows)) return { current: null, history: [] };
    const wantedSchool = canonical(school);

    const coaches = rows.map(row => {
        const seasons = (row.seasons || []).filter(s =>
            (s.school === school || canonical(s.school) === wantedSchool) &&
            (!Number.isFinite(year) || !Number.isFinite(s.year) || s.year <= year)
        );
        const years = seasons.map(s => s.year).filter(Number.isFinite);
        return {
            id: row.id != null ? String(row.id) : null,
            name: coachName(row),
            hireDate: row.hireDate || null,
            firstYear: years.length ? Math.min(...years) : null,
            lastYear: years.length ? Math.max(...years) : null,
            record: seasons.reduce(addRecord, emptyRecord()),
            seasons
        };
    }).filter(c => c.name && c.lastYear !== null);

    // The coach for `year`: one with a season row that year (the latest hire if
    // the job changed hands mid-season), else whoever coached most recently.
    const inYear = coaches.filter(c => c.seasons.some(s => s.year === year));
    const byRecent = (a, b) => (b.lastYear - a.lastYear) || String(b.hireDate || '').localeCompare(String(a.hireDate || ''));
    const current = (inYear.length ? inYear : coaches.filter(c => c.lastYear < year)).sort(byRecent)[0] || null;

    const describe = c => ({
        id: c.id,
        name: c.name,
        firstYear: c.firstYear,
        lastYear: c.lastYear,
        record: c.record
    });

    return {
        current: current ? { ...describe(current), hireDate: current.hireDate } : null,
        history: coaches.filter(c => c !== current).sort(byRecent).slice(0, 10).map(describe)
    };
}

// A coach's whole career from a `/coaches?firstName=&lastName=` row.
function coachProfile(row, canonical = name => name) {
    const career = (row.seasons || [])
        .map(s => ({
            year: s.year,
            team: canonical(s.school),
            conference: s.conference || null,
            games: s.games || 0,
            wins: s.wins || 0,
            losses: s.losses || 0,
            ties: s.ties || 0,
            preseasonRank: toNumber(s.preseasonRank),
            postseasonRank: toNumber(s.postseasonRank),
            srs: round(toNumber(s.srs), 1),
            spOverall: round(toNumber(s.spOverall), 1)
        }))
        .sort((a, b) => b.year - a.year);

    const stints = [];
    for (const season of [...career].reverse()) {
        const last = stints[stints.length - 1];
        if (last && last.team === season.team && (last.lastYear === season.year - 1 || last.lastYear === season.year)) {
            last.lastYear = season.year;
            addRecord(last.record, season);
        } else {
            stints.push({ team: season.team, firstYear: season.year, lastYear: season.year, record: addRecord(emptyRecord(), season) });
        }
    }

    return {
        id: row.id != null ? String(row.id) : null,
        name: coachName(row),
        hireDate: row.hireDate || null,
        record: career.reduce(addRecord, emptyRecord()),
        stints: stints.reverse(),
        career
    };
}

// ── Recruiting ───────────────────────────────────────────────────────────────

// Keeps the fields this API serves from a `/recruiting/players` row.
function slimRecruit(row, canonical = name => name) {
    return {
        id: row.id != null ? String(row.id) : null,
        athleteId: row.athleteId != null ? String(row.athleteId) : null,
        year: row.year,
        name: row.name,
        position: row.position || null,
        stars: toNumber(row.stars),
        rating: round(toNumber(row.rating), 4),
        ranking: toNumber(row.ranking),
        highSchool: row.school || null,
        hometown: [row.city, row.stateProvince].filter(Boolean).join(', ') || null,
        heightInches: toNumber(row.height),
        weight: toNumber(row.weight),
        committedTo: row.committedTo ? canonical(row.committedTo) : null
    };
}

const byRanking = (a, b) => (a.ranking ?? Infinity) - (b.ranking ?? Infinity) || (b.rating ?? 0) - (a.rating ?? 0);

function classTotals(recruits) {
    const rated = recruits.filter(r => r.rating !== null);
    const stars = { five: 0, four: 0, three: 0 };
    for (const r of recruits) {
        if (r.stars === 5) stars.five += 1;
        else if (r.stars === 4) stars.four += 1;
        else if (r.stars === 3) stars.three += 1;
    }
    return {
        commits: recruits.length,
        averageRating: rated.length ? round(rated.reduce((sum, r) => sum + r.rating, 0) / rated.length, 4) : null,
        stars
    };
}

// A class needs this many commits to be ordered by its average rating.
const MIN_RANKED_COMMITS = 5;

// Every FBS team's class for a year. CFBD's team rankings come out after
// signing; until then (`rankings` empty) teams are ordered by average recruit
// rating, classes under MIN_RANKED_COMMITS last, and `rankingSource` says so.
// (Commit count alone would put the service academies' large classes first.)
function recruitingClasses(recruits, rankings, isFbs) {
    const byTeam = new Map();
    for (const r of recruits) {
        if (!r.committedTo || !isFbs(r.committedTo)) continue;
        if (!byTeam.has(r.committedTo)) byTeam.set(r.committedTo, []);
        byTeam.get(r.committedTo).push(r);
    }

    const ranked = new Map((rankings || []).map(row => [row.team, row]));
    const rankingSource = ranked.size ? 'cfbd' : 'averageRating';

    const teams = [...new Set([...byTeam.keys(), ...[...ranked.keys()].filter(isFbs)])].map(team => {
        const official = ranked.get(team);
        return {
            team,
            rank: official ? toNumber(official.rank) : null,
            points: official ? round(toNumber(official.points), 2) : null,
            ...classTotals(byTeam.get(team) || [])
        };
    });

    const enough = t => (t.commits >= MIN_RANKED_COMMITS ? 0 : 1);
    teams.sort((a, b) => rankingSource === 'cfbd'
        ? (a.rank ?? Infinity) - (b.rank ?? Infinity)
        : (enough(a) - enough(b)) || ((b.averageRating ?? 0) - (a.averageRating ?? 0)) ||
            (b.commits - a.commits) || a.team.localeCompare(b.team));
    if (rankingSource === 'averageRating') teams.forEach((t, i) => { t.rank = i + 1; });

    return { rankingSource, teams };
}

// One team's class: totals, commits by position and the recruits in order.
function teamClass(recruits, team, classes) {
    const mine = recruits.filter(r => r.committedTo === team).sort(byRanking);
    const summary = classes.teams.find(t => t.team === team) || null;
    const positions = new Map();
    for (const r of mine) {
        const key = r.position || 'ATH';
        positions.set(key, (positions.get(key) || 0) + 1);
    }
    return {
        rank: summary ? summary.rank : null,
        points: summary ? summary.points : null,
        rankingSource: classes.rankingSource,
        teamCount: classes.teams.length,
        ...classTotals(mine),
        positions: [...positions].map(([position, commits]) => ({ position, commits }))
            .sort((a, b) => b.commits - a.commits || a.position.localeCompare(b.position)),
        recruits: mine
    };
}

// A player's high-school recruiting profile: the class matching their CFBD
// athlete id, from the classes searched (most likely first).
function findRecruit(classes, athleteId) {
    if (!athleteId) return null;
    const id = String(athleteId);
    for (const recruits of classes) {
        const hit = (recruits || []).find(r => r.athleteId === id);
        if (hit) return hit;
    }
    return null;
}

// ── Returning production ─────────────────────────────────────────────────────

// `/player/returning` rows keyed by team: the share of last season's
// production (PPA) and usage that is back.
function returningByTeam(rows, canonical = name => name) {
    const map = {};
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row.team) continue;
        map[canonical(row.team)] = {
            season: row.season,
            percentPPA: round(toNumber(row.percentPPA)),
            percentPassingPPA: round(toNumber(row.percentPassingPPA)),
            percentReceivingPPA: round(toNumber(row.percentReceivingPPA)),
            percentRushingPPA: round(toNumber(row.percentRushingPPA)),
            usage: round(toNumber(row.usage)),
            passingUsage: round(toNumber(row.passingUsage)),
            receivingUsage: round(toNumber(row.receivingUsage)),
            rushingUsage: round(toNumber(row.rushingUsage)),
            totalPPA: round(toNumber(row.totalPPA), 1)
        };
    }
    return map;
}

// Each team's national rank by share of production returning (1 = most back).
function rankReturning(map) {
    const ranked = Object.entries(map)
        .filter(([, r]) => r.percentPPA !== null)
        .sort((a, b) => b[1].percentPPA - a[1].percentPPA);
    ranked.forEach(([team], i) => { map[team].rank = i + 1; });
    for (const r of Object.values(map)) if (r.rank === undefined) r.rank = null;
    return map;
}

module.exports = {
    teamCoaches, coachProfile,
    slimRecruit, recruitingClasses, teamClass, findRecruit,
    returningByTeam, rankReturning
};
