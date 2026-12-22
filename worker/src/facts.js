/**
 * The weekly fact sheet: everything worth saying about one week, worked out
 * from the league's stored history (history.js) plus that week's MFL
 * transactions and player names. The AI recap (a later step) writes only from
 * this, so every number in a recap traces back to here.
 *
 * Pure functions: the relay gathers the inputs (relay.js `facts`).
 */

import { list } from './alerts.js';

const r1 = (n) => Math.round(n * 10) / 10;

/**
 * What makes a projection or a salary worth a line: the recap kept quoting
 * them for ordinary misses, so the fact sheet only carries the huge ones.
 */
const BUST_PROJ = 15; // a bust was projected at least this,
const BUST_BY = 12; //   and fell this far short
const BOOM_MIN = 25; // a boom scored at least this,
const BOOM_BY = 18; //   this far over projection
const BUST_SALARY = 200; // salary busts: paid at least this,
const BUST_SALARY_PTS = 5; //   scored at most this
const BARGAIN_SALARY = 10; // bargains: paid at most this,
const BARGAIN_PTS = 25; //   scored at least this
/** A rankings move this big is worth a mention, and a season luck this big makes a turn of luck news. */
const BIG_RANK_MOVE = 3;
const BIG_LUCK = 1;

/** "id:score:starter,…" (hist_teams.players) → [{ id, score, starter }]. */
export function parsePlayers(s) {
  return String(s ?? '')
    .split(',')
    .filter(Boolean)
    .map((p) => {
      const [id, score, starter] = p.split(':');
      return { id, score: Number(score) || 0, starter: starter === '1' };
    });
}

/** Win/loss/tie of a score against another. */
const res = (a, b) => (a > b ? 'W' : a < b ? 'L' : 'T');

/**
 * Each team's games this season up to `week`, in order:
 * { fid: [{ week, opp, pf, pa, result, playoff }] }.
 * `games` are history rows: [season, week, home, homeScore, away, awayScore, kind].
 */
export function seasonLog(games, season, week) {
  const log = {};
  for (const [s, w, h, hs, a, as, kind] of games) {
    if (s !== season || w > week) continue;
    const playoff = kind !== 'regular';
    (log[h] ??= []).push({ week: w, opp: a, pf: hs, pa: as, result: res(hs, as), playoff });
    (log[a] ??= []).push({ week: w, opp: h, pf: as, pa: hs, result: res(as, hs), playoff });
  }
  for (const k of Object.keys(log)) log[k].sort((x, y) => x.week - y.week);
  return log;
}

/** The current run of the same result at the end of a log: { result, n }. */
export function streak(entries) {
  const last = entries.at(-1);
  if (!last) return { result: null, n: 0 };
  let n = 0;
  for (let i = entries.length - 1; i >= 0 && entries[i].result === last.result; i -= 1) n += 1;
  return { result: last.result, n };
}

/**
 * The teams that scored in the top half of a week ("beat the median"), the
 * way victory points count it (lib/mfl/standings.ts): sorted by score, the
 * first scores.length / buckets get the first bucket.
 */
export function topHalf(scores, buckets = 2) {
  const ranked = scores.slice().sort((a, b) => b[1] - a[1]);
  const size = ranked.length / buckets;
  return new Set(ranked.filter((_, i) => i < size).map(([fid]) => fid));
}

/**
 * The league's standings after `week`, in its own order: victory points
 * when the league uses them (`vp`: { start, end, win, tie, buckets }), then
 * head-to-head win %, then points for. The rule book's other tiebreakers
 * (H2H, division and conference record) aren't applied.
 * [{ fid, rank, w, l, t, medW, medL, vp, pf, division, conference }].
 */
