import { getLeague } from '@/lib/mfl/league';
import { getPlayoffsView } from '@/lib/mfl/view';
import type { PlayoffsView } from '@/lib/types';

/** For a Matchups week: is it a playoff week, and the bracket odds if so. */
export async function playoffBits(week: number): Promise<{ playoffWeek: boolean; playoffs: PlayoffsView | null }> {
  const league = await getLeague();
  const playoffWeek = week > league.lastRegularSeasonWeek;
  return { playoffWeek, playoffs: playoffWeek ? await getPlayoffsView() : null };
}
