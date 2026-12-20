import { FRANCHISE_ID, GAME_DURATION_MS, SEASON } from '@/lib/config';
import { barWidth, fmtMoney, fmtScore, scoreBar, shareLeft, winPct } from '@/lib/format';
import type {
  BoxPlayerView, BoxRowView, MatchupDetailView, MatchupView, Phase,
  PlayoffsView, SideView, StandingsView, WeekOption, WeekView,
} from '@/lib/types';
import { formatClock, formatKickoff, isSimulated, resolveNow } from './clock';
import { getLeague, type League } from './league';
import { bestLineup, sumPoints } from './lineup';
import { getLeagueSchedule, getUnpairedResults, getWeeklyResults, type ResultSide } from './matchups';
import { getInjuries } from './injuries';
import { lineupIssue, type LineupProblem } from '@/lib/lineupAlerts';
import { getPlayers, lookup, type Player } from './players';
import { getRosters, getSalaryAdjustments } from './rosters';
import { currentWeek, displayWeek, gameState, getNflSchedule, lastCompletedWeek, teamKickoffs, teamOpponents, weekPhase, type NflWeek } from './schedule';
import { getProjections, getSeasonPoints } from './scores';
import { scoreBreakdown, statLine, type Breakdown, type RuleSet, type Stats } from '@/lib/scoring';
import { getScoringRules, getSleeperIds, getWeekStats, sleeperScoresUrl, sleeperStatsUrl } from '@/lib/stats/sleeper';
import { getBracket, getPlayoffOdds, PAYOUTS } from './playoffOdds';
import { computeStandings, gamesBack, sortDivision, vpBack, type StandingsRow } from './standings';

/**
 * Assembles MFL responses into the view models the screens render.
 *
 * The governing rule is the simulated clock: nothing that had not happened by
 * `now` may reach the UI. A week after `now` is read from the schedule,
 * projections and the submitted lineups only — its box scores' points are
 * never used — and the week containing
 * `now` has its box score gated player by player on whether that player's NFL
 * game had kicked off yet.
 */

interface Context {
  now: number;
  simulatedAt: string | null;
  league: League;
  players: Map<string, Player>;
  nfl: NflWeek[];
  current: number;
  /** The week Matchups opens on: `current`, or the next one from the Wednesday before it. */
  display: number;
  /** Highest week with every game finished — the standings cut-off. */
  completed: number;
}

async function loadContext(nowOverride?: string | null): Promise<Context> {
  const now = resolveNow(nowOverride);
  const [league, players, nfl] = await Promise.all([getLeague(), getPlayers(), getNflSchedule()]);
  return {
    now: now.getTime(),
    simulatedAt: isSimulated(nowOverride) ? formatClock(now) : null,
    league,
    players,
    nfl,
    current: currentWeek(nfl, now.getTime()),
    display: displayWeek(nfl, now.getTime()),
    completed: lastCompletedWeek(nfl, now.getTime()),
  };
}

/**
 * Standings as of `now`, built from the weeks that have finished. Never read
 * from TYPE=leagueStandings, which always reports the completed season.
 */
function standingsAsOfNow(ctx: Context) {
  return computeStandings(ctx.completed, ctx.league);
}

/**
 * When the browser should poll for live scores: while any game is being
 * played, one span per slate with overlapping slates merged — so Thursday
 * night, the Sunday window and Monday night, not the days between. Null on a
 * simulated clock (a replayed week has nothing live to fetch) and for a
 * finished week.
 */
function liveWindow(ctx: Context, week: number, phase: Phase): Array<[number, number]> | null {
  if (ctx.simulatedAt || phase === 'final') return null;
  const kickoffs = (ctx.nfl.find((w) => w.week === week)?.games.map((g) => g.kickoff) ?? [])
    .filter(Boolean)
    .sort((a, b) => a - b);
  const spans: Array<[number, number]> = [];
  for (const k of kickoffs) {
    const last = spans[spans.length - 1];
    if (last && k <= last[1]) last[1] = Math.max(last[1], k + GAME_DURATION_MS);
    else spans.push([k, k + GAME_DURATION_MS]);
  }
  return spans.length ? spans : null;
}

/**
 * Projections for every rostered player, keyed by id, for the browser's
 * live overlay to recompute projected totals and win odds. Only sent while a
 * week can still go live.
 */
function projectionMap(
  franchiseId: string,
  rosters: Map<string, Array<{ playerId: string }>>,
  projections: Map<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of rosters.get(franchiseId) ?? []) out[s.playerId] = projections.get(s.playerId) ?? 0;
  return out;
}

/** Weeks the picker offers: next, current, and the two most recent. */
function weekOptions(ctx: Context, { notes: results, byTeam }: WeekNotes): WeekOption[] {
  // Centred on the week Matchups opens on, which turns over on Wednesdays.
  const { league, display: current } = ctx;
  const candidates = [current + 1, current, current - 1, current - 2].filter(
    (n) => n >= league.startWeek && n <= league.endWeek,
  );
  return candidates.map((n) => {
    const status: WeekOption['status'] = n > current ? 'future' : n === current ? 'current' : 'past';
    return {
      n,
      label: `Week ${n}${status === 'current' ? ' · current' : status === 'future' ? ' · next' : ''}`,
      note: results.get(n) ?? '',
      notes: byTeam.get(n),
      status,
    };
  });
}

