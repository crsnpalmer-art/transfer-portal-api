# Transfer Portal API

Backend API for the Transfer Portal iOS app. Provides real-time NCAA Football transfer portal data for all 136 FBS teams.

Also used by the website (`ncaatransferportal.app`). Express app in
`api/index.js`, deployed on Vercel.

## Data source

College Football Data API (CFBD). Responses are cached in memory across two
isolated LRU pools (`core` capped at 500 entries for shared datasets; `user`
capped at 1,000 entries for searches and per-team/year lookups) and at Vercel's
edge.

## Endpoints

All `GET` unless noted. Most take an optional `year` (a portal cycle).

| Path | What it returns |
| --- | --- |
| `/api/health` | Liveness check, plus CFBD monthly quota (`cfbd.quota`) and the last 7 days' top endpoints |
| `/api/seasons`, `/api/years` | Portal cycles available |
| `/api/teams` | FBS teams |
| `/api/transfers`, `/api/transfers/:team` | Transfer feed, all or one team |
| `/api/data-quality` | Feed coverage diagnostics |
| `/api/season`, `/api/team/:team` | Season summary and team page data. Team adds `coach`, `returningProduction` and `recruitingClass`; season adds `returning`/`returningNext` per team |
| `/api/players/search`, `/api/player` | Player search and profile (profile includes high-school `recruiting` and an NFL `draft` pick when CFBD has them) |
| `/api/career/:playerName` | A player's career |
| `/api/stats/:team`, `/api/advanced-stats/:team`, `/api/roster/:team` | Team stats and roster |
| `/api/recruiting?year=` | Every FBS team's high-school class and the top 50 recruits (defaults to the class signing now) |
| `/api/recruiting/:team?year=` | One team's class: rank, totals, commits by position, recruits |
| `/api/coach/:id?team=` | A head coach's career. This and last season's coaches resolve by id; earlier ones need `?team=` |
| `/api/matchup?team1=&team2=` | All-time series between two FBS teams: record, streak, last meeting, every game |
| `/api/playoffs?year=` | College Football Playoff bracket (2014 on): seeds, matchups, results, champion |
| `/api/team/:team/conferences` | A team's conference history, most recent first |
| `/api/draft/:team` | Every NFL draft pick from a school: totals, first-rounders, picks by year |
| `POST /api/refresh` | Force a fresh transfer feed (see below) |
| `POST /api/push/register`, `DELETE /api/push/register/:deviceId` | Register or remove an iOS device's APNs token and alert preferences |
| `GET`/`POST /api/archive/refresh` | Vercel Cron job (twice an hour): downloads changed rosters and player stats into our saved copy. Same auth as the push jobs |
| `GET`/`POST /api/push/poll`, `GET`/`POST /api/push/digests` | Vercel Cron jobs (every 10 min / hourly, see `vercel.json`): snapshot diffing with a 2-poll flap guard, shrink guard and store lock; digests plus catch-up summaries of alerts held for quiet hours or the daily cap. `Authorization: Bearer $CRON_SECRET`; dry-run unless `ENABLE_PUSH=true` |
| `/legal/terms`, `/legal/privacy` | Legal pages |

Errors are `{ "error": "..." }` with no internal details, never cached on 5xx (not-found lookups on `/api/player` and `/api/coach/:id` are cached briefly at the edge to absorb bot misses). A CFBD failure or timeout is a `503` with `Retry-After: 30`; anything else is a `500`.

## Behaviour worth knowing

- **Degraded answers are cached briefly.** When CFBD fails and a response is
  a fallback or is missing data, the edge caches it for 60 seconds (stale up
  to 5 minutes) instead of the normal length, so it heals quickly
  (`lib/cachePolicy.js`). Partial advanced stats are held in memory for 30
  seconds.
- **Offseason data is cold.** Coaches, recruiting and returning production
  are kept in memory for 24 hours (an empty CFBD answer for 1 hour, signed
  classes for 7 days) and the recruiting and coach endpoints are edge-cached
  for 24 hours. On `/api/team` and `/api/season` each is optional: a slow
  or failed load leaves the field null and the response gets the 60-second
  degraded cache (`lib/offseason.js`).
- **Completed seasons are frozen.** `/api/season?year=` and
  `/api/team/:team?year=` for a season before the current one pair it with
  the portal cycle that followed it (`year + 1`; none before 2021) and are
  edge-cached for 7 days (stale up to 30) once every CFBD call succeeded.
  Finished playoff brackets and conference history get 7 days; a bracket being played gets 15
  minutes. Matchups and draft picks are kept for a day.
- **Draft badge.** `/api/player` looks for the player (by CFBD athlete id) in
  the draft after their last college season, loaded alongside the stats and
  capped like the other optional enrichments.
- **Class rankings before signing.** Until CFBD publishes team class
  rankings, `rankingSource` is `averageRating`: classes are ordered by
  average recruit rating, with fewer than five commits listed last.
