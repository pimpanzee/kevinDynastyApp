import { barWidth, fmtScore, formatClock, scoreBar, shareLeft, winPct } from '@/lib/format';
import type { BoxPlayerView, BoxRowView, MatchupDetailView, MatchupView, SideView, WeekView } from '@/lib/types';
import { rebaseBreakdown, scoreBreakdown, scorePoints, statLine, trimStats, type Stats } from '@/lib/scoring';

/**
 * Live-score overlay. Pages are prebuilt, so during games the browser polls
 * the relay in worker/ and patches scores, odds and player lines into the
 * view the build produced. Everything here mirrors what lib/mfl/view.ts does
 * on the server, from MFL's liveScoring instead of weeklyResults.
 */

/** What the relay returns — see normalise() in worker/src/index.js. */
export interface LiveData {
  week: number;
  fetchedAt: number;
  stale: boolean;
  franchises: Record<string, LiveFranchise>;
}

interface LiveFranchise {
  score: number;
  ytp: number;
  playing: number;
  secondsRemaining: number;
  /** playerId → [score, isStarter (1/0), gameSecondsRemaining] */
  players: Record<string, [number, number, number]>;
}

/** A full NFL game, as MFL counts gameSecondsRemaining. */
const GAME_SECONDS = 3600;

/** "proj 12.4" → 12.4 */
const projValue = (proj: string) => Number(proj.replace(/[^\d.-]/g, '')) || 0;

interface LiveSide {
  view: SideView;
  live: number;
  /** Starters' full projection, and what of it is still to be played. */
  projected: number;
  remaining: number;
  projectedFinal: number;
  ytp: number;
  done: boolean;
}

function liveSide(side: SideView, f: LiveFranchise | undefined): LiveSide | null {
  if (!f) return null;
  const proj = side.projections ?? {};
  let projected = 0;
  // What the starters still to come are projected to add, so the odds move
  // through the day rather than sitting on the pre-game number.
  let remaining = 0;
  for (const [id, [, starter, secs]] of Object.entries(f.players)) {
    if (!starter) continue;
    const p = proj[id] ?? 0;
    projected += p;
    remaining += p * Math.min(1, secs / GAME_SECONDS);
  }
  const record = side.meta.split(' · ')[0];
  return {
    live: f.score,
    projected,
    remaining,
    projectedFinal: f.score + remaining,
    ytp: f.ytp,
    done: f.ytp === 0 && f.playing === 0 && f.secondsRemaining === 0,
    view: {
      ...side,
      num: fmtScore(f.score),
      // Live projection: banked points plus what's still to come, so a
      // starter having a bad day drags it down as his game runs out.
      sub: fmtScore(f.score + remaining),
      meta: `${record} · ${f.ytp} YTP`,
      scoreValue: f.score,
      projectedFinal: f.score + remaining,
      done: f.ytp === 0 && f.playing === 0 && f.secondsRemaining === 0,
    },
  };
}

/** Score both sides and settle the odds, or the result once both are done. */
function scoreMatchup(home: SideView, away: SideView, live: LiveData) {
  const h = liveSide(home, live.franchises[home.franchiseId]);
  const a = liveSide(away, live.franchises[away.franchiseId]);
  if (!h || !a) return null;
  const decided = h.done && a.done;
  const left = shareLeft(h.remaining + a.remaining, h.projected + a.projected);
  if (decided) {
    h.view.win = h.live >= a.live ? 'W' : 'L';
    a.view.win = a.live > h.live ? 'W' : 'L';
  } else {
    [h.view.win, a.view.win] = winPct(h.projectedFinal, a.projectedFinal, left);
  }
  return { h, a, decided, left, bar: decided ? scoreBar(h.live, a.live) : barWidth(h.view.win) };
}

/**
 * The relay's liveScoring with each player whose game is on rescored from
 * Sleeper's live stats, and his team's score moved by the difference. MFL's
 * live score can trail a play by minutes; the stats are fresher and, scored
 * with the league's rules, agree with MFL once a game is final. Finished
 * (and unstarted) players keep MFL's number. The matchups list uses this so
 * it tracks the detail screen (applyStatsToDetail does the same there).
 */