/**
 * Points a player has banked by `now`, and how their game stands.
 *
 * MFL keeps no historical in-game snapshot — only the final line — so a game
 * still in progress is prorated by elapsed game time. A player ten minutes
 * into kickoff shows a tenth of what they finished with. That is a model, not
 * a record of what the scoreboard actually read at that instant, and it only
 * applies while replaying a past week under a simulated clock. On the real
 * clock MFL's score is already the in-progress figure and is taken as is; the
 * browser then keeps it current from liveScoring (lib/live.ts).
 */
function gatedScore(
  player: Player,
  finalScore: number,
  kickoffs: Map<string, number>,
  ctx: Context,
): { points: number; state: 'done' | 'in_play' | 'pending' } {
  const { now } = ctx;
  const kickoff = kickoffs.get(player.team);
  const state = gameState(kickoff, now);
  if (!ctx.simulatedAt) return { points: finalScore, state };
  if (state === 'pending') return { points: 0, state };
  if (state === 'done' || kickoff === undefined) return { points: finalScore, state };
  const elapsed = Math.min(1, Math.max(0, (now - kickoff) / GAME_DURATION_MS));
  return { points: Number((finalScore * elapsed).toFixed(2)), state };
}

function sideMeta(record: string, yetToPlay: number): string {
  // "7-3", not "7-3-0": ties only show when there are some.
  return `${record.replace(/-0$/, '')} · ${yetToPlay} YTP`;
}

interface BuiltSide {
  view: SideView;
  live: number;
  /** Pre-game projected total, shown under the score. */
  projected: number;
  /** Points banked plus what the players still to come are projected to add. */
  projectedFinal: number;
  yetToPlay: number;
}

function buildSide(
  franchiseId: string,
  ctx: Context,
  standings: Map<string, StandingsRow>,
  phase: Phase,
  live: number,
  projected: number,
  yetToPlay: number,
  projectedFinal = projected,
): BuiltSide {
  const franchise = ctx.league.franchises.find((f) => f.id === franchiseId);
  const name = franchise?.name ?? franchiseId;
  const record = standings.get(franchiseId)?.record ?? '0-0-0';
  return {
    live,
    projected,
    projectedFinal,
    yetToPlay,
    view: {
      franchiseId,
      name,
      icon: franchise?.icon,
      num: phase === 'pre' ? fmtScore(projected) : fmtScore(live),
      sub: phase === 'pre' ? 'projected total' : fmtScore(projectedFinal),
      meta: sideMeta(record, phase === 'pre' ? yetToPlay : yetToPlay),
      win: '',
      scoreValue: phase === 'pre' ? projected : live,
    },
  };
}

