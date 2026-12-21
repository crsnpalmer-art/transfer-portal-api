// Our own saved copy of every season's rosters and player stats, so player
// search, careers and stats don't need a CFBD call per lookup.
//
// Only what changed is downloaded (one CFBD call per dataset):
//   - past seasons: once, then kept for good
//   - this season's stats: when more games have finished since the last download,
//     plus one more download later for stat corrections
//   - this season's rosters: once a week
//
// Kept in Upstash without an expiry. Reads fail open: whenever the copy is
// missing, unreadable or out of date they return null and the caller asks CFBD.
//
// Layout (values are gzipped JSON):
//   pt:data:v1:state               what has been saved, and when
//   pt:data:v1:stats:<season>      hash, field = CFBD school name, value = its players' stats
//   pt:data:v1:names:past          hash, field = 3-letter word prefix, value = past players
//   pt:data:v1:names:<season>:<t>  the same for this season's rosters; replaced as a whole

const crypto = require('node:crypto');
const { resolveRedisConfig, createUpstashStore } = require('./pushStore');
const { encodePayload, decodePayload } = require('./sharedCache');
const { groupPlayerStats } = require('./playerStats');
const { normalizeName, formatHometown, searchMatchRank } = require('./players');

const PREFIX = 'pt:data:v1:';
const STATE_KEY = `${PREFIX}state`;
const LOCK_KEY = `${PREFIX}lock`;
const PAST_KEY = `${PREFIX}names:past`;
const statsKey = season => `${PREFIX}stats:${season}`;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const FIRST_SEASON = 2004;          // CFBD's first season of rosters and player stats
const ROSTER_MAX_AGE = 7 * DAY;
const RETRY_AFTER = 6 * HOUR;       // after a failed or empty download
const SETTLE_AFTER = 12 * HOUR;     // the second stats download, for corrections
const GAME_LENGTH = 4 * HOUR;
const LIVE_CHECK = 3 * HOUR;
const STALE_AFTER = 2 * DAY;        // the job stopped running: don't trust this season's copy
const PAST_PER_RUN = 6;
const RUN_BUDGET_MS = 150 * 1000;   // no new download starts after this (the function has 300 s)
const RUN_DEADLINE_MS = 270 * 1000; // downloads are cut off here, leaving time to save
const DOWNLOAD_TIMEOUT_MS = 120 * 1000; // a full season of stats has taken over 40 s
const LOCK_TTL_SECONDS = 330;       // longer than the function can run
const WRITE_BATCH_BYTES = 600 * 1024;
const READ_BATCH_FIELDS = 40;
const MAX_ENTRY_BYTES = 900 * 1024;
const RESULT_CAP = 100;             // same as CFBD's own search
const STATE_TTL = 60 * 1000;
const ENTRY_TTL = 10 * 60 * 1000;
const MAX_ENTRIES = 300;

// ── Name index ───────────────────────────────────────────────────────────────

const shardOf = word => word.slice(0, 3);
const shardsOf = name => new Set(normalizeName(name).split(' ').filter(Boolean).map(shardOf));
// The longest word is the most selective one, and never a lone initial.
const queryShard = wanted => shardOf(wanted.split(' ').reduce((a, b) => (b.length > a.length ? b : a), ''));

// One player in the index. `y` maps each season to that season's team; the bio
// comes from the newest season seen (`b`).
function recordFromRoster(row, season) {
    if (!row || row.id == null || !row.team) return null;
    const first = row.firstName || row.first_name || '';
    const last = row.lastName || row.last_name || '';
    if (!last) return null;
    return {
        i: String(row.id), f: first, l: last, p: row.position || null,
        h: row.height ?? null, w: row.weight ?? null, j: row.jersey ?? null,
        o: formatHometown(row), b: season, y: { [season]: row.team }
    };
}

// Safe to repeat: merging the same season twice changes nothing.
function mergeRecords(a, b) {
    const [older, newer] = a.b > b.b ? [b, a] : [a, b];
    return { ...newer, y: { ...older.y, ...newer.y } };
}

// Map of shard -> Map of player id -> record.
function buildShards(rostersBySeason) {
    const byId = new Map();
    for (const [season, rows] of rostersBySeason) {
        for (const row of rows) {
            const record = recordFromRoster(row, season);
            if (!record) continue;
            const seen = byId.get(record.i);
            byId.set(record.i, seen ? mergeRecords(seen, record) : record);
        }
    }
    const shards = new Map();
    for (const record of byId.values()) {
        for (const shard of shardsOf(`${record.f} ${record.l}`)) {
            if (!shards.has(shard)) shards.set(shard, new Map());
            shards.get(shard).set(record.i, record);
        }
    }
    return { shards, players: byId.size };
}

