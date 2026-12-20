import { SEASON } from '@/lib/config';
import { TTL } from './cache';
import { asArray, isNotYetAvailable, mflGet, num } from './client';

/**
 * League schedule (who plays whom) and weekly results (what they scored).
 *
 * These are kept separate because a week that has not been played yet has a
 * schedule but no results, and under a simulated clock we must not read
 * results for a week that, as far as the app is concerned, has not happened.
 */

export interface SchedulePair {
  /** [home, away] franchise ids. */
  franchiseIds: [string, string];
}

interface RawSchedule {
  schedule?: { weeklySchedule?: RawWeek | RawWeek[] };
}
interface RawWeek { week?: string; matchup?: RawMatchup | RawMatchup[] }
interface RawMatchup { franchise?: RawSide | RawSide[] }
interface RawSide { id?: string; isHome?: string; result?: string; score?: string }

/**
 * The full season's pairings. Cached like standings, not like the NFL
 * schedule: the commissioner adds the playoff pairings mid-season, and a
 * day-long cache hid them until the next day's build.
 */
export async function getLeagueSchedule(season: string = SEASON): Promise<Map<number, SchedulePair[]>> {
  // The key is new so builds drop entries saved under the old day-long
  // lifetime: a saved entry keeps the expiry it was written with.
  const body = await mflGet<RawSchedule>('schedule', { ttl: TTL.STANDINGS, season, cacheKey: `leagueSchedule:${season}` });

  const out = new Map<number, SchedulePair[]>();
  for (const w of asArray(body.schedule?.weeklySchedule)) {
    const week = num(w.week);
    if (!week) continue;
    const pairs = asArray(w.matchup).map((m) => {
      const sides = asArray(m.franchise);
      const home = sides.find((s) => s.isHome === '1') ?? sides[0];
      const away = sides.find((s) => s !== home) ?? sides[1];
      return { franchiseIds: [home?.id ?? '', away?.id ?? ''] as [string, string] };
    });
    out.set(week, pairs);
  }
  return out;
}

export interface ResultPlayer {
  playerId: string;
  /** Final points for the week. Under a simulated clock this is the full
   *  game's score and must be gated on whether the game had finished. */
  score: number;
  started: boolean;
}

export interface ResultSide {
  franchiseId: string;
  isHome: boolean;
  /** MFL's final score for the week — the submitted lineup's total. */
  score: number;
  /** Optimal-lineup total. This league's "power points" is the sum of these. */
  optPts: number;
  result: string;
  players: ResultPlayer[];
  /**
   * MFL hasn't posted the team totals yet (it reports 0 and a tie until it
   * finalizes the week), so `score` is summed from the starters here.
   */
  provisional?: boolean;
}

interface RawResults {
  weeklyResults?: {
    week?: string;
    matchup?: RawResultMatchup | RawResultMatchup[];
    /** Teams without a game this week (playoff byes, teams out of the bracket): MFL still scores their lineups. */
    franchise?: RawResultSide | RawResultSide[];
  };
}
interface RawResultMatchup { franchise?: RawResultSide | RawResultSide[] }
interface RawResultSide {
  id?: string;
  isHome?: string;
  score?: string;
  opt_pts?: string;
  result?: string;
  player?: RawResultPlayer | RawResultPlayer[];
}
interface RawResultPlayer { id?: string; score?: string; status?: string }

/**
 * MFL leaves every team total at 0 (each side a tie) until it finalizes a
 * week, though the player scores are already in. Spot that state: no team
 * has a total, yet some starter has scored.
 */
function hasUnpostedTotals(body: RawResults): boolean {
  const sides = asArray(body.weeklyResults?.matchup).flatMap((m) => asArray(m.franchise));
  if (sides.length === 0 || sides.some((f) => num(f.score) !== 0)) return false;
  return sides.some((f) => asArray(f.player).some((p) => p.status === 'starter' && num(p.score) !== 0));
}

/**
 * Box scores for one week. Before kickoff they carry each franchise's
 * submitted lineup (starters, no points yet). Returns null when MFL has
 * nothing for the week — it answers with an error, which is not a failure.
 *
 * `settled`: the week is over. Only then is it cached hard; until then
 * lineups and scores still change.
 */
export async function getWeeklyResults(week: number, settled = true, season: string = SEASON): Promise<ResultSide[][] | null> {
  return (await loadResults(week, settled, season))?.pairs ?? null;
}

/**
 * Box scores for the teams with no game in a week (a playoff bye, or out of
 * the bracket), keyed by franchise id. Same call and cache as getWeeklyResults.
 */
export async function getUnpairedResults(week: number, settled = true, season: string = SEASON): Promise<Map<string, ResultSide>> {
  const solo = (await loadResults(week, settled, season))?.solo ?? [];
  return new Map(solo.map((side) => [side.franchiseId, side]));
}

async function loadResults(week: number, settled: boolean, season: string): Promise<{ pairs: ResultSide[][]; solo: ResultSide[] } | null> {
  try {
    const body = await mflGet<RawResults>('weeklyResults', {
      params: { W: week },
      ttl: settled ? TTL.FINAL_RESULTS : TTL.LIVE,
      // Unposted totals are not final, whatever the clock says.
      ttlFor: (b) => (settled && !hasUnpostedTotals(b as RawResults) ? TTL.FINAL_RESULTS : TTL.LIVE),
      season,
      cacheKey: `weeklyResults3:${season}:${week}${settled ? '' : ':open'}`,
    });

    const matchups = asArray(body.weeklyResults?.matchup);
    if (matchups.length === 0) return null;

    const unposted = hasUnpostedTotals(body);
    const side = (f: RawResultSide): ResultSide => {
      const players = asArray(f.player)
        .filter((p) => p.id)
        .map((p) => ({
          playerId: p.id as string,
          score: num(p.score),
          started: p.status === 'starter',
        }));
      if (!unposted) {
        return { franchiseId: f.id ?? '', isHome: f.isHome === '1', score: num(f.score), optPts: num(f.opt_pts), result: f.result ?? '', players };
      }
      const score = Math.round(players.filter((p) => p.started).reduce((t, p) => t + p.score, 0) * 100) / 100;
      return { franchiseId: f.id ?? '', isHome: f.isHome === '1', score, optPts: num(f.opt_pts), result: '', players, provisional: true };
    };
    const parsed = matchups.map((m) => asArray(m.franchise).map(side));

    // A scheduled-but-unplayed week comes back with pairings and no players.
    const hasDetail = parsed.some((m) => m.some((f) => f.players.length > 0));
    if (!hasDetail) return null;
    return { pairs: parsed, solo: asArray(body.weeklyResults?.franchise).filter((f) => f.id).map(side) };
  } catch (e) {
    if (isNotYetAvailable(e)) return null;
    throw e;
  }
}
