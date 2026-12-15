import { SEASON } from '@/lib/config';
import { TTL } from './cache';
import { asArray, mflGet, num } from './client';
import type { League } from './league';
import { getWeeklyResults, type SchedulePair } from './matchups';
import { playoffSeeds } from './playoffOdds';

/**
 * Who plays whom in a playoff week.
 *
 * MFL only puts playoff games on the league schedule once the commissioner
 * seeds the bracket (Setup → Playoffs Setup → Seed Playoff Teams), which can
 * only happen after the last regular-season week is final. Until then a
 * playoff week has no games at all. This reads MFL's bracket and fills each
 * slot: MFL's own seeding when it has one, otherwise the seeds the league's
 * rule book gives (the same seeding as the playoff odds), marked `projected`.
 * Later rounds fill in from earlier rounds' final scores.
 */

export interface PlayoffGame {
  /** Franchise ids, null while the slot depends on a game not yet played. */
  home: string | null;
  away: string | null;
  /** "Winner of Nosmo King / Team Estelle" for a slot not decided yet. */
  homeLabel: string;
  awayLabel: string;
  /** "3rd Place Game" for a consolation game; empty for the title bracket. */
  bracket: string;
}

export interface PlayoffWeek {
  /** "FIRST ROUND", "SEMIFINALS", "CHAMPIONSHIP". */
  round: string;
  games: PlayoffGame[];
  /** Seeded teams with the week off. */
  byes: string[];
  /** Franchise id → seed in the title bracket. */
  seeds: Record<string, number>;
  /** Some team placement came from the app's seeding, not MFL's. */
  projected: boolean;
  /** MFL has no games for the week: the commissioner hasn't seeded the bracket. */
  waitingOnMfl: boolean;
}

interface RawBrackets {
  playoffBrackets?: { playoffBracket?: RawBracketInfo | RawBracketInfo[] };
}
interface RawBracketInfo { id?: string; name?: string; teamsInvolved?: string; startWeek?: string }
interface RawBracket { playoffBracket?: { playoffRound?: RawRound | RawRound[] } }
interface RawRound { week?: string; playoffGame?: RawGame | RawGame[] }
interface RawGame { game_id?: string; home?: RawSlot; away?: RawSlot }
interface RawSlot {
  seed?: string;
  franchise_id?: string;
  winner_of_game?: string;
  loser_of_game?: string;
  /** The bracket a winner_of/loser_of reference points into, when not this one. */
  bracket?: string;
}

interface Game { bracket: string; id: string; week: number; home: RawSlot; away: RawSlot }
interface Bracket { id: string; name: string; teams: number; games: Game[] }

async function getBrackets(): Promise<Bracket[]> {
  const list = await mflGet<RawBrackets>('playoffBrackets', { ttl: TTL.LIVE, season: SEASON });
  const out: Bracket[] = [];
  for (const info of asArray(list.playoffBrackets?.playoffBracket)) {
    if (!info.id) continue;
    const body = await mflGet<RawBracket>('playoffBracket', {
      params: { BRACKET_ID: info.id },
      // Short: seeds and results land on it during the playoffs.
      ttl: TTL.LIVE,
      season: SEASON,
      cacheKey: `playoffBracketLive:${SEASON}:${info.id}`,
    });
    const games: Game[] = [];
    for (const r of asArray(body.playoffBracket?.playoffRound)) {
      for (const g of asArray(r.playoffGame)) {
        if (g.game_id && g.home && g.away) games.push({ bracket: info.id, id: g.game_id, week: num(r.week), home: g.home, away: g.away });
      }
    }
    out.push({ id: info.id, name: info.name ?? '', teams: num(info.teamsInvolved), games });
  }
  return out;
}

/** Counted back from the last week; any earlier round is the first round. */
const ROUND_NAMES = ['CHAMPIONSHIP', 'SEMIFINALS'];

/**
 * The playoff picture for one week, or null for a regular-season week (or a
 * league without a bracket). `scheduled` is what MFL's schedule has for the
 * week; when it has games, those are the truth and this only adds labels.
 */
