import { SEASON } from '@/lib/config';
import { TTL } from './cache';
import { asArray, mflGet, num } from './client';
import type { League } from './league';
import { bestLineup, sumPoints } from './lineup';
import { getLeagueSchedule, getWeeklyResults } from './matchups';
import { getInjuries, type InjuryTag } from './injuries';
import { getPlayers } from './players';
import { getRosters } from './rosters';
import { getProjections } from './scores';

/**
 * Playoff odds: play the rest of the season thousands of times and count how
 * often each team gets in, gets a bye, wins its division and wins it all.
 *
 * Each simulated week draws every team's score from a normal curve. Its centre
 * blends what the team has actually scored this season with its projected
 * best lineup for that week (Sleeper projections, so byes and injuries count);
 * the spread is how much scores have swung around team averages this season.
 * Scores, not just wins, are simulated because victory points pay the top
 * half of each week's scorers.
 *
 * The format is the league's: division winners and one wild card per
 * conference get in, the better division winner in each conference gets the
 * bye, and each conference plays down to one team before the final (MFL's
 * bracket pairs 3v6 and 4v5, the winners meeting seeds 1 and 2), as the rule
 * book says and the 2023–2025 brackets show.
 */

export interface TeamOdds {
  franchiseId: string;
  playoffs: number;
  bye: number;
  division: number;
  /** Got in as a wild card (not a division winner). */
  wildcard: number;
  title: number;
  /** Played in each bracket round, by week (opening round, semifinal, final). */
  rounds: Record<number, number>;
  second: number;
  third: number;
  /** Expected prize money for a top-three finish (not the per-win money). */
  prize: number;
  /** Average final victory points (or wins, without VP). */
  avgFinal: number;
}

/** One title-bracket game, as MFL lays it out, with what the simulations say about it. */
export interface BracketGameOdds {
  id: string;
  week: number;
  home: { seed: number; franchiseId?: string } | { winnerOf: string };
  away: { seed: number; franchiseId?: string } | { winnerOf: string };
  /** Share of simulations the home side won; null when no sim reached it. */
  homeWin: number | null;
}

/** Team odds given one outcome of the next week's bracket games. */
export interface OutcomeOdds {
  /** Bit k set: the home side won the k-th of `PlayoffOdds.nextGames`. */
  mask: number;
  /** Share of simulations that went this way. */
  share: number;
  teams: Record<string, { title: number; second: number; third: number; rounds: Record<number, number> }>;
}

export interface PlayoffOdds {
  sims: number;
  /** The next week's bracket games, by id, in the order `outcomes` masks use. */
  nextGames: string[];
  outcomes: OutcomeOdds[];
  /** The title bracket, in play order. */
  bracket: BracketGameOdds[];
  /** First and last regular-season week simulated; null once it is over. */
  weeks: [number, number] | null;
  teams: TeamOdds[];
}

const SIMS = 10000;

interface BracketGame {
  id: string;
  week: number;
  home: Slot;
  away: Slot;
}
type Slot = { seed: number; franchiseId?: string } | { winnerOf: string };

interface RawBrackets {
  playoffBrackets?: { playoffBracket?: RawBracketInfo | RawBracketInfo[] };
}
interface RawBracketInfo { id?: string; name?: string; teamsInvolved?: string }
interface RawBracket {
  playoffBracket?: { playoffRound?: RawRound | RawRound[] };
}
interface RawRound { week?: string; playoffGame?: RawGame | RawGame[] }
interface RawGame { game_id?: string; home?: RawSlot; away?: RawSlot }
interface RawSlot { seed?: string; winner_of_game?: string; franchise_id?: string }

/** Six teams, seeds 1 and 2 on byes — what the league has used every season. */
const DEFAULT_BRACKET: BracketGame[] = [
  { id: '1', week: 15, home: { seed: 3 }, away: { seed: 6 } },
  { id: '2', week: 15, home: { seed: 4 }, away: { seed: 5 } },
  { id: '3', week: 16, home: { seed: 1 }, away: { winnerOf: '1' } },
  { id: '4', week: 16, home: { seed: 2 }, away: { winnerOf: '2' } },
  { id: '5', week: 17, home: { winnerOf: '4' }, away: { winnerOf: '3' } },
];

