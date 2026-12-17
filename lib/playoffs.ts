import type { BracketSlotView, MatchupView, PlayoffsView, WeekView } from '@/lib/types';

/**
 * Reading the title bracket: who is in each slot once earlier games are
 * final, each game's score, and a team's chance to win each round it has
 * left. Pure, so the Playoffs screen and the Matchups card agree.
 */

export type Game = PlayoffsView['games'][number];

/** A finished game's winner and loser (MFL gives a tie to the home side, the higher seed). */
export function result(v: PlayoffsView, g: Game): { winner: string; loser: string } | null {
  const h = teamIn(v, g.home);
  const a = teamIn(v, g.away);
  const s = v.scores[g.week];
  if (!h || !a || !s || s[h] === undefined || s[a] === undefined) return null;
  return s[a] > s[h] ? { winner: a, loser: h } : { winner: h, loser: a };
}

/** The franchise in a slot, once it is known. */
export function teamIn(v: PlayoffsView, slot: BracketSlotView): string | null {
  if ('seed' in slot) {
    return slot.franchiseId ?? Object.entries(v.teams).find(([, t]) => t.seed === slot.seed)?.[0] ?? null;
  }
  const g = v.games.find((x) => x.id === slot.winnerOf);
  return g ? result(v, g)?.winner ?? null : null;
}

/** The teams that could still fill a slot (both sides of an unplayed feeder game). */
export function candidates(v: PlayoffsView, slot: BracketSlotView): string[] {
  const known = teamIn(v, slot);
  if (known) return [known];
  if ('seed' in slot) return [];
  const g = v.games.find((x) => x.id === slot.winnerOf);
  return g ? [...candidates(v, g.home), ...candidates(v, g.away)] : [];
}

/** The title game: the last one, fed by two earlier games. */
export function finalGame(v: PlayoffsView): Game | undefined {
  return v.games[v.games.length - 1];
}

/** The two semifinal games (feeding the final). */
export function semis(v: PlayoffsView): Game[] {
  const f = finalGame(v);
  if (!f) return [];
  return [f.home, f.away].flatMap((s) => ('winnerOf' in s ? v.games.filter((g) => g.id === s.winnerOf) : []));
}

export interface PathStep {
  week: number;
  round: string;
  /** Who the opponent is or could be. */
  opponents: string[];
  /** Chance of winning this game, given the team gets there. */
  win: number;
}

/**
 * A team's road from here: each game it has left and its chance of winning it
 * if it gets there (reaching the next round over reaching this one; the title
 * over reaching the final). Empty once the team is out.
 */
export function pathFor(v: PlayoffsView, id: string): PathStep[] {
  const t = v.teams[id];
  if (!t) return [];
  const weeks = [...new Set(v.games.map((g) => g.week))].sort((a, b) => a - b);
  const steps: PathStep[] = [];
  for (let k = 0; k < weeks.length; k++) {
    const w = weeks[k];
    const reach = t.rounds[w] ?? 0;
    if (reach <= 0) continue;
    const g = v.games.find((x) => x.week === w && candidates(v, x.home).concat(candidates(v, x.away)).includes(id));
    if (!g) continue;
    if (result(v, g)) continue; // already played
    const next = k + 1 < weeks.length ? t.rounds[weeks[k + 1]] ?? 0 : t.title;
    const mine = candidates(v, g.home).includes(id);
    // Before the team's own feeder game is played, the other side is anyone who could get there.
    const opponents = candidates(v, mine ? g.away : g.home).filter((c) => c !== id);
    steps.push({ week: w, round: g.round, opponents, win: Math.min(1, next / reach) });
  }
  return steps;
}

/** A share as a whole percentage without claiming certainty a simulation can't give. */
export function pct(p: number): string {
  if (p >= 1) return '100';
  if (p <= 0) return '0';
  if (p >= 0.995) return '>99';
  if (p < 0.005) return '<1';
  return String(Math.round(p * 100));
}

/**
 * The odds with this week's bracket games weighted by their current win odds
 * from Matchups (projections before kickoff, live scores during, the result
 * once final) instead of the hourly simulation's own guess. The simulation
 * already split every outcome of this week's games, so this only re-weights
 * those splits: odds move with the scores on game day and the game odds here
 * match Matchups'.
 */
export function withLiveOdds(v: PlayoffsView, week: WeekView | null): PlayoffsView {
  if (!week || !v.nextGames.length || !v.outcomes.length) return v;
  const probs = v.nextGames.map((id) => {
    const g = v.games.find((x) => x.id === id);
    if (!g || g.week !== week.week) return null;
    const h = teamIn(v, g.home);
    const a = teamIn(v, g.away);
    const m = week.matchups.find((x) => [x.home.franchiseId, x.away.franchiseId].sort().join() === [h, a].sort().join());
    if (!m) return null;
    const p = homeWinOf(m);
    if (p === null) return null;
    return m.home.franchiseId === h ? p : 1 - p;
  });
  if (probs.every((p) => p === null)) return v;
  // A game Matchups can't price keeps the simulation's own odds.
  const sim = v.nextGames.map((id) => v.games.find((x) => x.id === id)?.homeWin ?? 0.5);
  const p = probs.map((x, k) => x ?? sim[k]);
  const weights = v.outcomes.map((o) => p.reduce((w, pk, k) => w * ((o.mask >> k) & 1 ? pk : 1 - pk), 1));
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return v;

  const teams: PlayoffsView['teams'] = {};
  for (const [id, t] of Object.entries(v.teams)) {
    const mix = (pick: (o: PlayoffsView['outcomes'][number]['teams'][string]) => number) =>
      v.outcomes.reduce((sum, o, k) => sum + (weights[k] / total) * (o.teams[id] ? pick(o.teams[id]) : 0), 0);
    const title = mix((o) => o.title);
    const second = mix((o) => o.second);
    const third = mix((o) => o.third);
    const rounds = Object.fromEntries(Object.keys(t.rounds).map((w) => [w, mix((o) => o.rounds[Number(w)] ?? 0)]));
    teams[id] = {
      ...t, title, second, third, rounds,
      prize: Math.round(v.payouts.first * title + v.payouts.second * second + v.payouts.third * third),
    };
  }
  const games = v.games.map((g) => {
    const k = v.nextGames.indexOf(g.id);
    return k >= 0 && probs[k] !== null ? { ...g, homeWin: probs[k] } : g;
  });
  return { ...v, teams, games };
}

/** A matchup's home win chance: its win odds while in doubt, 1 or 0 once decided. */
function homeWinOf(m: MatchupView): number | null {
  if (m.home.win === 'W' || m.away.win === 'L') return 1;
  if (m.home.win === 'L' || m.away.win === 'W') return 0;
  const n = /^(\d+)%$/.exec(m.home.win);
  return n ? Number(n[1]) / 100 : null;
}
