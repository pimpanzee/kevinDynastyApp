/**
 * The season roundup's fact sheet: the whole season's highs and lows, worked
 * out once the final week is over, from the stored history (every game and
 * every week's lineups), the season's moves, the storyline ledger and the
 * weekly recaps' headlines. The roundup writer (writer.js) uses only this,
 * so every number in the roundup traces back to here.
 *
 * Pure functions: the relay gathers the inputs (relay.js `roundupBrief`).
 */

import { benchMiss, leagueStandings, parsePlayers, playoffPicture, powerRankings, seasonLog, streak } from './facts.js';

const r1 = (n) => Math.round(n * 10) / 10;
const possessive = (name) => (name.endsWith('s') ? `${name}'` : `${name}'s`);

/** How each team's season ended, from the playoff games. { fid: label } */
function finishes(games, regEnd, finalists) {
  const out = {};
  for (const fid of finalists) out[fid] = 'Missed the playoffs';
  const byWeek = (n) => games.filter((g) => g.week === regEnd + n);
  for (const g of byWeek(1).filter((g) => g.kind === 'Playoffs')) { out[g.w] = 'Playoffs'; out[g.l] = 'Lost in the wild card round'; }
  for (const g of byWeek(2).filter((g) => g.kind === 'Playoffs')) { out[g.w] = 'Playoffs'; out[g.l] = 'Lost in the semifinals'; }
  for (const g of byWeek(3)) {
    if (g.kind === 'Playoffs') { out[g.w] = 'Champion'; out[g.l] = 'Runner-up'; }
    else if (/3rd/i.test(g.kind)) { out[g.w] = '3rd place'; out[g.l] = '4th place'; }
  }
  return out;
}

/** The longest run of one result in a team's log: { n, from, to }. */
function longestRun(entries, result) {
  let best = { n: 0 }, cur = null;
  for (const e of entries) {
    if (e.result === result) cur = cur ? { ...cur, n: cur.n + 1, to: e.week } : { n: 1, from: e.week, to: e.week };
    else cur = null;
    if (cur && cur.n > best.n) best = cur;
  }
  return best;
}

/**
 * The roundup fact sheet.
 *
 * - `history`: { seasons, games } (history.js summary): every stored game, and each season's champion.
 * - `teams`: { fid: { week: playersString } } this season.
 * - `names`, `players` ({ id: { name, pos, team } }), `regEnd`, `end`.
 * - `shape`: { vp, divisionOf } and `divisionNames`, as for the weekly facts.
 * - `salaries`: { id: salary } now. `optPts`: MFL's best lineups { week: { fid: pts } }.
 * - `seasonMoves`: [{ week, trades, adds, drops }] for every week.
 * - `futurePicks`: every future pick as owned now, or null.
 * - `headlines`: [{ week, headline }] from the saved weekly recaps.
 * - `stories`: the storyline ledger (storylines.js), every story.
 * - `complete`: every earlier season is stored (else no all-time claims).
 */
