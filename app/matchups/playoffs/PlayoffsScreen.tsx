'use client';

import Link from 'next/link';
import BottomNav from '@/components/BottomNav';
import HeaderBar from '@/components/HeaderBar';
import PhoneFrame from '@/components/PhoneFrame';
import TeamAvatar from '@/components/TeamAvatar';
import { DISPLAY } from '@/components/team/format';
import { useMyTeam } from '@/lib/myTeam';
import { applyLiveToWeek, withLiveStats } from '@/lib/live';
import { candidates, finalGame, pathFor, pct, result, semis, teamIn, withLiveOdds, type Game } from '@/lib/playoffs';
import type { BracketSlotView, PlayoffsView, WeekView } from '@/lib/types';
import { sleeperIdsOf, useLive, useLiveStats } from '@/lib/useLive';

/**
 * Playoffs: the title bracket round by round (scores once played, the
 * simulations' win odds before), then every team's chance of reaching each
 * round, winning it all and its expected prize money, then your own road.
 * Opened from the title odds card that stands in for the median race on
 * Matchups during the playoffs.
 */
export default function PlayoffsScreen({ view: built, week }: { view: PlayoffsView | null; week: WeekView }) {
  const mine = useMyTeam(built?.myFranchiseId ?? week.myFranchiseId);
  const relay = useLive(week.week, week.liveWindow);
  const feed = useLiveStats(week.week, week.scoring?.statsUrl, sleeperIdsOf(week.scoring?.ids), week.liveWindow);
  // MFL's live scores, with players in play rescored from live stats (as on Matchups).
  const live = relay && withLiveStats(relay, week.scoring, feed.stats);
  const scored = live?.started ? applyLiveToWeek(week, live) : week;
  const view = built && withLiveOdds(built, scored);
  // Scores of this week's games while they're being played.
  const liveScores: Record<string, number> = {};
  if (live?.started && scored.phase !== 'pre') {
    for (const m of scored.matchups) for (const side of [m.home, m.away]) liveScores[side.franchiseId] = side.scoreValue;
  }
  return (
    <PhoneFrame>
      <HeaderBar back="/matchups/" title="PLAYOFFS" />
      <div style={{ flex: 1, overflow: 'auto' }}>
        {view ? <Body v={view} mine={mine} liveScores={liveScores} liveWeek={scored.week} /> : (
          <div style={{ padding: '24px 16px', font: '500 13px/1.5 var(--font-body)', color: 'var(--ink-3)' }}>
            The bracket shows up here once the regular season is over.
          </div>
        )}
      </div>
      <BottomNav />
    </PhoneFrame>
  );
}

function Body({ v, mine, liveScores, liveWeek }: { v: PlayoffsView; mine: string; liveScores: Record<string, number>; liveWeek: number }) {
  const weeks = [...new Set(v.games.map((g) => g.week))].sort((a, b) => a - b);
  const fin = finalGame(v);
  const semiGames = semis(v);
  return (
    <>
      {weeks.map((w) => {
        const games = v.games.filter((g) => g.week === w);
        const round = games[0].round;
        const prize = round === 'CHAMPIONSHIP' ? ` · $${v.payouts.first} / $${v.payouts.second}` : '';
        return (
          <section key={w}>
            <RoundHead label={`WEEK ${w} · ${round}${prize}`} />
            {games.map((g) => <GameBox key={g.id} v={v} g={g} mine={mine} live={g.week === liveWeek ? liveScores : undefined} />)}
            {g3(round, fin, semiGames) && (
              <>
                <RoundHead label={`WEEK ${w} · 3RD PLACE · $${v.payouts.third}`} />
                <ThirdPlace v={v} semiGames={semiGames} mine={mine} />
              </>
            )}
          </section>
        );
      })}
      <Table v={v} mine={mine} weeks={weeks} />
      <YourPath v={v} mine={mine} />
    </>
  );
}

const g3 = (round: string, fin: Game | undefined, semiGames: Game[]) => round === 'CHAMPIONSHIP' && fin && semiGames.length === 2;

function RoundHead({ label }: { label: string }) {
  return <div style={{ padding: '16px 16px 6px', font: DISPLAY(11), letterSpacing: '.1em', color: 'var(--ink-2)' }}>{label}</div>;
}

