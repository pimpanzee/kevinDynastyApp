'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import BottomNav from '@/components/BottomNav';
import HeaderBar, { HeaderButton } from '@/components/HeaderBar';
import LiveStamp from '@/components/LiveStamp';
import MedianRace from '@/components/MedianRace';
import TitleOddsCard from '@/components/playoffs/TitleOddsCard';
import PhoneFrame from '@/components/PhoneFrame';
import TeamAvatar from '@/components/TeamAvatar';
import WeekMenu from '@/components/WeekMenu';
import { barWidth } from '@/lib/format';
import { applyLineupsToWeek, applyLiveToWeek, startersOf, withLiveStats } from '@/lib/live';
import { startersWithIssues } from '@/lib/lineupAlerts';
import { mineOnLeft, personalizeWeek, useMyTeam } from '@/lib/myTeam';
import { withLiveOdds } from '@/lib/playoffs';
import type { MatchupView, Phase, PlayoffsView, SideView, WeekView } from '@/lib/types';
import { sleeperIdsOf, useLive, useLiveStats } from '@/lib/useLive';

type GameState = 'future' | 'active' | 'past';

/** Per matchup: a game decided early in a live week is already past. */
function gameState(phase: Phase, m: MatchupView): GameState {
  if (phase === 'pre') return 'future';
  return phase === 'final' || m.final ? 'past' : 'active';
}

/** Pre-game: a dash with the projection under it. Live: score over projection. Final: score alone. */
function scoreLines(side: SideView, state: GameState): { num: string; proj: string } {
  if (state === 'future') return { num: '—', proj: side.num };
  if (state === 'active') return { num: side.num, proj: side.sub.replace(/^proj\s*/i, '') };
  return { num: side.num, proj: '' };
}

/** Odds bar split: win probability while in doubt, the score split once final. */
function split(m: MatchupView, state: GameState): number | null {
  if (state === 'past') {
    const t = m.home.scoreValue + m.away.scoreValue;
    return t > 0 ? Math.round((m.home.scoreValue / t) * 100) : null;
  }
  const w = parseInt(barWidth(m.home.win), 10);
  return /^\d+%$/.test(m.home.win) ? w : null;
}

/** A side's record line without the yet-to-play count (league rows before kickoff, finished games). */
const recordOnly = (meta: string) => meta.replace(/\s·\s\d+ YTP$/, '');

const DISPLAY = (size: number, weight = 700) => `${weight} ${size}px/1 var(--font-display)`;

/**
 * `playoffWeek`: a title-bracket week, where nobody earns a point for a top-half
 * score, so the median race gives way to title odds (`playoffs`) when there are any.
 */
export default function MatchupsScreen({ view: built, playoffWeek = false, playoffs = null }: { view: WeekView; playoffWeek?: boolean; playoffs?: PlayoffsView | null }) {
  const relay = useLive(built.week, built.liveWindow);
  const feed = useLiveStats(built.week, built.scoring?.statsUrl, sleeperIdsOf(built.scoring?.ids), built.liveWindow);
  // MFL's live scores, with players in play rescored from live stats (as on the detail screen).
  const live = relay && withLiveStats(relay, built.scoring, feed.stats);
  const team = useMyTeam(built.myFranchiseId);
  // Scores once games are under way; lineups (and pre-game projections) any time.
  const scored = live?.started ? applyLiveToWeek(built, live) : built;
  const view = personalizeWeek(live ? applyLineupsToWeek(scored, live) : scored, team);
  const router = useRouter();
  const [weekOpen, setWeekOpen] = useState(false);

  // Starters who won't score: the live lineup when the relay has one, else the build's.
  const alerts = built.lineupAlerts && view.phase !== 'final'
    ? startersWithIssues(
        [...(startersOf(live?.franchises[team]) ?? built.lineupAlerts.starters[team] ?? [])],
        built.lineupAlerts.problems,
      )
    : [];

  const pickWeek = (n: number) => {
    setWeekOpen(false);
    if (n !== view.week) router.push(`/matchups/${n}/`);
  };

  const first = view.matchups[0];
  // Your matchup always has you on the left, home or away.
  const mine = first?.isMine ? mineOnLeft(first, team) : first;
  const rest = view.matchups.slice(1);

  // Arriving from a matchup page's week picker on your own game: open yours in this week.
  useEffect(() => {
    if (mine?.isMine && new URLSearchParams(window.location.search).get('open') === 'mine') {
      router.replace(`/matchups/${view.week}/${mine.index}/`);
    }
  }, [mine?.isMine, mine?.index, router, view.week]);

  return (
    <PhoneFrame>
      <HeaderBar right={<HeaderButton aria-expanded={weekOpen} onClick={() => setWeekOpen((v) => !v)}>WEEK {view.week}</HeaderButton>} />
      {weekOpen && <WeekMenu weeks={view.weeks} current={view.week} onPick={pickWeek} onClose={() => setWeekOpen(false)} />}

      <div style={{ flex: 1, overflow: 'auto' }}>
        {/* Your scorebug has one job: open your matchup. A lineup problem is a red badge on your side; the fix is in the matchup. */}
        {mine && <MyCard m={mine} state={gameState(view.phase, mine)} href={`/matchups/${view.week}/${mine.index}/`} flush alerts={mine.isMine ? alerts.length : 0} />}
        {live?.started && view.phase === 'live' && view.matchups.some((m) => !m.final) && <LiveStamp fetchedAt={live.fetchedAt} stale={live.stale} feed={feed} />}

        {playoffWeek ? playoffs && <TitleOddsCard view={withLiveOdds(playoffs, view)} mine={team} /> : <MedianRace view={view} />}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, padding: '0 16px', borderBottom: '1px solid var(--edge)', marginTop: 8 }}>
          <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
          <span style={{ font: DISPLAY(12), letterSpacing: '.12em' }}>AROUND THE LEAGUE</span>
        </div>

        {rest.map((m) => (
          <GameRow key={m.index} m={m} state={gameState(view.phase, m)} href={`/matchups/${view.week}/${m.index}/`} />
        ))}
        {view.byes?.map((b) => (
          <ByeRow key={b.side.franchiseId} side={b.side} next={b.next} state={view.phase === 'pre' ? 'future' : view.phase === 'final' || b.side.done ? 'past' : 'active'} mine={b.side.franchiseId === team} />
        ))}
      </div>

      <BottomNav />
    </PhoneFrame>
  );
}