/** Everything needed to render one week's matchups. */
export async function getWeekView(week: number | undefined, nowOverride?: string | null): Promise<WeekView> {
  const ctx = await loadContext(nowOverride);
  const target = week && Number.isFinite(week) ? week : ctx.display;
  const phase = weekPhase(ctx.nfl, target, ctx.now);

  const [schedule, standings, rosters] = await Promise.all([
    getLeagueSchedule(),
    standingsAsOfNow(ctx),
    getRosters(SEASON, target),
  ]);

  const pairs = schedule.get(target) ?? [];
  // Before kickoff MFL's box scores hold just the submitted lineups.
  const boxes = await getWeeklyResults(target, phase === 'final');
  const results = phase === 'pre' ? null : boxes;

  const nflWeek = ctx.nfl.find((w) => w.week === target);
  const kickoffs = teamKickoffs(nflWeek);

  // Projections cover every rostered player; the same call serves both the
  // projected totals and the per-player "proj" lines on the detail screen.
  const allPlayerIds = [...rosters.values()].flat().map((s) => s.playerId);
  const projections = await getProjections(target, allPlayerIds);

  const byFranchise = new Map<string, ResultSide>();
  for (const m of boxes ?? []) for (const side of m) byFranchise.set(side.franchiseId, side);
  // Teams without a game still have a lineup and a score (playoff byes).
  if (boxes) for (const [id, side] of await getUnpairedResults(target, phase === 'final')) byFranchise.set(id, side);

  // Each side's starters, for lineup alerts.
  const starterIds = new Map<string, string[]>();

  const build = (franchiseId: string): BuiltSide => {
    const result = byFranchise.get(franchiseId);

    if (phase !== 'pre' && result) {
      const starters = result.players.filter((p) => p.started);
      starterIds.set(franchiseId, starters.map((p) => p.playerId));
      let live = 0;
      let yetToPlay = 0;
      // What the players still to come are projected to add, so the win
      // probability moves as the day progresses instead of sitting on the
      // pre-game number.
      let remaining = 0;
      for (const p of starters) {
        const player = lookup(ctx.players, p.playerId);
        const { points, state } = gatedScore(player, p.score, kickoffs, ctx);
        const projection = projections.get(p.playerId) ?? 0;
        live += points;
        if (state === 'pending') {
          yetToPlay++;
          remaining += projection;
        } else if (state === 'in_play') {
          const kickoff = kickoffs.get(player.team);
          const elapsed = kickoff === undefined ? 1 : Math.min(1, Math.max(0, (ctx.now - kickoff) / GAME_DURATION_MS));
          remaining += projection * (1 - elapsed);
        }
      }
      // Once a week is done MFL's own total is authoritative.
      const total = phase === 'final' ? result.score : Number(live.toFixed(2));
      const projected = sumPoints(
        starters.map((p) => ({ id: p.playerId, position: '', points: projections.get(p.playerId) ?? 0 })),
      );
      return buildSide(
        franchiseId, ctx, standings, phase, total, projected || total, yetToPlay,
        Number((total + remaining).toFixed(2)),
      );
    }

    // Upcoming week: the lineup the owner submitted, or, if none is set,
    // the best legal one by projection.
    const submitted = submittedStarters(result);
    const pool = (rosters.get(franchiseId) ?? [])
      .filter((s) => s.status === 'ROSTER')
      .map((s) => ({
        id: s.playerId,
        position: lookup(ctx.players, s.playerId).position,
        points: projections.get(s.playerId) ?? 0,
      }));
    const lineup = submitted
      ? pool.filter((p) => submitted.has(p.id))
      : bestLineup(pool, ctx.league.lineup);
    starterIds.set(franchiseId, lineup.map((p) => p.id));
    return buildSide(franchiseId, ctx, standings, 'pre', 0, sumPoints(lineup), lineup.length);
  };

  const pollWindow = liveWindow(ctx, target, phase);

  const matchups: MatchupView[] = pairs.map((pair) => {
    const home = build(pair.franchiseIds[0]);
    const away = build(pair.franchiseIds[1]);
    if (pollWindow) {
      home.view.projections = projectionMap(pair.franchiseIds[0], rosters, projections);
      away.view.projections = projectionMap(pair.franchiseIds[1], rosters, projections);
    }
    const isMine = pair.franchiseIds.includes(FRANCHISE_ID);
    const decided = phase === 'final' || (phase === 'live' && home.yetToPlay === 0 && away.yetToPlay === 0);
    if (phase !== 'pre') {
      for (const s of [home, away]) {
        s.view.projectedFinal = s.projectedFinal;
        s.view.done = phase === 'final' || (s.yetToPlay === 0 && s.projectedFinal - s.live < 0.01);
      }
    }

    if (decided) {
      home.view.win = home.live >= away.live ? 'W' : 'L';
      away.view.win = away.live > home.live ? 'W' : 'L';
    } else {
      const left = shareLeft(
        home.projectedFinal - home.live + away.projectedFinal - away.live,
        home.projected + away.projected,
      );
      const [h, a] = winPct(home.projectedFinal, away.projectedFinal, left);
      home.view.win = h;
      away.view.win = a;
    }

    // Earliest kickoff among the two rosters, for an upcoming row's tail.
    const kickoff = phase === 'pre' ? Math.min(...[...kickoffs.values()].filter(Boolean)) : 0;

    return {
      index: 0,
      isMine,
      final: decided,
      home: home.view,
      away: away.view,
      bar: phase === 'pre' ? null : decided ? scoreBar(home.live, away.live) : barWidth(home.view.win),
      tail: decided ? 'FINAL' : phase === 'pre' && Number.isFinite(kickoff) ? formatKickoff(kickoff) : null,
    };
  });

  const byes = target > ctx.league.lastRegularSeasonWeek
    ? (await playoffByes(ctx, target, pairs, byFranchise, phase)).map(({ id, next }) => {
        const side = build(id);
        if (pollWindow) side.view.projections = projectionMap(id, rosters, projections);
        if (phase !== 'pre') {
          side.view.projectedFinal = side.projectedFinal;
          side.view.done = phase === 'final' || (side.yetToPlay === 0 && side.projectedFinal - side.live < 0.01);
        }
        return { side: side.view, next };
      })
    : [];

  // The user's own matchup leads, matching the design and the detail pager.
  matchups.sort((a, b) => Number(b.isMine) - Number(a.isMine));
  matchups.forEach((m, i) => (m.index = i));

  const mine = matchups[0];
  const myYtp = mine?.isMine
    ? Number((mine.home.franchiseId === FRANCHISE_ID ? mine.home : mine.away).meta.split('·')[1]?.trim().split(' ')[0] ?? 0)
    : 0;

  const kickoffLabel = nflWeek ? formatKickoff(Math.min(...nflWeek.games.map((g) => g.kickoff))) : '';

  // For the week being played (or next up), flag every rostered player
  // unlikely to score, so the browser can warn about the user's starters
  // (live lineups included). Later weeks are skipped: the injury report and
  // projections are about this week's games.
  let lineupAlerts: WeekView['lineupAlerts'];
  if (phase !== 'final' && target === ctx.display) {
    const injuries = await getInjuries(target <= ctx.current ? target : undefined);
    const problems: Record<string, LineupProblem> = {};
    for (const slots of rosters.values()) {
      for (const s of slots) {
        const player = lookup(ctx.players, s.playerId);
        const kickoff = kickoffs.get(player.team) ?? null;
        const issue = lineupIssue({
          injury: injuries.get(s.playerId),
          bye: kickoff === null,
          proj: projections.get(s.playerId) ?? null,
        });
        if (issue) problems[s.playerId] = { name: player.name, issue, kickoff };
      }
    }
    lineupAlerts = { starters: Object.fromEntries(starterIds), problems };
  }

  return {
    week: target,
    phase,
    lineupAlerts,
    leagueName: ctx.league.name,
    clock: formatClock(new Date(ctx.now)),
    head: phase === 'live' ? 'LIVE' : phase === 'final' ? 'FINAL' : `KICKOFF ${kickoffLabel}`,
    playersLeft: phase === 'final' ? '' : `${myYtp} YET TO PLAY`,
    matchups,
    ...(byes.length ? { byes } : {}),
    myFranchiseId: FRANCHISE_ID,
    weeks: weekOptions(ctx, await weekNotes(ctx)),
    simulatedAt: ctx.simulatedAt,
    liveWindow: pollWindow,
    scoring: pollWindow ? await listScoring(target, allPlayerIds, ctx) : undefined,
  };
}