/** The championship bracket from MFL; the default when it can't be read. */
export async function getBracket(): Promise<{ games: BracketGame[]; teams: number }> {
  try {
    const list = await mflGet<RawBrackets>('playoffBrackets', { ttl: TTL.LEAGUE, season: SEASON });
    const brackets = asArray(list.playoffBrackets?.playoffBracket);
    // The title bracket is the biggest one (the others are consolation games).
    const main = brackets.slice().sort((a, b) => num(b.teamsInvolved) - num(a.teamsInvolved))[0];
    if (!main?.id) return { games: DEFAULT_BRACKET, teams: 6 };
    const body = await mflGet<RawBracket>('playoffBracket', {
      params: { BRACKET_ID: main.id },
      ttl: TTL.LEAGUE,
      season: SEASON,
      cacheKey: `playoffBracket:${SEASON}:${main.id}`,
    });
    const slot = (s: RawSlot | undefined): Slot | null =>
      s?.seed ? { seed: num(s.seed), ...(s.franchise_id ? { franchiseId: s.franchise_id } : {}) } : s?.winner_of_game ? { winnerOf: s.winner_of_game } : null;
    const games: BracketGame[] = [];
    for (const r of asArray(body.playoffBracket?.playoffRound)) {
      for (const g of asArray(r.playoffGame)) {
        const home = slot(g.home);
        const away = slot(g.away);
        if (!g.game_id || !home || !away) return { games: DEFAULT_BRACKET, teams: 6 };
        games.push({ id: g.game_id, week: num(r.week), home, away });
      }
    }
    return games.length ? { games, teams: num(main.teamsInvolved, 6) } : { games: DEFAULT_BRACKET, teams: 6 };
  } catch {
    return { games: DEFAULT_BRACKET, teams: 6 };
  }
}

/** Small seeded generator, so a rebuild with nothing new gives the same odds. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare: number | null = null;
  const normal = () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    let u = 0;
    while (u === 0) u = next();
    const v = next();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
  return { next, normal };
}

/**
 * Each team's projected best lineup for one week, from current rosters (taxi
 * and IR players can't start, nor can anyone in `out_`). Empty when Sleeper
 * has nothing for that week.
 */
async function projectedTotals(league: League, week: number, rosters: Awaited<ReturnType<typeof getRosters>>, out_: Set<string>): Promise<Map<string, number>> {
  const players = await getPlayers();
  const ids = [...rosters.values()].flat().map((s) => s.playerId);
  const projections = await getProjections(week, ids).catch(() => new Map<string, number>());
  const out = new Map<string, number>();
  if (projections.size === 0) return out;
  for (const f of league.franchises) {
    const pool = (rosters.get(f.id) ?? [])
      .filter((s) => s.status === 'ROSTER' && !out_.has(s.playerId))
      .map((s) => ({ id: s.playerId, position: players.get(s.playerId)?.position ?? '', points: projections.get(s.playerId) ?? 0 }));
    out.set(f.id, sumPoints(bestLineup(pool, league.lineup)));
  }
  return out;
}

/** League payouts (rule book): 1st, 2nd and 3rd place, plus this much per regular-season win. */
export const PAYOUTS = { first: 640, second: 320, third: 120, perWin: 10 };

/** Everything a simulation needs, read once. */
interface Model {
  n: number;
  ids: string[];
  startWeek: number;
  lastReg: number;
  firstOpen: number;
  lastWeek: number;
  played: Map<number, Map<number, number>>;
  /** Expected score, week → team index. */
  mean: Map<number, number[]>;
  leagueMean: number;
  spread: number;
  pairs: Map<number, Array<[number, number]>>;
  div: string[];
  conf: string[];
  vp: League['victoryPoints'];
  bracket: { games: BracketGame[]; teams: number };
  openingSeeds: Set<number>;
  /** Team index per seed (seed 1 first) once the commissioner has seeded MFL's bracket. */
  fixedSeeds: number[] | null;
  confFormat: boolean;
  completed: number;
}

interface Tally {
  sims: number;
  playoffs: number[]; bye: number[]; division: number[]; wildcard: number[];
  title: number[]; second: number[]; third: number[];
  /** Week → per team, simulations in which it played a bracket game that week. */
  rounds: Map<number, number[]>;
  /** Game id → [home wins, times played]. */
  games: Map<string, [number, number]>;
  /**
   * Split by how the next week's bracket games go (bit k set: the home side
   * won that week's k-th game), so the browser can re-weight the outcome by
   * live win odds.
   */
  byOutcome: Map<number, { sims: number; title: number[]; second: number[]; third: number[]; rounds: Map<number, number[]> }>;
  /** Summed final victory points (or wins, without VP). */
  final: number[];
  /** Summed regular-season head-to-head wins. */
  wins: number[];
}