export function leagueStandings(log, week, { vp = null, divisionOf = {} } = {}) {
  const byWeek = {};
  for (const [fid, es] of Object.entries(log)) for (const e of es) if (!e.playoff && e.week <= week) (byWeek[e.week] ??= []).push([fid, e.pf]);
  const rows = Object.fromEntries(Object.keys(log).map((fid) => [fid, { fid, w: 0, l: 0, t: 0, medW: 0, medL: 0, vp: 0, pf: 0, ...divisionOf[fid] }]));
  for (const [fid, es] of Object.entries(log)) {
    for (const e of es) {
      if (e.playoff || e.week > week) continue;
      const r = rows[fid];
      r[e.result === 'W' ? 'w' : e.result === 'L' ? 'l' : 't'] += 1;
      r.pf += e.pf;
      if (vp && e.week >= vp.start && e.week <= vp.end) r.vp += e.result === 'W' ? vp.win : e.result === 'T' ? vp.tie : 0;
    }
  }
  if (vp?.buckets?.length) {
    for (const [w, scores] of Object.entries(byWeek)) {
      if (Number(w) < vp.start || Number(w) > vp.end) continue;
      const top = topHalf(scores, vp.buckets.length);
      for (const [fid] of scores) {
        const r = rows[fid];
        if (top.has(fid)) { r.medW += 1; r.vp += vp.buckets[0]; } else r.medL += 1;
      }
    }
  }
  const pct = (r) => (r.w + r.t / 2) / (r.w + r.l + r.t || 1);
  return Object.values(rows)
    .map((r) => ({ ...r, pf: r1(r.pf) }))
    .sort((a, b) => b.vp - a.vp || pct(b) - pct(a) || b.pf - a.pf)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

/**
 * Who's in the playoffs if the season ended now (league-playoff-format):
 * per conference, each division's leader and one wild card (the best team
 * left), the first team out, and which team holds the bye (best in its
 * conference). `rows` from leagueStandings, already in order.
 */
export function playoffPicture(rows, divisionNames = {}) {
  const confs = [...new Set(rows.map((r) => r.conference).filter((c) => c != null))];
  if (!confs.length) return null;
  return confs.map((c) => {
    const inConf = rows.filter((r) => r.conference === c);
    const leaders = [...new Set(inConf.map((r) => r.division))].map((d) => inConf.find((r) => r.division === d));
    const rest = inConf.filter((r) => !leaders.includes(r));
    return {
      leaders: leaders.map((r) => ({ fid: r.fid, division: divisionNames[r.division] ?? r.division })),
      bye: leaders.slice().sort((a, b) => a.rank - b.rank)[0]?.fid,
      wildCard: rest[0]?.fid,
      firstOut: rest[1]?.fid,
    };
  });
}

/**
 * The Rankings tab's power rankings (lib/ratings.ts, keep in step), worked
 * out from weeks 1..n of `weeks`: [{ scores: [[fid, pts]], best: { fid: pts },
 * games: [[a, b]] }]. PWR blends all-play win % 40%, last 3 weeks' scoring
 * 25%, points for 20% and lineup efficiency 15% as z-scores; LUCK is actual
 * wins minus all-play expected wins.
 * { fid: { rank, pwr, luck, allPlay } }.
 */
export function powerRankings(weeks) {
  const t = {};
  const get = (fid) => (t[fid] ??= { pf: 0, pp: 0, wins: 0, games: 0, apW: 0, apL: 0, apT: 0, scores: [] });
  for (const wk of weeks) {
    for (const [fid, pts] of wk.scores) {
      const x = get(fid);
      x.pf += pts;
      x.pp += wk.best?.[fid] ?? pts;
      x.scores.push(pts);
      for (const [o, op] of wk.scores) {
        if (o === fid) continue;
        if (pts > op) x.apW += 1; else if (pts < op) x.apL += 1; else x.apT += 1;
      }
    }
    const pts = Object.fromEntries(wk.scores);
    for (const [a, b] of wk.games) {
      const ta = get(a), tb = get(b);
      ta.games += 1; tb.games += 1;
      if (pts[a] > pts[b]) ta.wins += 1;
      else if (pts[b] > pts[a]) tb.wins += 1;
      else { ta.wins += 0.5; tb.wins += 0.5; }
    }
  }
  const ids = Object.keys(t);
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
  const sd = (xs) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))) || 1; };
  const inputs = ids.map((id) => {
    const x = t[id];
    const ap = x.apW + x.apL + x.apT;
    return { id, allPlay: ap ? (x.apW + x.apT / 2) / ap : 0, last3: mean(x.scores.slice(-3)), pf: x.pf, eff: x.pp ? x.pf / x.pp : 0 };
  });
  const z = (k) => { const xs = inputs.map((i) => i[k]); const m = mean(xs), s = sd(xs); return (v) => (v - m) / s; };
  const [zA, zL, zP, zE] = [z('allPlay'), z('last3'), z('pf'), z('eff')];
  const pwr = Object.fromEntries(inputs.map((i) => [i.id, Math.max(0, Math.min(100, Math.round(50 + 15 * (0.4 * zA(i.allPlay) + 0.25 * zL(i.last3) + 0.2 * zP(i.pf) + 0.15 * zE(i.eff)))))]));
  const order = ids.slice().sort((a, b) => pwr[b] - pwr[a] || t[b].pf - t[a].pf);
  return Object.fromEntries(order.map((id, i) => {
    const x = t[id];
    const ap = x.apW + x.apL + x.apT;
    const apPct = ap ? (x.apW + x.apT / 2) / ap : 0;
    return [id, { rank: i + 1, pwr: pwr[id], luck: r1(x.wins - apPct * x.games), allPlay: `${x.apW}-${x.apL}${x.apT ? `-${x.apT}` : ''}` }];
  }));
}

/**
 * The bench player who would have added the most over a starter at his
 * position: { bench, starter, gain } or null. `pos` maps player id → position.
 */
export function benchMiss(players, pos) {
  let worst = null;
  for (const b of players.filter((p) => !p.starter && pos[p.id])) {
    const same = players.filter((s) => s.starter && pos[s.id] === pos[b.id]);
    if (!same.length) continue;
    const low = same.reduce((a, s) => (s.score < a.score ? s : a));
    const gain = r1(b.score - low.score);
    if (gain > 0 && (!worst || gain > worst.gain)) worst = { bench: b.id, starter: low.id, gain };
  }
  return worst;
}

/**
 * The most points a roster could have scored with the same number of
 * starters, inside the league's position limits ({ QB: [min, max], … }):
 * fill each position's minimum with its best players, then the rest with
 * the best players left whose position still has room.
 */
export function bestLineup(players, pos, limits) {
  const n = players.filter((p) => p.starter).length;
  const pool = players.filter((p) => limits[pos[p.id]]).sort((a, b) => b.score - a.score);
  const used = new Set();
  const count = {};
  let total = 0;
  const take = (p) => { used.add(p.id); count[pos[p.id]] = (count[pos[p.id]] ?? 0) + 1; total += p.score; };
  for (const [ps, [min]] of Object.entries(limits)) pool.filter((p) => pos[p.id] === ps).slice(0, min).forEach(take);
  for (const p of pool) {
    if (used.size >= n) break;
    if (!used.has(p.id) && (count[pos[p.id]] ?? 0) < limits[pos[p.id]][1]) take(p);
  }
  return r1(total);
}

/** One team's all-time head-to-head with another, before (season, week). */
function series(games, a, b, season, week) {
  let w = 0, l = 0, t = 0;
  for (const [s, wk, h, hs, aw, as] of games) {
    if (s > season || (s === season && wk >= week)) continue;
    if (h === a && aw === b) { const r = res(hs, as); r === 'W' ? w++ : r === 'L' ? l++ : t++; }
    else if (h === b && aw === a) { const r = res(as, hs); r === 'W' ? w++ : r === 'L' ? l++ : t++; }
  }
  return { w, l, t };
}

/** A game as one line for the writer: "Team 120.5, Team 99.1". */
const scoreLine = (team, h, hs, a, as) => (hs >= as ? `${team(h)} ${r1(hs)}, ${team(a)} ${r1(as)}` : `${team(a)} ${r1(as)}, ${team(h)} ${r1(hs)}`);

/** A past playoff game's round, from its season's last regular week. */
const pastRound = (history, s, w, kind) => roundName(w - (history.seasons?.[s]?.regEnd || 14), kind);