/**
 * A title-bracket week's byes: the seeds MFL has placed straight into the next
 * round who have no game this week, each with who they'll face ("Nosmo King or
 * Team Estelle", or the winner once this week is final). Empty before the
 * commissioner seeds the bracket.
 */
async function playoffByes(
  ctx: Context,
  week: number,
  pairs: Array<{ franchiseIds: [string, string] }>,
  results: Map<string, ResultSide>,
  phase: Phase,
): Promise<Array<{ id: string; next: string }>> {
  const { games } = await getBracket();
  if (!games.some((g) => g.week === week)) return [];
  const nextWeek = Math.min(...games.filter((g) => g.week > week).map((g) => g.week));
  const playing = new Set(pairs.flatMap((p) => p.franchiseIds));
  const name = (id: string) => ctx.league.franchises.find((f) => f.id === id)?.name ?? id;
  const out: Array<{ id: string; next: string }> = [];
  for (const g of games.filter((x) => x.week === nextWeek)) {
    for (const [mine, other] of [[g.home, g.away], [g.away, g.home]] as const) {
      if (!('seed' in mine) || !mine.franchiseId || playing.has(mine.franchiseId)) continue;
      let opp = '';
      if ('seed' in other) opp = other.franchiseId ? name(other.franchiseId) : '';
      else {
        const feeder = games.find((x) => x.id === other.winnerOf);
        const ids = feeder ? [feeder.home, feeder.away].map((s) => ('seed' in s ? s.franchiseId : undefined)) : [];
        if (ids.length === 2 && ids[0] && ids[1]) {
          const [a, b] = [results.get(ids[0])?.score, results.get(ids[1])?.score];
          // MFL gives a tie to the home side.
          opp = phase === 'final' && a !== undefined && b !== undefined ? name(b > a ? ids[1] : ids[0]) : `${name(ids[0])} or ${name(ids[1])}`;
        }
      }
      out.push({ id: mine.franchiseId, next: opp ? `Plays ${opp} in week ${nextWeek}` : `Plays in week ${nextWeek}` });
    }
  }
  return out;
}

/**
 * What the browser needs to score live stats on the list screen: rules, the
 * stats URL and [Sleeper id, position] per rostered player. Optional: without
 * Sleeper the list shows MFL's live scores alone.
 */
async function listScoring(week: number, playerIds: string[], ctx: Context): Promise<WeekView['scoring']> {
  try {
    const [rules, allIds] = await Promise.all([getScoringRules(), getSleeperIds()]);
    const ids: Record<string, [string, string]> = {};
    for (const id of playerIds) if (allIds[id]) ids[id] = [allIds[id], lookup(ctx.players, id).position];
    return { rules, statsUrl: sleeperStatsUrl(week), ids };
  } catch {
    return undefined;
  }
}

/** The user's own result in each recent week, for the picker's right column. */
interface WeekNotes {
  notes: Map<number, string>;
  /** Finished weeks: every franchise's result, keyed by franchise id. */
  byTeam: Map<number, Record<string, string>>;
}

async function weekNotes(ctx: Context): Promise<WeekNotes> {
  const notes = new Map<number, string>();
  const byTeam = new Map<number, Record<string, string>>();
  const weeks = [ctx.display + 1, ctx.display, ctx.display - 1, ctx.display - 2].filter(
    (n) => n >= ctx.league.startWeek && n <= ctx.league.endWeek,
  );

  for (const n of weeks) {
    const phase = weekPhase(ctx.nfl, n, ctx.now);
    if (phase === 'live') {
      notes.set(n, 'LIVE');
      continue;
    }
    if (phase === 'pre') {
      const w = ctx.nfl.find((x) => x.week === n);
      notes.set(n, w ? formatKickoff(Math.min(...w.games.map((g) => g.kickoff))).replace(' ET', '') : '');
      continue;
    }
    const results = await getWeeklyResults(n);
    const all: Record<string, string> = {};
    for (const m of results ?? []) {
      for (const me of m) {
        const them = m.find((s) => s !== me);
        if (!them) continue;
        const outcome = me.score > them.score ? 'W' : me.score < them.score ? 'L' : 'T';
        all[me.franchiseId] = `${outcome} ${fmtScore(me.score)}–${fmtScore(them.score)}`;
      }
    }
    byTeam.set(n, all);
    const matchup = results?.find((m) => m.some((s) => s.franchiseId === FRANCHISE_ID));
    if (!matchup) {
      notes.set(n, '');
      continue;
    }
    const me = matchup.find((s) => s.franchiseId === FRANCHISE_ID)!;
    const them = matchup.find((s) => s.franchiseId !== FRANCHISE_ID)!;
    const outcome = me.score > them.score ? 'W' : me.score < them.score ? 'L' : 'T';
    notes.set(n, `${outcome} ${fmtScore(me.score)}–${fmtScore(them.score)}`);
  }
  return { notes, byTeam };
}

/* ── Matchup detail ─────────────────────────────────────────────────────── */

const POSITION_ORDER = ['QB', 'RB', 'WR', 'TE'];

/** A franchise's submitted starters for a week not yet played, or null if it hasn't set any. */
function submittedStarters(result: ResultSide | undefined): Set<string> | null {
  const ids = result?.players.filter((p) => p.started).map((p) => p.playerId) ?? [];
  return ids.length ? new Set(ids) : null;
}