async function prepare(league: League, completed: number): Promise<Model | null> {
  const ids = league.franchises.map((f) => f.id);
  const n = ids.length;
  if (n < 4) return null;
  const index = new Map(ids.map((id, i) => [id, i]));
  const div = league.franchises.map((f) => f.divisionId);
  const conf = league.franchises.map((f) => f.conferenceId);
  const lastReg = league.lastRegularSeasonWeek;

  const [schedule, bracket] = await Promise.all([getLeagueSchedule(), getBracket()]);

  // ── What has happened ────────────────────────────────────────────────────
  // Played scores, keyed week → team index → score.
  const played = new Map<number, Map<number, number>>();
  const lastPlayed = Math.min(completed, league.endWeek);
  for (let w = league.startWeek; w <= lastPlayed; w++) {
    const results = await getWeeklyResults(w);
    if (!results) continue;
    const scores = new Map<number, number>();
    for (const m of results) for (const side of m) {
      const i = index.get(side.franchiseId);
      if (i !== undefined) scores.set(i, side.score);
    }
    played.set(w, scores);
  }

  // Season scoring so far (regular season), for each team's average and the spread.
  const sums = new Array(n).fill(0);
  const counts = new Array(n).fill(0);
  const all: Array<[number, number]> = [];
  for (const [w, scores] of played) {
    if (w > lastReg) continue;
    for (const [i, s] of scores) { sums[i] += s; counts[i]++; all.push([i, s]); }
  }
  const avg = sums.map((s, i) => (counts[i] ? s / counts[i] : 0));
  const leagueMean = all.length ? all.reduce((t, [, s]) => t + s, 0) / all.length : 0;
  let spread = 28;
  if (all.length > n * 2) {
    const resid = all.reduce((t, [i, s]) => t + (s - avg[i]) ** 2, 0) / Math.max(1, all.length - n);
    spread = Math.max(18, Math.sqrt(resid));
  }

  // ── Expected score for each team in each week still to play ──────────────
  const firstOpen = lastPlayed + 1;
  const lastWeek = Math.max(lastReg, ...bracket.games.map((g) => g.week));
  const rosters = firstOpen <= lastWeek ? await getRosters() : new Map();
  // Sleeper keeps projecting some players who won't play (McLaurin's season-
  // ending knee, 2026), so the NFL injury report overrides it: anyone on an
  // NFL reserve list sits out every week left, anyone ruled Out the next one.
  const injuries = firstOpen <= lastWeek ? await getInjuries() : new Map<string, InjuryTag>();
  const onIr = new Set([...injuries].filter(([, t]) => t === 'IR').map(([id]) => id));
  const outNext = new Set([...injuries].filter(([, t]) => t === 'IR' || t === 'O').map(([id]) => id));
  const mean = new Map<number, number[]>();
  for (let w = firstOpen; w <= lastWeek; w++) {
    const proj = await projectedTotals(league, w, rosters, w === firstOpen ? outNext : onIr);
    const projVals = [...proj.values()].filter((v) => v > 0);
    const projMean = projVals.length ? projVals.reduce((a, b) => a + b, 0) / projVals.length : 0;
    // Projections run low or high as a whole; put them on the league's real scale.
    const scale = projMean > 0 && leagueMean > 0 ? leagueMean / projMean : 1;
    mean.set(w, ids.map((id, i) => {
      const games = counts[i];
      const p = proj.get(id);
      const projected = p && p > 0 ? p * scale : null;
      if (projected === null) return games ? (games * avg[i] + 3 * leagueMean) / (games + 3) : leagueMean || 100;
      if (!games) return projected;
      // In the playoffs this week's lineup matters more than September's: a
      // team's season average carries at most half the weight.
      const wActual = w > lastReg ? Math.min(0.5, games / (games + 6)) : games / (games + 6);
      return wActual * avg[i] + (1 - wActual) * projected;
    }));
  }

  // Regular-season pairings as team-index pairs.
  const pairs = new Map<number, Array<[number, number]>>();
  for (let w = league.startWeek; w <= lastReg; w++) {
    pairs.set(w, (schedule.get(w) ?? [])
      .map((p) => [index.get(p.franchiseIds[0]), index.get(p.franchiseIds[1])])
      .filter((p): p is [number, number] => p[0] !== undefined && p[1] !== undefined));
  }

  const conferences = [...new Set(conf)];
  const divisions = [...new Set(div)];
  const confFormat = bracket.teams === 6 && conferences.length === 2
    && conferences.every((c) => divisions.filter((d) => conf[div.indexOf(d)] === c).length === 2);

  // Seeds that play in the opening round; the rest have a bye.
  bracket.games.sort((a, b) => a.week - b.week || Number(a.id) - Number(b.id));
  const opening = bracket.games[0]?.week;
  const openingSeeds = new Set(bracket.games.filter((g) => g.week === opening)
    .flatMap((g) => [g.home, g.away]).flatMap((x) => ('seed' in x ? [x.seed] : [])));

  // Once the bracket is seeded in MFL its seeds are the truth (the sim's own
  // seeding skips strength of victory and can't know a commissioner's call).
  const seeded = new Map<number, number>();
  for (const g of bracket.games) for (const x of [g.home, g.away]) {
    if ('seed' in x && x.franchiseId && index.has(x.franchiseId)) seeded.set(x.seed, index.get(x.franchiseId)!);
  }
  const fixedSeeds = seeded.size === bracket.teams
    ? Array.from({ length: bracket.teams }, (_, k) => seeded.get(k + 1)).filter((i): i is number => i !== undefined)
    : null;

  return {
    n, ids, startWeek: league.startWeek, lastReg, firstOpen, lastWeek, played, mean, leagueMean, spread,
    pairs, div, conf, vp: league.victoryPoints, bracket, openingSeeds,
    fixedSeeds: fixedSeeds && fixedSeeds.length === bracket.teams ? fixedSeeds : null, confFormat, completed,
  };
}

