# Transfer Portal API

Backend API for the Transfer Portal iOS app. Provides real-time NCAA Football transfer portal data for all 134 FBS teams.

Also used by the website (`ncaatransferportal.app`). Express app in
`api/index.js`, deployed on Vercel.

## Data source

College Football Data API (CFBD). Responses are cached in memory (at most
500 entries, least recently used dropped first) and at Vercel's edge.

## Endpoints

All `GET` unless noted. Most take an optional `year` (a portal cycle).

| Path | What it returns |
| --- | --- |
| `/api/health` | Liveness check |
| `/api/seasons`, `/api/years` | Portal cycles available |
| `/api/teams` | FBS teams |
| `/api/transfers`, `/api/transfers/:team` | Transfer feed, all or one team |
| `/api/data-quality` | Feed coverage diagnostics |
| `/api/season`, `/api/team/:team` | Season summary and team page data |
| `/api/players/search`, `/api/player` | Player search and profile |
| `/api/career/:playerName` | A player's career |
| `/api/stats/:team`, `/api/advanced-stats/:team`, `/api/roster/:team` | Team stats and roster |
| `POST /api/refresh` | Force a fresh transfer feed (see below) |
| `/legal/terms`, `/legal/privacy` | Legal pages |

Errors are `{ "error": "..." }` with no internal details.

## Behaviour worth knowing

- **Degraded answers are cached briefly.** When CFBD fails and a response is
  a fallback or is missing data, the edge caches it for 60 seconds (stale up
  to 5 minutes) instead of the normal length, so it heals quickly
  (`lib/cachePolicy.js`). Partial advanced stats are held in memory for 30
  seconds.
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
