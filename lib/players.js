// Matching portal entries to roster records, and choosing a player from
// CFBD's player search. The portal feed has no athlete id, so identity comes
// from name + school. Matching is deliberately strict: a missing bio is better
// than the wrong player's photo.

const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

function normalizeName(name) {
    return String(name || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[.'’`]/g, '')
        .replace(/-/g, ' ')
        .split(/\s+/)
        .filter(part => part && !NAME_SUFFIXES.has(part))
        .join(' ');
}

const NICKNAMES = [
    ['cam', 'cameron', 'camron'], ['mike', 'michael', 'mikey'],
    ['chris', 'christopher', 'christian'], ['matt', 'matthew', 'matty'],
    ['dan', 'daniel', 'danny'], ['nick', 'nicholas', 'nicky', 'nico'],
    ['joe', 'joseph', 'joey'], ['will', 'william', 'willie', 'willy', 'bill', 'billy'],
    ['ben', 'benjamin', 'benji', 'benny'], ['tom', 'thomas', 'tommy'],
    ['rob', 'robert', 'robbie', 'bob', 'bobby'], ['tony', 'anthony', 'ant'],
    ['jim', 'james', 'jimmy', 'jamie'], ['jake', 'jacob'],
    ['zach', 'zachary', 'zack'], ['alex', 'alexander'], ['sam', 'samuel', 'sammy'],
    ['max', 'maxwell', 'maximilian'], ['josh', 'joshua'],
    ['jon', 'jonathan', 'johnathan', 'john', 'johnny'], ['dave', 'david', 'davey'],
    ['steve', 'steven', 'stephen'], ['greg', 'gregory'], ['ed', 'edward', 'eddie'],
    ['tj', 'teejay'], ['jr', 'junior']
];

function fuzzyFirstNameMatch(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) return true;
    return NICKNAMES.some(group => group.includes(a) && group.includes(b));
}

// Position groups, so "EDGE" on the portal can match "DE" or "LB" on a roster.
const POSITION_GROUPS = [
    ['QB'], ['RB', 'FB', 'HB', 'TB'], ['WR'], ['TE'],
    ['OL', 'OT', 'OG', 'G', 'C', 'IOL', 'T'],
    ['DL', 'DE', 'DT', 'NT', 'EDGE'], ['EDGE', 'LB', 'OLB', 'ILB', 'MLB', 'DE'],
    ['DB', 'CB', 'S', 'SAF', 'FS', 'SS', 'NB'],
    ['K', 'PK'], ['P'], ['LS']
];

function positionsCompatible(a, b) {
    const x = String(a || '').toUpperCase();
    const y = String(b || '').toUpperCase();
    if (!x || !y || x === 'UNKNOWN' || y === 'UNKNOWN') return true;
    if (x === y || x === 'ATH' || y === 'ATH') return true;
    return POSITION_GROUPS.some(group => group.includes(x) && group.includes(y));
}

// ── Roster index ─────────────────────────────────────────────────────────────

// roster: CFBD /roster rows. canonical: maps a CFBD school name to the API's.
function buildRosterIndex(roster, canonical = name => name) {
    const byTeam = new Map();
    for (const row of roster || []) {
        if (!row || !row.team) continue;
        const team = canonical(row.team);
        const first = normalizeName(row.firstName || row.first_name);
        const last = normalizeName(row.lastName || row.last_name);
        if (!team || !last) continue;

        let entry = byTeam.get(team);
        if (!entry) {
            entry = { byFull: new Map(), byLast: new Map() };
            byTeam.set(team, entry);
        }
        const record = { ...row, _first: first, _last: last };
        const full = `${first} ${last}`.trim();
        if (!entry.byFull.has(full)) entry.byFull.set(full, []);
        entry.byFull.get(full).push(record);
        if (!entry.byLast.has(last)) entry.byLast.set(last, []);
        entry.byLast.get(last).push(record);
    }
    return { byTeam, size: (roster || []).length };
}

// Returns the roster record for a portal player at `team`, or null.
function matchRosterPlayer(index, team, player) {
    if (!index || !team) return null;
    const entry = index.byTeam.get(team);
    if (!entry) return null;

    const first = normalizeName(player.firstName);
    const last = normalizeName(player.lastName);
    if (!last) return null;

    const exact = entry.byFull.get(`${first} ${last}`.trim()) || [];
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
        const byPosition = exact.filter(r => positionsCompatible(r.position, player.position));
        return byPosition.length === 1 ? byPosition[0] : null;
    }

    const sameLast = (entry.byLast.get(last) || []).filter(r =>
        fuzzyFirstNameMatch(first, r._first) && positionsCompatible(r.position, player.position)
    );
    return sameLast.length === 1 ? sameLast[0] : null;
}

// ── Bio formatting ───────────────────────────────────────────────────────────

const CLASS_LABELS = { 1: 'Fr', 2: 'So', 3: 'Jr', 4: 'Sr' };

function classLabel(year) {
    const n = Number(year);
    if (!Number.isFinite(n) || n < 1) return null;
    return CLASS_LABELS[Math.min(Math.round(n), 4)];
}

function formatHeight(inches) {
    const n = Math.round(Number(inches));
    if (inches == null || !Number.isFinite(n) || n < 48 || n > 96) return null;
    return `${Math.floor(n / 12)}'${n % 12}"`;
}

function formatHometown(row) {
    const city = row.homeCity || row.home_city || row.city;
    const state = row.homeState || row.home_state || row.state;
    const country = row.homeCountry || row.home_country || row.country;
    if (city && state) return `${city}, ${state}`;
    if (city && country) return `${city}, ${country}`;
    return city || row.hometown || null;
}