/**
 * Every team's random swing for each simulated week, drawn once so that runs
 * with a team made a little stronger or weaker (title equity) replay the same
 * seasons and differ only by that change.
 */
function draws(model: Model, sims: number): Float64Array {
  const { n, firstOpen, lastWeek } = model;
  const weeks = Math.max(0, lastWeek - firstOpen + 1);
  const random = rng(model.completed * 7919 + n);
  const z = new Float64Array(sims * weeks * n);
  for (let k = 0; k < z.length; k++) z[k] = random.normal();
  return z;
}

/** Play the rest of the season `sims` times. `shift` adds points to a team's expected score every week still to play. */
function simulate(model: Model, z: Float64Array, sims: number, shift?: number[]): Tally {
  const { n, ids, startWeek, lastReg, firstOpen, lastWeek, played, mean, leagueMean, spread, pairs, div, conf, vp, bracket, openingSeeds, fixedSeeds, confFormat } = model;
  const weeks = Math.max(0, lastWeek - firstOpen + 1);
  const zeros = () => new Array(n).fill(0);
  const tally: Tally = {
    sims, playoffs: zeros(), bye: zeros(), division: zeros(), wildcard: zeros(),
    title: zeros(), second: zeros(), third: zeros(), final: zeros(), wins: zeros(),
    rounds: new Map([...new Set(bracket.games.map((g) => g.week))].map((w) => [w, zeros()])),
    games: new Map(bracket.games.map((g) => [g.id, [0, 0]])),
    byOutcome: new Map(),
  };
  const roundWeeks = [...new Set(bracket.games.map((g) => g.week))];

  const wins = zeros();
  const losses = zeros();
  const ties = zeros();
  const pf = zeros();
  const vps = zeros();
  const divWL = Array.from({ length: n }, () => [0, 0]);
  const confWL = Array.from({ length: n }, () => [0, 0]);
  const h2h = Array.from({ length: n }, () => new Array(n).fill(0));
  const weekScore = zeros();
  let base = 0;

  const scoreFor = (w: number, i: number) => {
    const actual = played.get(w)?.get(i);
    if (actual !== undefined) return actual;
    const m = (mean.get(w)?.[i] ?? (leagueMean || 100)) + (shift?.[i] ?? 0);
    const k = w - firstOpen;
    const noise = k >= 0 && k < weeks ? z[base + k * n + i] : 0;
    return Math.max(0, m + spread * noise);
  };

  const pct = (wl: number[]) => (wl[0] + wl[1] ? wl[0] / (wl[0] + wl[1]) : 0);
  // The league's rule book (lib/standingsSort): VP, then overall record, then
  // for division winners and byes head-to-head, division record, conference
  // record, points; for the wild card conference record, points, head-to-head.
  // Strength of victory, the last division step, is left out: it only matters
  // when two teams also tie on points to the hundredth.
  const recPct = (i: number) => {
    const g = wins[i] + losses[i] + ties[i];
    return g ? (wins[i] + ties[i] / 2) / g : 0;
  };
  const head = (a: number, b: number) => {
    if (vp && vps[a] !== vps[b]) return vps[b] - vps[a];
    return recPct(b) - recPct(a);
  };
  const h2hNet = (a: number, b: number) => h2h[b][a] - h2h[a][b];
  const better = (a: number, b: number) =>
    head(a, b) || h2hNet(a, b) || pct(divWL[b]) - pct(divWL[a]) || pct(confWL[b]) - pct(confWL[a]) || pf[b] - pf[a];
  const wcBetter = (a: number, b: number) =>
    head(a, b) || pct(confWL[b]) - pct(confWL[a]) || pf[b] - pf[a] || h2hNet(a, b);
  const conferences = [...new Set(conf)];
  // The title game is the last one; the two games feeding it are the semifinals.
  const finalGame = bracket.games[bracket.games.length - 1];
  const semis = finalGame ? [finalGame.home, finalGame.away].flatMap((x) => ('winnerOf' in x ? [x.winnerOf] : [])) : [];

  for (let s = 0; s < sims; s++) {
    base = s * weeks * n;
    wins.fill(0); losses.fill(0); ties.fill(0); pf.fill(0); vps.fill(0);
    for (let i = 0; i < n; i++) { divWL[i][0] = divWL[i][1] = 0; confWL[i][0] = confWL[i][1] = 0; h2h[i].fill(0); }

    for (let w = startWeek; w <= lastReg; w++) {
      const games = pairs.get(w) ?? [];
      if (!games.length) continue;
      for (let i = 0; i < n; i++) weekScore[i] = -1;
      for (const [a, b] of games) {
        const sa = scoreFor(w, a);
        const sb = scoreFor(w, b);
        weekScore[a] = sa; weekScore[b] = sb;
        pf[a] += sa; pf[b] += sb;
        const r = sa > sb ? 1 : sa < sb ? -1 : 0;
        if (r === 0) { ties[a]++; ties[b]++; } else {
          const [win, lose] = r > 0 ? [a, b] : [b, a];
          wins[win]++; losses[lose]++; h2h[win][lose]++;
          if (div[a] === div[b]) { divWL[win][0]++; divWL[lose][1]++; }
          if (conf[a] === conf[b]) { confWL[win][0]++; confWL[lose][1]++; }
        }
        if (vp && w >= vp.startWeek && w <= vp.endWeek) {
          vps[a] += r > 0 ? vp.win : r < 0 ? vp.loss : vp.tie;
          vps[b] += r < 0 ? vp.win : r > 0 ? vp.loss : vp.tie;
        }
      }
      if (vp && vp.buckets.length && w >= vp.startWeek && w <= vp.endWeek) {
        const ranked = ids.map((_, i) => i).filter((i) => weekScore[i] >= 0).sort((x, y) => weekScore[y] - weekScore[x]);
        const size = ranked.length / vp.buckets.length;
        ranked.forEach((i, k) => { vps[i] += vp.buckets[Math.min(vp.buckets.length - 1, Math.floor(k / size))] ?? 0; });
      }
    }

    // ── Seeding ──
    const order = ids.map((_, i) => i).sort(better);
    const divWinner = new Map<string, number>();
    for (const i of order) if (!divWinner.has(div[i])) divWinner.set(div[i], i);
    for (const i of divWinner.values()) tally.division[i]++;
    for (let i = 0; i < n; i++) { tally.final[i] += vp ? vps[i] : wins[i]; tally.wins[i] += wins[i]; }

    let seeds: number[];
    if (fixedSeeds) {
      seeds = fixedSeeds;
    } else if (confFormat) {
      const sides = conferences.map((c) => {
        const winners = [...divWinner.values()].filter((i) => conf[i] === c).sort(better);
        const wc = order.filter((i) => conf[i] === c && !winners.includes(i)).sort(wcBetter)[0];
        return { top: winners[0], other: winners[1], wc };
      }).sort((x, y) => better(x.top, y.top));
      // Seed 1's conference fills 3 and 6; the other conference 2, 4 and 5.
      seeds = [sides[0].top, sides[1].top, sides[0].other, sides[1].other, sides[1].wc, sides[0].wc];
    } else {
      const winners = [...divWinner.values()].sort(better);
      seeds = [...winners, ...order.filter((i) => !winners.includes(i)).sort(wcBetter)].slice(0, bracket.teams);
    }
    const winnerSet = new Set(divWinner.values());
    seeds.forEach((i, k) => {
      tally.playoffs[i]++;
      if (!winnerSet.has(i)) tally.wildcard[i]++;
      if (!openingSeeds.has(k + 1)) tally.bye[i]++;
    });

    // ── Bracket ──
    const winnerOf = new Map<string, number>();
    const loserOf = new Map<string, number>();
    const who = (slot: Slot) => ('seed' in slot ? seeds[slot.seed - 1] : winnerOf.get(slot.winnerOf));
    let champ: number | undefined;
    let runnerUp: number | undefined;
    let mask = 0;
    let bit = 0;
    const reached: Array<[number, number]> = [];
    for (const g of bracket.games) {
      const h = who(g.home);
      const a = who(g.away);
      if (h === undefined || a === undefined) continue;
      const played = tally.rounds.get(g.week);
      if (played) { played[h]++; played[a]++; reached.push([g.week, h], [g.week, a]); }
      const sh = scoreFor(g.week, h);
      const sa = scoreFor(g.week, a);
      // MFL breaks a playoff tie for the higher seed (the home side).
      const [won, lost] = sa > sh ? [a, h] : [h, a];
      const gt = tally.games.get(g.id);
      if (gt) { gt[1]++; if (won === h) gt[0]++; }
      if (g.week === firstOpen) { if (won === h) mask |= 1 << bit; bit++; }
      winnerOf.set(g.id, won);
      loserOf.set(g.id, lost);
      champ = won;
      runnerUp = lost;
    }
    let o = tally.byOutcome.get(mask);
    if (!o) {
      o = { sims: 0, title: zeros(), second: zeros(), third: zeros(), rounds: new Map(roundWeeks.map((w) => [w, zeros()])) };
      tally.byOutcome.set(mask, o);
    }
    o.sims++;
    for (const [w, i] of reached) o.rounds.get(w)![i]++;
    if (champ !== undefined) { tally.title[champ]++; o.title[champ]++; }
    if (runnerUp !== undefined) { tally.second[runnerUp]++; o.second[runnerUp]++; }
    // Third place: the two semifinal losers play in the title game's week.
    const [x, y] = semis.map((id) => loserOf.get(id));
    if (finalGame && x !== undefined && y !== undefined) {
      const t3 = scoreFor(finalGame.week, y) > scoreFor(finalGame.week, x) ? y : x;
      tally.third[t3]++; o.third[t3]++;
    }
  }
  return tally;
}

