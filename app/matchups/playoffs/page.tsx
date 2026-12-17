import { getPlayoffsView, getWeekView } from '@/lib/mfl/view';
import PlayoffsScreen from './PlayoffsScreen';

/**
 * Playoffs: the title bracket and every team's odds, rebuilt with the site.
 * The current week's matchups come along so the odds can follow live scores.
 */
export default async function PlayoffsPage() {
  const [view, week] = await Promise.all([getPlayoffsView(), getWeekView(undefined)]);
  return <PlayoffsScreen view={view} week={week} />;
}