function positionRank(pos: string): number {
  const i = POSITION_ORDER.indexOf(pos);
  return i === -1 ? POSITION_ORDER.length : i;
}

interface BoxEntry {
  id: string;
  team: string;
  kickoff: string;
  name: string;
  position: string;
  /** NFL opponent that week, and whether the player's team is at home. Absent on a bye. */
  opp?: string;
  home?: boolean;
  line: string;
  pts: string;
  ptsExact?: number;
  proj: string;
  projNow?: string;
  sort: number;
  sleeperId?: string;
  byline?: string;
  breakdown?: Breakdown;
  injury?: string;
}

const EMPTY_ENTRY = { name: '', line: '', pts: '', proj: '' };

function boxPlayer(e: BoxEntry): BoxPlayerView {
  return {
    name: e.name, line: e.line, pts: e.pts, ptsExact: e.ptsExact, proj: e.proj,
    projNow: e.projNow, byline: e.byline, breakdown: e.breakdown, injury: e.injury,
    live: { id: e.id, team: e.team, kickoff: e.kickoff, position: e.position, sleeperId: e.sleeperId, opp: e.opp, home: e.home },
  };
}

/** Pair the two sides' players into the design's home | POS | away rows. */
function pairRows(home: BoxEntry[], away: BoxEntry[], benchLabel: boolean): BoxRowView[] {
  const rows: BoxRowView[] = [];
  for (let i = 0; i < Math.max(home.length, away.length); i++) {
    const h = home[i];
    const a = away[i];
    const pos = benchLabel ? 'BN' : h && a ? (h.position === a.position ? h.position : `${h.position}/${a.position}`) : (h?.position ?? a?.position ?? '');
    rows.push({
      pos,
      home: h ? boxPlayer(h) : { ...EMPTY_ENTRY },
      away: a ? boxPlayer(a) : { ...EMPTY_ENTRY },
    });
  }
  return rows;
}