const box = { margin: '0 16px 8px', border: '1px solid var(--line)', borderRadius: 3, background: 'var(--bg-100)', overflow: 'hidden' } as const;

/** One bracket game: both sides (or who could fill them), the score once played, the odds before. */
function GameBox({ v, g, mine, live }: { v: PlayoffsView; g: Game; mine: string; live?: Record<string, number> }) {
  const done = result(v, g);
  const h = teamIn(v, g.home);
  const a = teamIn(v, g.away);
  const now = (id: string | null) => (done && id ? v.scores[g.week][id] : id ? live?.[id] : undefined);
  const odds = !done && h && a && g.homeWin != null ? Math.round(g.homeWin * 100) : null;
  return (
    <div style={box}>
      <Side v={v} slot={g.home} id={h} mine={mine} score={now(h)} lost={done?.loser === h} bye={!done && !!h && isBye(v, g, h)} />
      <div style={{ borderTop: '1px solid var(--line)' }} />
      <Side v={v} slot={g.away} id={a} mine={mine} score={now(a)} lost={done?.loser === a} />
      {odds != null && (
        <div style={{ padding: '0 12px 10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', font: DISPLAY(11), letterSpacing: '.06em', color: 'var(--ink-3)', fontVariantNumeric: 'tabular-nums', marginBottom: 4 }}>
            <span style={{ color: odds >= 50 ? 'var(--ink)' : undefined }}>{odds}%</span>
            <span style={{ color: odds < 50 ? 'var(--ink)' : undefined }}>{100 - odds}%</span>
          </div>
          <div style={{ display: 'flex', gap: 2, height: 4 }}>
            <span style={{ width: `${odds}%`, background: odds >= 50 ? 'var(--ink)' : 'var(--bg-300)' }} />
            <span style={{ flex: 1, background: odds >= 50 ? 'var(--bg-300)' : 'var(--ink)' }} />
          </div>
        </div>
      )}
    </div>
  );
}

/** A seed that waits out the opening round. */
function isBye(v: PlayoffsView, g: Game, id: string): boolean {
  const first = Math.min(...v.games.map((x) => x.week));
  return g.week > first && !v.games.some((x) => x.week === first && [teamIn(v, x.home), teamIn(v, x.away)].includes(id));
}

