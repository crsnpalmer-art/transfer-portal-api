// Phase 3 routes with CFBD stubbed: historical seasons (portal cycle and
// frozen cache), matchups, playoff brackets, conference history, the draft
// route and the /api/player draft badge. Years are relative to today so the
// tests keep working as seasons roll over.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

delete process.env.CFBD_API_KEY;
delete process.env.REFRESH_SECRET;

const realFetch = global.fetch;
const localOrigins = [];
let cfbd = () => null;
const calls = [];
global.fetch = (url, ...rest) => {
    const text = String(url);
    if (localOrigins.some(origin => text.startsWith(origin))) return realFetch(url, ...rest);
    calls.push(text);
    const body = cfbd(text);
    if (body === null) return Promise.reject(new Error(`CFBD down: ${text}`));
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
};

const { clearCached } = require('../lib/cfbd');
const seasons = require('../lib/seasons');
const history = require('../lib/history');
const app = require('../api/index.js');
let server;
let base;

test.before(async () => {
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    localOrigins.push(base);
});
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(() => { clearCached(); cfbd = () => null; calls.length = 0; });

const quiet = fn => async () => {
    const saved = [console.error, console.log, console.warn];
    console.error = console.log = console.warn = () => {};
    try { return await fn(); } finally { [console.error, console.log, console.warn] = saved; }
};
const cacheOf = res => res.headers.get('cache-control');
const FROZEN = 'public, s-maxage=604800, stale-while-revalidate=2592000';
const SEASON = 'public, s-maxage=3600, stale-while-revalidate=86400';
const LIVE = 'public, s-maxage=900, stale-while-revalidate=3600';
const DAY = 'public, s-maxage=86400, stale-while-revalidate=604800';
const SHORT = 'public, s-maxage=60, stale-while-revalidate=300';

const CURRENT = seasons.footballSeasonYear();
const PAST = CURRENT - 2;

const TEAMS = [
    { id: 333, school: 'Alabama', conference: 'SEC' },
    { id: 2, school: 'Auburn', conference: 'SEC' },
    { id: 251, school: 'Texas', conference: 'SEC' }
];
const portalRows = Array.from({ length: 30 }, (_, i) => ({
    firstName: 'P', lastName: String(i), position: 'WR', origin: 'Texas', destination: 'Alabama',
    eligibility: 'Immediate', transferDate: '2025-01-05T00:00:00', rating: 0.9, stars: 4
}));

// Enough for /api/season and /api/team to build a healthy answer for any year.
const seasonUp = (overrides = {}) => url => {
    for (const [part, body] of Object.entries(overrides)) if (url.includes(part)) return body;
    if (url.includes('/teams/fbs')) return TEAMS;
    if (url.includes('/player/portal')) return portalRows;
    if (url.includes('/roster')) return [];
    if (url.includes('/records?')) return [{ team: 'Alabama', conference: 'SEC', total: { games: 12, wins: 9, losses: 3, ties: 0 } }];
    if (url.includes('/player/returning?year=')) return [{ team: 'Alabama', percentPPA: 0.5, usage: 0.5 }];
    if (url.includes('/coaches?team=')) return [];
    return [];
};

// ── Historical seasons ───────────────────────────────────────────────────────

test('/api/season for a completed season uses the cycle after it and is frozen', quiet(async () => {
    cfbd = seasonUp();
    const res = await fetch(`${base}/api/season?year=${PAST}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.teams.Alabama.portal.cycle, PAST + 1);
    assert.equal(body.teams.Alabama.portal.in, 30);
    const portalCalls = calls.filter(u => u.includes('/player/portal'));
    assert.deepEqual(portalCalls.map(u => new URL(u).searchParams.get('year')), [String(PAST + 1)]);
    assert.equal(cacheOf(res), FROZEN);
}));

test('/api/season for a completed season with a failed CFBD call is not frozen and uses short degraded cache', quiet(async () => {
    cfbd = seasonUp({ '/ratings/sp?': null });
    const res = await fetch(`${base}/api/season?year=${PAST}`);
    assert.equal(res.status, 200);
    assert.equal(cacheOf(res), SHORT);
}));

test('/api/season before the portal existed asks for no portal data', quiet(async () => {
    cfbd = seasonUp();
    const res = await fetch(`${base}/api/season?year=2018`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).teams.Alabama.portal, null);
    assert.ok(!calls.some(u => u.includes('/player/portal')));
    assert.equal(cacheOf(res), FROZEN);
}));

test('/api/season for the current season keeps the served cycle and the hourly cache', quiet(async () => {
    cfbd = seasonUp();
    const res = await fetch(`${base}/api/season?year=${CURRENT}`);
    assert.equal(res.status, 200);
    const cycles = calls.filter(u => u.includes('/player/portal')).map(u => new URL(u).searchParams.get('year'));
    assert.ok(cycles.includes(String(seasons.targetPortalCycle())));
    assert.equal(cacheOf(res), SEASON);
}));

test('/api/team for a completed season uses the cycle after it and is frozen', quiet(async () => {
    cfbd = seasonUp();
    const res = await fetch(`${base}/api/team/Alabama?year=${PAST}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.portal.cycle, PAST + 1);
    assert.equal(cacheOf(res), FROZEN);
}));