/** Expected league winnings: places paid, plus a little per win. */
const winnings = (t: Tally, i: number) =>
  (PAYOUTS.first * t.title[i] + PAYOUTS.second * t.second[i] + PAYOUTS.third * t.third[i] + PAYOUTS.perWin * t.wins[i]) / t.sims;

export async function computePlayoffOdds(league: League, completed: number): Promise<PlayoffOdds | null> {
  const model = await prepare(league, completed);
  if (!model) return null;
  const t = simulate(model, draws(model, SIMS), SIMS);
  return {
    sims: SIMS,
    nextGames: model.bracket.games.filter((g) => g.week === model.firstOpen).map((g) => g.id),
    outcomes: [...t.byOutcome].sort(([a], [b]) => a - b).map(([mask, o]) => ({
      mask,
      share: o.sims / SIMS,
      teams: Object.fromEntries(model.ids.flatMap((id, i) => (t.playoffs[i] > 0 ? [[id, {
        title: round4(o.title[i] / o.sims),
        second: round4(o.second[i] / o.sims),
        third: round4(o.third[i] / o.sims),
        rounds: Object.fromEntries([...o.rounds].map(([w, c]) => [w, round4(c[i] / o.sims)])),
      }]] : []))),
    })),
    bracket: model.bracket.games.map((g) => {
      const [hw, n] = t.games.get(g.id) ?? [0, 0];
      return { id: g.id, week: g.week, home: g.home, away: g.away, homeWin: n ? hw / n : null };
    }),
    weeks: model.firstOpen <= model.lastReg ? [model.firstOpen, model.lastReg] : null,
    teams: model.ids.map((id, i) => ({
      franchiseId: id,
      playoffs: t.playoffs[i] / SIMS,
      bye: t.bye[i] / SIMS,
      division: t.division[i] / SIMS,
      wildcard: t.wildcard[i] / SIMS,
      title: t.title[i] / SIMS,
      rounds: Object.fromEntries([...t.rounds].map(([w, c]) => [w, c[i] / SIMS])),
      second: t.second[i] / SIMS,
      third: t.third[i] / SIMS,
      prize: Math.round((PAYOUTS.first * t.title[i] + PAYOUTS.second * t.second[i] + PAYOUTS.third * t.third[i]) / SIMS),
      avgFinal: t.final[i] / SIMS,
    })),
  };
}