// The `bio` object attached to a transfer. `season` is the roster season the
// height, weight and jersey were read from. Class year is left out on purpose:
// CFBD's roster `year` field is 1 ("Fr") for almost every FBS player, so it
// would label seniors as freshmen.
function bioFromRoster(row, season) {
    return {
        playerId: row.id != null ? String(row.id) : null,
        heightInches: Number.isFinite(Number(row.height)) && row.height != null ? Number(row.height) : null,
        height: formatHeight(row.height),
        weight: Number.isFinite(Number(row.weight)) && row.weight != null ? Number(row.weight) : null,
        jersey: row.jersey != null ? Number(row.jersey) : null,
        hometown: formatHometown(row),
        season
    };
}

// ── Player search ────────────────────────────────────────────────────────────

// Picks the right row from CFBD /player/search results for a name, preferring
// one who has played for `knownTeam`. Returns null when nothing is a confident
// match.
function pickSearchResult(results, name, knownTeam, canonical = n => n) {
    const wanted = normalizeName(name);
    const exact = (results || []).filter(r => normalizeName(r.name) === wanted);
    if (exact.length === 0) return null;
    if (!knownTeam) return exact.length === 1 ? exact[0] : null;

    const playedFor = r =>
        canonical(r.team) === knownTeam ||
        (r.teamStints || []).some(stint => canonical(stint.team) === knownTeam);
    // A same-named player with no link to the known team is not a match.
    const withTeam = exact.filter(playedFor);
    return withTeam.length === 1 ? withTeam[0] : null;
}

// Expands teamStints into one { team, year } per season, newest first.
function careerFromStints(stints, canonical = n => n, latestSeason = Infinity) {
    const seasons = new Map();
    for (const stint of stints || []) {
        const start = Number(stint.startYear);
        // A stint with no end year is still running: count it up to the latest season.
        const openEnded = stint.endYear == null;
        if (openEnded && !Number.isFinite(latestSeason)) continue;
        const end = openEnded ? latestSeason : Math.min(Number(stint.endYear), latestSeason);
        if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
        for (let year = start; year <= end; year++) {
            seasons.set(year, { team: canonical(stint.team), year });
        }
    }
    return [...seasons.values()].sort((a, b) => b.year - a.year);
}

// ── Player directory search ──────────────────────────────────────────────────

const SEARCH_LIMIT = 50;

// How well a name answers a search: 0 the whole name, 1 the name starts with
// it, 2 one of its words starts with it, 3 it appears somewhere else.
function searchMatchRank(name, wanted) {
    const normalized = normalizeName(name);
    if (!wanted || normalized === wanted) return 0;
    if (normalized.startsWith(wanted)) return 1;
    if (normalized.split(' ').some(word => word.startsWith(wanted))) return 2;
    return 3;
}

// Turns CFBD /player/search rows into the list /api/players/search returns:
// one entry per player, current players first, then the closest name match,
// then FBS before other divisions, then by name.
function buildSearchResults(rows, query, { canonical = n => n, isFbs = () => true, season, limit = SEARCH_LIMIT } = {}) {
    const wanted = normalizeName(query);
    const seen = new Set();
    const list = [];
    for (const row of rows || []) {
        if (!row || !row.name || !row.team) continue;
        const team = canonical(row.team);
        const id = row.id != null ? String(row.id) : null;
        const key = id || `${normalizeName(row.name)}|${team}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const stints = (row.teamStints || []).filter(stint => Number.isInteger(Number(stint.startYear)));
        const starts = stints.map(stint => Number(stint.startYear));
        const ends = stints.map(stint => (stint.endYear == null ? season : Number(stint.endYear)));
        const firstSeason = row.activeStartYear != null ? Number(row.activeStartYear) : (starts.length ? Math.min(...starts) : null);
        const lastSeason = row.activeEndYear != null ? Number(row.activeEndYear) : (ends.length ? Math.max(...ends.filter(Number.isFinite)) : null);
        const height = row.height != null && Number.isFinite(Number(row.height)) ? Number(row.height) : null;
        const weight = row.weight != null && Number.isFinite(Number(row.weight)) ? Number(row.weight) : null;

        list.push({
            id,
            name: row.name,
            position: row.position || null,
            team,
            fbs: !!isFbs(team),
            jersey: row.jersey != null ? Number(row.jersey) : null,
            height: formatHeight(height),
            weight,
            hometown: row.hometown || null,
            firstSeason: Number.isFinite(firstSeason) ? firstSeason : null,
            lastSeason: Number.isFinite(lastSeason) ? lastSeason : null,
            // On a roster this season.
            active: Number.isFinite(lastSeason) && Number.isFinite(season) ? lastSeason >= season : false,
            _rank: searchMatchRank(row.name, wanted)
        });
    }

    list.sort((a, b) =>
        (b.active - a.active) ||
        (a._rank - b._rank) ||
        (b.fbs - a.fbs) ||
        a.name.localeCompare(b.name) ||
        ((b.lastSeason || 0) - (a.lastSeason || 0))
    );
    return list.slice(0, limit).map(({ _rank, ...player }) => player);
}

module.exports = {
    normalizeName,
    fuzzyFirstNameMatch,
    positionsCompatible,
    buildRosterIndex,
    matchRosterPlayer,
    classLabel,
    formatHeight,
    formatHometown,
    bioFromRoster,
    pickSearchResult,
    careerFromStints,
    searchMatchRank,
    buildSearchResults
};
