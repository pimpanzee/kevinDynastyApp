# Where the app's data comes from

A map of every outside source the app reads, which screen uses it, and how
fresh it is. The section people most often need is
[Fantasy points: MFL or Sleeper?](#fantasy-points-mfl-or-sleeper), so it
comes first.

There are four ways data reaches a screen:

| Path | Who fetches | When | Where in the code |
|---|---|---|---|
| **Build** | The site build (`next build`) | Every push to `main`, GitHub's hourly cron (`17 * * * *`, often skipped), manual runs, and the relay's rebuilds (after a roster move, when a week's last game is over, at the Wednesday Matchups switch, after a stat correction) | `lib/mfl/*`, `lib/stats/*`, `lib/*.ts` |
| **Relay** | The Cloudflare Worker in `worker/`, called by the browser | On request, with its own caches | `worker/src/index.js`, `worker/src/relay.js` |
| **Browser direct** | The browser, straight from a public API that allows cross-origin reads | Polled while games are on | `lib/useLive.ts`, `lib/nflGames.ts`, `lib/nflDrives.ts` |
| **Relay cron** | The Worker's scheduled run | Every 15 minutes, plus a daily run at 14:23 UTC | `worker/src/alerts.js`, `history.js`, `siteRefresh.js` |

MFL blocks cross-origin browser requests, so the browser never talks to MFL
itself: MFL data comes from the build or through the relay.

## Fantasy points: MFL or Sleeper?

**MFL is the official score.** Sleeper is used for stat lines, for
projections, and to fill the gap while MFL's live scoring lags behind a game.
Sleeper's own fantasy points are never used: wherever the app turns Sleeper
stats into points, it scores them with this league's MFL rules
(`TYPE=rules`, scored by `lib/scoring.ts`). Checked against 2025 MFL results,
the two agree to the hundredth once a game is final.

### Matchups list (`/matchups/<week>/`)

| Week state | Score shown | Source |
|---|---|---|
| Before kickoff | Projected total of the starters | Projections (see below), built |
| Games on | MFL live score, with players in play rescored from Sleeper's live stats | Relay `/live` → MFL `liveScoring`, every 60 s while a game is on, every 2 min between games; Sleeper stats via relay `/stats` every 15 s |
| Week over | MFL final score | Build: MFL `weeklyResults` |

During games the list applies the same rule as the detail screen
(`withLiveStats` in `lib/live.ts`): a starter whose game is on is scored from
Sleeper's live stats, and his team's score, live projection and win odds move
by the difference from MFL. Finished and unstarted players keep MFL's number,
so the list and the detail screen show the same totals.

### Matchup detail (`/matchups/<week>/<n>/`)

Each player row, and each side's total, comes from the first of these that
applies:

1. **Player's game in progress, Sleeper stats available:** points are Sleeper's
   live stats scored with the league's rules (`applyStatsToDetail` in
   `lib/live.ts`). If they differ from MFL's live number, the row, its
   breakdown, the side's total, the live projection and the win odds all move
   by the difference. This is the PR #82 fix for MFL lagging by minutes (the
   Kupp touchdown that showed 0.00).
2. **Game in progress or final, from the relay:** MFL `liveScoring` via relay
   `/live` (`applyLiveToDetail`). Once a player's game is **final**, MFL's
   score stands even if Sleeper disagrees; any gap (a stat correction on one
   side) shows in the breakdown as an **"Other"** row so it still adds up.
3. **Otherwise:** what the build read from MFL `weeklyResults`.

Byline and breakdown (e.g. "12-18, 184 YDS, 1 TD") always come from Sleeper
stats, scored with the league's rules, and are rebased onto whichever score
the row shows (`rebaseBreakdown` in `lib/scoring.ts`).

Refresh while games are on: relay `/live` every 60 s, Sleeper stats every
15 s through relay `/stats` (`useLiveStats` in `lib/useLive.ts`). The relay
re-reads `api.sleeper.app/v1/stats/nfl/regular/<season>/<week>` at most every
10 s with a cache-busting query, because Sleeper's CDN can hold that URL for
up to 10 minutes, and sends back only the players asked for (~10 KB gzipped
for a whole league instead of ~0.5 MB). Without a relay, or if it fails, the
browser reads Sleeper directly every 2 min. All of it pauses when the tab is
hidden and re-reads when it becomes visible.

Sleeper down mid-game: the relay keeps serving its last good copy with its
`fetchedAt`. Once the newest stats a page holds are over 90 s old (3 min when
read straight from Sleeper), `useLiveStats` reports `down` and drops them, so
live points are MFL's alone until Sleeper answers again; the relay's `/mine`
(Home Screen widget) skips stats past 90 s the same way. The stamp under live
scores says which source is on: "Live from Sleeper · 12s ago" (ⓘ explains the
~2 min head start), or "Sleeper isn't answering · MFL scores" in orange
(`components/LiveStamp.tsx`).

### Other places points appear

