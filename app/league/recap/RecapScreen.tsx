'use client';

import { useEffect, useMemo, useState } from 'react';
import TeamAvatar from '@/components/TeamAvatar';
import LeagueFrame from '@/components/league/LeagueFrame';
import TeamLink from '@/components/league/TeamLink';
import SectionHead from '@/components/team/SectionHead';
import { DISPLAY } from '@/components/team/format';
import { useMyTeam } from '@/lib/myTeam';
import { useHistory } from '@/lib/useHistory';

/**
 * League › Recap: the week's AI-written recap (relay GET /recap?v=2), newest
 * first, with a dropdown of everything written this season: each week, plus
 * the playoff preview after the regular season and the season roundup after
 * the final (articles: sections of short items). Scores come from the league
 * history; the words are the recap's own.
 */

const RELAY = (process.env.NEXT_PUBLIC_LIVE_URL ?? '').replace(/\/$/, '');
const SEASON = Number(process.env.NEXT_PUBLIC_SEASON ?? new Date().getFullYear());

interface Article {
  headline: string;
  intro: string;
  /** A picture served by the site, e.g. the playoff bracket. */
  image?: string;
  /** Where it first ran, shown at the foot (the preview was a league article on MFL). */
  source?: string;
  sections: Array<{ title: string; items: Array<{ title: string; text: string }> }>;
}

interface Entry { id: string; label: string }

type Recap = {
  season: number;
  writtenAt: number;
  weeks: number[];
  entries?: Entry[];
} & (
  | { article: true; week: string; label: string; recap: Article }
  | { article?: undefined; week: number; round?: string; recap: WeekRecap }
);

interface WeekRecap {
    headline: string;
    intro: string;
    /** headline: the game's own headline (recaps from before it was added have none). */
    matchups: Array<{ headline?: string; winner: string; loser: string; text: string }>;
    storylines: Array<{ title: string; text: string }>;
    /** Next week's games, previewed (head-to-head and postseason history). */
    preview?: Array<{ game: string; headline: string; text: string }>;
    /** Recaps from before the preview: one line on next week's best game. */
    nextWeek?: string;
}

type Team = { id: string; name: string; icon: string | null };