export async function getPlayoffWeek(
  league: League,
  completed: number,
  week: number,
  scheduled: SchedulePair[],
): Promise<PlayoffWeek | null> {
  if (week <= league.lastRegularSeasonWeek) return null;
  const brackets = await getBrackets().catch(() => [] as Bracket[]);
  // The title bracket is the biggest one; the others are consolation games.
  const main = brackets.slice().sort((a, b) => b.teams - a.teams)[0];
  if (!main || !main.games.length) return null;

  // Seeds MFL has (once the commissioner seeds the bracket), else the rule book's.
  const mflSeeds = new Map<number, string>();
  for (const g of main.games) for (const s of [g.home, g.away]) {
    if (s.seed && s.franchise_id) mflSeeds.set(num(s.seed), s.franchise_id);
  }
  const ruleSeeds = mflSeeds.size ? null : await playoffSeeds(league, completed).catch(() => null);
  let projected = false;
  const seedTeam = (seed: number): string | null => {
    const mfl = mflSeeds.get(seed);
    if (mfl) return mfl;
    const id = ruleSeeds?.[seed - 1];
    if (id) projected = true;
    return id ?? null;
  };

  const name = (id: string | null) => league.franchises.find((f) => f.id === id)?.name.trim() ?? 'TBD';
  const find = (bracket: string, id: string) =>
    brackets.find((b) => b.id === bracket)?.games.find((g) => g.id === id);

  // Final results by week, only for weeks that are over.
  const resultsCache = new Map<number, Awaited<ReturnType<typeof getWeeklyResults>>>();
  const results = async (w: number) => {
    if (w > completed) return null;
    if (!resultsCache.has(w)) resultsCache.set(w, await getWeeklyResults(w).catch(() => null));
    return resultsCache.get(w) ?? null;
  };

  type Resolved = { id: string | null; label: string };
  const memo = new Map<string, [Resolved, Resolved]>();
  const teams = async (g: Game): Promise<[Resolved, Resolved]> => {
    const key = `${g.bracket}:${g.id}`;
    const hit = memo.get(key);
    if (hit) return hit;
    const pair: [Resolved, Resolved] = [await slot(g, g.home), await slot(g, g.away)];
    memo.set(key, pair);
    return pair;
  };
  const slot = async (g: Game, s: RawSlot): Promise<Resolved> => {
    if (s.franchise_id) return { id: s.franchise_id, label: name(s.franchise_id) };
    if (s.seed) {
      const id = seedTeam(num(s.seed));
      return { id, label: id ? name(id) : `Seed ${s.seed}` };
    }
    const ref = s.winner_of_game ?? s.loser_of_game;
    const prior = ref ? find(s.bracket ?? g.bracket, ref) : undefined;
    if (!prior) return { id: null, label: 'TBD' };
    const winner = Boolean(s.winner_of_game);
    const [h, a] = await teams(prior);
    const word = winner ? 'Winner' : 'Loser';
    const pending = {
      id: null,
      label: h.id && a.id ? `${word} of ${h.label} / ${a.label}`
        : h.id ? `${word} of the ${h.label} game`
        : a.id ? `${word} of the ${a.label} game` : 'TBD',
    };
    if (!h.id || !a.id) return pending;
    const played = (await results(prior.week))?.find((m) => m.some((x) => x.franchiseId === h.id) && m.some((x) => x.franchiseId === a.id));
    if (!played) return pending;
    const hs = played.find((x) => x.franchiseId === h.id)!.score;
    const as = played.find((x) => x.franchiseId === a.id)!.score;
    // MFL breaks a playoff tie for the higher seed, the home side.
    const won = as > hs ? a : h;
    const lost = won === h ? a : h;
    return winner ? won : lost;
  };

  const games: PlayoffGame[] = [];
  for (const b of brackets) {
    for (const g of b.games.filter((x) => x.week === week)) {
      const [h, a] = await teams(g);
      games.push({ home: h.id, away: a.id, homeLabel: h.label, awayLabel: a.label, bracket: b === main ? '' : b.name });
    }
  }
  if (!games.length) return null;

  // Seeds of the title bracket, from MFL or the rule book.
  const seeds: Record<string, number> = {};
  for (let k = 1; k <= main.teams; k++) {
    const id = mflSeeds.get(k) ?? ruleSeeds?.[k - 1];
    if (id) seeds[id] = k;
  }

  // A seed whose first game comes after this week has the week off.
  const firstGame = new Map<number, number>();
  for (const g of main.games) for (const s of [g.home, g.away]) {
    if (s.seed) firstGame.set(num(s.seed), Math.min(firstGame.get(num(s.seed)) ?? Infinity, g.week));
  }
  const byes = [...firstGame].filter(([, w]) => w > week).sort(([x], [y]) => x - y)
    .map(([seed]) => seedTeam(seed)).filter((id): id is string => Boolean(id));

  const weeks = [...new Set(main.games.map((g) => g.week))].sort((x, y) => y - x);
  const k = weeks.indexOf(week);
  const round = k < 0 ? 'PLAYOFFS' : ROUND_NAMES[k] ?? 'FIRST ROUND';

  // MFL fills a later round's games once the earlier round is final; only an unseeded bracket is the commish's to fix.
  const waitingOnMfl = !scheduled.length && mflSeeds.size === 0;
  return { round, games, byes, seeds, projected: projected && !scheduled.length, waitingOnMfl };
}

/** The games MFL has for a playoff week, else the bracket's games whose teams are known. */
export function playoffPairs(scheduled: SchedulePair[], playoff: PlayoffWeek | null): SchedulePair[] {
  if (scheduled.length || !playoff) return scheduled;
  return playoff.games
    .filter((g): g is PlayoffGame & { home: string; away: string } => Boolean(g.home && g.away))
    .map((g) => ({ franchiseIds: [g.home, g.away] }));
}