| Where | Points from |
|---|---|
| Standings, power points, Rankings tab | MFL `weeklyResults` of finished weeks, at build |
| Player card game log, Players tab "last week" and season totals | MFL `playerScores` per finished week, summed (`lib/seasonTotals.ts`, `mflScores` in `lib/players.ts`) |
| Games played (for PPG) | Sleeper's `gp`, or any nonzero MFL score |
| Rivalry records, all-time records, recap facts | Relay `/history`: MFL `weeklyResults` stored since 2021 |
| Home Screen widget | Relay `/widget`: MFL `liveScoring`, with players in play rescored from Sleeper's live stats (same rule as the matchup screens) |

## Projections

`getProjections` in `lib/mfl/scores.ts`:

1. **Sleeper** projected stats for the week
   (`api.sleeper.app/v1/projections/nfl/regular/<season>/<week>`), scored with
   the league's rules. A player Sleeper projects not to play (`gp` 0) gets no
   projection.
2. **MFL fallback** (PR #83): a player Sleeper leaves out of the week entirely
   gets MFL's `projectedScores`, if above 0. This stopped false "NO PROJ"
   lineup alerts (Mack Hollins).
3. If the Sleeper request fails altogether, the whole week is left
   unprojected rather than switched to MFL for everyone.

Used by: matchup list and detail (pre-game totals, live projection, win
odds), lineup alerts ("NO PROJ"), playoff odds, and the widget.

The Players tab and the Set lineup / Manage roster screens read Sleeper's
projections table directly (they also show the projected stat line), then
fill in **rostered** players Sleeper skips from `getProjections`, so they show
the same number as matchups. A free agent Sleeper skips shows no projection.
Contract value fills the next week's projection the same way
(`lib/ppgEstimate.ts`).

The live projection during a game is points so far plus the pre-game
projection times the share of the game left (MFL's `gameSecondsRemaining`
from `/live`).

## Screen by screen

### Matchups

- Schedule and pairings: MFL `schedule`. NFL kickoffs: MFL `nflSchedule`.
- Lineups (who starts): build from MFL `weeklyResults` / `rosters`; between
  builds the relay's `liveScoring` re-splits starters and bench within
  minutes, before kickoff too (`applyLineupsTo*` in `lib/live.ts`).
- Injury tags: MFL `injuries` (that week's report; later weeks use the latest).
- Lineup alerts (IR, OUT, BYE, DOUBTFUL, NO PROJ): MFL injuries, NFL schedule,
  and projections above (`lib/lineupAlerts.ts`).
- Win odds: computed (normal model on projected margin), not reported by anyone.
- "Scores updated" stamp: the relay's `fetchedAt`; it reads as behind after
  4 minutes (`components/LiveStamp.tsx`).
- NFL game line ("W 31-17 vs DAL"): Sleeper scores feed
  (`api.sleeper.com/scores/nfl/regular/<season>/<week>`), browser, every 2 min.
- Game clock and field-position slider: ESPN scoreboard
  (`site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard`), browser,
  every 30 s while games are on (`lib/nflDrives.ts`).
- Rivalry line: relay `/history`.

### My Team, team pages, cap board

- Rosters, salaries, contract years, IR/taxi status: MFL `rosters`, at build.
- Cap: rosters' salaries (taxi excluded) plus MFL `salaryAdjustments`.
- Draft picks: MFL `futureDraftPicks`.
- PPG: summed MFL points of finished weeks over games played.
- Contract value: PPG blended with the player's next projected week
  (Sleeper, scored with league rules, MFL for players Sleeper skips)
  (`lib/ppgEstimate.ts`, `lib/contractValue.ts`).

### Set lineup, Manage roster, Waivers, Trades (signed in)

Read live through the relay with the owner's MFL login, never cached, so they
don't wait for a rebuild:

- `/mine`: MFL `liveScoring` (starters), `rosters`, `salaryAdjustments`,
  `nflSchedule` (kickoffs). Moves to next week once every game of MFL's
  current week is over (PR #78).
- `/waivers`: MFL `freeAgents`, `pendingWaivers`.
- `/trades`: MFL `pendingTrades` and recent `transactions`.
- `/write`: the only place anything is sent to MFL (`import` calls).
- Player names, projections, PPG, injury, opponent on these screens come from
  the build; ESPN start % from ESPN's fantasy API at build (`lib/stats/espn.ts`).

### League tab

- Activity: MFL `transactions` from the first kickoff on, at build.
- Recap: relay `/recap`, the stored AI recap. The writer is a weekly Claude
  scheduled task that reads relay `/recap/facts` and `/recap/storylines`
  (built from stored history plus MFL transactions and players) and saves via
  `/recap/save`.
- Standings: computed from MFL `weeklyResults` of finished weeks (never
  `leagueStandings`, which ignores the week), league tiebreakers in
  `lib/standingsSort.ts`.
- Playoff odds: 10,000 simulated seasons at build. Each team's weekly score
  centres on a blend of its actual MFL scores this season and its projected
  best lineup from `getProjections` (Sleeper, MFL fallback). Players on an
  NFL reserve list (MFL `injuries`) are left out of every week still to play,
  players ruled Out of the next week. In playoff weeks the season average
  carries at most half the weight. Bracket from MFL `playoffBrackets`, with a
  built-in default; once the commissioner seeds it, its `franchise_id` seeds
  replace the simulated seeding.
- Playoffs screen (`/matchups/playoffs/`) and the Matchups title odds card
  (replaces the median race in playoff weeks): the same simulation, split by
  every outcome of the next week's bracket games. The browser re-weights
  those splits by that week's Matchups win odds (projections, then live
  scores, then results), so title odds follow game day. Finished playoff
  scores: MFL `weeklyResults`.
- Rankings / ratings: MFL `weeklyResults` (`lib/ratings.ts`).

### Players tab and player card

- Player list, positions, teams, ages: MFL `players` (with `DETAILS=1`).
- Who owns whom: MFL `rosters`. Byes: MFL `nflByeWeeks`.
- Stat lines (last week, season, game log): Sleeper stats tables.
- Points: MFL `playerScores`.
- Projection: Sleeper projections, MFL for rostered players Sleeper skips (see above).
- News: relay `/news` → ESPN fantasy news, cached 10 min at the edge (the card
  falls back to ESPN directly without a relay).
- Headshots: Sleeper CDN.

### Push alerts (relay cron, every 15 min)

All in `worker/src/alerts.js`, reading MFL with the first signed-in owner's
login for league-wide data and each owner's own login for private data:

- Lineup lock and injuries: MFL `liveScoring`, `injuries`, `nflSchedule`
  (kickoffs re-read every 6 h). MFL calls a finished week "current" for days,
  so once every game of its week is 4 hours past kickoff, the alerts move to
  the next week (`alertWeek` in `relay.js`), as `/mine` does.
- Game-day inactives: ESPN game rosters (`worker/src/plays.js`), only for teams
  kicking off soon.
- Waiver results: MFL `pendingWaivers` diffed against the last run, plus
  `transactions` (BBID_WAIVER).
- Trades: MFL `pendingTrades` diffed against the last run, plus `transactions`
  (TRADE).
- Stat corrections: the history store re-reads each played week's
  `weeklyResults` every 6 h for 7 days and pushes any score that changed.
- Tuesday recap: the saved recap, or a plain one from MFL `weeklyResults`.

### Home Screen widget

Relay `/widget`: the site's `/widget.json` (built; matchups, rosters,
projections, Sleeper ids and scoring rules; re-read every 10 min) + MFL
`liveScoring` (relay cache) with in-play starters rescored from the relay's
Sleeper stats copy (`withSleeper` in `worker/src/index.js`, scored by
`lib/scoring.ts`, which the relay bundles) + ESPN play-by-play for key plays
(re-read every 2 min for games in progress).

## Caches and refresh times

| What | Lifetime |
|---|---|
| Build cache, league settings / players / NFL schedule | 24 h (`lib/mfl/cache.ts`) |
| Build cache, finished week results and stats | 30 days |
| Build cache, rosters / standings / league pairings (MFL `schedule`; playoff pairings are added mid-season) | 5 min |
| Build cache, live data (live week results, projections, `projectedScores`) | 60 s |
| Any short entry during a build | Stretched to 20 min so build processes share it, and never reused by a later build run |
| Build cache, MFL injuries | 1 h |
| Site build | Push to `main`, hourly cron (GitHub skips hours), manual, and relay rebuilds (`worker/src/siteRefresh.js`) within 15 min of: a roster move, a week's last kickoff + 4 h 10 min (results, standings, playoff odds, rankings), 00:05 ET Wednesday (Matchups moves to the next week), a stat correction |
| Relay `/live` MFL `liveScoring` | One shared copy, refreshed at most every 90 s (`CACHE_SECONDS`); last good copy served "stale" on errors; 2 min backoff after a 429 |
| Browser poll of relay `/live` | 60 s during game windows, 2 min otherwise, until the week is over |
| Relay `/stats` Sleeper live stats | One shared copy, re-read at most every 10 s (`STATS_TTL_MS`), past Sleeper's CDN cache; last good copy on errors (pages ignore it once over 90 s old) |
| Browser poll of relay `/stats` | 15 s during game windows (straight from Sleeper every 2 min without a relay) |
| Browser poll of Sleeper scores | 2 min during game windows |
| Browser poll of ESPN scoreboard | 30 s during game windows |
| Relay `/news` | 10 min edge cache |
| Relay `/mine`, `/waivers`, `/trades` | Not cached |
| Relay history | Finished seasons read once; current season week re-read every 6 h for 7 days; 8 MFL reads per 15-min run |

Polling only runs on the real clock. Under a simulated clock
(`MFL_SIM_NOW`, see README) nothing is polled and in-progress scores are
prorated by elapsed game time from MFL's final numbers.

## Player ids

MFL ids are the app's key. They are joined to Sleeper ids with
DynastyProcess's id map
(`raw.githubusercontent.com/dynastyprocess/data/.../db_playerids.csv`), then
on Sportradar id, then ESPN id (`getSleeperIds` in `lib/stats/sleeper.ts`).
Team defences join on team code. A player the join misses has no Sleeper
stat line or projection, which can also cause a "NO PROJ" alert.