// The CFBD /player/search row shape the rest of the API already reads.
function toSearchRow(record) {
    const teamStints = [];
    for (const season of Object.keys(record.y).map(Number).sort((a, b) => a - b)) {
        const team = record.y[season];
        const last = teamStints[teamStints.length - 1];
        if (last && last.team === team && last.endYear === season - 1) last.endYear = season;
        else teamStints.push({ team, startYear: season, endYear: season });
    }
    return {
        id: record.i,
        name: `${record.f} ${record.l}`.trim(),
        firstName: record.f || null,
        lastName: record.l,
        position: record.p,
        height: record.h,
        weight: record.w,
        jersey: record.j,
        hometown: record.o,
        team: teamStints[teamStints.length - 1].team,
        teamStints
    };
}

function matches(record, wanted, words) {
    const name = normalizeName(`${record.f} ${record.l}`);
    if (name.includes(wanted)) return true;
    const parts = name.split(' ');
    return words.every(word => parts.some(part => part.startsWith(word)));
}

function searchRecords(records, wanted) {
    const words = wanted.split(' ');
    return records
        .filter(record => matches(record, wanted, words))
        .map(toSearchRow)
        .map(row => ({ row, rank: searchMatchRank(row.name, wanted), last: row.teamStints[row.teamStints.length - 1].endYear }))
        .sort((a, b) => (a.rank - b.rank) || (b.last - a.last) || a.row.name.localeCompare(b.row.name))
        .slice(0, RESULT_CAP)
        .map(hit => hit.row);
}

// ── When to look at this season's games again ────────────────────────────────

function nextGameCheck(games, { now, statsAt, settled }) {
    const times = [now + DAY];
    if (!settled && statsAt) times.push(Math.max(now, statsAt + SETTLE_AFTER));
    for (const game of games) {
        const start = Date.parse(game && game.startDate);
        if (game.completed || !Number.isFinite(start)) continue;
        if (start > now) times.push(start + GAME_LENGTH);
        else if (now - start < DAY) times.push(now + LIVE_CHECK);
    }
    return Math.min(...times);
}

// ── Archive ──────────────────────────────────────────────────────────────────

const emptyState = () => ({ index: {}, stats: {}, current: null, retryAt: {}, empties: {}, ranAt: 0 });