export function withLiveStats<T extends LiveData>(live: T, scoring: WeekView['scoring'], stats: Record<string, Stats> | null): T {
  if (!scoring || !stats) return live;
  const franchises: Record<string, LiveFranchise> = {};
  for (const [fid, f] of Object.entries(live.franchises)) {
    let score = f.score;
    const players = { ...f.players };
    for (const [id, [pts, starter, secs]] of Object.entries(f.players)) {
      if (secs <= 0 || secs >= GAME_SECONDS) continue;
      const [sid, position] = scoring.ids[id] ?? [];
      const s = sid ? trimStats(stats[sid]) : {};
      if (!sid || !Object.keys(s).length) continue;
      const fresh = scorePoints(position, s, scoring.rules);
      const delta = round2(fresh - pts);
      if (!delta) continue;
      players[id] = [fresh, starter, secs];
      if (starter) score = round2(score + delta);
    }
    franchises[fid] = { ...f, score, players };
  }
  return { ...live, franchises };
}

export function applyLiveToWeek(view: WeekView, live: LiveData): WeekView {
  if (live.week !== view.week) return view;
  let myYtp = 0;
  const matchups = view.matchups.map((m): MatchupView => {
    const s = scoreMatchup(m.home, m.away, live);
    if (!s) return m;
    if (m.isMine) myYtp = s.h.view.franchiseId === view.myFranchiseId ? s.h.ytp : s.a.ytp;
    return { ...m, final: s.decided, home: s.h.view, away: s.a.view, bar: s.bar, tail: s.decided ? 'FINAL' : null };
  });
  const byes = view.byes?.map((b) => ({ ...b, side: liveSide(b.side, live.franchises[b.side.franchiseId])?.view ?? b.side }));
  return {
    ...view,
    phase: 'live',
    head: 'LIVE',
    clock: formatClock(new Date(live.fetchedAt)),
    playersLeft: `${myYtp} YET TO PLAY`,
    matchups,
    ...(byes ? { byes } : {}),
  };
}

export function applyLiveToDetail(view: MatchupDetailView, live: LiveData): MatchupDetailView {
  if (live.week !== view.week) return view;
  const s = scoreMatchup(view.home, view.away, live);
  if (!s) return view;

  const players: Record<string, [number, number, number]> = {
    ...live.franchises[view.home.franchiseId]?.players,
    ...live.franchises[view.away.franchiseId]?.players,
  };
  const patch = (p: BoxPlayerView): BoxPlayerView => {
    const l = p.live && players[p.live.id];
    if (!p.live || !l) return p;
    const [score, , secs] = l;
    const line =
      secs === 0
        ? `${p.live.team} · FINAL`
        : secs >= GAME_SECONDS
          ? `${p.live.team} · ${p.live.kickoff} · yet to play`
          : `${p.live.team} · in play`;
    const pts = secs >= GAME_SECONDS ? 0 : score;
    // Once his game starts, his projection is what he has plus the pre-game
    // projection's share of the game still to play.
    const projNow = secs >= GAME_SECONDS ? undefined : fmtScore(pts + projValue(p.proj) * Math.min(1, secs / GAME_SECONDS));
    // The built breakdown adds up to the build's score; point it at this one.
    const breakdown = p.breakdown && rebaseBreakdown(p.breakdown, pts);
    return { ...p, pts: fmtScore(pts), ptsExact: pts, line, projNow, breakdown };
  };
  const patchRows = (rows: BoxRowView[]) => rows.map((r) => ({ ...r, home: patch(r.home), away: patch(r.away) }));

  return {
    ...view,
    phase: 'live',
    clock: formatClock(new Date(live.fetchedAt)),
    tag: s.decided ? 'FINAL' : 'LIVE',
    liveDot: !s.decided,
    home: s.h.view,
    away: s.a.view,
    bar: s.bar,
    shareLeft: s.decided ? undefined : s.left,
    starters: patchRows(view.starters),
    bench: patchRows(view.bench),
  };
}