/**
 * Your matchup. You are always on the left and always volt; the opponent
 * brightens when they lead. The bar's bright half is whoever is favoured
 * (once final, the score split).
 *
 * `flush`: nothing sits above it, so it butts against the header (whose
 * bottom border is the only line) and its fill carries up into the
 * pull-down bounce instead of a strip of page background.
 */
function MyCard({ m, state, href, flush, alerts }: { m: MatchupView; state: GameState; href: string; flush: boolean; alerts: number }) {
  const me = scoreLines(m.home, state);
  const opp = scoreLines(m.away, state);
  const pre = state === 'future';
  const oppLeads = m.away.scoreValue > m.home.scoreValue;
  const oppTone = pre ? 'var(--ink-3)' : oppLeads ? 'var(--ink)' : 'var(--ink-2)';
  const pct = split(m, state);
  const fav = (pct ?? 50) >= 50;
  const scoreFont = `800 ${pre ? 28 : 52}px/46px var(--font-display)`;
  const sub = { font: '500 12px/1 var(--font-body)', color: 'var(--ink-3)', marginTop: 5, fontVariantNumeric: 'tabular-nums' } as const;
  const nameRow = (side: SideView, right: boolean, mineChip: boolean) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexDirection: right ? 'row-reverse' : 'row', textAlign: right ? 'right' : 'left' }}>
      <TeamAvatar name={side.name} icon={side.icon ?? null} size={30} mine={mineChip} />
      <div style={{ minWidth: 0 }}>
        <div style={{ font: DISPLAY(17), letterSpacing: '.04em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: right ? oppTone === 'var(--ink-3)' ? 'var(--ink)' : oppTone : 'var(--ink)' }}>{side.name.toUpperCase()}</div>
        <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 3, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{state === 'past' ? recordOnly(side.meta) : side.meta}</div>
      </div>
    </div>
  );
  return (
    <Link href={href} aria-label={`Your matchup: ${m.home.name} ${me.num}, ${m.away.name} ${opp.num}${alerts ? `. Lineup alert: ${alerts} ${alerts === 1 ? 'starter' : 'starters'}` : ''}`} style={{ display: 'block', background: 'var(--bg-100)', borderTop: flush ? 'none' : '1px solid var(--edge)', borderBottom: '1px solid var(--edge)', position: 'relative' }}>
      {flush && <span aria-hidden style={{ position: 'absolute', left: 0, right: 0, bottom: '100%', height: '100vh', background: 'var(--bg-100)' }} />}
      <div style={{ padding: '12px 16px 14px' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', alignItems: 'end', gap: 12 }}>
          {nameRow(m.home, false, true)}
          {nameRow(m.away, true, false)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', marginTop: 12 }}>
          <div>
            <div style={{ font: scoreFont, letterSpacing: '-.01em', fontVariantNumeric: 'tabular-nums', color: pre ? 'var(--ink-3)' : 'var(--volt)' }}>{me.num}</div>
            {(me.proj || alerts > 0) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 5 }}>
                {me.proj && <span style={{ ...sub, marginTop: 0 }}>{me.proj}</span>}
                {alerts > 0 && <span style={{ flex: 'none', padding: '2px 4px', background: 'var(--live)', color: '#fff', borderRadius: 2, font: DISPLAY(10), letterSpacing: '.08em', whiteSpace: 'nowrap' }}>LINEUP · {alerts}</span>}
              </div>
            )}
          </div>
          <div style={{ padding: '0 10px', font: DISPLAY(13), letterSpacing: '.1em', fontVariantNumeric: 'tabular-nums', color: state === 'past' ? 'var(--ink)' : 'var(--ink-2)' }}>
            {state === 'past' ? 'FINAL' : pct != null ? `${pct}% / ${100 - pct}%` : ''}
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ font: scoreFont, letterSpacing: '-.01em', fontVariantNumeric: 'tabular-nums', color: oppTone }}>{opp.num}</div>
            {opp.proj && <div style={sub}>{opp.proj}</div>}
          </div>
        </div>
        {pct != null && (
          <div style={{ display: 'flex', gap: 2, height: 7, marginTop: 12 }}>
            <span style={{ width: `${pct}%`, background: fav ? 'var(--ink)' : 'var(--bg-300)' }} />
            <span style={{ flex: 1, background: fav ? 'var(--bg-300)' : 'var(--ink)' }} />
          </div>
        )}
      </div>
    </Link>
  );
}

