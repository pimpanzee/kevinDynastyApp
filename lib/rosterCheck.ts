import type { TeamsData } from '@/lib/types';

/**
 * A soft roster check for moves and trades: what would be off about the
 * roster once the move goes through. It only warns; every move can still be
 * sent, since an owner may have another move lined up before kickoff.
 *
 * Checks, all on the roster as it will be:
 *  - active roster size against the league's 20–22 (IR and taxi don't count);
 *  - salary against the cap (callers pass it with adjustments, dead cap and
 *    any 30% retention already counted);
 *  - whether the active players can fill a legal lineup, from the league's
 *    starter rules (superflex takes any position, so it never needs a 2nd QB).
 */
export interface RosterIssue {
  /** Shown bold first. */
  strong: string;
  rest: string;
}

export interface RosterAfter {
  /** Positions of every player on the active roster after the move. */
  activePos: string[];
  /** Salary counting toward the cap after the move. */
  capUsed: number;
}

export interface RosterRules {
  cap: number;
  limits: Pick<TeamsData['limits'], 'rosterMin' | 'rosterMax'>;
  lineup: TeamsData['lineup'];
}

const money = (n: number) => `$${n.toLocaleString('en-US', Number.isInteger(n) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const plural = (pos: string, n: number) => (n === 1 ? pos : `${pos}s`);

export function rosterIssues(after: RosterAfter, rules: RosterRules, week?: number): RosterIssue[] {
  const out: RosterIssue[] = [];
  const { rosterMin, rosterMax } = rules.limits;
  const n = after.activePos.length;
  if (n > rosterMax) out.push({ strong: `Active roster goes to ${n},`, rest: ` ${n - rosterMax === 1 ? '' : `${n - rosterMax} `}over the ${rosterMax} max.` });
  if (n < rosterMin) out.push({ strong: `Active roster drops to ${n},`, rest: ` under the ${rosterMin} minimum.` });

  const over = Math.round((after.capUsed - rules.cap) * 100) / 100;
  if (rules.cap > 0 && over > 0) out.push({ strong: `${money(over)} over the ${money(rules.cap)} cap.`, rest: ' You can’t set a lineup until you’re back under.' });

  // A lineup can be filled when every position has its minimum and, capped
  // at each position's maximum, there are enough players for every slot.
  const count: Record<string, number> = {};
  for (const p of after.activePos) count[p] = (count[p] ?? 0) + 1;
  const whose = week ? `Your week ${week} lineup` : 'Your lineup';
  const positions = Object.entries(rules.lineup.positions);
  let short = false;
  for (const [pos, lim] of positions) {
    const have = count[pos] ?? 0;
    if (have >= lim.min) continue;
    short = true;
    out.push({
      strong: have === 0 ? `No active ${pos} left.` : `Only ${have} active ${plural(pos, have)}.`,
      rest: ` ${whose} needs ${lim.min} ${plural(pos, lim.min)}.`,
    });
  }
  if (!short && positions.length) {
    const fillable = positions.reduce((t, [pos, lim]) => t + Math.min(count[pos] ?? 0, lim.max), 0);
    // MFL's own minimum is looser (7); the league starts a full 10.
    if (fillable < rules.lineup.max) {
      out.push({ strong: `Only ${fillable} active players can start.`, rest: ` ${whose} has ${rules.lineup.max} spots.` });
    }
  }
  return out;
}
