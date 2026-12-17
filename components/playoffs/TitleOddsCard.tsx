'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { spread } from '@/components/MedianRace';
import TeamAvatar from '@/components/TeamAvatar';
import { DISPLAY } from '@/components/team/format';
import { pct } from '@/lib/playoffs';
import type { PlayoffsView } from '@/lib/types';

/**
 * Title odds: on Matchups during the playoffs, where the median race sits in
 * the regular season (no victory point for the top half once it's knockout).
 * One bar split between the teams still alive, favourite first, each share
 * its title chance. Icons sit above their share (spread apart when shares are
 * thin, with a leader line to the segment, as in the median race) and the
 * percentage below; yours is volt. The whole card opens the Playoffs screen.
 */

/** Segment fills for the other teams, darkening down the order. */
const SHADES = ['var(--ink)', 'var(--ink-2)', 'var(--ink-3)', 'var(--edge)', 'var(--bg-300)'];
const ICON = 22;
/** Top of the bar; icons sit above it, percentages below. Sized to the median race's footprint. */
const ROW = 26;
const BAR = 7;

export default function TitleOddsCard({ view, mine }: { view: PlayoffsView; mine: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(358);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth || 358);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const alive = Object.entries(view.teams)
    .filter(([, t]) => t.title > 0)
    .sort(([, a], [, b]) => b.title - a.title || a.seed - b.seed);
  if (!alive.length) return null;
  const total = alive.reduce((s, [, t]) => s + t.title, 0);

  // Segment centres in px, then icon positions spread so none overlap.
  let x = 0;
  const centres = alive.map(([, t]) => {
    const w = (t.title / total) * width;
    const c = x + w / 2;
    x += w;
    return c;
  });
  const iconX = spread(centres, width);
  let shade = 0;
  const fill = alive.map(([id]) => (id === mine ? 'var(--volt)' : SHADES[Math.min(shade++, SHADES.length - 1)]));

  return (
    <Link href="/matchups/playoffs/" aria-label="Title odds. Open the playoff bracket" style={{ display: 'block', padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', minHeight: 14 }}>
        <span style={{ font: DISPLAY(12), letterSpacing: '.12em', color: 'var(--ink-3)' }}>TITLE ODDS</span>
        <span style={{ marginLeft: 'auto', font: DISPLAY(12), letterSpacing: '.12em', color: 'var(--ink-3)' }}>BRACKET ›</span>
      </div>
      <div ref={ref} aria-hidden style={{ position: 'relative', marginTop: 8, height: ROW + BAR + 13 }}>
        <svg width={width} height={ROW + BAR} style={{ position: 'absolute', inset: 0, overflow: 'visible' }}>
          {alive.map(([id], i) => (
            <line key={id} x1={iconX[i]} y1={ICON + 2} x2={centres[i]} y2={ROW - 2} stroke={id === mine ? 'var(--volt)' : 'var(--edge)'} strokeWidth={id === mine ? 1.5 : 1} />
          ))}
        </svg>
        {alive.map(([id, t], i) => (
          <span key={id} style={{ position: 'absolute', left: iconX[i] - ICON / 2, top: 0, borderRadius: 2, boxShadow: id === mine ? '0 0 0 2px var(--bg-000), 0 0 0 3.5px var(--volt)' : undefined, zIndex: id === mine ? 2 : 1 }}>
            <TeamAvatar name={t.name} icon={t.icon} size={ICON} mine={id === mine} />
          </span>
        ))}
        <div style={{ position: 'absolute', left: 0, right: 0, top: ROW, height: BAR, display: 'flex', gap: 2 }}>
          {alive.map(([id, t], i) => (
            <span key={id} style={{ width: `${(t.title / total) * 100}%`, minWidth: 3, background: fill[i], borderRadius: 1 }} />
          ))}
        </div>
        {alive.map(([id, t], i) => (
          <span key={id} style={{ position: 'absolute', left: iconX[i] - 18, width: 36, top: ROW + BAR + 2, textAlign: 'center', font: DISPLAY(12), fontVariantNumeric: 'tabular-nums', color: id === mine ? 'var(--volt)' : 'var(--ink)' }}>
            {pct(t.title)}%
          </span>
        ))}
      </div>
      <ol style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', margin: -1, padding: 0 }}>
        {alive.map(([id, t]) => <li key={id}>{t.name} {pct(t.title)}% to win the title</li>)}
      </ol>
    </Link>
  );
}