function Side({ v, slot, id, mine, score, lost, bye }: { v: PlayoffsView; slot: BracketSlotView; id: string | null; mine: string; score?: number; lost?: boolean; bye?: boolean }) {
  if (!id) {
    const who = candidates(v, slot).map((c) => v.teams[c]?.name ?? c);
    const feeder = 'winnerOf' in slot ? v.games.find((x) => x.id === slot.winnerOf) : undefined;
    const label = who.length === 2 ? who.join(' or ') : feeder ? `Winner of ${gameLabel(v, feeder)}` : 'To be decided';
    return (
      <div style={{ display: 'grid', gridTemplateColumns: '14px 28px 1fr', gap: 8, alignItems: 'center', minHeight: 44, padding: '0 12px' }}>
        <span />
        <span aria-hidden style={{ width: 28, height: 28, borderRadius: 2, border: '1px dashed var(--line)', boxSizing: 'border-box' }} />
        <span style={{ font: '500 13.5px/1.25 var(--font-body)', color: 'var(--ink-3)', padding: '6px 0' }}>{label}</span>
      </div>
    );
  }
  const t = v.teams[id];
  const me = id === mine;
  return (
    <Link href={`/league/team/${id}/`} style={{ display: 'grid', gridTemplateColumns: '14px 28px minmax(0,1fr) auto', gap: 8, alignItems: 'center', minHeight: 44, padding: '0 12px', opacity: lost ? 0.5 : 1, boxShadow: me ? 'inset 3px 0 0 var(--volt)' : undefined }}>
      <span style={{ font: DISPLAY(14, 800), color: 'var(--ink-2)', textAlign: 'right' }}>{t?.seed || ''}</span>
      <TeamAvatar name={t?.name ?? id} icon={t?.icon ?? null} size={28} mine={me} />
      <span style={{ minWidth: 0 }}>
        <span style={{ display: 'block', font: `${me ? 700 : 600} 13.5px/1.2 var(--font-body)`, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t?.name ?? id}</span>
        <span style={{ display: 'block', font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{t?.record}</span>
      </span>
      <span style={{ textAlign: 'right', font: DISPLAY(17), fontVariantNumeric: 'tabular-nums', color: score !== undefined ? 'var(--ink)' : 'var(--ink-3)' }}>
        {score !== undefined ? score.toFixed(2) : bye ? <span style={{ font: DISPLAY(10), letterSpacing: '.1em' }}>BYE</span> : ''}
      </span>
    </Link>
  );
}

/** The two semifinal losers, once known. */
function ThirdPlace({ v, semiGames, mine }: { v: PlayoffsView; semiGames: Game[]; mine: string }) {
  const fin = finalGame(v)!;
  const losers = semiGames.map((g) => result(v, g)?.loser ?? null);
  const s = v.scores[fin.week];
  const [x, y] = losers;
  const done = x && y && s && s[x] !== undefined && s[y] !== undefined;
  const lost = done ? (s[x!] > s[y!] ? y : x) : null;
  const side = (id: string | null, g: Game) => id
    ? <Side v={v} slot={{ winnerOf: g.id }} id={id} mine={mine} score={done ? s[id] : undefined} lost={lost === id} />
    : (
      <div style={{ display: 'grid', gridTemplateColumns: '14px 28px 1fr', gap: 8, alignItems: 'center', minHeight: 44, padding: '0 12px' }}>
        <span />
        <span aria-hidden style={{ width: 28, height: 28, borderRadius: 2, border: '1px dashed var(--line)', boxSizing: 'border-box' }} />
        <span style={{ font: '500 13.5px/1.2 var(--font-body)', color: 'var(--ink-3)' }}>Loser of {gameLabel(v, g)}</span>
      </div>
    );
  return (
    <div style={box}>
      {side(x, semiGames[0])}
      <div style={{ borderTop: '1px solid var(--line)' }} />
      {side(y, semiGames[1])}
    </div>
  );
}

/** "Tuna Fish's semifinal": a game named for the side already in it. */
function gameLabel(v: PlayoffsView, g: Game): string {
  const known = teamIn(v, g.home) ?? teamIn(v, g.away);
  const round = g.round === 'SEMIFINALS' ? 'semifinal' : 'game';
  const name = v.teams[known ?? '']?.name ?? known;
  return name ? `${name}${name.endsWith('s') ? "'" : "'s"} ${round}` : `a ${round}`;
}

/** Road to the title: each team's chance of reaching every round after the first, winning it, and its prize money. */
function Table({ v, mine, weeks }: { v: PlayoffsView; mine: string; weeks: number[] }) {
  const later = weeks.slice(1);
  const label = (w: number) => (w === weeks[weeks.length - 1] ? 'FINAL' : w === weeks[weeks.length - 2] ? 'SEMIS' : `WK ${w}`);
  const cols = `minmax(0,1fr) ${later.map(() => '48px').join(' ')} 52px 56px`;
  const ids = Object.keys(v.teams).sort((a, b) => v.teams[b].title - v.teams[a].title || v.teams[a].seed - v.teams[b].seed);
  const cell = { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', paddingRight: 10 } as const;
  return (
    <section style={{ marginTop: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, padding: '0 16px', borderBottom: '1px solid var(--edge)' }}>
        <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
        <span style={{ font: DISPLAY(12), letterSpacing: '.12em' }}>ROAD TO THE TITLE</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: cols, height: 26, background: 'var(--bg-200)', borderBottom: '1px solid var(--line)', font: DISPLAY(10), letterSpacing: '.08em', color: 'var(--ink-3)' }}>
        <span style={{ ...cell, justifyContent: 'flex-start', paddingLeft: 16 }}>TEAM</span>
        {later.map((w) => <span key={w} style={cell}>{label(w)}</span>)}
        <span style={{ ...cell, color: 'var(--ink)' }}>TITLE</span>
        <span style={{ ...cell, paddingRight: 16 }}>$ EV</span>
      </div>
      {ids.map((id) => {
        const t = v.teams[id];
        const me = id === mine;
        const out = t.title <= 0 && t.second <= 0 && t.third <= 0;
        return (
          <Link key={id} href={`/league/team/${id}/`} style={{ display: 'grid', gridTemplateColumns: cols, height: 44, borderBottom: '1px solid var(--line)', fontVariantNumeric: 'tabular-nums', background: me ? 'var(--bg-200)' : undefined, boxShadow: me ? 'inset 3px 0 0 var(--volt)' : undefined, opacity: out ? 0.5 : 1 }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 16, minWidth: 0 }}>
              <span style={{ width: 10, flex: 'none', textAlign: 'right', font: DISPLAY(12, 800), color: 'var(--ink-2)' }}>{t.seed || ''}</span>
              <TeamAvatar name={t.name} icon={t.icon} size={22} mine={me} />
              <span style={{ minWidth: 0, font: `${me ? 700 : 600} 13.5px/1.2 var(--font-body)`, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.name}</span>
            </span>
            {later.map((w) => {
              const r = t.rounds[w] ?? 0;
              return <span key={w} style={{ ...cell, font: '500 13px/1 var(--font-body)', color: 'var(--ink-2)' }}>{r >= 1 ? '✓' : r <= 0 ? '—' : `${pct(r)}%`}</span>;
            })}
            <span style={{ ...cell, font: DISPLAY(16), color: 'var(--ink)' }}>{t.title >= 1 ? '✓' : `${pct(t.title)}%`}</span>
            <span style={{ ...cell, paddingRight: 16, font: '500 13px/1 var(--font-body)', color: 'var(--ink-2)' }}>${t.prize}</span>
          </Link>
        );
      })}
      <div style={{ padding: '10px 16px 4px', font: '500 11.5px/1.45 var(--font-body)', color: 'var(--ink-3)' }}>
        Each team&apos;s chance to reach each round, from playing the bracket {v.sims.toLocaleString('en-US')} times. Weekly scores blend the season so far with each week&apos;s projected best lineup; players on NFL injured reserve or ruled Out are left out. This week&apos;s games use the same win odds as Matchups, so these move with the scores on game day. $ EV is expected prize money (${v.payouts.first} / ${v.payouts.second} / ${v.payouts.third}).
      </div>
    </section>
  );
}

/** Your games left and your chance in each, if you're still alive. */
function YourPath({ v, mine }: { v: PlayoffsView; mine: string }) {
  const steps = pathFor(v, mine);
  if (!v.teams[mine] || !steps.length) return null;
  return (
    <section style={{ marginTop: 12, paddingBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, padding: '0 16px', borderBottom: '1px solid var(--edge)' }}>
        <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
        <span style={{ font: DISPLAY(12), letterSpacing: '.12em' }}>YOUR PATH</span>
      </div>
      {steps.map((s) => (
        <div key={s.week} style={{ display: 'grid', gridTemplateColumns: '1fr auto', alignItems: 'center', minHeight: 40, padding: '0 16px', borderBottom: '1px solid var(--line)' }}>
          <span style={{ font: '500 13px/1.3 var(--font-body)', color: 'var(--ink-2)' }}>
            <span style={{ font: DISPLAY(11), letterSpacing: '.08em', color: 'var(--ink-3)', marginRight: 8 }}>WEEK {s.week}</span>
            {s.round === 'CHAMPIONSHIP' ? 'Win the final' : `Beat ${s.opponents.length === 1 ? v.teams[s.opponents[0]]?.name ?? s.opponents[0] : s.opponents.map((o) => v.teams[o]?.name ?? o).join(' or ') || 'the winner'}`}
          </span>
          <span style={{ font: DISPLAY(16), fontVariantNumeric: 'tabular-nums' }}>{pct(s.win)}%</span>
        </div>
      ))}
      <div style={{ padding: '8px 16px 0', font: '500 11.5px/1.45 var(--font-body)', color: 'var(--ink-3)' }}>
        Each line is your chance of winning that game if you get there. Lose in the semifinals and you play for 3rd (${v.payouts.third}).
      </div>
    </section>
  );
}