function createPlayerArchive(env = process.env, { backend = null, log = console } = {}) {
    const redis = backend ? null : resolveRedisConfig(env);
    const store = backend || (redis ? createUpstashStore(redis.url, redis.token) : null);
    const entries = new Map(); // decoded hash fields: key -> { value, expires }
    let stateHit = null;

    async function readState({ fresh = false } = {}) {
        if (!fresh && stateHit && Date.now() < stateHit.expires) return stateHit.value;
        const raw = await store.command(['GET', STATE_KEY]);
        const value = raw ? { ...emptyState(), ...JSON.parse(raw) } : emptyState();
        stateHit = { value, expires: Date.now() + STATE_TTL };
        return value;
    }

    async function writeState(state) {
        await store.command(['SET', STATE_KEY, JSON.stringify(state)]);
        stateHit = { value: state, expires: Date.now() + STATE_TTL };
    }

    // null when the field isn't there. A field that can't be decoded throws, so
    // damaged data is never mistaken for "no such player".
    function decode(raw, label) {
        if (raw == null) return null;
        const decoded = decodePayload(raw);
        if (!decoded) throw new Error(`unreadable saved data: ${label}`);
        return decoded.value;
    }

    async function readField(key, field) {
        const id = `${key}|${field}`;
        const hit = entries.get(id);
        if (hit && Date.now() < hit.expires) return hit.value;
        const value = decode(await store.command(['HGET', key, field]), id);
        entries.delete(id);
        entries.set(id, { value, expires: Date.now() + ENTRY_TTL });
        if (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
        return value;
    }

    // Writes in requests small enough for Upstash's 1 MB limit.
    async function writeFields(key, fields) {
        let batch = [];
        let bytes = 0;
        const flush = async () => {
            if (batch.length) await store.command(['HSET', key, ...batch]);
            batch = [];
            bytes = 0;
        };
        for (const [field, value] of fields) {
            const encoded = encodePayload({ v: value }, MAX_ENTRY_BYTES);
            if (!encoded) throw new Error(`saved entry too large: ${key} ${field}`);
            if (bytes + encoded.length > WRITE_BATCH_BYTES) await flush();
            batch.push(field, encoded);
            bytes += encoded.length;
        }
        await flush();
        entries.clear();
    }

    async function mergeIntoPast(shards) {
        const names = [...shards.keys()];
        for (let i = 0; i < names.length; i += READ_BATCH_FIELDS) {
            const part = names.slice(i, i + READ_BATCH_FIELDS);
            const saved = await store.command(['HMGET', PAST_KEY, ...part]);
            await writeFields(PAST_KEY, part.map((name, n) => {
                const merged = new Map((decode(saved[n], name) || []).map(record => [record.i, record]));
                for (const [id, record] of shards.get(name)) {
                    merged.set(id, merged.has(id) ? mergeRecords(merged.get(id), record) : record);
                }
                return [name, [...merged.values()]];
            }));
        }
    }

    const pastSeasons = season => {
        const list = [];
        for (let year = season - 1; year >= FIRST_SEASON; year--) list.push(year);
        return list;
    };
    const indexComplete = (state, season) => pastSeasons(season).every(year => state.index[year]);
    const currentReady = (state, season) =>
        !!(state.current && state.current.season === season && state.current.namesKey) &&
        Date.now() - state.ranAt < STALE_AFTER;

    // Every read goes through here, so a storage problem only means "ask CFBD".
    async function read(label, task) {
        if (!store) return null;
        try {
            return await task(await readState());
        } catch (error) {
            log.warn(`⚠️ Saved player data unavailable (${label}): ${error.message}`);
            return null;
        }
    }

    // ── The scheduled job ────────────────────────────────────────────────────

    async function run({ season, fetchFromCFBD, now = Date.now(), allowPast = true }) {
        if (!store) return { ok: true, skipped: 'no store' };
        const token = crypto.randomUUID();
        if (await store.command(['SET', LOCK_KEY, token, 'NX', 'EX', String(LOCK_TTL_SECONDS)]) !== 'OK') {
            return { ok: true, skipped: 'locked' };
        }
        const startedAt = Date.now();
        const inBudget = () => Date.now() - startedAt < RUN_BUDGET_MS;
        const state = structuredClone(await readState({ fresh: true }));
        const done = [];
        const failed = [];
        let calls = 0;

        const download = async endpoint => {
            calls += 1;
            const timeoutMs = Math.min(DOWNLOAD_TIMEOUT_MS, RUN_DEADLINE_MS - (Date.now() - startedAt));
            const rows = await fetchFromCFBD(endpoint, { timeoutMs, priority: 'low' });
            return Array.isArray(rows) ? rows : [];
        };
        // Runs one piece; a failure is retried in a later run and never stops the others.
        const step = async (name, task) => {
            if (!inBudget() || now < (state.retryAt[name] || 0)) return;
            // Noted first, so a run that is killed partway waits before repeating it.
            state.retryAt[name] = now + RETRY_AFTER;
            await writeState(state);
            try {
                if (await task() !== false) {
                    delete state.retryAt[name];
                    delete state.empties[name];
                    done.push(name);
                }
            } catch (error) {
                failed.push(name);
                log.warn(`⚠️ Saving ${name} failed: ${error.message}`);
            }
            await writeState(state);
        };
        // CFBD sometimes answers with an empty list by mistake, so a past season
        // only counts as having no data when it is empty twice, hours apart.
        const confirmedEmpty = name => {
            state.empties[name] = (state.empties[name] || 0) + 1;
            return state.empties[name] >= 2;
        };
        const saveStats = async (year, rows) => {
            const bySchool = new Map();
            for (const row of rows) {
                if (!row || !row.team) continue;
                if (!bySchool.has(row.team)) bySchool.set(row.team, []);
                bySchool.get(row.team).push(row);
            }
            await writeFields(statsKey(year), [...bySchool].map(([school, list]) => [school, groupPlayerStats(list, school, year)]));
        };

        try {
            if (!state.current || state.current.season !== season) {
                // A new season: last season's rosters are downloaded again as a past season.
                if (state.current && state.current.namesKey) await store.command(['EXPIRE', state.current.namesKey, '3600']);
                state.current = { season, namesKey: null, rosterAt: 0, games: 0, statsAt: 0, settled: true, checkAt: 0 };
            }
            const current = state.current;

            if (now >= current.checkAt) {
                await step(`games ${season}`, async () => {
                    const games = await download(`/games?year=${season}&seasonType=both&classification=fbs`);
                    if (!games.length) return false;
                    const finished = games.filter(game => game && game.completed).length;
                    const more = finished > 0 && (finished !== current.games || !state.stats[season]);
                    const settle = !current.settled && now >= current.statsAt + SETTLE_AFTER;
                    if (more || settle) {
                        const rows = await download(`/stats/player/season?year=${season}`);
                        if (!rows.length) return false;
                        await saveStats(season, rows);
                        state.stats[season] = { at: now, final: false };
                        Object.assign(current, { games: finished, statsAt: now, settled: !more });
                        done.push(`stats ${season}`);
                    }
                    current.checkAt = nextGameCheck(games, { now, ...current });
                });
            }

            if (now - current.rosterAt >= ROSTER_MAX_AGE) {
                await step(`rosters ${season}`, async () => {
                    const rows = await download(`/roster?year=${season}`);
                    if (!rows.length) return false;
                    const { shards } = buildShards([[season, rows]]);
                    const key = `${PREFIX}names:${season}:${now}`;
                    await writeFields(key, [...shards].map(([name, players]) => [name, [...players.values()]]));
                    // Instances still reading the last copy get an hour to notice the new one.
                    if (current.namesKey) await store.command(['EXPIRE', current.namesKey, '3600']);
                    Object.assign(current, { namesKey: key, rosterAt: now });
                });
            }

            if (allowPast) {
                const missingIndex = pastSeasons(season).filter(year => !state.index[year] && now >= (state.retryAt[`names ${year}`] || 0));
                const rosters = [];
                for (const year of missingIndex.slice(0, PAST_PER_RUN)) {
                    await step(`names ${year}`, async () => {
                        const rows = await download(`/roster?year=${year}`);
                        if (!rows.length && !confirmedEmpty(`names ${year}`)) return false;
                        rosters.push([year, rows]);
                    });
                }
                if (rosters.length) {
                    for (const [year] of rosters) state.retryAt[`names ${year}`] = now + RETRY_AFTER;
                    await writeState(state);
                    try {
                        await mergeIntoPast(buildShards(rosters).shards);
                        // Marked only once every shard is written, so a cut-off run is repeated.
                        for (const [year] of rosters) {
                            state.index[year] = { at: now };
                            delete state.retryAt[`names ${year}`];
                        }
                    } catch (error) {
                        failed.push('names');
                        log.warn(`⚠️ Saving past players failed: ${error.message}`);
                    }
                    await writeState(state);
                }

                const missingStats = pastSeasons(season).filter(year =>
                    !(state.stats[year] && state.stats[year].final) && now >= (state.retryAt[`stats ${year}`] || 0));
                for (const year of missingStats.slice(0, PAST_PER_RUN)) {
                    await step(`stats ${year}`, async () => {
                        const rows = await download(`/stats/player/season?year=${year}`);
                        if (!rows.length && !confirmedEmpty(`stats ${year}`)) return false;
                        await saveStats(year, rows);
                        state.stats[year] = { at: now, final: true };
                    });
                }
            }

            state.ranAt = now;
            await writeState(state);
            return { ok: true, calls, done, failed };
        } finally {
            await store.compareAndDelete(LOCK_KEY, token).catch(() => {});
        }
    }

    return {
        enabled: !!store,
        run,

        // Players from every season, or null when CFBD should be asked.
        // `currentOnly` keeps those on this season's rosters, with their full history.
        search(term, season, { currentOnly = false } = {}) {
            return read('search', async state => {
                const wanted = normalizeName(term);
                if (!wanted || !currentReady(state, season) || !indexComplete(state, season)) return null;
                const shard = queryShard(wanted);
                const [past, current] = await Promise.all([
                    readField(PAST_KEY, shard), readField(state.current.namesKey, shard)
                ]);
                const byId = new Map((past || []).map(record => [record.i, record]));
                const active = (current || []).map(record =>
                    (byId.has(record.i) ? mergeRecords(byId.get(record.i), record) : record));
                if (currentOnly) return searchRecords(active, wanted);
                for (const record of active) byId.set(record.i, record);
                return searchRecords([...byId.values()], wanted);
            });
        },

        // One team's grouped player stats, or null when CFBD should be asked.
        teamStats(school, year, season) {
            return read('stats', async state => {
                if (!state.stats[year]) return null;
                if (year >= season && Date.now() - state.ranAt >= STALE_AFTER) return null;
                return readField(statsKey(year), school);
            });
        },

        // Progress for /api/health.
        status(season) {
            return read('status', async state => {
                const past = pastSeasons(season);
                return {
                    searchReady: currentReady(state, season) && indexComplete(state, season),
                    pastRosters: `${past.filter(year => state.index[year]).length}/${past.length}`,
                    pastStats: `${past.filter(year => state.stats[year] && state.stats[year].final).length}/${past.length}`,
                    rostersUpdated: state.current && state.current.rosterAt ? new Date(state.current.rosterAt).toISOString() : null,
                    statsUpdated: state.current && state.current.statsAt ? new Date(state.current.statsAt).toISOString() : null,
                    lastRun: state.ranAt ? new Date(state.ranAt).toISOString() : null
                };
            });
        }
    };
}

let archive = createPlayerArchive();
const getPlayerArchive = () => archive;
function setPlayerArchive(next) {
    archive = next || createPlayerArchive({});
}

module.exports = {
    createPlayerArchive, getPlayerArchive, setPlayerArchive,
    buildShards, searchRecords, nextGameCheck, FIRST_SEASON,
    LIMITS: { budgetMs: RUN_BUDGET_MS, deadlineMs: RUN_DEADLINE_MS, downloadMs: DOWNLOAD_TIMEOUT_MS, lockSeconds: LOCK_TTL_SECONDS }
};
