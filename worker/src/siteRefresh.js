/**
 * Rebuild the site soon after a roster move.
 *
 * The site is a static build, so rosters on the matchup, team and trade
 * screens only change when "Deploy site" runs. GitHub's hourly schedule for
 * it is unreliable (runs are often hours apart), so a trade could take half
 * a day to show. The relay's 15-minute run checks MFL's transactions instead
 * and, when there is one it hasn't seen, starts the workflow itself.
 *
 * It also rebuilds at the two moments a finished week changes what the
 * static screens show: when its last game is over (final scores, standings,
 * playoff odds, rankings) and at 00:00 ET Wednesday, when Matchups moves on
 * to the next week. And after a stat correction changes a played week.
 *
 * Needs SITE_REBUILD_TOKEN: a GitHub token that can run workflows on the
 * repository (README). Without it this does nothing.
 */

/**
 * Transactions that move a player onto, off or around a roster. MFL's
 * TRANS_TYPE filter refuses IR and TAXI, so all types are read (`*`) and
 * filtered here. LOAD_ROSTERS is the commissioner editing rosters directly.
 */
export const ROSTER_MOVES = new Set(['TRADE', 'BBID_WAIVER', 'FREE_AGENT', 'WAIVER', 'IR', 'TAXI', 'AUCTION_WON', 'LOAD_ROSTERS']);

/** Newest roster move in an MFL transactions export, as ms (0 when none). */
export function latestMove(body) {
  const raw = body?.transactions?.transaction;
  const all = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return all
    .filter((x) => ROSTER_MOVES.has(x?.type))
    .reduce((t, x) => Math.max(t, (Number(x.timestamp) || 0) * 1000), 0);
}

/** Starts the site's deploy workflow on main. Throws with GitHub's reason on failure. */
export async function dispatchRebuild(env, fetchImpl = fetch) {
  const repo = env.SITE_REPO || 'pimpanzee/kevinDynastyApp';
  const workflow = env.SITE_WORKFLOW || 'pages.yml';
  const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.SITE_REBUILD_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gridlock-live',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ref: 'main' }),
    signal: AbortSignal.timeout(10 * 1000),
  });
  if (res.status !== 204) throw new Error(`GitHub answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

/**
 * First 8 hex digits of the token's SHA-256: shown on GET /history so the
 * token the relay holds can be matched against the GitHub secret (worker.yml
 * prints the same tag) without revealing it.
 */
export async function tokenTag(token) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token ?? ''));
  return [...new Uint8Array(hash).slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One check: `seen` is the newest move already rebuilt for (undefined on the
 * first run, which only takes note). Returns the new state and whether a
 * rebuild is due.
 */
export function decide(seen, latest) {
  if (seen === undefined) return { seen: latest, rebuild: false };
  return latest > seen ? { seen: latest, rebuild: true } : { seen, rebuild: false };
}

/** The site counts a week as over this long after its last kickoff (lib/mfl/schedule.ts WEEK_SETTLE_MS), plus a margin. */
const SETTLE_MS = 4 * 3600 * 1000 + 10 * 60 * 1000;
/** After Matchups' Wednesday switch, so the build sees it. */
const FLIP_MARGIN_MS = 5 * 60 * 1000;

/** 00:00 America/New_York on the first Wednesday after `ms`, as ms. */
export function wednesdayAfter(ms) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' });
  const part = (d, t) => d.find((p) => p.type === t)?.value;
  const parts = fmt.formatToParts(ms);
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part(parts, 'weekday'));
  const ahead = (3 - dow + 7) % 7 || 7;
  const y = Number(part(parts, 'year')), m = Number(part(parts, 'month')) - 1, d = Number(part(parts, 'day')) + ahead;
  // 05:00 UTC is midnight EST; an hour earlier in EDT.
  const est = Date.UTC(y, m, d, 5);
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(est));
  return est - hour * 3600 * 1000;
}

/** When a week's results land on the site: its last game over, then Matchups' Wednesday switch. */
export function weekMilestones(kickoffs) {
  const times = Object.values(kickoffs ?? {}).filter(Boolean);
  if (!times.length) return [];
  const settle = Math.max(...times) + SETTLE_MS;
  return [settle, wednesdayAfter(settle) + FLIP_MARGIN_MS];
}

/**
 * Which milestones are due. `known` are the ones remembered from earlier
 * checks (so a week's milestones aren't lost when MFL moves on to the next
 * week first), `done` the ones already rebuilt for, `fresh` this check's.
 * On the first check (no `done`), past milestones are only noted.
 */
export function dueMilestones({ known = [], done }, fresh, now) {
  const all = [...new Set([...known, ...fresh])].sort((a, b) => a - b);
  const past = all.filter((t) => t <= now && !(done ?? []).includes(t));
  return {
    due: done === undefined ? [] : past,
    known: all.filter((t) => t > now),
    done: [...(done ?? []), ...past].slice(-12),
  };
}