/**
 * Two teams' meetings before (season, week): this season's games and every
 * earlier postseason game between them, newest first.
 */
export function headToHead(history, a, b, season, week, team) {
  const thisSeason = [];
  const playoffs = [];
  for (const [s, w, h, hs, aw, as, kind] of history.games) {
    if (!((h === a && aw === b) || (h === b && aw === a))) continue;
    if (s > season || (s === season && w >= week)) continue;
    const winner = hs === as ? 'tie' : team(hs > as ? h : aw);
    if (s === season) thisSeason.push({ week: w, winner, score: scoreLine(team, h, hs, aw, as) });
    else if (kind !== 'regular') playoffs.push({ season: s, round: pastRound(history, s, w, kind), winner, score: scoreLine(team, h, hs, aw, as) });
  }
  return { thisSeason, playoffs: playoffs.reverse() };
}

/**
 * One team's postseason past, before this season: trips, record in title
 * bracket games, titles, and how each trip ended, newest first.
 */
export function postseasonHistory(history, fid, season, team) {
  const seasons = history.seasons ?? {};
  const bySeason = {};
  for (const [s, w, h, hs, a, as, kind] of history.games) {
    if (s >= season || kind === 'regular' || (h !== fid && a !== fid)) continue;
    const mine = h === fid ? hs : as, theirs = h === fid ? as : hs;
    (bySeason[s] ??= []).push({ w, kind, result: res(mine, theirs), opp: h === fid ? a : h, score: scoreLine(team, h, hs, a, as) });
  }
  let w = 0, l = 0;
  const trips = Object.keys(bySeason).map(Number).sort((x, y) => y - x).map((s) => {
    const games = bySeason[s].sort((x, y) => x.w - y.w);
    for (const g of games) if (g.kind === 'Playoffs') g.result === 'W' ? w++ : g.result === 'L' ? l++ : null;
    const last = games.at(-1);
    const round = pastRound(history, s, last.w, last.kind);
    const finish = seasons[s]?.champion === fid ? 'champion'
      : seasons[s]?.runnerUp === fid ? 'lost the championship'
      : /3rd/i.test(last.kind) ? (last.result === 'W' ? 'won the 3rd place game' : 'lost the 3rd place game')
      : last.result === 'L' ? `lost in the ${round.toLowerCase()}` : round;
    const byeFirst = games[0].w - (seasons[s]?.regEnd || 14) > 1;
    return { season: s, finish, ...(byeFirst && { bye: true }), games: games.map((g) => `${pastRound(history, s, g.w, g.kind)}: ${g.result} vs ${team(g.opp)} (${g.score})`) };
  });
  const titles = Object.entries(seasons).filter(([y, x]) => Number(y) < season && x.champion === fid).map(([y]) => Number(y));
  return {
    team: team(fid),
    playoffTrips: trips.length,
    playoffRecord: `${w}-${l}`,
    titles: titles.length ? titles : 'none',
    trips: trips.length ? trips : 'never made the playoffs before',
  };
}

/**
 * Highest and lowest single-game scores before this week, league-wide and per
 * team, from every stored game: { league: { high, low }, team: { fid: { high, low } } }.
 */
function priorRecords(games, season, week) {
  const league = { high: -Infinity, low: Infinity };
  const team = {};
  const see = (fid, pts) => {
    league.high = Math.max(league.high, pts);
    league.low = Math.min(league.low, pts);
    const t = (team[fid] ??= { high: -Infinity, low: Infinity });
    t.high = Math.max(t.high, pts);
    t.low = Math.min(t.low, pts);
  };
  for (const [s, w, h, hs, a, as] of games) {
    if (s > season || (s === season && w >= week)) continue;
    see(h, hs);
    see(a, as);
  }
  return { league, team };
}

/**
 * The week's moves from a `transactions` export:
 * { trades: [{ a, b, aGave, bGave }], adds: [{ fid, player, bid, dropped }], drops: [{ fid, player }] }.
 * Only moves made after `from` and up to `to` (unix seconds) count, when given.
 * Draft picks stay as MFL writes them (FP_0003_2027_2 = 0003's 2027 2nd).
 */
export function readMoves(transactions, { from = -Infinity, to = Infinity } = {}) {
  const trades = [];
  const adds = [];
  const drops = [];
  for (const t of list(transactions?.transactions?.transaction)) {
    const at = Number(t.timestamp);
    if (at && (at <= from || at > to)) continue;
    const ids = (s) => String(s ?? '').split(',').filter(Boolean);
    if (t.type === 'TRADE') {
      const aGave = ids(t.franchise1_gave_up), bGave = ids(t.franchise2_gave_up);
      // One side giving nothing isn't a trade (commissioner roster moves show up this way).
      if (aGave.length && bGave.length) trades.push({ a: t.franchise, b: t.franchise2, aGave, bGave });
    } else if (t.type === 'BBID_WAIVER') {
      const [add = '', amount = '', drop = ''] = String(t.transaction ?? '').split('|');
      for (const player of ids(add)) adds.push({ fid: t.franchise, player, bid: Number(amount) || 0, dropped: ids(drop) });
    } else if (t.type === 'FREE_AGENT') {
      // Plain drops ("|id,"); the league adds players only through waivers.
      const [, drop = ''] = String(t.transaction ?? '').split('|');
      for (const player of ids(drop)) drops.push({ fid: t.franchise, player });
    }
  }
  return { trades, adds, drops };
}

/**
 * "FP_0003_2027_2" → "0003's 2027 round 2 pick"; "DP_2_10" (this season's
 * rookie draft, zero-based round and pick) → "a 2026 rookie pick (3.11)";
 * player ids stay ids.
 */
function asset(id, players, team, season) {
  const pick = /^FP_(\d{4})_(\d{4})_(\d+)$/.exec(id);
  if (pick) return `${possessive(team(pick[1]))} ${pick[2]} round ${pick[3]} pick`;
  const draft = /^DP_(\d+)_(\d+)$/.exec(id);
  if (draft) return `a ${season} rookie pick (${Number(draft[1]) + 1}.${String(Number(draft[2]) + 1).padStart(2, '0')})`;
  return players[id] ? playerLabel(players[id]) : `player ${id}`;
}