export default function RecapScreen({ franchises, myFranchiseId }: { franchises: Team[]; myFranchiseId: string }) {
  const mine = useMyTeam(myFranchiseId);
  const history = useHistory();
  const [week, setWeek] = useState<string | null>(null);
  const [data, setData] = useState<Recap | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'none' | 'error'>('loading');

  // A recap push opens ?week=N.
  useEffect(() => {
    const w = new URLSearchParams(window.location.search).get('week');
    if (w && /^([1-9]\d?|preview|roundup)$/.test(w)) setWeek(w);
  }, []);

  useEffect(() => {
    if (!RELAY) return setState('none');
    let live = true;
    setState('loading');
    fetch(`${RELAY}/recap?v=2${week ? `&week=${week}` : ''}`, { cache: 'no-store' })
      .then(async (r) => {
        const body = await r.json().catch(() => null);
        if (!live) return;
        if (r.ok && body?.recap) {
          setData(body);
          setState('ready');
        } else setState(r.status === 404 ? 'none' : 'error');
      })
      .catch(() => live && setState('error'));
    return () => {
      live = false;
    };
  }, [week]);

  const byName = useMemo(() => new Map(franchises.map((f) => [f.name, f])), [franchises]);
  /** This week's score for a team, from the stored history. */
  const score = useMemo(() => {
    const m = new Map<string, number>();
    for (const [s, w, home, hs, away, as] of history?.games ?? []) {
      if (s === data?.season && w === data?.week) {
        m.set(home, hs);
        m.set(away, as);
      }
    }
    return (id?: string) => (id && m.has(id) ? m.get(id)!.toFixed(1) : '');
  }, [history, data]);
  const entries: Entry[] = data?.entries ?? (data?.weeks ?? []).map((w) => ({ id: String(w), label: `Wk ${w}` }));

  return (
    <LeagueFrame>
      <div style={{ flex: 1, overflowY: 'auto', background: 'var(--bg-100)', paddingBottom: 24 }}>
        {data && entries.length > 1 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', borderBottom: '1px solid var(--line)' }}>
            <label htmlFor="recap-week" style={{ font: DISPLAY(12), letterSpacing: '.1em', color: 'var(--ink-3)' }}>
              WEEK
            </label>
            <div style={{ position: 'relative' }}>
              <select
                id="recap-week"
                value={String(data.week)}
                onChange={(e) => setWeek(e.target.value)}
                style={{
                  appearance: 'none', WebkitAppearance: 'none', height: 32, padding: '0 34px 0 12px', borderRadius: 2, cursor: 'pointer',
                  border: '1px solid var(--volt)', background: 'transparent', color: 'var(--ink)',
                  font: DISPLAY(13), letterSpacing: '.1em',
                }}
              >
                {[...entries].reverse().map((e, i) => (
                  <option key={e.id} value={e.id} style={{ color: '#000' }}>
                    {e.label.toUpperCase()}{i === 0 ? ' · LATEST' : ''}
                  </option>
                ))}
              </select>
              <svg aria-hidden width="12" height="12" viewBox="0 0 12 12" style={{ position: 'absolute', right: 12, top: 10, pointerEvents: 'none' }}>
                <path d="M2 4l4 4 4-4" fill="none" stroke="var(--volt)" strokeWidth="2" />
              </svg>
            </div>
          </div>
        )}

        {state === 'loading' && !data && <Note>Loading the recap…</Note>}
        {state === 'none' && <Note>No recap yet. It lands every Tuesday morning after the week ends.</Note>}
        {state === 'error' && <Note>Couldn&apos;t load the recap. Pull to refresh or try again later.</Note>}

        {data?.article && <ArticleView data={data} byName={byName} mine={mine} loading={state === 'loading'} />}

        {data && !data.article && (
          <article style={{ opacity: state === 'loading' ? 0.5 : 1, transition: 'opacity .15s' }}>
            <header style={{ padding: '18px 16px 16px', borderBottom: '1px solid var(--edge)', background: 'linear-gradient(180deg, var(--bg-200), var(--bg-100))' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, font: DISPLAY(11), letterSpacing: '.14em', color: 'var(--ink-3)' }}>
                <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
                WEEK {data.week} RECAP{data.round ? ` · ${data.round.toUpperCase()}` : ''} · {data.season}
              </div>
              <h1 style={{ margin: '10px 0 0', font: DISPLAY(26, 800), lineHeight: 1.08, letterSpacing: '.01em', textTransform: 'uppercase', textWrap: 'balance' }}>
                {data.recap.headline}
              </h1>
              {data.recap.intro && (
                <p style={{ margin: '10px 0 0', font: '500 15px/1.45 var(--font-body)', color: 'var(--ink-2)' }}>{data.recap.intro}</p>
              )}
            </header>

            <SectionHead label="THE GAMES" right={`${data.recap.matchups.length}`} />
            {data.recap.matchups.map((m, i) => {
              const w = byName.get(m.winner);
              const l = byName.get(m.loser);
              const meIn = w?.id === mine || l?.id === mine;
              return (
                <section key={i} style={{ padding: '12px 16px 14px', borderBottom: '1px solid var(--line)', background: meIn ? 'var(--bg-200)' : undefined, boxShadow: meIn ? 'inset 3px 0 0 var(--volt)' : undefined }}>
                  {m.headline && (
                    <h2 style={{ margin: '0 0 6px', font: DISPLAY(16, 800), lineHeight: 1.15, letterSpacing: '.02em', textTransform: 'uppercase', textWrap: 'balance' }}>
                      {m.headline}
                    </h2>
                  )}
                  <Side team={w} name={m.winner} pts={score(w?.id)} won mine={mine} />
                  <Side team={l} name={m.loser} pts={score(l?.id)} won={false} mine={mine} />
                  <p style={{ margin: '8px 0 0', font: '400 14px/1.45 var(--font-body)', color: 'var(--ink)' }}>{m.text}</p>
                </section>
              );
            })}

            {data.recap.storylines.length > 0 && (
              <>
                <SectionHead label="STORYLINES" />
                <div style={{ padding: '10px 16px 4px', display: 'grid', gap: 10 }}>
                  {data.recap.storylines.map((s, i) => (
                    <div key={i} style={{ padding: '10px 12px', background: 'var(--bg-200)', borderLeft: '3px solid var(--volt)', borderRadius: 2 }}>
                      <div style={{ font: DISPLAY(14), letterSpacing: '.04em', textTransform: 'uppercase' }}>{s.title}</div>
                      <p style={{ margin: '6px 0 0', font: '400 14px/1.45 var(--font-body)', color: 'var(--ink-2)' }}>{s.text}</p>
                    </div>
                  ))}
                </div>
              </>
            )}

            {data.recap.preview && data.recap.preview.length > 0 && (
              <>
                <SectionHead label={`UP NEXT · WEEK ${data.week + 1}`} right={`${data.recap.preview.length}`} />
                {data.recap.preview.map((p, i) => {
                  const [a, b] = p.game.split(/\s+vs\.?\s+/i);
                  const ta = byName.get(a), tb = byName.get(b ?? '');
                  const meIn = ta?.id === mine || tb?.id === mine;
                  return (
                    <section key={i} style={{ padding: '12px 16px 14px', borderBottom: '1px solid var(--line)', background: meIn ? 'var(--bg-200)' : undefined, boxShadow: meIn ? 'inset 3px 0 0 var(--volt)' : undefined }}>
                      <h2 style={{ margin: '0 0 6px', font: DISPLAY(16, 800), lineHeight: 1.15, letterSpacing: '.02em', textTransform: 'uppercase', textWrap: 'balance' }}>
                        {p.headline}
                      </h2>
                      {b ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 30 }}>
                          <PreviewTeam team={ta} name={a} mine={mine} />
                          <span style={{ font: DISPLAY(11), letterSpacing: '.1em', color: 'var(--ink-3)' }}>VS</span>
                          <PreviewTeam team={tb} name={b} mine={mine} />
                        </div>
                      ) : (
                        <div style={{ font: '600 13px/1.3 var(--font-body)', color: 'var(--ink-2)' }}>{p.game}</div>
                      )}
                      <p style={{ margin: '8px 0 0', font: '400 14px/1.45 var(--font-body)', color: 'var(--ink)' }}>{p.text}</p>
                    </section>
                  );
                })}
              </>
            )}

            {!data.recap.preview && data.recap.nextWeek && (
              <>
                <SectionHead label={`UP NEXT · WEEK ${data.week + 1}`} />
                <p style={{ margin: 0, padding: '10px 16px', font: '400 14px/1.45 var(--font-body)', color: 'var(--ink-2)' }}>{data.recap.nextWeek}</p>
              </>
            )}

            <p style={{ margin: '12px 16px 0', font: DISPLAY(10), letterSpacing: '.1em', color: 'var(--ink-3)' }}>
              WRITTEN BY CLAUDE FROM THE LEAGUE&apos;S RESULTS
            </p>
          </article>
        )}
      </div>
    </LeagueFrame>
  );
}