/**
 * One other matchup: MFL's home team on top, never re-sorted by score so rows
 * don't jump during live updates. The trailing side dims once scoring starts.
 */
function GameRow({ m, state, href }: { m: MatchupView; state: GameState; href: string }) {
  const pre = state === 'future';
  const homeLeads = m.home.scoreValue >= m.away.scoreValue;
  const pct = state === 'past' ? null : split(m, state);
  const line = (side: SideView, leads: boolean) => {
    const { num, proj } = scoreLines(side, state);
    const tone = pre || leads ? 'var(--ink)' : 'var(--ink-2)';
    return (
      <div style={{ display: 'grid', gridTemplateColumns: '28px 1fr auto', alignItems: 'center', gap: 10, minHeight: 36 }}>
        <TeamAvatar name={side.name} icon={side.icon ?? null} size={28} />
        <div style={{ minWidth: 0 }}>
          <div style={{ font: '600 14px/1.2 var(--font-body)', color: tone, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{side.name}</div>
          <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{state === 'active' ? side.meta : recordOnly(side.meta)}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ font: DISPLAY(18), fontVariantNumeric: 'tabular-nums', color: tone }}>{num}</div>
          {proj && <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{proj}</div>}
        </div>
      </div>
    );
  };
  const lFav = (pct ?? 0) >= 50;
  return (
    <Link href={href} style={{ display: 'block', padding: '8px 16px 9px', borderBottom: '1px solid var(--line)' }}>
      {line(m.home, homeLeads)}
      {line(m.away, !homeLeads)}
      {pct != null && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
          <span style={{ width: 30, flex: 'none', font: DISPLAY(12, 800), fontVariantNumeric: 'tabular-nums', color: lFav ? 'var(--ink)' : 'var(--ink-3)' }}>{pct}%</span>
          <span style={{ flex: 1, display: 'flex', gap: 2, height: 5 }}>
            <span style={{ width: `${pct}%`, background: lFav ? 'var(--ink)' : 'var(--bg-300)' }} />
            <span style={{ flex: 1, background: lFav ? 'var(--bg-300)' : 'var(--ink)' }} />
          </span>
          <span style={{ width: 30, flex: 'none', textAlign: 'right', font: DISPLAY(12, 800), fontVariantNumeric: 'tabular-nums', color: lFav ? 'var(--ink-3)' : 'var(--ink)' }}>{100 - pct}%</span>
        </div>
      )}
      {state === 'past' && <div style={{ marginTop: 6, font: DISPLAY(10), letterSpacing: '.12em', color: 'var(--ink-3)' }}>FINAL</div>}
    </Link>
  );
}

/**
 * A seed on a playoff bye, laid out like a game with the opponent's half
 * empty, so you can see how your score stacks up against the teams waiting
 * in the next round. Opens the team's page (there's no matchup to open).
 */
function ByeRow({ side, next, state, mine }: { side: SideView; next: string; state: GameState; mine: boolean }) {
  const { num, proj } = scoreLines(side, state);
  return (
    <Link href={`/league/team/${side.franchiseId}/`} aria-label={`${side.name}, bye this week, ${num}. ${next}`} style={{ display: 'block', padding: '8px 16px 9px', borderBottom: '1px solid var(--line)' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '28px 1fr auto', alignItems: 'center', gap: 10, minHeight: 36 }}>
        <TeamAvatar name={side.name} icon={side.icon ?? null} size={28} mine={mine} />
        <div style={{ minWidth: 0 }}>
          <div style={{ font: '600 14px/1.2 var(--font-body)', color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{side.name}</div>
          <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{state === 'active' ? side.meta : recordOnly(side.meta)}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ font: DISPLAY(18), fontVariantNumeric: 'tabular-nums', color: 'var(--ink)' }}>{num}</div>
          {proj && <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>{proj}</div>}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '28px 1fr', alignItems: 'center', gap: 10, minHeight: 36 }}>
        <span aria-hidden style={{ width: 28, height: 28, borderRadius: 2, border: '1px dashed var(--line)', boxSizing: 'border-box' }} />
        <div style={{ minWidth: 0 }}>
          <div style={{ font: '600 14px/1.2 var(--font-body)', color: 'var(--ink-3)' }}>Bye week</div>
          <div style={{ font: '500 11px/1.2 var(--font-body)', color: 'var(--ink-3)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{next}</div>
        </div>
      </div>
    </Link>
  );
}