export async function getMatchupDetailView(
  week: number,
  index: number,
  nowOverride?: string | null,
): Promise<MatchupDetailView | null> {
  const ctx = await loadContext(nowOverride);
  const phase = weekPhase(ctx.nfl, week, ctx.now);

  const [schedule, standings, rosters, injuries] = await Promise.all([
    getLeagueSchedule(),
    standingsAsOfNow(ctx),
    getRosters(SEASON, week),
    // That week's report; weeks ahead read the latest one.
    getInjuries(week <= ctx.current ? week : undefined),
  ]);

  const pairs = schedule.get(week) ?? [];
  if (pairs.length === 0) return null;

  // Same ordering as the list screen: the user's matchup is index 0.
  const ordered = pairs.slice().sort((a, b) =>
    Number(b.franchiseIds.includes(FRANCHISE_ID)) - Number(a.franchiseIds.includes(FRANCHISE_ID)),
  );
  const mi = Math.min(Math.max(Number.isFinite(index) ? index : 0, 0), ordered.length - 1);
  const pair = ordered[mi];

  // Before kickoff MFL's box scores hold just the submitted lineups.
  const boxes = await getWeeklyResults(week, phase === 'final');
  const results = phase === 'pre' ? null : boxes;
  const nflWeek = ctx.nfl.find((w) => w.week === week);
  const kickoffs = teamKickoffs(nflWeek);
  const opponents = teamOpponents(nflWeek);

  const allPlayerIds = [...rosters.values()].flat().map((s) => s.playerId);
  const projections = await getProjections(week, allPlayerIds);

  const byFranchise = new Map<string, ResultSide>();
  for (const m of boxes ?? []) for (const side of m) byFranchise.set(side.franchiseId, side);

  const pollWindow = liveWindow(ctx, week, phase);
  // Played weeks score their box-score players; a week that can still go live
  // ships ids and rules alone, for the browser to score live stats with.
  const scoringIds = pair.franchiseIds.flatMap((f) =>
    results
      ? (byFranchise.get(f)?.players ?? []).map((p) => p.playerId)
      : (rosters.get(f) ?? []).map((s) => s.playerId),
  );
  const scoring = results || pollWindow
    ? await loadScoring(week, scoringIds, !!results, phase === 'final' && !ctx.simulatedAt)
    : null;

  const sideEntries = (franchiseId: string) => {
    const result = byFranchise.get(franchiseId);
    const projOf = (id: string) => `proj ${fmtScore(projections.get(id) ?? 0)}`;
    /** Share of a game already played, from its kickoff. */
    const played = (kickoff?: number) =>
      kickoff === undefined ? 1 : Math.min(1, Math.max(0, (ctx.now - kickoff) / GAME_DURATION_MS));

    if (phase !== 'pre' && result) {
      const toEntry = (playerId: string, score: number): BoxEntry => {
        const player = lookup(ctx.players, playerId);
        const kickoff = kickoffs.get(player.team);
        const { points, state } = gatedScore(player, score, kickoffs, ctx);
        const line =
          state === 'done'
            ? `${player.team} · FINAL`
            : state === 'in_play'
              ? `${player.team} · in play`
              : `${player.team} · ${kickoff ? formatKickoff(kickoff) : 'TBD'} · yet to play`;
        return {
          id: playerId,
          team: player.team,
          kickoff: kickoff ? formatKickoff(kickoff) : 'TBD',
          name: player.name,
          position: player.position,
          ...opponents.get(player.team),
          line,
          pts: fmtScore(points),
          ptsExact: points,
          proj: projOf(playerId),
          projNow: state === 'pending' ? undefined : fmtScore(points + (projections.get(playerId) ?? 0) * (1 - played(kickoff))),
          injury: injuries.get(playerId),
          sort: positionRank(player.position) * 1000 - points,
          ...scoringDetail(scoring, playerId, player.position, points, state, ctx),
        };
      };
      const starters = result.players.filter((p) => p.started).map((p) => toEntry(p.playerId, p.score));
      const bench = result.players.filter((p) => !p.started).map((p) => toEntry(p.playerId, p.score));
      starters.sort((a, b) => a.sort - b.sort);
      bench.sort((a, b) => a.sort - b.sort);
      return { starters, bench };
    }

    // Upcoming: the submitted lineup (or a projected one if none is set); nobody has points yet.
    const slots = (rosters.get(franchiseId) ?? []).filter((s) => s.status === 'ROSTER');
    const pool = slots.map((s) => ({
      id: s.playerId,
      position: lookup(ctx.players, s.playerId).position,
      points: projections.get(s.playerId) ?? 0,
    }));
    const starting = submittedStarters(result) ?? new Set(bestLineup(pool, ctx.league.lineup).map((p) => p.id));
    const toEntry = (playerId: string): BoxEntry => {
      const player = lookup(ctx.players, playerId);
      const kickoff = kickoffs.get(player.team);
      return {
        id: playerId,
        team: player.team,
        kickoff: kickoff ? formatKickoff(kickoff) : 'TBD',
        name: player.name,
        position: player.position,
        ...opponents.get(player.team),
        line: `${player.team} · ${kickoff ? formatKickoff(kickoff) : 'TBD'}`,
        sleeperId: scoring?.ids[playerId],
        pts: '—',
        proj: projOf(playerId),
        injury: injuries.get(playerId),
        sort: positionRank(player.position) * 1000 - (projections.get(playerId) ?? 0),
      };
    };
    const starters = slots.filter((s) => starting.has(s.playerId)).map((s) => toEntry(s.playerId));
    const bench = slots.filter((s) => !starting.has(s.playerId)).map((s) => toEntry(s.playerId));
    starters.sort((a, b) => a.sort - b.sort);
    bench.sort((a, b) => a.sort - b.sort);
    return { starters, bench };
  };

  const homeId = pair.franchiseIds[0];
  const awayId = pair.franchiseIds[1];
  const homeEntries = sideEntries(homeId);
  const awayEntries = sideEntries(awayId);

  const totals = (franchiseId: string, entries: { starters: BoxEntry[] }) => {
    const result = byFranchise.get(franchiseId);
    const starters = entries.starters;
    const live = starters.reduce((t, e) => t + (e.pts === '—' ? 0 : Number(e.pts)), 0);
    const projOf = (e: BoxEntry) => Number(e.proj.replace('proj ', '')) || 0;
    const projected = starters.reduce((t, e) => t + projOf(e), 0);
    const yetToPlay = starters.filter((e) => e.line.includes('yet to play') || e.pts === '—').length;
    // Still to come: all of a starter yet to play, what's left of one in play.
    const remaining = starters.reduce(
      (t, e) =>
        t + (e.pts === '—' || e.line.includes('yet to play') ? projOf(e) : e.projNow ? Math.max(0, Number(e.projNow) - Number(e.pts)) : 0),
      0,
    );
    return {
      live: phase === 'final' && result ? result.score : Number(live.toFixed(2)),
      projected: Number(projected.toFixed(2)),
      remaining,
      yetToPlay,
    };
  };

  const h = totals(homeId, homeEntries);
  const a = totals(awayId, awayEntries);
  const decided = phase === 'final' || (phase === 'live' && h.yetToPlay === 0 && a.yetToPlay === 0);

  const home = buildSide(homeId, ctx, standings, phase, h.live, h.projected, h.yetToPlay, Number((h.live + h.remaining).toFixed(2)));
  const away = buildSide(awayId, ctx, standings, phase, a.live, a.projected, a.yetToPlay, Number((a.live + a.remaining).toFixed(2)));

  if (decided) {
    home.view.win = h.live >= a.live ? 'W' : 'L';
    away.view.win = a.live > h.live ? 'W' : 'L';
  } else {
    // Before kickoff, the projections; once under way, points banked plus
    // what's still to come, with the uncertainty of what's left.
    const [hw, aw] = phase === 'pre'
      ? winPct(h.projected, a.projected)
      : winPct(h.live + h.remaining, a.live + a.remaining, shareLeft(h.remaining + a.remaining, h.projected + a.projected));
    home.view.win = hw;
    away.view.win = aw;
  }

  const kickoffLabel = nflWeek ? formatKickoff(Math.min(...nflWeek.games.map((g) => g.kickoff))) : '';
  if (pollWindow) {
    home.view.projections = projectionMap(homeId, rosters, projections);
    away.view.projections = projectionMap(awayId, rosters, projections);
  }

  return {
    season: Number(SEASON),
    week,
    phase,
    clock: formatClock(new Date(ctx.now)),
    tag: decided ? 'FINAL' : phase === 'pre' ? `KICKOFF ${kickoffLabel}` : 'LIVE',
    liveDot: phase === 'live' && !decided,
    index: mi,
    total: ordered.length,
    isMine: pair.franchiseIds.includes(FRANCHISE_ID),
    home: home.view,
    away: away.view,
    bar: decided ? scoreBar(h.live, a.live) : phase === 'pre' ? winPct(h.projected, a.projected)[0] : barWidth(home.view.win),
    starters: pairRows(homeEntries.starters, awayEntries.starters, false),
    bench: pairRows(homeEntries.bench, awayEntries.bench, true),
    myFranchiseId: FRANCHISE_ID,
    simulatedAt: ctx.simulatedAt,
    liveWindow: pollWindow,
    scoring: pollWindow && scoring
      ? { rules: scoring.rules, statsUrl: sleeperStatsUrl(week), players: [...new Set(Object.values(scoring.ids))] }
      : undefined,
    scoresUrl: phase === 'pre' ? undefined : sleeperScoresUrl(week),
  };
}

