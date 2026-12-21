'use client';

import { useEffect, useState } from 'react';
import type { LiveStatsFeed } from '@/lib/useLive';

/**
 * Scores are normally under three minutes old: the relay re-reads MFL every
 * 90 seconds and the app asks it every minute. Past this, say they're behind.
 */
export const BEHIND_MS = 4 * 60 * 1000;

/** "40s", "3 min", "1 hr 5 min". */
export function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} hr ${m % 60} min` : `${h} hr`;
}

/** What the stamp says for scores read at `fetchedAt`, as of `now`. */
export function stampText(fetchedAt: number, stale: boolean, now: number): { text: string; behind: boolean } {
  const age = now - fetchedAt;
  const behind = stale || age >= BEHIND_MS;
  return {
    text: behind ? `Scores may be behind: last updated ${ago(age)} ago` : `Scores updated ${ago(age)} ago`,
    behind,
  };
}

/** Where live points are coming from right now, for the stamp. */
export type ScoreSource = 'sleeper' | 'mfl-fallback' | 'mfl';

/** The source a live stats feed implies: Sleeper once its stats land, MFL while it's down. */
export function sourceOf(feed: LiveStatsFeed): ScoreSource {
  return feed.down ? 'mfl-fallback' : feed.stats && feed.at ? 'sleeper' : 'mfl';
}

/** What the stamp says, as of `now`. MFL running behind outranks the rest. */
export function liveStampText(
  mfl: { fetchedAt: number; stale: boolean },
  source: ScoreSource,
  sleeperAt: number | null,
  now: number,
): { text: string; behind: boolean } {
  const base = stampText(mfl.fetchedAt, mfl.stale, now);
  if (source === 'sleeper' && sleeperAt) return { text: `Live from Sleeper · ${ago(now - sleeperAt)} ago`, behind: false };
  if (base.behind) return base;
  if (source === 'mfl-fallback') return { text: `Sleeper isn’t answering · MFL scores, ${ago(now - mfl.fetchedAt)} ago`, behind: true };
  return base;
}

const infoIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
    <circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" />
  </svg>
);

/**
 * "Live from Sleeper · 12s ago" under live scores, ticking, so a frozen feed
 * is obvious. With Sleeper's stats in hand the age is theirs, and the ⓘ opens
 * a note on why (about two minutes ahead of MFL) and the fallback. When
 * Sleeper has gone quiet mid-game it says scores are MFL's for now; without
 * stats it is MFL's "Scores updated 40s ago". Orange once MFL's scores are
 * BEHIND_MS old or the relay says MFL isn't answering, or Sleeper is down.
 */
export default function LiveStamp({ fetchedAt, stale, feed, style }: { fetchedAt: number; stale: boolean; feed?: LiveStatsFeed; style?: React.CSSProperties }) {
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const source: ScoreSource = feed ? sourceOf(feed) : 'mfl';
  const sleeperAt = feed?.at ?? null;
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(t);
  }, [fetchedAt, sleeperAt]);

  const { text, behind } = liveStampText({ fetchedAt, stale }, source, sleeperAt, now);
  const explain = source !== 'mfl';
  const para = { margin: '6px 0 0', font: '500 12px/1.45 var(--font-body)', color: 'var(--ink-2)' } as const;
  return (
    <>
      <div
        style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 16px', font: '500 11px/1.2 var(--font-body)', color: behind ? 'var(--fall)' : 'var(--ink-3)', fontVariantNumeric: 'tabular-nums', ...style }}
      >
        <span aria-hidden style={{ width: 6, height: 6, borderRadius: 3, background: behind ? 'var(--fall)' : 'var(--live)', flex: 'none' }} />
        {text}
        {explain && (
          <button
            type="button" aria-expanded={open} aria-label={open ? 'Hide where live scores come from' : 'Where live scores come from'}
            onClick={() => setOpen((v) => !v)}
            style={{ display: 'flex', alignItems: 'center', margin: '-8px -8px -8px -4px', padding: 8, border: 0, background: 'none', color: open ? 'var(--ink)' : 'inherit', cursor: 'pointer' }}
          >
            {infoIcon}
          </button>
        )}
      </div>
      {explain && open && (
        <div style={{ margin: '2px 16px 8px', padding: '12px 14px', background: 'var(--bg-200)', border: '1px solid var(--line)', borderRadius: 2, boxShadow: 'inset 3px 0 0 var(--volt)' }}>
          {source === 'sleeper' ? (
            <>
              <div style={{ font: '700 13px/1.3 var(--font-body)', color: 'var(--ink)' }}>Why Sleeper?</div>
              <p style={para}>While games are on, points come from Sleeper’s stat feed, about 2 minutes ahead of MFL. A touchdown shows here about a minute after the play; MFL takes about three.</p>
              <p style={para}>If Sleeper stops answering, scores switch back to MFL on their own. Once a game is final, MFL’s number stands.</p>
            </>
          ) : (
            <>
              <div style={{ font: '700 13px/1.3 var(--font-body)', color: 'var(--ink)' }}>Showing MFL scores</div>
              <p style={para}>Sleeper’s stat feed hasn’t answered for over a minute, so live points are MFL’s for now, about 2 minutes behind the play.</p>
              <p style={para}>The app switches back to Sleeper as soon as it answers.</p>
            </>
          )}
        </div>
      )}
    </>
  );
}