const possessive = (name) => (name.endsWith('s') ? `${name}'` : `${name}'s`);

const playerLabel = (p) => `${p.name} (${[p.pos, p.team].filter(Boolean).join(', ')})`;

/**
 * A playoff week's round, from how many weeks past the regular season it is
 * (league-playoff-format: 6 teams, wild card, semifinals, final and a 3rd
 * place game). `kind` is MFL's bracket name for the game.
 */
export function roundName(n, kind = 'Playoffs') {
  if (/3rd/i.test(kind)) return '3rd place game';
  return ['', 'Wild card round', 'Semifinals', 'Championship'][n] ?? 'Playoffs';
}

/**
 * Where the playoffs stand after a playoff week: who had the bye, who's out,
 * who's left, the next round's games and, after the final, the champion.
 * The bracket is fixed: each conference's bye team plays the winner of its
 * conference's wild card game; the semifinal winners play for the title and
 * the losers for 3rd. `thisWeek` are history rows for the week.
 */
export function playoffBracket({ week, regEnd, thisWeek, log, shape, divisionNames = {}, team }) {
  const n = week - regEnd;
  const final = leagueStandings(log, regEnd, shape);
  const picture = playoffPicture(final, divisionNames) ?? [];
  const confOf = Object.fromEntries(final.map((r) => [r.fid, r.conference]));
  const games = thisWeek.map(([, , h, hs, a, as, kind]) => {
    const [w, l] = hs >= as ? [h, a] : [a, h];
    return { w, l, kind, title: kind === 'Playoffs' };
  });
  const main = games.filter((g) => g.title);
  const facts = {};
  const nextPairs = [];
  if (n === 1) {
    const byes = picture.map((c) => c.bye).filter(Boolean);
    facts.byes = byes.map(team);
    for (const b of byes) {
      const g = main.find((x) => confOf[x.w] != null && confOf[x.w] === confOf[b]);
      if (g) nextPairs.push([b, g.w, 'Semifinal']);
    }
  }
  if (n === 2 && main.length === 2) {
    nextPairs.push([main[0].w, main[1].w, 'Championship'], [main[0].l, main[1].l, '3rd place game']);
  }
  if (n < 3) facts.eliminated = main.map((g) => team(g.l));
  if (n < 3) facts.stillAlive = [...new Set([...(facts.byes ?? []), ...main.map((g) => team(g.w))])];
  const title = n >= 3 && main[0];
  const third = games.find((g) => /3rd/i.test(g.kind));
  if (title) Object.assign(facts, { champion: team(title.w), runnerUp: team(title.l) });
  if (third) facts.thirdPlace = team(third.w);
  const round = roundName(n);
  const note = 'Playoff week: these are the playoff games (losers of "Playoffs" games are eliminated; ' +
    'a "3rd place game" is for 3rd). Teams not in results are on a bye or their season is over: don\'t roast them for not playing. ' +
    (n >= 3 ? 'This was the final week: crown the champion.' : 'nextWeek is the next round.');
  return { round, note, facts, nextPairs };
}

/**
 * The fact sheet for one week.
 *
 * - `history`: { games: [[season, week, home, hs, away, as, kind]] } — every stored game.
 * - `teams`: { fid: { week: playersString } } for this season (hist_teams), at least this week.
 * - `names`: { fid: team name } this season.
 * - `players`: { id: { name, pos, team } } for everyone named below.
 * - `moves`: readMoves() of this week's transactions.
 * - `next`: [[home, away]] next week's games, or [] after the last week.
 * - `regEnd`: last regular season week.
 * - `injuries`: { id: "Out (Ankle)" } from MFL's injury report for this week.
 * - `projections`: { id: points } MFL projected this week.
 * - `playing`: NFL teams with a game this week (to spot starters on a bye), or null.
 * - `salaries`: { id: salary } from the current rosters.
 * - `limits`: starting lineup position limits { QB: [min, max], … }.
 * - `seasonMoves`: [{ week, trades, adds, drops }] for every week so far.
 * - `futurePicks`: [{ owner, year, round, of }] every future pick as owned now, or null.
 * - `complete`: every earlier season is stored. Until then, nothing claims
 *   "all-time" or "league history", since it would be wrong.
 */