- **Saved player data.** Player search, careers and player stats are answered
  from our own copy in Upstash (`lib/playerArchive.js`), not from CFBD.
  `GET /api/archive/refresh` (Vercel cron, twice an hour, same auth as the push
  jobs) downloads only what changed: each past season once, this season's
  stats after more games finish (plus once 12 hours later for corrections),
  this season's rosters weekly. Most runs make no CFBD call. A failed or empty
  download keeps the last good copy and is retried after 6 hours. Until every
  season is saved, or if storage is down or the job hasn't run for 2 days,
  lookups go to CFBD as before. Progress is `savedPlayers` in `/api/health`.
  CFBD allows two player-stats calls at once, so downloads run one at a time.
- **CFBD quota.** 75,000 calls a month. `/api/health` shows what's left;
  the `/info` calls it makes don't count against it.
  From 90% used, player search, careers, matchups and past seasons are served
  from cache, and a miss spends from a shared daily allowance: the calls left
  after reserving `QUOTA_LIVE_RESERVE_PER_DAY` for every day until the reset,
  split evenly (`lookupAllowanceToday` in `/api/health`). When it runs out they
  answer 503 with `quotaLimited: true` until the next UTC day.
- **An open cycle stays open.** Once a cycle has reached `PORTAL_MIN_ENTRIES`
  (or from December on), a failed or empty CFBD answer returns 503 instead of
  falling back to last year's cycle, so apps keep their saved feed.
- **Counts leave out Withdrawn.** Team totals and net change count active
  portal entries only; players who withdrew are still listed
  (`lib/transfers.js`).
- **Known returnees** (`RETURNED_TO_TEAM` in `lib/transfers.js`) are scoped
  to a cycle year so a correction for one cycle doesn't hide the player in
  another.
- **Independents** are teams whose conference is exactly `Independent`.

## Environment

| Variable | Purpose |
| --- | --- |
| `CFBD_API_KEY` | Required. CFBD bearer token. |
| `REFRESH_SECRET` | Enables `POST /api/refresh` (send `Authorization: Bearer <secret>`). Unset means the endpoint returns 404. |
| `PORTAL_MIN_ENTRIES` | Optional. Entries a new cycle needs before it becomes the default (25). |
| `ENABLE_TEAM_LOGOS` | Optional. Default `true`. Set `false` to disable team logos remotely across clients. |
| `ENABLE_PLAYER_HEADSHOTS` | Optional. Default `true`. Set `false` to disable player headshots remotely across clients. |
| `TEAM_LOGO_TEMPLATE` | Optional. URL template for team logos containing `{id}` (overrides default CDN). |
| `TEAM_LOGO_DARK_TEMPLATE` | Optional. URL template for dark-background team logos containing `{id}`. |
| `PLAYER_HEADSHOT_TEMPLATE` | Optional. URL template for player headshots containing `{id}`. |
| `ALLOWED_ORIGINS` | Optional. Comma-separated extra browser origins allowed by CORS (native iOS needs none). |
| `RATE_LIMIT_MAX`, `SEARCH_RATE_LIMIT_MAX` | Optional. Per-IP requests/min caps (defaults: `120` general, `30` lookup/search). |
| `INTERNAL_API_KEY` | Optional. Requests carrying a matching `x-portal-internal-key` header (the website's server) skip the per-IP rate limits. Set the same value on the web project. |
| `ENABLE_PUSH` | Optional. Default `false` (safe kill switch). Set `true` alongside APNs keys to send live pushes. `features.push` in `/api/seasons` and `/api/teams` is true only when this, the APNs keys and Upstash are all set. |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY`, `APNS_BUNDLE_ID` | Required for live APNs pushes (Apple `.p8` auth key, team ID, bundle ID). |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL`, `KV_REST_API_TOKEN` from a Vercel Storage–linked Upstash database) | Required for push in production (push routes answer 503 on the memory fallback there). Persistent push devices, snapshots, locks, dedupe, and shared cross-instance gzipped L2 cache (`pt:cache:*`) for CFBD datasets across serverless runs. |
| `CFBD_CONSERVE_QUOTA`, `QUOTA_CONSERVE_PERCENT` | Optional. Forces quota conservation mode (`true`/`false`) or adjusts the auto-activation threshold (default `85`% monthly CFBD usage): stretches portal/season TTLs and skips unpublished next-season returning production calls. |
| `QUOTA_LIVE_RESERVE_PER_DAY` | Optional. CFBD calls a day held back for the live feed once the quota is critical (default 300). |
| `CRON_SECRET` | Bearer token Vercel Cron sends to `/api/push/poll`, `/api/push/digests` and `/api/archive/refresh`. Required in production (503 when unset); elsewhere falls back to `REFRESH_SECRET`. |
| `PORT` | Local port for `npm run dev` (3001). |

## Development

```bash
npm install
npm test        # node --test, no network
npm run dev
```

## Built By

**ACP Designs**

---

*This API was vibe coded.*

<!-- deploy trigger -->