const oddsCache = new Map<string, Promise<PlayoffOdds | null>>();
/** Playoff odds for the league as it stands, worked out once per build. */
export function getPlayoffOdds(league: League, completed: number): Promise<PlayoffOdds | null> {
  const key = `${league.id}:${completed}`;
  let hit = oddsCache.get(key);
  if (!hit) {
    hit = computePlayoffOdds(league, completed).catch((e) => {
      console.warn('playoff odds failed', e);
      return null;
    });
    oddsCache.set(key, hit);
  }
  return hit;
}

/**
 * Title equity: what points are worth to each team this season, in odds and
 * league dollars. Each team's season is replayed with its weekly score moved
 * by each of SHIFTS (the same random seasons each time, so only the change
 * shows), all others held as they are. A trade's worth this season is then
 * read off the team's curve at its change in weekly lineup points.
 */
export interface TitleEquity {
  sims: number;
  /** Weekly points added to the team's expected score, in order (0 included). */
  shifts: number[];
  /** Regular-season and playoff weeks still to play. */
  weeksLeft: number;
  payouts: typeof PAYOUTS;
  /** Per team, one entry per shift. */
  teams: Record<string, { playoffs: number[]; title: number[]; winnings: number[] }>;
}

export const EQUITY_SHIFTS = [-40, -25, -15, -8, -4, 0, 4, 8, 15, 25, 40];
const EQUITY_SIMS = 4000;

