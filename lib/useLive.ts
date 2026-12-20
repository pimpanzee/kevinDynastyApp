'use client';

import { useEffect, useState } from 'react';
import type { LiveData } from '@/lib/live';
import type { Stats } from '@/lib/scoring';

/** Relay base URL, baked in at build time. Unset means no live updates. */
const LIVE_URL = process.env.NEXT_PUBLIC_LIVE_URL ?? '';

/**
 * How often to ask the relay. It refreshes from MFL at most every 90 seconds
 * whoever asks, so polling faster than that only re-reads its copy.
 */
const POLL_MS = 60 * 1000;
/** Between games only lineups change; every couple of minutes is plenty. */
const IDLE_POLL_MS = 2 * 60 * 1000;

/** What useLive returns: the relay's data, and whether any game had kicked off when it was read. */
export type LiveRead = LiveData & { started: boolean };

/**
 * Latest liveScoring for `week` from the relay, polled while the tab is
 * visible and the week isn't over: every minute while one of `spans` (games
 * being played) contains now, every two otherwise — between games it still
 * carries lineup changes. Null on a finished week, a simulated clock (no
 * spans), or when no relay is configured.
 */
export function useLive(week: number, spans: Array<[number, number]> | null): LiveRead | null {
  const [live, setLive] = useState<LiveRead | null>(null);

  useEffect(() => {
    if (!LIVE_URL || !spans) return;
    let cancelled = false;
    const controller = new AbortController();

    const inPlay = () => spans.some(([start, end]) => Date.now() >= start && Date.now() <= end);
    let last = 0;
    const poll = async (force = false) => {
      const now = Date.now();
      if (document.hidden) return;
      if (!force && now - last < (inPlay() ? POLL_MS : IDLE_POLL_MS) - 1000) return;
      last = now;
      try {
        const res = await fetch(`${LIVE_URL.replace(/\/$/, '')}/live?week=${week}`, { signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json()) as LiveData;
        if (!cancelled && data.week === week) setLive({ ...data, started: now >= spans[0][0] });
      } catch {
        // A missed poll just leaves the last data up; the next one retries.
      }
    };

    poll(true);
    const timer = setInterval(() => poll(), POLL_MS);
    const onVisible = () => { if (!document.hidden) poll(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // Spans come from the build and never change while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [week]);

  return live;
}

/**
 * How often to read live stats. Through the relay it's small and Sleeper's
 * origin is fresh within seconds, so a TD shows within ~15 s; read straight
 * from Sleeper it's the whole league's stats (~0.5 MB) behind a CDN cache, so
 * no faster than every two minutes.
 */
const STATS_POLL_MS = 15 * 1000;
const DIRECT_STATS_POLL_MS = 2 * 60 * 1000;

/** The Sleeper ids from a list view's MFL id → [Sleeper id, position] map. */
export function sleeperIdsOf(ids: Record<string, [string, string]> | undefined): string[] | undefined {
  return ids ? [...new Set(Object.values(ids).map(([sid]) => sid))] : undefined;
}

/**
 * Box-score stats for a week while one of `spans` contains now and the tab is
 * visible: through the relay's /stats (Sleeper re-read every ~15 s, only
 * `players`), or straight from Sleeper's `url` when no relay is configured or
 * the relay fails. Outside the slates it reads once on open (and on return
 * to the tab) once the week's first game has started, so finished games show
 * their final stats. Null before the week's first kickoff, on a simulated
 * clock (no spans), or until the first read lands.
 */
export function useLiveStats(
  week: number,
  url: string | undefined,
  players: string[] | undefined,
  spans: Array<[number, number]> | null,
): Record<string, Stats> | null {
  const [stats, setStats] = useState<Record<string, Stats> | null>(null);

  useEffect(() => {
    if (!url || !spans) return;
    let cancelled = false;
    const controller = new AbortController();
    const relayUrl = LIVE_URL && players?.length
      ? `${LIVE_URL.replace(/\/$/, '')}/stats?week=${week}&ids=${players.join(',')}`
      : '';
    let last = 0;

    const read = async (): Promise<Record<string, Stats> | null> => {
      if (relayUrl) {
        try {
          const res = await fetch(relayUrl, { signal: controller.signal });
          if (res.ok) return ((await res.json()) as { stats: Record<string, Stats> }).stats;
        } catch {
          if (controller.signal.aborted) return null;
        }
      }
      // No relay, or it failed: Sleeper directly, at its own slower pace.
      if (relayUrl && Date.now() - last < DIRECT_STATS_POLL_MS) return null;
      last = Date.now();
      const res = await fetch(url, { signal: controller.signal });
      return res.ok ? ((await res.json()) as Record<string, Stats>) : null;
    };

    const poll = async (force = false) => {
      const now = Date.now();
      if (document.hidden) return;
      // Between slates (Saturday night, Sunday night) the page still needs one
      // read: the build's stats are from whenever it last ran, often mid-game,
      // so without it a finished game's breakdown is stale and the rest of his
      // score shows as "Other". On open or return to the tab, read once if any
      // slate has started; the 15 s polling stays inside the slates.
      const inSlate = spans.some(([start, end]) => now >= start && now <= end);
      const started = spans.some(([start]) => now >= start);
      if (!inSlate && !(force && started)) return;
      if (!relayUrl && !force && now - last < DIRECT_STATS_POLL_MS - 1000) return;
      try {
        const body = await read();
        if (body && !cancelled) setStats(body);
      } catch {
        // Keep the last stats; the next poll retries.
      }
    };

    poll(true);
    const timer = setInterval(() => poll(), STATS_POLL_MS);
    const onVisible = () => { if (!document.hidden) poll(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // As with useLive, inputs come from the build and never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, week]);

  return stats;
}