export function buildFacts({ season, week, history, teams, names, players, moves, next = [], regEnd = 14, injuries = {}, projections = {}, playing = null, salaries = {}, limits = null, seasonMoves = [], futurePicks = null, complete = true, vp = null, divisionOf = {}, divisionNames = {}, optPts = {} }) {
  const team = (fid) => names[fid] ?? `Team ${fid}`;
  const pos = Object.fromEntries(Object.entries(players).map(([id, p]) => [id, p.pos]));
  const log = seasonLog(history.games, season, week);
  const thisWeek = history.games.filter(([s, w]) => s === season && w === week);
  const scores = thisWeek.flatMap(([, , h, hs, a, as]) => [[h, hs], [a, as]]);
  const prior = priorRecords(history.games, season, week);

  // Victory points this week: the win, plus a top-half score.
  const vpWeek = vp && week >= vp.start && week <= vp.end && vp.buckets?.length;
  const top = vpWeek ? topHalf(scores, vp.buckets.length) : null;
  const vpLine = (fid, result) => {
    const won = result === 'W', half = top.has(fid);
    const n = (won ? vp.win : result === 'T' ? vp.tie : 0) + (half ? vp.buckets[0] : 0);
    const why = won && half ? 'win + top-half score' : won ? 'win, bottom-half score' : half ? 'lost, but top-half score' : 'lost and bottom-half score';
    return `${team(fid)} ${n} VP (${why})`;
  };

  // Results, closest to most lopsided.
  const results = thisWeek
    .map(([, , h, hs, a, as, kind]) => {
      const [wid, ws, lid, ls] = hs >= as ? [h, hs, a, as] : [a, as, h, hs];
      const s = series(history.games, wid, lid, season, week);
      return {
        winner: team(wid), loser: team(lid), score: `${r1(ws)}–${r1(ls)}`, margin: r1(ws - ls), tie: hs === as,
        playoff: kind !== 'regular' ? kind : undefined,
        ...(kind !== 'regular' && { round: roundName(week - regEnd, kind) }),
        seriesBefore: complete ? `${team(wid)} ${s.w}-${s.l}${s.t ? `-${s.t}` : ''} all-time vs ${team(lid)}` : undefined,
        ...(vpWeek && kind === 'regular' && { victoryPoints: `${vpLine(wid, hs === as ? 'T' : 'W')}; ${vpLine(lid, hs === as ? 'T' : 'L')}` }),
      };
    })
    .sort((a, b) => a.margin - b.margin);

  // High and low, and wins that only happened because of the schedule.
  const sorted = scores.slice().sort((a, b) => b[1] - a[1]);
  const allPlay = Object.fromEntries(scores.map(([fid, pts]) => [fid, scores.filter(([o, p]) => o !== fid && p < pts).length]));
  const n = scores.length - 1;
  const outcome = Object.fromEntries(scores.map(([fid]) => [fid, log[fid]?.find((e) => e.week === week)?.result]));
  const unlucky = scores.filter(([fid]) => outcome[fid] === 'L' && allPlay[fid] >= Math.ceil(n * 0.6))
    .map(([fid, pts]) => ({ team: team(fid), score: r1(pts), wouldHaveBeaten: `${allPlay[fid]} of ${n}` }));
  const lucky = scores.filter(([fid]) => outcome[fid] === 'W' && allPlay[fid] <= Math.floor(n * 0.4))
    .map(([fid, pts]) => ({ team: team(fid), score: r1(pts), wouldHaveBeaten: `${allPlay[fid]} of ${n}` }));

  // Records broken this week.
  const records = [];
  for (const [fid, pts] of complete ? scores : []) {
    if (pts > prior.league.high) records.push(`${team(fid)} scored ${r1(pts)}, the highest score in league history (old mark ${r1(prior.league.high)})`);
    else if (prior.team[fid] && pts > prior.team[fid].high) records.push(`${team(fid)} scored ${r1(pts)}, a franchise record (old mark ${r1(prior.team[fid].high)})`);
    if (pts < prior.league.low) records.push(`${team(fid)} scored ${r1(pts)}, the lowest score in league history (old mark ${r1(prior.league.low)})`);
    else if (prior.team[fid] && pts < prior.team[fid].low) records.push(`${team(fid)} scored ${r1(pts)}, a franchise low (old mark ${r1(prior.team[fid].low)})`);
  }

  // Players: the week's best starters, bench points that stayed on the bench.
  // Only teams with a game this week: in the playoffs most teams are done.
  const playing_ = new Set(scores.map(([fid]) => fid));
  const rosters = Object.fromEntries(Object.entries(teams).filter(([fid]) => playing_.has(fid)).map(([fid, weeks]) => [fid, parsePlayers(weeks[week])]));
  const starters = Object.entries(rosters).flatMap(([fid, ps]) => ps.filter((p) => p.starter).map((p) => ({ fid, ...p })));
  const topPlayers = starters.sort((a, b) => b.score - a.score).slice(0, 5)
    .map((p) => ({ player: players[p.id] ? playerLabel(players[p.id]) : `player ${p.id}`, team: team(p.fid), points: r1(p.score) }));
  const proj = (id) => (projections[id] != null ? { projected: r1(projections[id]) } : {});
  const duds = starters.filter((p) => players[p.id] && p.score <= 3).sort((a, b) => a.score - b.score).slice(0, 5)
    .map((p) => ({ player: playerLabel(players[p.id]), team: team(p.fid), points: r1(p.score) }));
  // Only the huge misses against projection are worth a line.
  const vsProj = (p) => p.score - projections[p.id];
  const hasProj = (p) => players[p.id] && projections[p.id] != null;
  const bigBusts = starters.filter((p) => hasProj(p) && projections[p.id] >= BUST_PROJ && vsProj(p) <= -BUST_BY)
    .sort((a, b) => vsProj(a) - vsProj(b)).slice(0, 2)
    .map((p) => ({ player: playerLabel(players[p.id]), team: team(p.fid), points: r1(p.score), ...proj(p.id) }));
  const bigBooms = starters.filter((p) => hasProj(p) && p.score >= BOOM_MIN && vsProj(p) >= BOOM_BY)
    .sort((a, b) => vsProj(b) - vsProj(a)).slice(0, 2)
    .map((p) => ({ player: playerLabel(players[p.id]), team: team(p.fid), points: r1(p.score), ...proj(p.id) }));
  const benchMisses = Object.entries(rosters)
    .map(([fid, ps]) => ({ fid, miss: benchMiss(ps, pos) }))
    .filter((x) => x.miss && x.miss.gain >= 5)
    .sort((a, b) => b.miss.gain - a.miss.gain)
    .map(({ fid, miss }) => ({
      team: team(fid),
      benched: players[miss.bench] ? playerLabel(players[miss.bench]) : `player ${miss.bench}`,
      benchedPoints: r1(rosters[fid].find((p) => p.id === miss.bench)?.score ?? 0),
      ...(projections[miss.bench] != null && { benchedProjected: r1(projections[miss.bench]) }),
      started: players[miss.starter] ? playerLabel(players[miss.starter]) : `player ${miss.starter}`,
      startedPoints: r1(rosters[fid].find((p) => p.id === miss.starter)?.score ?? 0),
      ...(projections[miss.starter] != null && { startedProjected: r1(projections[miss.starter]) }),
      pointsLeft: miss.gain,
      // Would starting him have flipped the result?
      costTheGame: outcome[fid] === 'L' && (() => {
        const g = thisWeek.find(([, , h, , a]) => h === fid || a === fid);
        if (!g) return false;
        const [mine, theirs] = g[2] === fid ? [g[3], g[5]] : [g[5], g[3]];
        return mine + miss.gain > theirs;
      })(),
    }));

  // Streaks of 3 or more, and standings moves.
  const streaks = Object.entries(log)
    .map(([fid, es]) => ({ fid, ...streak(es) }))
    .filter((s) => s.n >= 3 && s.result !== 'T')
    .map((s) => `${team(s.fid)} has ${s.result === 'W' ? 'won' : 'lost'} ${s.n} straight`);
  const shape = { vp, divisionOf };
  const now = leagueStandings(log, Math.min(week, regEnd), shape);
  const before = Object.fromEntries(leagueStandings(log, Math.min(week - 1, regEnd), shape).map((r) => [r.fid, r.rank]));
  const usesVp = now.some((r) => r.vp > 0);
  const rec = (r) => `${r.w}-${r.l}${r.t ? `-${r.t}` : ''}`;
  const standings = now.map((r) => ({
    rank: r.rank, team: team(r.fid),
    ...(r.division != null && { division: divisionNames[r.division] ?? r.division }),
    ...(usesVp && { victoryPoints: r.vp }),
    record: rec(r),
    ...(usesVp && { medianRecord: `${r.medW}-${r.medL}` }),
    pointsFor: r.pf,
    move: week > 1 && before[r.fid] ? before[r.fid] - r.rank : 0,
  }));
  const standingOf = Object.fromEntries(now.map((r) => [r.fid, r]));
  const brief = (fid) => { const r = standingOf[fid]; return r ? `${team(fid)} (${usesVp ? `${r.vp} VP, ` : ''}${rec(r)})` : team(fid); };
  const picture = week <= regEnd ? playoffPicture(now, divisionNames) : null;
  const playoffPictureOut = picture && picture.map((c) => ({
    divisionLeaders: c.leaders.map((l) => `${brief(l.fid)} leads ${l.division}`),
    bye: c.bye && brief(c.bye),
    wildCard: c.wildCard && brief(c.wildCard),
    firstOut: c.firstOut && brief(c.firstOut),
  }));

  // How a player a team just got was used this week, with his injury status.
  const usage = (fid, id) => {
    const p = rosters[fid]?.find((x) => x.id === id);
    const hurt = injuries[id] ? ` (injury report: ${injuries[id]})` : '';
    if (!p) return `not in ${possessive(team(fid))} lineup or on their bench this week${hurt}`;
    return `${p.starter ? 'started' : 'on the bench'} for ${team(fid)}, ${r1(p.score)} points${hurt}`;
  };
  const trades = moves.trades.map((t) => ({
    teams: [team(t.a), team(t.b)],
    [`${team(t.a)} gave`]: t.aGave.map((id) => asset(id, players, team, season)),
    [`${team(t.b)} gave`]: t.bGave.map((id) => asset(id, players, team, season)),
    thisWeek: [
      ...t.aGave.filter((id) => players[id]).map((id) => `${playerLabel(players[id])}: ${usage(t.b, id)}`),
      ...t.bGave.filter((id) => players[id]).map((id) => `${playerLabel(players[id])}: ${usage(t.a, id)}`),
    ],
  }));
  // Starters who were on the injury report as out, and what they scored.
  const injuredStarters = starters
    .filter((p) => players[p.id] && /^(out|ir|doubtful|suspended)/i.test(injuries[p.id] ?? ''))
    .map((p) => ({ team: team(p.fid), player: playerLabel(players[p.id]), injury: injuries[p.id], points: r1(p.score) }));
  const waivers = moves.adds
    .sort((a, b) => b.bid - a.bid)
    .map((a) => ({
      team: team(a.fid), added: asset(a.player, players, team, season), bid: a.bid, dropped: a.dropped.map((id) => asset(id, players, team, season)),
      ...(a.bid >= 10 && players[a.player] && { thisWeek: usage(a.fid, a.player) }),
    }));

  // Starters whose NFL team had no game.
  const byeStarters = playing
    ? starters.filter((p) => players[p.id]?.team && players[p.id].team !== 'FA' && !playing.includes(players[p.id].team))
      .map((p) => ({ team: team(p.fid), player: playerLabel(players[p.id]), points: r1(p.score) }))
    : [];

  // Who each team plays this week.
  const opponent = {};
  for (const [, , h, , a] of thisWeek) { opponent[h] = a; opponent[a] = h; }
  const label = (id) => (players[id] ? playerLabel(players[id]) : `player ${id}`);
  const isPlayer = (id) => /^\d+$/.test(id);

  // Revenge: a player scoring 15+ against a team that traded him away this season.
  const tradedAway = {};
  for (const m of seasonMoves) for (const t of m.trades) {
    for (const id of t.aGave) (tradedAway[id] ??= []).push({ fid: t.a, week: m.week });
    for (const id of t.bGave) (tradedAway[id] ??= []).push({ fid: t.b, week: m.week });
  }
  const revenge = starters
    .filter((p) => p.score >= 15 && (tradedAway[p.id] ?? []).some((x) => x.fid === opponent[p.fid]))
    .map((p) => ({ player: label(p.id), scoredFor: team(p.fid), against: team(opponent[p.fid]), points: r1(p.score), tradedAwayInWeek: tradedAway[p.id].find((x) => x.fid === opponent[p.fid]).week }));

  // Trade scoreboards: points each side's new players scored as starters for them since the trade.
  const startedFor = (fid, id, from) => {
    let n = 0;
    for (let w = from; w <= week; w += 1) {
      const p = parsePlayers(teams[fid]?.[w]).find((x) => x.id === id);
      if (p?.starter) n += p.score;
    }
    return n;
  };
  const tradeScoreboard = seasonMoves.flatMap((m) => m.trades.map((t) => ({ week: m.week, t })))
    .filter(({ t }) => [...t.aGave, ...t.bGave].some(isPlayer))
    .slice(-8)
    .map(({ week: w, t }) => ({
      week: w,
      sides: [[t.b, t.aGave], [t.a, t.bGave]].map(([fid, got]) => ({
        team: team(fid),
        got: got.map((id) => asset(id, players, team, season)),
        startedPointsSince: r1(got.filter(isPlayer).reduce((n, id) => n + startedFor(fid, id, w), 0)),
      })),
    }));

  // Salaries: expensive starters who did nothing, cheap ones who went off.
  const paid = (p) => salaries[p.id] ?? 0;
  const salaryBusts = starters.filter((p) => players[p.id] && paid(p) >= BUST_SALARY && p.score <= BUST_SALARY_PTS)
    .sort((a, b) => paid(b) - paid(a)).slice(0, 2)
    .map((p) => ({ team: team(p.fid), player: label(p.id), salary: `$${r1(paid(p))}`, points: r1(p.score) }));
  const bargains = starters.filter((p) => players[p.id] && salaries[p.id] && paid(p) <= BARGAIN_SALARY && p.score >= BARGAIN_PTS)
    .sort((a, b) => b.score - a.score).slice(0, 2)
    .map((p) => ({ team: team(p.fid), player: label(p.id), salary: `$${r1(paid(p))}`, points: r1(p.score) }));

  // Best possible lineups: who left 15+ on the bench, and whether it would have won.
  const scoreOf = Object.fromEntries(scores);
  const bestLineups = limits
    ? Object.entries(rosters).filter(([fid]) => fid in scoreOf).map(([fid, ps]) => {
      const best = bestLineup(ps, pos, limits);
      return { fid, best, left: r1(best - scoreOf[fid]) };
    }).filter((x) => x.left >= 15).sort((a, b) => b.left - a.left).map((x) => ({
      team: team(x.fid), scored: r1(scoreOf[x.fid]), bestPossible: x.best, pointsLeft: x.left,
      ...(outcome[x.fid] === 'L' && { bestWouldHaveWon: x.best > (scoreOf[opponent[x.fid]] ?? Infinity) }),
    }))
    : [];

  // The Rankings tab (power rank, its move this week, luck), as the app works it out.
  const rankWeek = (w) => {
    const ws = history.games.filter(([s, gw, , , , , kind]) => s === season && gw === w && kind === 'regular');
    const sc = ws.flatMap(([, , h, hs, a, as]) => [[h, hs], [a, as]]);
    const best = {};
    for (const [fid, pts] of sc) {
      const ps = parsePlayers(teams[fid]?.[w]);
      best[fid] = optPts[w]?.[fid] ?? (limits && ps.length ? Math.max(pts, bestLineup(ps, pos, limits)) : pts);
    }
    return { scores: sc, best, games: ws.map(([, , h, , a]) => [h, a]) };
  };
  const last = Math.min(week, regEnd);
  const rankWeeks = [];
  for (let w = 1; w <= last; w += 1) rankWeeks.push(rankWeek(w));
  const ranks = last >= 1 ? powerRankings(rankWeeks) : {};
  const ranksBefore = last >= 2 ? powerRankings(rankWeeks.slice(0, -1)) : {};
  const signed = (n) => (n > 0 ? `+${n}` : `${n}`);
  const ranked = Object.entries(ranks).sort((a, b) => a[1].rank - b[1].rank);
  const rankRows = ranked.map(([fid, r]) => ({
    rank: r.rank, team: team(fid), move: ranksBefore[fid] ? ranksBefore[fid].rank - r.rank : 0, pwr: r.pwr,
    allPlayRecord: r.allPlay, luck: signed(r.luck),
  }));
  const luckLine = ([fid, r]) => `${team(fid)}: luck ${signed(r.luck)} (all-play ${r.allPlay})`;
  // Luck turning: a lucky team that finally lost with a top-half score, or an
  // unlucky one that finally won with a bottom-half score. One or two weeks of luck is noise.
  const luckTurns = week >= 4 && week <= regEnd ? Object.entries(ranksBefore).flatMap(([fid, b]) => {
    const was = b.luck, nowLuck = ranks[fid]?.luck;
    const beat = allPlay[fid];
    if (was >= BIG_LUCK && outcome[fid] === 'L' && beat >= Math.ceil(n / 2)) {
      return [`${team(fid)} had been lucky (${signed(was)} wins) and finally caught a bad break: lost while outscoring ${beat} of ${n} teams; luck now ${signed(nowLuck)}`];
    }
    if (was <= -BIG_LUCK && outcome[fid] === 'W' && beat < Math.ceil(n / 2)) {
      return [`${team(fid)} had been unlucky (${signed(was)} wins) and finally stole one: won while outscoring only ${beat} of ${n} teams; luck now ${signed(nowLuck)}`];
    }
    return [];
  }) : [];
  const rankings = week >= 2 && week <= regEnd ? {
    note: 'The app\'s Rankings tab. PWR (0-100, 50 = average) blends all-play record, last 3 weeks of scoring, points for and lineup efficiency. ' +
      'move = places gained (+) or lost (-) since last week. luck = actual wins minus the wins the all-play record expects (+ lucky, - unlucky).',
    bigMoves: rankRows.filter((r) => Math.abs(r.move) >= BIG_RANK_MOVE).map((r) => `${r.team} ${r.move > 0 ? 'up' : 'down'} ${Math.abs(r.move)} to #${r.rank} in the power rankings`),
    luckTurns,
    luckiest: ranked.filter(([, r]) => r.luck >= BIG_LUCK).sort((a, b) => b[1].luck - a[1].luck).slice(0, 2).map(luckLine),
    unluckiest: ranked.filter(([, r]) => r.luck <= -BIG_LUCK).sort((a, b) => a[1].luck - b[1].luck).slice(0, 2).map(luckLine),
    table: rankRows,
  } : null;

  // Players a team dropped this season who scored 15+ as a starter for someone else this week.
  const droppedBy = {};
  for (const m of seasonMoves) {
    for (const a of m.adds) for (const id of a.dropped) (droppedBy[id] ??= []).push({ fid: a.fid, week: m.week });
    for (const d of m.drops ?? []) (droppedBy[d.player] ??= []).push({ fid: d.fid, week: m.week });
  }
  const droppedAndWentOff = starters
    .filter((p) => p.score >= 15 && (droppedBy[p.id] ?? []).some((d) => d.fid !== p.fid))
    .map((p) => {
      const d = droppedBy[p.id].filter((x) => x.fid !== p.fid).at(-1);
      return { player: label(p.id), droppedBy: team(d.fid), dropped: d.week === 1 ? 'in the offseason or week 1' : `in week ${d.week}`, nowStartingFor: team(p.fid), points: r1(p.score) };
    });

  // Future firsts and seconds that changed hands: who owns whose.
  const draftPicks = futurePicks && (() => {
    const top = futurePicks.filter((p) => p.round <= 2).sort((a, b) => a.year - b.year || a.round - b.round);
    const name = (p) => `${p.year} round ${p.round}`;
    return Object.keys(names).map((fid) => {
      const rec = standings.find((r) => r.team === team(fid))?.record;
      const got = top.filter((p) => p.owner === fid && p.of !== fid).map((p) => `${possessive(team(p.of))} ${name(p)}`);
      const gone = top.filter((p) => p.of === fid && p.owner !== fid).map((p) => `${name(p)} (owned by ${team(p.owner)})`);
      return got.length || gone.length ? { team: team(fid), record: rec, ownsOthers: got, ownPicksTraded: gone } : null;
    }).filter(Boolean);
  })();

  // Rebuilding teams: a losing record, and selling. They own more of other
  // teams' firsts and seconds than they've traded away of their own, or they
  // sent players out for picks this season. Losing their side of a trade's
  // scoreboard is the plan, not news.
  const isPick = (id) => !/^\d+$/.test(id);
  const soldForPicks = new Set(seasonMoves.flatMap((m) => m.trades.flatMap((t) => [
    ...(t.aGave.some((id) => !isPick(id)) && t.bGave.some(isPick) ? [t.a] : []),
    ...(t.bGave.some((id) => !isPick(id)) && t.aGave.some(isPick) ? [t.b] : []),
  ])));
  const rebuilding = new Set(Object.keys(names).filter((fid) => {
    const r = standingOf[fid];
    if (!r || r.w + r.t / 2 >= (r.w + r.l + r.t) / 2) return false;
    const top = (futurePicks ?? []).filter((p) => p.round <= 2);
    const net = top.filter((p) => p.owner === fid && p.of !== fid).length - top.filter((p) => p.of === fid && p.owner !== fid).length;
    return net > 0 || soldForPicks.has(fid);
  }));
  const rebuildingNames = new Set([...rebuilding].map(team));
  for (const t of tradeScoreboard) for (const side of t.sides) if (rebuildingNames.has(side.team)) side.rebuilding = true;

  const bracket = week > regEnd ? playoffBracket({ week, regEnd, thisWeek, log, shape, divisionNames, team }) : null;
  // The bracket's next round; if it can't be worked out, MFL's own schedule for next week.
  const nextGames = bracket?.nextPairs.length ? bracket.nextPairs
    : bracket ? next.map(([h, a]) => [h, a, week - regEnd === 1 ? 'Semifinal' : 'Playoff game'])
    : next;
  const nextWeek = nextGames.map(([h, a, label]) => {
    const s = series(history.games, h, a, season, week + 1);
    const out = { game: label ? `${label}: ${team(h)} vs ${team(a)}` : `${brief(h)} vs ${brief(a)}`, series: complete ? `${team(h)} ${s.w}-${s.l}${s.t ? `-${s.t}` : ''} all-time` : undefined };
    const meetings = headToHead(history, h, a, season, week + 1, team);
    if (meetings.thisSeason.length) out.thisSeason = meetings.thisSeason;
    if (complete) {
      out.playoffMeetings = meetings.playoffs.length ? meetings.playoffs : 'none: first postseason meeting';
      if (bracket) out.postseasonHistory = [h, a].map((fid) => postseasonHistory(history, fid, season, team));
    }
    return out;
  });

  return {
    season, week, playoffs: week > regEnd, historyComplete: complete,
    results,
    highScore: sorted[0] && { team: team(sorted[0][0]), score: r1(sorted[0][1]) },
    lowScore: sorted.at(-1) && { team: team(sorted.at(-1)[0]), score: r1(sorted.at(-1)[1]) },
    unlucky, lucky, records,
    topPlayers, duds, bigBusts, bigBooms, injuredStarters, byeStarters, benchMisses, bestLineups,
    salaryBusts, bargains, revenge, droppedAndWentOff,
    streaks,
    standingsNote: week > regEnd
      ? 'Playoff week: no victory points or median this week. "standings" are the final regular season (by VP), shown for reference only.'
      : usesVp
      ? 'The league is ranked by victory points (VP), not win-loss record. Each week a team gets 1 VP for winning its game ' +
        'and 1 VP for a top-half score (beating the weekly median), so a team can lose and still get 1 VP, or win and get only 1. ' +
        '"record" is head-to-head games only; "medianRecord" is weeks in the top half / bottom half. Order is VP, then win %, then points for; ' +
        'the rule book\'s other tiebreakers are not applied, so call teams level on VP tied.'
      : 'Ordered by record, then points for; the rule book\'s tiebreakers are not applied.',
    standings,
    ...(playoffPictureOut && {
      playoffPictureNote: 'If the season ended today, per conference: each division leader and one wild card (best team left) make the playoffs; ' +
        'the conference\'s best division leader gets the first-round bye. Ties on VP are unofficial.',
      playoffPicture: playoffPictureOut,
    }),
    ...(rankings && { rankings }),
    ...(bracket && { playoffNote: bracket.note, playoffRound: bracket.round, ...bracket.facts }),
    ...(rebuilding.size && { rebuildingTeams: [...rebuildingNames] }),
    ...(week === 1 && { movesNote: 'Week 1 trades and waiver adds include the whole offseason.' }),
    trades, waivers, tradeScoreboard,
    ...(draftPicks && { draftPicksNote: 'Future firsts and seconds that have changed hands, as owned now.', draftPicks }),
    nextWeek,
  };
}