// ── Matchups ─────────────────────────────────────────────────────────────────

const MATCHUP = {
    team1: 'Alabama', team2: 'Auburn', startYear: 1893, endYear: 2026, team1Wins: 2, team2Wins: 1, ties: 0,
    games: [
        { season: 2026, week: 13, seasonType: 'regular', date: '2026-11-29T00:30:00.000Z', neutralSite: false, venue: 'Bryant-Denny Stadium', homeTeam: 'Alabama', homeScore: 23, awayTeam: 'Auburn', awayScore: 30, winner: 'Auburn' },
        { season: 2025, week: 13, seasonType: 'regular', date: '2025-11-29T00:30:00.000Z', neutralSite: false, venue: 'Jordan-Hare Stadium', homeTeam: 'Auburn', homeScore: 17, awayTeam: 'Alabama', awayScore: 20, winner: 'Alabama' }
    ]
};

test('/api/matchup returns the series and is cached for a day', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : url.includes('/teams/matchup') ? MATCHUP : null);
    const res = await fetch(`${base}/api/matchup?team1=Alabama&team2=Auburn`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual([body.team1, body.team2, body.team1Wins, body.team2Wins], ['Alabama', 'Auburn', 1, 1]);
    assert.deepEqual(body.streak, { team: 'Auburn', count: 1 });
    assert.equal(body.games.length, 2);
    assert.ok(calls.some(u => u.includes('/teams/matchup?team1=Alabama&team2=Auburn')));
    assert.equal(cacheOf(res), DAY);
}));

test('/api/matchup validates both teams', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : null);
    assert.equal((await fetch(`${base}/api/matchup?team1=Alabama`)).status, 400);
    assert.equal((await fetch(`${base}/api/matchup?team1=Alabama&team2=Alabama`)).status, 400);
    const missing = await fetch(`${base}/api/matchup?team1=Alabama&team2=Nowhere%20State`);
    assert.equal(missing.status, 404);
    assert.deepEqual((await missing.json()).teams, ['Nowhere State']);
    assert.ok(!calls.some(u => u.includes('/teams/matchup')));
}));

test('/api/matchup with CFBD down is a 503', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : null);
    const res = await fetch(`${base}/api/matchup?team1=Alabama&team2=Auburn`);
    assert.equal(res.status, 503);
    assert.equal(cacheOf(res), 'no-store');
}));

// ── Playoffs ─────────────────────────────────────────────────────────────────

const bracket = status => ({
    season: PAST, format: 'twelve_team', teamCount: 12, status,
    champion: status === 'completed' ? { id: 251, school: 'Texas', conference: 'SEC' } : null,
    participants: [], rounds: []
});

