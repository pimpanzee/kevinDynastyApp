import type { CSSProperties } from 'react';
import type { RosterIssue } from '@/lib/rosterCheck';

/**
 * The orange heads-up box above a move's button: what would be off about the
 * roster once the move goes through. It never blocks the move.
 */
export default function RosterWarning({ title, issues, footer, style }: { title: string; issues: RosterIssue[]; footer: string; style?: CSSProperties }) {
  if (!issues.length) return null;
  return (
    <div role="note" style={{ border: '1px solid color-mix(in srgb, var(--fall) 55%, transparent)', borderRadius: 4, background: 'var(--fall-tint)', ...style }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '9px 12px 0', font: '700 12px/1 var(--font-display)', letterSpacing: '.12em', color: 'var(--fall)' }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M12 2 1 21h22L12 2Zm1 15h-2v2h2v-2Zm0-8h-2v6h2V9Z" /></svg>
        {title}
      </div>
      <ul style={{ margin: 0, padding: '6px 12px 2px', listStyle: 'none' }}>
        {issues.map((x) => (
          <li key={x.strong} style={{ position: 'relative', padding: '4px 0 4px 14px', font: '500 13px/1.4 var(--font-body)', color: 'var(--ink)' }}>
            <span aria-hidden style={{ position: 'absolute', left: 2, top: 11, width: 5, height: 5, borderRadius: '50%', background: 'var(--fall)' }} />
            <b style={{ fontWeight: 700 }}>{x.strong}</b>{x.rest}
          </li>
        ))}
      </ul>
      <div style={{ padding: '4px 12px 10px', font: '500 12px/1.4 var(--font-body)', color: 'var(--ink-2)' }}>{footer}</div>
    </div>
  );
}
