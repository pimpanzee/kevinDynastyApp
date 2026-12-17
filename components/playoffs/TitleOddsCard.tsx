'use client';

import Link from 'next/link';
import TeamAvatar from '@/components/TeamAvatar';
import { DISPLAY } from '@/components/team/format';
import { pct } from '@/lib/playoffs';
import type { PlayoffsView } from '@/lib/types';

/**
 * Title odds: on Matchups during the playoffs, where the median race sits in
 * the regular season (no victory point for the top half once it's knockout).
 * Teams still alive, most likely champion first, a bar each scaled to the
 * favourite; yours in volt. The whole card opens the Playoffs screen.
 */
export default function TitleOddsCard({ view, mine }: { view: PlayoffsView; mine: string }) {
  const alive = Object.entries(view.teams)
    .filter(([, t]) => t.title > 0)
    .sort(([, a], [, b]) => b.title - a.title || a.seed - b.seed);
  if (!alive.length) return null;
  const top = alive[0][1].title;
  return (
    <Link href="/matchups/playoffs/" aria-label="Title odds. Open the playoff bracket" style={{ display: 'block', marginTop: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 32, padding: '0 16px', borderBottom: '1px solid var(--edge)' }}>
        <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
        <span style={{ font: DISPLAY(12), letterSpacing: '.12em' }}>TITLE ODDS</span>
        <span style={{ marginLeft: 'auto', font: DISPLAY(12), letterSpacing: '.12em', color: 'var(--ink-3)' }}>BRACKET ›</span>
      </div>
      <div style={{ padding: '6px 0 8px' }}>
        {alive.map(([id, t]) => {
          const me = id === mine;
          return (
            <div key={id} style={{ display: 'grid', gridTemplateColumns: '12px 22px minmax(0,1fr) 104px 42px', gap: 8, alignItems: 'center', height: 30, padding: '0 16px' }}>
              <span style={{ font: DISPLAY(13, 800), color: 'var(--ink-2)', textAlign: 'right' }}>{t.seed || ''}</span>
              <TeamAvatar name={t.name} icon={t.icon} size={22} mine={me} />
              <span style={{ minWidth: 0, font: `${me ? 700 : 600} 13px/1.2 var(--font-body)`, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.name}</span>
              <span aria-hidden style={{ height: 6, background: 'var(--bg-300)', borderRadius: 1, position: 'relative' }}>
                <span style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${(t.title / top) * 100}%`, background: me ? 'var(--volt)' : 'var(--ink)', borderRadius: 1 }} />
              </span>
              <span style={{ textAlign: 'right', font: DISPLAY(15), fontVariantNumeric: 'tabular-nums' }}>{pct(t.title)}%</span>
            </div>
          );
        })}
      </div>
    </Link>
  );
}