export function buildSeasonFacts({ season, history, teams, names, players, regEnd, end, shape = {}, divisionNames = {}, salaries = {}, optPts = {}, seasonMoves = [], futurePicks = null, headlines = [], stories = [], complete = true }) {
  const team = (fid) => (names[fid] ?? `Team ${fid}`).trim();
  const label = (id) => (players[id] ? `${players[id].name} (${[players[id].pos, players[id].team].filter(Boolean).join(', ')})` : `player ${id}`);
  const pos = Object.fromEntries(Object.entries(players).map(([id, p]) => [id, p.pos]));
  const rows = history.games.filter(([s]) => s === season);
  const games = rows.map(([, week, h, hs, a, as, kind]) => {
    const [w, ws, l, ls] = hs >= as ? [h, hs, a, as] : [a, as, h, hs];
    return { week, w, ws, l, ls, kind, margin: r1(ws - ls) };
  });
  const gameLine = (g) => `week ${g.week}: ${team(g.w)} ${r1(g.ws)}, ${team(g.l)} ${r1(g.ls)}${g.kind !== 'regular' ? ` (${g.kind === 'Playoffs' ? ['', 'wild card', 'semifinal', 'championship'][g.week - regEnd] ?? 'playoffs' : g.kind})` : ''}`;

  // The final standings (regular season) and how each team's season ended.
  const log = seasonLog(history.games, season, end);
  const table = leagueStandings(log, regEnd, shape);
  const usesVp = table.some((r) => r.vp > 0);
  const finish = finishes(games, regEnd, Object.keys(names));
  const pa = {};
  for (const g of games.filter((x) => x.kind === 'regular')) { pa[g.w] = (pa[g.w] ?? 0) + g.ls; pa[g.l] = (pa[g.l] ?? 0) + g.ws; }
  const rec = (r) => `${r.w}-${r.l}${r.t ? `-${r.t}` : ''}`;
  const finalStandings = table.map((r) => ({
    rank: r.rank, team: team(r.fid), ...(usesVp && { victoryPoints: r.vp }), record: rec(r),
    pointsFor: r.pf, pointsAgainst: r1(pa[r.fid] ?? 0), finish: finish[r.fid],
  }));

  // The title: the final, both finalists' playoff runs, and the title count.
  const title = games.find((g) => g.week === regEnd + 3 && g.kind === 'Playoffs');
  const third = games.find((g) => g.week === regEnd + 3 && /3rd/i.test(g.kind));
  const playoffRun = (fid) => games.filter((g) => g.kind === 'Playoffs' && (g.w === fid || g.l === fid)).map(gameLine);
  const picture = playoffPicture(table, divisionNames) ?? [];
  const titlesBefore = (fid) => Object.entries(history.seasons ?? {}).filter(([y, s]) => Number(y) < season && s.champion === fid).map(([y]) => Number(y));
  const champion = title && {
    team: team(title.w), final: gameLine(title), playoffRun: playoffRun(title.w),
    regularSeason: finalStandings.find((r) => r.team === team(title.w)),
    ...(complete && { earlierTitles: titlesBefore(title.w) }),
    hadBye: picture.some((c) => c.bye === title.w),
  };
  const runnerUp = title && { team: team(title.l), playoffRun: playoffRun(title.l), ...(complete && { earlierTitles: titlesBefore(title.l) }) };

  // Single games: the season's best, worst, most lopsided and closest.
  const scores = games.flatMap((g) => [{ fid: g.w, pts: g.ws, g }, { fid: g.l, pts: g.ls, g }]);
  const scoreLine = (x) => `${team(x.fid)} ${r1(x.pts)} in week ${x.g.week}${x.g.kind !== 'regular' ? ' (playoffs)' : ''}${x.fid === x.g.l ? ' and lost' : ''}`;
  const highScores = scores.slice().sort((a, b) => b.pts - a.pts).slice(0, 3).map(scoreLine);
  const lowScores = scores.slice().sort((a, b) => a.pts - b.pts).slice(0, 3).map(scoreLine);
  const blowouts = games.slice().sort((a, b) => b.margin - a.margin).slice(0, 3).map((g) => `${gameLine(g)}, by ${g.margin}`);
  const closest = games.slice().sort((a, b) => a.margin - b.margin).slice(0, 3).map((g) => `${gameLine(g)}, by ${g.margin}`);

  // League and franchise records set this season (only with every season stored).
  const records = [];
  if (complete) {
    const before = history.games.filter(([s]) => s < season).flatMap(([, , h, hs, a, as]) => [[h, hs], [a, as]]);
    let high = Math.max(...before.map(([, p]) => p)), low = Math.min(...before.map(([, p]) => p));
    const fHigh = {}, fLow = {};
    for (const [fid, p] of before) { fHigh[fid] = Math.max(fHigh[fid] ?? -Infinity, p); fLow[fid] = Math.min(fLow[fid] ?? Infinity, p); }
    for (const x of scores.slice().sort((a, b) => a.g.week - b.g.week)) {
      if (x.pts > high) { records.push(`${team(x.fid)} scored ${r1(x.pts)} in week ${x.g.week}, the highest score in league history (old mark ${r1(high)})`); high = x.pts; }
      else if (x.pts > (fHigh[x.fid] ?? Infinity)) records.push(`${team(x.fid)} scored ${r1(x.pts)} in week ${x.g.week}, a franchise record (old mark ${r1(fHigh[x.fid])})`);
      if (x.pts < low) { records.push(`${team(x.fid)} scored ${r1(x.pts)} in week ${x.g.week}, the lowest score in league history (old mark ${r1(low)})`); low = x.pts; }
      else if (x.pts < (fLow[x.fid] ?? -Infinity)) records.push(`${team(x.fid)} scored ${r1(x.pts)} in week ${x.g.week}, a franchise low (old mark ${r1(fLow[x.fid])})`);
      fHigh[x.fid] = Math.max(fHigh[x.fid] ?? -Infinity, x.pts);
      fLow[x.fid] = Math.min(fLow[x.fid] ?? Infinity, x.pts);
    }
    // A winless or unbeaten regular season.
    for (const r of table) {
      if (r.w === 0 && r.l > 0) records.push(`${team(r.fid)} went ${rec(r)} in the regular season`);
      if (r.l === 0 && r.w > 0) records.push(`${team(r.fid)} went ${rec(r)} in the regular season`);
    }
  }

  // Streaks: the season's longest winning and losing runs (regular season).
  const regLog = Object.fromEntries(Object.entries(log).map(([fid, es]) => [fid, es.filter((e) => !e.playoff)]));
  const run = (result) => Object.entries(regLog).map(([fid, es]) => ({ fid, ...longestRun(es, result) }))
    .filter((x) => x.n >= 3).sort((a, b) => b.n - a.n).slice(0, 2)
    .map((x) => `${team(x.fid)} ${result === 'W' ? 'won' : 'lost'} ${x.n} straight (weeks ${x.from}-${x.to})`);
  const streaks = { longestWinning: run('W'), longestLosing: run('L'), endedSeasonOn: Object.entries(regLog).map(([fid, es]) => ({ fid, ...streak(es) })).filter((x) => x.n >= 4 && x.result !== 'T').map((x) => `${team(x.fid)} ended the regular season on ${x.n} straight ${x.result === 'W' ? 'wins' : 'losses'}`) };

  // The Rankings tab at the end of the regular season: best team on paper, luck.
  const rankWeeks = [];
  for (let w = 1; w <= regEnd; w += 1) {
    const ws = games.filter((g) => g.week === w && g.kind === 'regular');
    const sc = ws.flatMap((g) => [[g.w, g.ws], [g.l, g.ls]]);
    rankWeeks.push({ scores: sc, best: optPts[w] ?? {}, games: ws.map((g) => [g.w, g.l]) });
  }
  const ranks = Object.entries(powerRankings(rankWeeks)).sort((a, b) => a[1].rank - b[1].rank);
  const signed = (n) => (n > 0 ? `+${n}` : `${n}`);
  const rankLine = ([fid, r]) => `${team(fid)}: #${r.rank}, PWR ${r.pwr}, all-play ${r.allPlay}, luck ${signed(r.luck)}`;
  const rankings = {
    note: 'The app\'s Rankings tab after the regular season. luck = actual wins minus the wins the all-play record expects.',
    top: ranks.slice(0, 3).map(rankLine),
    bottom: ranks.slice(-2).map(rankLine),
    luckiest: ranks.slice().sort((a, b) => b[1].luck - a[1].luck).slice(0, 2).map(rankLine),
    unluckiest: ranks.slice().sort((a, b) => a[1].luck - b[1].luck).slice(0, 2).map(rankLine),
  };

  // Players: season points as a starter, per team they started for.
  const started = {};
  const weeks = [...new Set(games.map((g) => g.week))].sort((a, b) => a - b);
  const playedIn = (w) => new Set(games.filter((g) => g.week === w).flatMap((g) => [g.w, g.l]));
  for (const w of weeks) {
    const on = playedIn(w);
    for (const [fid, byWeek] of Object.entries(teams)) {
      if (!on.has(fid)) continue;
      for (const p of parsePlayers(byWeek[w])) if (p.starter) {
        const s = (started[p.id] ??= { total: 0, by: {} });
        s.total += p.score;
        s.by[fid] = (s.by[fid] ?? 0) + p.score;
      }
    }
  }
  const mainTeam = (id) => Object.entries(started[id].by).sort((a, b) => b[1] - a[1])[0][0];
  const named = Object.keys(started).filter((id) => players[id]);
  const topPlayers = named.sort((a, b) => started[b].total - started[a].total).slice(0, 5)
    .map((id) => ({ player: label(id), team: team(mainTeam(id)), startedPoints: r1(started[id].total) }));
  const salaryBusts = Object.keys(salaries).filter((id) => players[id] && salaries[id] >= 150)
    .map((id) => ({ id, pts: started[id]?.total ?? 0 }))
    .sort((a, b) => a.pts / salaries[a.id] - b.pts / salaries[b.id]).slice(0, 3)
    .map(({ id, pts }) => ({ player: label(id), team: started[id] ? team(mainTeam(id)) : undefined, salary: `$${salaries[id]}`, startedPoints: r1(pts) }));
  const bargains = Object.keys(salaries).filter((id) => players[id] && salaries[id] <= 15 && started[id])
    .sort((a, b) => started[b].total - started[a].total).slice(0, 3)
    .map((id) => ({ player: label(id), team: team(mainTeam(id)), salary: `$${salaries[id]}`, startedPoints: r1(started[id].total) }));

  // Trades: points each side's players scored as starters for them after the trade.
  const startedFor = (fid, id, from) => {
    let n = 0;
    for (let w = from; w <= end; w += 1) {
      const p = parsePlayers(teams[fid]?.[w]).find((x) => x.id === id);
      if (p?.starter) n += p.score;
    }
    return n;
  };
  const asset = (id) => {
    const pick = /^FP_(\d{4})_(\d{4})_(\d+)$/.exec(id);
    if (pick) return `${possessive(team(pick[1]))} ${pick[2]} round ${pick[3]} pick`;
    const draft = /^DP_(\d+)_(\d+)$/.exec(id);
    if (draft) return `a ${season} rookie pick`;
    return label(id);
  };
  const isPlayer = (id) => /^\d+$/.test(id);
  const trades = seasonMoves.flatMap((m) => m.trades.map((t) => {
    const sides = [[t.b, t.aGave], [t.a, t.bGave]].map(([fid, got]) => ({
      team: team(fid), got: got.map(asset),
      startedPointsSince: r1(got.filter(isPlayer).reduce((n, id) => n + startedFor(fid, id, m.week), 0)),
    }));
    return { week: m.week, sides, gap: Math.abs(sides[0].startedPointsSince - sides[1].startedPointsSince) };
  })).filter((t) => t.sides.some((s) => s.startedPointsSince > 0))
    .sort((a, b) => b.gap - a.gap).slice(0, 5).map(({ week, sides }) => ({ week, sides }));

  // Waiver adds: the best, and the priciest.
  const adds = seasonMoves.flatMap((m) => m.adds.filter((a) => players[a.player]).map((a) => ({
    week: m.week, team: team(a.fid), added: label(a.player), bid: a.bid, startedPointsSince: r1(startedFor(a.fid, a.player, m.week)),
  })));
  const bestPickups = adds.slice().sort((a, b) => b.startedPointsSince - a.startedPointsSince).slice(0, 3);
  const biggestBids = adds.slice().sort((a, b) => b.bid - a.bid).slice(0, 3);

  // Bench calls that cost a game: started the wrong guy and lost by less than the gap.
  const costly = [];
  for (const g of games) {
    const ps = parsePlayers(teams[g.l]?.[g.week]);
    const miss = benchMiss(ps, pos);
    if (miss && miss.gain > g.margin) costly.push({ week: g.week, team: team(g.l), lostBy: g.margin, benched: label(miss.bench), started: label(miss.starter), pointsLeft: miss.gain, playoff: g.kind !== 'regular' || undefined });
  }
  const benchCount = {};
  for (const c of costly) benchCount[c.team] = (benchCount[c.team] ?? 0) + 1;
  const benchBlunders = {
    note: 'Losses where one bench player would have flipped the result (pointsLeft is more than lostBy).',
    worst: costly.sort((a, b) => b.pointsLeft - a.pointsLeft).slice(0, 3),
    mostOften: Object.entries(benchCount).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t, n]) => `${t}: ${n} games`),
  };

  // Next year's firsts that changed hands.
  const nextYear = season + 1;
  const picksNextYear = futurePicks && futurePicks.filter((p) => p.year === nextYear && p.round === 1 && p.owner !== p.of)
    .map((p) => `${team(p.owner)} owns ${possessive(team(p.of))} ${nextYear} first`);

  const storylines = stories.filter((s) => !s.quiet).slice(-12).map((s) => ({
    title: s.title, teams: s.teams.map(team), status: s.status, notes: s.notes.slice(-3).map((n) => `Week ${n.week}: ${n.text}`),
  }));

  return {
    season, historyComplete: complete,
    note: 'The whole season, regular season and playoffs. "finish" is how each team\'s season ended. ' +
      (usesVp ? 'The regular season was ranked by victory points (VP), not record.' : ''),
    ...(champion && { champion, runnerUp }),
    ...(third && { thirdPlace: team(third.w) }),
    finalStandings, records, highScores, lowScores, blowouts, closest, streaks, rankings,
    topPlayers, salaryBusts, bargains, trades, bestPickups, biggestBids, benchBlunders,
    ...(picksNextYear?.length && { picksNextYear }),
    weeklyHeadlines: headlines.map((h) => `Week ${h.week}: ${h.headline}`),
    storylines,
  };
}