function Side({ team, name, pts, won, mine }: { team?: Team; name: string; pts: string; won: boolean; mine: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, height: 30, color: won ? 'var(--ink)' : 'var(--ink-3)' }}>
      <TeamLink id={team?.id} mine={mine}>
        <TeamAvatar name={name} icon={team?.icon ?? null} size={24} mine={team?.id === mine} />
      </TeamLink>
      <TeamLink id={team?.id} mine={mine} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: `${won ? 700 : 500} 14px/1.2 var(--font-body)` }}>
        {name}
      </TeamLink>
      <span style={{ font: DISPLAY(18, won ? 800 : 600), fontVariantNumeric: 'tabular-nums', color: won ? 'var(--ink)' : 'var(--ink-3)' }}>{pts}</span>
    </div>
  );
}

function PreviewTeam({ team, name, mine }: { team?: Team; name: string; mine: string }) {
  return (
    <span style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
      <TeamLink id={team?.id} mine={mine}>
        <TeamAvatar name={name} icon={team?.icon ?? null} size={24} mine={team?.id === mine} />
      </TeamLink>
      <TeamLink id={team?.id} mine={mine} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', font: '600 14px/1.2 var(--font-body)' }}>
        {name}
      </TeamLink>
    </span>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p style={{ margin: 0, padding: '28px 16px', font: '500 14px/1.45 var(--font-body)', color: 'var(--ink-3)', textAlign: 'center' }}>{children}</p>;
}

/**
 * An article: the playoff preview or the season roundup. Sections of short
 * items; an item titled with a team's name gets its logo.
 */
function ArticleView({ data, byName, mine, loading }: {
  data: { season: number; label: string; recap: Article };
  byName: Map<string, Team>;
  mine: string;
  loading: boolean;
}) {
  const a = data.recap;
  // The logo only when the title names exactly one team ("A vs B" gets none).
  const names = [...byName.keys()].filter((n) => n.trim());
  const teamIn = (title: string) => {
    const t = title.toLowerCase();
    const found = names.filter((name) => t.includes(name.trim().toLowerCase()));
    return found.length === 1 ? byName.get(found[0]) : undefined;
  };
  return (
    <article style={{ opacity: loading ? 0.5 : 1, transition: 'opacity .15s' }}>
      <header style={{ padding: '18px 16px 16px', borderBottom: '1px solid var(--edge)', background: 'linear-gradient(180deg, var(--bg-200), var(--bg-100))' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, font: DISPLAY(11), letterSpacing: '.14em', color: 'var(--ink-3)' }}>
          <span aria-hidden style={{ width: 6, height: 12, background: 'var(--volt)', transform: 'skewX(-12deg)' }} />
          {data.label.toUpperCase()} · {data.season}
        </div>
        <h1 style={{ margin: '10px 0 0', font: DISPLAY(26, 800), lineHeight: 1.08, letterSpacing: '.01em', textTransform: 'uppercase', textWrap: 'balance' }}>
          {a.headline}
        </h1>
        {a.intro && <p style={{ margin: '10px 0 0', font: '500 15px/1.45 var(--font-body)', color: 'var(--ink-2)' }}>{a.intro}</p>}
      </header>

      {a.image && (
        <div style={{ padding: '12px 16px 0' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={a.image} alt="" style={{ display: 'block', width: '100%', height: 'auto', borderRadius: 4, border: '1px solid var(--line)' }} />
        </div>
      )}

      {a.sections.map((s, i) => (
        <div key={i}>
          <SectionHead label={s.title.toUpperCase()} />
          {s.items.map((it, j) => {
            const t = it.title ? teamIn(it.title) : undefined;
            const meIn = t?.id === mine;
            return (
              <section key={j} style={{ padding: '12px 16px 14px', borderBottom: '1px solid var(--line)', background: meIn ? 'var(--bg-200)' : undefined, boxShadow: meIn ? 'inset 3px 0 0 var(--volt)' : undefined }}>
                {it.title && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                    {t && (
                      <TeamLink id={t.id} mine={mine}>
                        <TeamAvatar name={t.name} icon={t.icon} size={24} mine={meIn} />
                      </TeamLink>
                    )}
                    <h2 style={{ margin: 0, font: DISPLAY(16, 800), lineHeight: 1.15, letterSpacing: '.02em', textTransform: 'uppercase', textWrap: 'balance' }}>{it.title}</h2>
                  </div>
                )}
                <p style={{ margin: 0, font: '400 14px/1.45 var(--font-body)', color: 'var(--ink)' }}>{it.text}</p>
              </section>
            );
          })}
        </div>
      ))}

      <p style={{ margin: '12px 16px 0', font: DISPLAY(10), letterSpacing: '.1em', color: 'var(--ink-3)' }}>
        {(a.source ?? 'Written by Claude from the league\u2019s results').toUpperCase()}
      </p>
    </article>
  );
}