test('/api/playoffs for a finished bracket is frozen', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : url.includes(`/playoffs/cfp?year=${PAST}`) ? bracket('completed') : null);
    const res = await fetch(`${base}/api/playoffs?year=${PAST}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.champion, 'Texas');
    assert.equal(cacheOf(res), FROZEN);
}));

test('/api/playoffs for a bracket not yet finished is cached briefly', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : url.includes('/playoffs/cfp') ? bracket('scheduled') : null);
    const scheduled = await fetch(`${base}/api/playoffs`);
    assert.equal(scheduled.status, 200);
    assert.ok(calls.some(u => u.includes(`/playoffs/cfp?year=${CURRENT}`)));
    assert.equal(cacheOf(scheduled), SEASON);

    clearCached();
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : url.includes('/playoffs/cfp') ? bracket('in_progress') : null);
    assert.equal(cacheOf(await fetch(`${base}/api/playoffs?year=${PAST}`)), LIVE);
}));

test('/api/playoffs before the CFP is a 404 without a CFBD call', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : null);
    const res = await fetch(`${base}/api/playoffs?year=2013`);
    assert.equal(res.status, 404);
    assert.ok(!calls.some(u => u.includes('/playoffs/cfp')));
}));

// ── Conference history ───────────────────────────────────────────────────────

test('/api/team/:team/conferences lists the history, newest first', quiet(async () => {
    cfbd = url => {
        if (url.includes('/teams/fbs')) return TEAMS;
        if (url.includes('/conferences/affiliations?team=Texas')) {
            return [
                { conference: 'Big 12', conferenceAbbreviation: 'B12', startYear: 1996, endYear: 2010 },
                { conference: 'Big 12', conferenceAbbreviation: 'B12', startYear: 2011, endYear: 2023 },
                { conference: 'SEC', conferenceAbbreviation: 'SEC', startYear: 2024, endYear: null }
            ];
        }
        return null;
    };
    const res = await fetch(`${base}/api/team/Texas/conferences`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.conferences.map(c => [c.conference, c.startYear, c.endYear]), [['SEC', 2024, null], ['Big 12', 1996, 2023]]);
    assert.equal(cacheOf(res), FROZEN);
    assert.equal((await fetch(`${base}/api/team/Nowhere/conferences`)).status, 404);
}));

// ── Draft ────────────────────────────────────────────────────────────────────

const LATEST_DRAFT = history.latestDraftYear();
const PROCTOR = {
    collegeAthleteId: 4870976, nflAthleteId: 1, collegeId: 333, collegeTeam: 'Alabama', collegeConference: 'SEC',
    nflTeamId: 15, nflTeam: 'Miami', year: LATEST_DRAFT, overall: 12, round: 1, pick: 12, name: 'Kadyn Proctor',
    position: 'Offensive Tackle', height: 78, weight: 352, preDraftRanking: 17, preDraftPositionRanking: 3, preDraftGrade: 88, hometownInfo: {}
};

test('/api/draft/:team groups a school\'s picks by year', quiet(async () => {
    cfbd = url => (url.includes('/teams/fbs') ? TEAMS : url.includes('/draft/picks?school=Alabama') ? [PROCTOR, { ...PROCTOR, year: LATEST_DRAFT - 1, round: 3, overall: 80, collegeAthleteId: 2 }] : null);
    const res = await fetch(`${base}/api/draft/Alabama`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.team, 'Alabama');
    assert.equal(body.totalPicks, 2);
    assert.equal(body.firstRoundPicks, 1);
    assert.deepEqual(body.years.map(y => y.year), [LATEST_DRAFT, LATEST_DRAFT - 1]);
    assert.equal(cacheOf(res), 'public, s-maxage=86400, stale-while-revalidate=172800');
    assert.equal((await fetch(`${base}/api/draft/Nowhere`)).status, 404);
}));

const playerUp = ({ draft = [PROCTOR] } = {}) => url => {
    if (url.includes('/teams/fbs')) return TEAMS;
    if (url.includes('/player/search')) {
        return [{ id: 4870976, name: 'Kadyn Proctor', team: 'Alabama', position: 'OL', teamStints: [{ team: 'Alabama', startYear: LATEST_DRAFT - 3, endYear: LATEST_DRAFT - 1 }] }];
    }
    if (url.includes('/draft/picks?year=')) return draft;
    return [];
};

test('/api/player adds the draft badge from the draft after the last season', quiet(async () => {
    cfbd = playerUp();
    const res = await fetch(`${base}/api/player?name=Kadyn%20Proctor&team=Alabama`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.draft, { year: LATEST_DRAFT, round: 1, pick: 12, overall: 12, nflTeam: 'Miami' });
    assert.ok(calls.some(u => u.includes(`/draft/picks?year=${LATEST_DRAFT}`)));
    assert.equal(cacheOf(res), 'public, s-maxage=21600, stale-while-revalidate=86400');
}));

test('/api/player with the draft load failing leaves draft null and keeps moderate 30m cache', quiet(async () => {
    cfbd = playerUp({ draft: null });
    const res = await fetch(`${base}/api/player?name=Kadyn%20Proctor&team=Alabama`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).draft, null);
    assert.equal(cacheOf(res), 'public, s-maxage=1800, stale-while-revalidate=21600');
}));

test('/api/playoffs returns 404 for out-of-range explicit years like 1999', quiet(async () => {
    const res = await fetch(`${base}/api/playoffs?year=1999`);
    assert.equal(res.status, 404);
}));

test('/api/player for a player still in college asks for no draft', quiet(async () => {
    const up = playerUp();
    cfbd = url => (url.includes('/player/search')
        ? [{ id: 9, name: 'Still Here', team: 'Alabama', position: 'QB', teamStints: [{ team: 'Alabama', startYear: CURRENT - 1, endYear: null }] }]
        : up(url));
    const res = await fetch(`${base}/api/player?name=Still%20Here&team=Alabama`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).draft, null);
    // From May to July the draft after last season has been held while that
    // season is still the latest; only outside that window is no call made.
    if (CURRENT + 1 > LATEST_DRAFT) assert.ok(!calls.some(u => u.includes('/draft/picks')));
}));