export async function computeTitleEquity(league: League, completed: number): Promise<TitleEquity | null> {
  const model = await prepare(league, completed);
  if (!model || model.firstOpen > model.lastWeek) return null;
  const z = draws(model, EQUITY_SIMS);
  const teams: TitleEquity['teams'] = {};
  model.ids.forEach((id) => { teams[id] = { playoffs: [], title: [], winnings: [] }; });
  for (const d of EQUITY_SHIFTS) {
    if (d === 0) {
      const t = simulate(model, z, EQUITY_SIMS);
      model.ids.forEach((id, i) => push(teams[id], t, i));
      continue;
    }
    model.ids.forEach((id, i) => {
      const shift = new Array(model.n).fill(0);
      shift[i] = d;
      push(teams[id], simulate(model, z, EQUITY_SIMS, shift), i);
    });
  }
  return {
    sims: EQUITY_SIMS,
    shifts: EQUITY_SHIFTS,
    weeksLeft: model.lastWeek - model.firstOpen + 1,
    payouts: PAYOUTS,
    teams,
  };
}

function push(row: TitleEquity['teams'][string], t: Tally, i: number) {
  row.playoffs.push(round4(t.playoffs[i] / t.sims));
  row.title.push(round4(t.title[i] / t.sims));
  row.winnings.push(Math.round(winnings(t, i) * 100) / 100);
}
const round4 = (x: number) => Math.round(x * 10000) / 10000;

let equityCache: Promise<TitleEquity | null> | null = null;
/** Title equity for the league as it stands (cached for the build). */
export function getTitleEquity(league: League, completed: number): Promise<TitleEquity | null> {
  return (equityCache ??= computeTitleEquity(league, completed).catch((e) => {
    console.warn('title equity failed', e);
    return null;
  }));
}