interface Scoring {
  rules: RuleSet;
  /** MFL player id → Sleeper id. */
  ids: Record<string, string>;
  /** Sleeper id → that week's stats. */
  stats: Record<string, Stats>;
}

/**
 * Rules, id map and stats for the players in one matchup. Box-score detail is
 * an extra: if Sleeper is unreachable the matchup still renders, without it.
 */
async function loadScoring(
  week: number,
  playerIds: string[],
  withStats: boolean,
  settled: boolean,
): Promise<Scoring | null> {
  try {
    const [rules, allIds] = await Promise.all([getScoringRules(), getSleeperIds()]);
    const ids: Record<string, string> = {};
    for (const id of playerIds) if (allIds[id]) ids[id] = allIds[id];
    const stats = withStats ? await getWeekStats(week, Object.values(ids), settled) : {};
    return { rules, ids, stats };
  } catch (e) {
    console.warn(`Box-score stats unavailable for week ${week}:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Byline and breakdown for one player. Nothing before kickoff; and on a
 * simulated clock nothing mid-game either, since the stats on hand are the
 * final ones and would run ahead of the pro-rated score.
 */
function scoringDetail(
  scoring: Scoring | null,
  playerId: string,
  position: string,
  points: number,
  state: 'done' | 'in_play' | 'pending',
  ctx: Context,
): Pick<BoxEntry, 'sleeperId' | 'byline' | 'breakdown'> {
  const sleeperId = scoring?.ids[playerId];
  if (!scoring || !sleeperId) return {};
  if (state === 'pending' || (state === 'in_play' && ctx.simulatedAt)) return { sleeperId };
  const stats = scoring.stats[sleeperId] ?? {};
  return {
    sleeperId,
    byline: statLine(position, stats),
    breakdown: scoreBreakdown(position, stats, scoring.rules, points),
  };
}

/* ── Rosters ────────────────────────────────────────────────────────────── */

/* ── Standings ──────────────────────────────────────────────────────────── */

export async function getStandingsView(nowOverride?: string | null): Promise<StandingsView> {
  const ctx = await loadContext(nowOverride);
  const standings = await standingsAsOfNow(ctx);

  const groups = ctx.league.groups.map((group) => {
    const rows = sortDivision(
      group.franchiseIds
        .map((id) => standings.get(id))
        .filter((r): r is StandingsRow => Boolean(r)),
      Boolean(ctx.league.victoryPoints),
    );
    const leader = rows[0];
    return {
      label: group.label,
      teams: rows.map((row, i) => ({
        franchiseId: row.franchiseId,
        rank: i + 1,
        name: ctx.league.franchises.find((f) => f.id === row.franchiseId)?.name ?? row.franchiseId,
        record: row.record,
        pf: fmtScore(row.pf),
        pa: fmtScore(row.pa),
        div: row.divRecord,
        conf: row.confRecord,
        pp: fmtScore(row.pp),
        pct: row.pct,
        gb: leader ? gamesBack(row, leader) : '—',
        streak: row.streak,
        avgPf: fmtScore(row.avgPf),
        avgPa: fmtScore(row.avgPa),
        vp: ctx.league.victoryPoints ? row.vp : null,
        vpBack: leader ? vpBack(row, leader) : '—',
        h2h: row.h2h,
        icon: ctx.league.franchises.find((f) => f.id === row.franchiseId)?.icon ?? null,
      })),
    };
  });

  // Odds are extra: a failure leaves the standings as they were.
  const odds = await getPlayoffOdds(ctx.league, ctx.completed);

  return {
    groups,
    myFranchiseId: FRANCHISE_ID,
    simulatedAt: ctx.simulatedAt,
    odds: odds && {
      sims: odds.sims,
      weeks: odds.weeks,
      teams: Object.fromEntries(odds.teams.map(({ franchiseId, ...t }) => [franchiseId, t])),
    },
  };
}

/* ── Home Screen widget ─────────────────────────────────────────────────── */

/**
 * What the live relay needs to build the Home Screen widget (worker/,
 * widget/): who plays whom each week, and for every rostered player the name,
 * NFL team and projection it uses to tie ESPN's plays to a franchise and to
 * project the score. Published as /widget.json at build time.
 */
export interface WidgetContext {
  season: string;
  week: number;
  myFranchiseId: string;
  simulated: boolean;
  builtAt: number;
  franchises: Record<string, { name: string; icon?: string }>;
  /** Week number → [home, away] franchise id pairs. */
  matchups: Record<string, Array<[string, string]>>;
  /** MFL player id → name ("J. Taylor"), MFL NFL team code, position, franchise, this week's projection, Sleeper id. */
  players: Record<string, { n: string; t: string; p: string; f: string; proj: number; s?: string }>;
  /** The league's scoring rules, so the relay can score Sleeper's live stats (absent if they couldn't be read). */
  rules?: RuleSet;
  /**
   * Before kickoff no lineups are set, so the site projects each franchise's
   * best lineup; these are those totals (week → franchise → points), for the
   * current and next week, so the widget agrees with the site.
   */
  preProjected: Record<string, Record<string, number>>;
}

/* ── Playoffs ───────────────────────────────────────────────────────────── */

/**
 * The title bracket with each team's odds of reaching every round, from the
 * same simulations as Standings' playoff odds. Null before the regular season
 * is over (the field isn't set) or when the odds can't be worked out.
 */
export async function getPlayoffsView(nowOverride?: string | null): Promise<PlayoffsView | null> {
  const ctx = await loadContext(nowOverride);
  const lastReg = ctx.league.lastRegularSeasonWeek;
  if (ctx.completed < lastReg) return null;
  const odds = await getPlayoffOdds(ctx.league, ctx.completed);
  if (!odds || !odds.bracket.length) return null;
  const standings = await computeStandings(lastReg, ctx.league);

  // Seeds: MFL's once the bracket is seeded, else the simulation's sure thing.
  const seedOf = new Map<string, number>();
  for (const g of odds.bracket) for (const x of [g.home, g.away]) {
    if ('seed' in x && x.franchiseId) seedOf.set(x.franchiseId, x.seed);
  }
  const usesVp = Boolean(ctx.league.victoryPoints);
  const teams: PlayoffsView['teams'] = {};
  for (const t of odds.teams) {
    if (t.playoffs <= 0) continue;
    const f = ctx.league.franchises.find((x) => x.id === t.franchiseId);
    const row = standings.get(t.franchiseId);
    teams[t.franchiseId] = {
      name: f?.name ?? t.franchiseId,
      icon: f?.icon ?? null,
      seed: seedOf.get(t.franchiseId) ?? 0,
      record: row ? `${usesVp ? `${row.vp} VP · ` : ''}${row.record}` : '',
      rounds: t.rounds,
      title: t.title,
      second: t.second,
      third: t.third,
      prize: t.prize,
    };
  }

  const weeks = [...new Set(odds.bracket.map((g) => g.week))].sort((a, b) => a - b);
  const roundName = (w: number) => {
    const fromEnd = weeks.length - 1 - weeks.indexOf(w);
    return fromEnd === 0 ? 'CHAMPIONSHIP' : fromEnd === 1 ? 'SEMIFINALS' : 'WILD CARD';
  };

  const scores: PlayoffsView['scores'] = {};
  for (const w of weeks) {
    if (w > ctx.completed) continue;
    const results = await getWeeklyResults(w).catch(() => null);
    if (!results) continue;
    scores[w] = Object.fromEntries(results.flat().map((side) => [side.franchiseId, side.score]));
  }

  return {
    myFranchiseId: FRANCHISE_ID,
    sims: odds.sims,
    completed: ctx.completed,
    teams,
    games: odds.bracket.map((g) => ({ ...g, round: roundName(g.week) })),
    nextGames: odds.nextGames,
    outcomes: odds.outcomes,
    scores,
    payouts: { first: PAYOUTS.first, second: PAYOUTS.second, third: PAYOUTS.third },
  };
}

export async function getWidgetContext(): Promise<WidgetContext> {
  const ctx = await loadContext();
  // The same week Matchups opens on: the next one from the Wednesday before it.
  const week = ctx.display;
  const [schedule, rosters] = await Promise.all([getLeagueSchedule(), getRosters(SEASON, week)]);
  // Same id list as the week view, so the projections come out of its cache.
  const allPlayerIds = [...rosters.values()].flat().map((s) => s.playerId);
  const projections = await getProjections(week, allPlayerIds);
  // For the relay to score live players from Sleeper, as the matchup screens do.
  const scoring = await Promise.all([getScoringRules(), getSleeperIds()]).catch(() => null);
  const preProjected: WidgetContext['preProjected'] = {};
  for (const w of [week, week + 1]) {
    if (w > ctx.league.endWeek) continue;
    const wv = await getWeekView(w);
    if (wv.phase !== 'pre') continue;
    preProjected[String(w)] = Object.fromEntries(
      wv.matchups.flatMap((m) => [m.home, m.away]).map((s) => [s.franchiseId, s.scoreValue]),
    );
  }

  const players: WidgetContext['players'] = {};
  for (const [franchiseId, slots] of rosters) {
    for (const s of slots) {
      const p = lookup(ctx.players, s.playerId);
      players[s.playerId] = {
        n: p.name,
        t: p.team,
        p: p.position,
        f: franchiseId,
        proj: Number((projections.get(s.playerId) ?? 0).toFixed(2)),
        ...(scoring?.[1][s.playerId] ? { s: scoring[1][s.playerId] } : {}),
      };
    }
  }

  return {
    season: SEASON,
    week,
    myFranchiseId: FRANCHISE_ID,
    simulated: Boolean(ctx.simulatedAt),
    builtAt: Date.now(),
    franchises: Object.fromEntries(ctx.league.franchises.map((f) => [f.id, { name: f.name, icon: f.icon }])),
    matchups: Object.fromEntries([...schedule].map(([w, pairs]) => [String(w), pairs.map((p) => p.franchiseIds)])),
    players,
    preProjected,
    ...(scoring ? { rules: scoring[0] } : {}),
  };
}