/**
 * Rescore bylines and breakdowns from live stats. Runs after the score
 * overlay; a player whose game has not started keeps a blank byline.
 *
 * MFL's live scoring can trail the stat feed by several minutes (a touchdown
 * shows in the stats while MFL still has the player on 0). Scored with the
 * league's rules the two agree to the hundredth once settled, so while a
 * player's game is on, the stats' points are the fresher number: the row,
 * his breakdown and his side's total use them. Once the game is final MFL's
 * score stands, and any gap (a stat correction) shows as "Other".
 */
export function applyStatsToDetail(view: MatchupDetailView, stats: Record<string, Stats>): MatchupDetailView {
  const rules = view.scoring?.rules;
  if (!rules) return view;
  const shift = { home: 0, away: 0 };
  const patch = (p: BoxPlayerView, side: 'home' | 'away', starter: boolean): BoxPlayerView => {
    const id = p.live?.sleeperId;
    if (!p.live || !id || p.pts === '—' || p.line.includes('yet to play')) return p;
    const raw = stats[id];
    const s = trimStats(raw);
    const official = p.ptsExact ?? Number(p.pts);
    const inPlay = p.line.endsWith('in play') && !!raw && Object.keys(s).length > 0;
    const pts = inPlay ? scorePoints(p.live.position, s, rules) : official;
    const delta = round2(pts - official);
    if (delta === 0) {
      return { ...p, byline: statLine(p.live.position, s), breakdown: scoreBreakdown(p.live.position, s, rules, official) };
    }
    if (starter) shift[side] += delta;
    return {
      ...p,
      pts: fmtScore(pts),
      ptsExact: pts,
      projNow: p.projNow === undefined ? undefined : fmtScore(Number(p.projNow) + delta),
      byline: statLine(p.live.position, s),
      breakdown: scoreBreakdown(p.live.position, s, rules, pts),
    };
  };
  const patchRows = (rows: BoxRowView[], starter: boolean) =>
    rows.map((r) => ({ ...r, home: patch(r.home, 'home', starter), away: patch(r.away, 'away', starter) }));
  const starters = patchRows(view.starters, true);
  const bench = patchRows(view.bench, false);
  const moveSide = (v: SideView, by: number): SideView => {
    by = round2(by);
    if (!by) return v;
    const score = round2(v.scoreValue + by);
    return {
      ...v,
      num: fmtScore(score),
      scoreValue: score,
      sub: Number.isFinite(Number(v.sub)) ? fmtScore(Number(v.sub) + by) : v.sub,
      projectedFinal: v.projectedFinal === undefined ? undefined : v.projectedFinal + by,
    };
  };
  let home = moveSide(view.home, shift.home);
  let away = moveSide(view.away, shift.away);
  let bar = view.bar;
  // The odds follow the corrected totals while the game is undecided.
  if ((home !== view.home || away !== view.away) && view.shareLeft !== undefined) {
    const [hw, aw] = winPct(home.projectedFinal ?? home.scoreValue, away.projectedFinal ?? away.scoreValue, view.shareLeft);
    home = { ...home, win: hw };
    away = { ...away, win: aw };
    bar = barWidth(hw);
  }
  return { ...view, starters, bench, home, away, bar };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/* ── Lineups ────────────────────────────────────────────────────────────── */

/**
 * The relay's liveScoring marks each player starter or bench as soon as an
 * owner sets a lineup — before kickoff too — so lineup changes reach the page
 * within minutes instead of waiting for the next build. These re-split the
 * prebuilt rows (and, before kickoff, the projected totals) to match.
 */

/** A franchise's current starters, or null when it hasn't set any. */
export function startersOf(f: LiveFranchise | undefined): Set<string> | null {
  if (!f) return null;
  const ids = Object.entries(f.players).filter(([, [, starter]]) => starter).map(([id]) => id);
  return ids.length ? new Set(ids) : null;
}

/** Before kickoff: projected total, YTP and odds from the submitted starters. */
function preSide(side: SideView, starters: Set<string> | null): { view: SideView; projected: number } | null {
  if (!starters || !side.projections) return null;
  const projected = Number([...starters].reduce((t, id) => t + (side.projections![id] ?? 0), 0).toFixed(2));
  const record = side.meta.split(' · ')[0];
  return {
    projected,
    view: { ...side, num: fmtScore(projected), scoreValue: projected, meta: `${record} · ${starters.size} YTP` },
  };
}

export function applyLineupsToWeek(view: WeekView, live: LiveData): WeekView {
  if (live.week !== view.week || view.phase !== 'pre') return view;
  const matchups = view.matchups.map((m): MatchupView => {
    const h = preSide(m.home, startersOf(live.franchises[m.home.franchiseId]));
    const a = preSide(m.away, startersOf(live.franchises[m.away.franchiseId]));
    if (!h && !a) return m;
    const home = h?.view ?? m.home;
    const away = a?.view ?? m.away;
    [home.win, away.win] = winPct(home.scoreValue, away.scoreValue);
    return { ...m, home, away };
  });
  const byes = view.byes?.map((b) => ({ ...b, side: preSide(b.side, startersOf(live.franchises[b.side.franchiseId]))?.view ?? b.side }));
  return { ...view, matchups, ...(byes ? { byes } : {}) };
}

const POSITION_ORDER = ['QB', 'RB', 'WR', 'TE'];
const positionRank = (pos: string) => {
  const i = POSITION_ORDER.indexOf(pos);
  return i === -1 ? POSITION_ORDER.length : i;
};

/** Pair the two sides into home | POS | away rows, as the server does. */
function pairRows(home: BoxPlayerView[], away: BoxPlayerView[], bench: boolean): BoxRowView[] {
  const empty: BoxPlayerView = { name: '', line: '', pts: '', proj: '' };
  const rows: BoxRowView[] = [];
  for (let i = 0; i < Math.max(home.length, away.length); i++) {
    const h = home[i];
    const a = away[i];
    const hp = h?.live?.position ?? '';
    const ap = a?.live?.position ?? '';
    const pos = bench ? 'BN' : h && a ? (hp === ap ? hp : `${hp}/${ap}`) : hp || ap;
    rows.push({ pos, home: h ?? empty, away: a ?? empty });
  }
  return rows;
}

export function applyLineupsToDetail(view: MatchupDetailView, live: LiveData): MatchupDetailView {
  if (live.week !== view.week || view.phase === 'final') return view;
  const homeStarters = startersOf(live.franchises[view.home.franchiseId]);
  const awayStarters = startersOf(live.franchises[view.away.franchiseId]);
  if (!homeStarters && !awayStarters) return view;

  const pre = view.phase === 'pre';
  const points = (p: BoxPlayerView) =>
    pre ? Number(p.proj.replace(/[^\d.-]/g, '')) || 0 : (p.ptsExact ?? (Number(p.pts) || 0));
  const order = (a: BoxPlayerView, b: BoxPlayerView) =>
    positionRank(a.live?.position ?? '') - positionRank(b.live?.position ?? '') || points(b) - points(a);

  const split = (side: 'home' | 'away', starters: Set<string> | null) => {
    const all = [...view.starters, ...view.bench].map((r) => r[side]).filter((p) => p.live);
    if (!starters) {
      return {
        starters: view.starters.map((r) => r[side]).filter((p) => p.name),
        bench: view.bench.map((r) => r[side]).filter((p) => p.name),
      };
    }
    return {
      starters: all.filter((p) => starters.has(p.live!.id)).sort(order),
      bench: all.filter((p) => !starters.has(p.live!.id)).sort(order),
    };
  };
  const home = split('home', homeStarters);
  const away = split('away', awayStarters);

  const next: MatchupDetailView = {
    ...view,
    starters: pairRows(home.starters, away.starters, false),
    bench: pairRows(home.bench, away.bench, true),
  };
  if (pre) {
    const h = preSide(view.home, homeStarters);
    const a = preSide(view.away, awayStarters);
    next.home = h?.view ?? view.home;
    next.away = a?.view ?? view.away;
    const [hw, aw] = winPct(next.home.scoreValue, next.away.scoreValue);
    next.home = { ...next.home, win: hw };
    next.away = { ...next.away, win: aw };
    next.bar = hw;
  }
  return next;
}
