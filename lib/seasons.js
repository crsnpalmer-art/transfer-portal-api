// Which football season and which transfer-portal cycle "now" belongs to.
//
// Terms:
//   football season N  = the season that kicks off in August of year N.
//   portal cycle N     = players changing schools ahead of season N. CFBD files
//                        them under year N; entries start trickling in the
//                        autumn before and peak in the January window.

// Month index (0 = January) at which the calendar rolls to the next season.
const SEASON_ROLLOVER_MONTH = 7; // August

// The most recent season with games: Aug–Dec → this year, Jan–Jul → last year.
function footballSeasonYear(date = new Date()) {
    const year = date.getUTCFullYear();
    return date.getUTCMonth() >= SEASON_ROLLOVER_MONTH ? year : year - 1;
}

// The cycle people care about next: always the one feeding the season after
// the most recent one.
function targetPortalCycle(date = new Date()) {
    return footballSeasonYear(date) + 1;
}

// Serve the target cycle once the source has a meaningful number of entries
// for it; until then keep serving the previous (completed) cycle so the app is
// not empty.
function chooseDefaultCycle({ target, targetEntries, minEntries }) {
    return targetEntries >= minEntries ? target : target - 1;
}

function cycleStatus(year, { target, targetEntries, minEntries }) {
    if (year < target) return 'completed';
    if (year > target) return 'future';
    return targetEntries >= minEntries ? 'active' : 'upcoming';
}

// Years offered for stats pickers: the most recent season and the four before.
function statsYears(date = new Date()) {
    const current = footballSeasonYear(date);
    return [current, current - 1, current - 2, current - 3, current - 4];
}

// Reads a ?year= value. Returns an integer, or `fallback` when the value is
// missing or not a plausible season. A repeated param uses the first value;
// an object (?year[toString]=1) is ignored rather than stringified.
function parseYear(value, fallback, date = new Date()) {
    if (Array.isArray(value)) value = value[0];
    if (typeof value !== 'string' && typeof value !== 'number') return fallback;
    if (!/^\d{4}$/.test(String(value).trim())) return fallback;
    const parsed = Number(String(value).trim());
    const latest = targetPortalCycle(date) + 1;
    if (parsed < 2000 || parsed > latest) return fallback;
    return parsed;
}

module.exports = {
    footballSeasonYear,
    targetPortalCycle,
    chooseDefaultCycle,
    cycleStatus,
    statsYears,
    parseYear
};
