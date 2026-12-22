/**
 * Write relay: sends a short allowlist of MFL import requests as the
 * signed-in owner. Any owner in the league signs in once with their MFL
 * username and password (POST /login); the relay swaps those for MFL's login
 * cookie, forgets the password, keeps the cookie encrypted (COOKIE_KEY) and
 * gives the device a session token. Every later call acts as that owner.
 *
 * Rules, from the "MFL suite" plan:
 * - Only the write types below, only league MFL_LEAGUE_ID, never FRANCHISE_ID,
 *   so MFL applies every write to the signed-in owner's own team.
 * - Never store a password. Cookies are stored encrypted, session tokens only
 *   as hashes.
 * - Never retry a write: a timed-out write may still have gone through.
 * - MFL answers failed writes and logins with HTTP 200 and an <error> body,
 *   so the body decides success, not the status.
 * - A login error marks that owner's cookie expired; their writes stop until
 *   they sign in again.
 * - Every write is recorded in the audit log, kept in this Durable Object.
 * - Redirects are never followed: fetch drops the Cookie header on the hop.
 */

import { buildFacts, parsePlayers, readMoves, roundName } from './facts.js';
import { HistoryStore } from './history.js';
import { applyChanges, ledgerForWriter, stepLedger } from './storylines.js';
import { ARTICLE_ID, ARTICLE_SCHEMA, ARTICLES, articleProblems, instructions, keepArticle, problems, RECAP_SCHEMA, recentJokesFrom, roundupInstructions } from './writer.js';
import { buildSeasonFacts } from './season.js';
import { bbidAdds, completedTrades, correctionAlert, inactiveAlerts, INACTIVES_WINDOW_MS, injuryAlerts, injuryIndex, list, lockAlerts, playerIndex, recapAlert, tradeAlerts, waiverAlert, writtenRecapAlert } from './alerts.js';
import { fetchInactives, fetchScoreboard, MFL_TO_ESPN } from './plays.js';
import { newVapidKeys, sendPush } from './webpush.js';
import { decide, dispatchRebuild, dueMilestones, latestMove, tokenTag, weekMilestones } from './siteRefresh.js';

const WRITE_TIMEOUT_MS = 15 * 1000;
const CHECK_TIMEOUT_MS = 10 * 1000;
/** How much of MFL's reply the audit log keeps. */
const REPLY_CHARS = 500;
const AUDIT_LIMIT = 100;

const IDS = /^\d{1,8}(,\d{1,8})*$/;
/** Players, current-year picks (DP_02_05), future picks (FP_0005_2027_2) and blind bid dollars (BB_10.50). */
const ASSETS = /^(\d{1,8}|DP_\d{2}_\d{2}|FP_\d{4}_\d{4}_\d{1,2}|BB_\d{1,4}(\.\d{1,2})?)(,(\d{1,8}|DP_\d{2}_\d{2}|FP_\d{4}_\d{4}_\d{1,2}|BB_\d{1,4}(\.\d{1,2})?))*$/;
/** Blind bids: player_bid_drop, comma separated, "0000" when dropping nobody. Empty clears the round. */
const BIDS = /^(\d{1,8}_\d{1,4}_\d{1,8}(,\d{1,8}_\d{1,4}_\d{1,8})*)?$/;
const TEXT = /^[^\u0000-\u001f<>]{0,250}$/;
const FRANCHISE = /^\d{4}$/;
const WEEK = /^([1-9]|1\d|2[0-2])$/;

/** True when every game of an nflSchedule week has kicked off and finished. */
/** How long after its kickoff a game is surely over (overtime and delays included), as the site counts it. */
export const WEEK_TAIL_MS = 4 * 3600 * 1000;

export function weekOver(schedule, now) {
  const games = list(schedule?.nflSchedule?.matchup);
  return games.length > 0 && games.every((g) => Number(g.kickoff) * 1000 <= now && String(g.gameSecondsRemaining) === '0');
}
const ROUND = /^\d{1,2}$/;
const UNIX_TIME = /^\d{10}$/;

/**
 * The writes this relay will send, and the parameters each may carry. A
 * parameter not listed is refused, which is what keeps FRANCHISE_ID (acting
 * for another team) and the DROP options below out.
 */
export const WRITES = {
  /** Submit lineup. */
  lineup: { required: ['W', 'STARTERS'], params: { W: WEEK, STARTERS: IDS, COMMENTS: TEXT } },
  /** Every pickup in this league goes through blind bid waivers. */
  blindBidWaiverRequest: { required: ['PICKS'], params: { PICKS: BIDS, ROUND, REPLACE: /^1$/ } },
  /** Drop only: adds go through blind bids, never first come first served. */
  fcfsWaiver: { required: ['DROP'], params: { DROP: IDS } },
  ir: { oneOf: ['ACTIVATE', 'DEACTIVATE'], params: { ACTIVATE: IDS, DEACTIVATE: IDS } },
  taxi_squad: { oneOf: ['PROMOTE', 'DEMOTE'], params: { PROMOTE: IDS, DEMOTE: IDS } },
  tradeProposal: {
    required: ['OFFEREDTO', 'WILL_GIVE_UP', 'WILL_RECEIVE'],
    params: { OFFEREDTO: FRANCHISE, WILL_GIVE_UP: ASSETS, WILL_RECEIVE: ASSETS, COMMENTS: TEXT, EXPIRES: UNIX_TIME },
  },
  tradeResponse: {
    required: ['TRADE_ID', 'RESPONSE'],
    params: { TRADE_ID: /^\d{1,10}$/, RESPONSE: /^(accept|reject|revoke)$/, COMMENTS: TEXT },
  },
};

/** The write's parameters as strings, or an error message. */
export function validateWrite(type, params) {
  const spec = Object.hasOwn(WRITES, type) ? WRITES[type] : null;
  if (!spec) return { error: `Write type not allowed: ${String(type).slice(0, 40)}` };
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { error: 'params must be an object' };
  const clean = {};
  for (const [key, raw] of Object.entries(params)) {
    if (!Object.hasOwn(spec.params, key)) return { error: `${type} does not take ${key.slice(0, 40)}` };
    const value = typeof raw === 'number' ? String(raw) : raw;
    if (typeof value !== 'string' || !spec.params[key].test(value)) return { error: `Bad ${key}` };
    clean[key] = value;
  }
  for (const key of spec.required ?? []) {
    if (!(key in clean)) return { error: `${type} needs ${key}` };
  }
  if (spec.oneOf && !spec.oneOf.some((k) => clean[k])) return { error: `${type} needs one of ${spec.oneOf.join(', ')}` };
  return { params: clean };
}

/** MFL's reply to an import: { ok, message, signedOut }. */
export function readImportReply(text) {
  const error = /<error[^>]*>([\s\S]*?)<\/error>/i.exec(text);
  if (error) {
    const message = decode(error[1]).trim() || 'MFL refused the request';
    return { ok: false, message, signedOut: isSignedOut(message) };
  }
  if (/<status[^>]*>\s*OK\s*<\/status>/i.test(text)) return { ok: true, message: 'OK', signedOut: false };
  // Neither: most likely an HTML page (a login form or an outage notice).
  return { ok: false, message: 'Unexpected reply from MFL', signedOut: /<form[^>]*login/i.test(text) };
}

function isSignedOut(message) {
  return /logged in|log in|login|cookie|not authori[sz]ed|restricted to league owners/i.test(message);
}

function decode(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/** First 16 hex chars of the cookie's SHA-256: tells cookies apart without storing one. */
async function fingerprint(cookie) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cookie));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/* ── Sign-in: sessions and the encrypted login store ─────────────────── */

/** A session lasts until it goes this long unused. */
const SESSION_IDLE_MS = 180 * 24 * 3600 * 1000;
/** Sessions kept per owner (oldest dropped): one per phone or browser. */
const MAX_SESSIONS = 10;
/** Sign-in attempts allowed per address, and in all, per LOGIN_WINDOW_MS. */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGINS_PER_IP = 8;
const LOGINS_TOTAL = 60;

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function sha256hex(s) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The AES-256-GCM key from the COOKIE_KEY secret (32 bytes, base64), or null when it isn't set. */
export async function importCookieKey(secret) {
  let raw;
  try {
    raw = fromB64((secret ?? '').trim());
  } catch {
    return null;
  }
  if (raw.length !== 32) return null;
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/**
 * Encrypts an MFL cookie for storage: "v1.<iv>.<ciphertext>". The franchise
 * is bound in as associated data, so a stored login can't be moved to
 * another team's row.
 */
export async function seal(key, cookie, franchiseId) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(franchiseId) }, key, new TextEncoder().encode(cookie));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

/** The cookie back, or null when it can't be decrypted (another key, or tampered with). */
export async function unseal(key, sealed, franchiseId) {
  const [v, iv, ct] = String(sealed).split('.');
  if (v !== 'v1' || !iv || !ct) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv), additionalData: new TextEncoder().encode(franchiseId) }, key, fromB64(ct));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/**
 * Signs in to MFL with a username and password and returns the login cookie
 * (MFL_USER_ID). The password is sent only to MFL's HTTPS login, in a POST
 * body, and is never stored or logged. Follows at most two redirects, and
 * only to MFL over HTTPS.
 */
export async function mflLogin({ season, username, password, userAgent }) {
  let url = `https://api.myfantasyleague.com/${season}/login`;
  const body = new URLSearchParams({ USERNAME: username, PASSWORD: password, XML: '1' });
  let res;
  try {
    for (let hop = 0; ; hop++) {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': userAgent },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) break;
      const target = new URL(next, url);
      if (hop >= 2 || target.protocol !== 'https:' || !/(^|\.)myfantasyleague\.com$/.test(target.hostname)) {
        return { error: 'MFL sent the sign-in somewhere unexpected; try again later.', status: 502 };
      }
      url = target.href;
    }
  } catch {
    return { error: 'MFL didn’t answer; try again shortly.', status: 502 };
  }
  if (res.status === 429) return { error: 'MFL is busy; try again in a minute.', status: 429 };
  if (res.status !== 200) return { error: `MFL answered ${res.status}; try again shortly.`, status: 502 };
  const text = await res.text();
  const error = /<error[^>]*>([\s\S]*?)<\/error>/i.exec(text);
  if (error) return { error: decode(error[1]).trim().slice(0, 200) || 'MFL refused the sign-in.', status: 401 };
  // MFL names the attribute after the cookie: <status MFL_USER_ID="...">OK</status>.
  const status = /<status\b([^>]*)>/i.exec(text);
  const cookie = status && /\bMFL_USER_ID="([^"]+)"/.exec(status[1]);
  if (!cookie) return { error: 'MFL’s reply wasn’t a sign-in; try again later.', status: 502 };
  return { cookie: cookie[1] };
}

export class WriteRelay {
  constructor(state, env) {
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      type TEXT NOT NULL,
      params TEXT NOT NULL,
      outcome TEXT NOT NULL,
      reply TEXT NOT NULL
    )`);
    // One row per MFL login ever used: when it was first seen, last worked,
    // and first failed. first_seen to expired_at is how long an MFL login lasts.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS cookies (
      fingerprint TEXT PRIMARY KEY,
      first_seen INTEGER NOT NULL,
      last_ok INTEGER,
      expired_at INTEGER,
      franchise_id TEXT
    )`);
    // Each signed-in owner's MFL login, encrypted with COOKIE_KEY (seal()).
    // Never a password: sign-in swaps it for MFL's cookie and forgets it.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS owners (
      franchise_id TEXT PRIMARY KEY,
      franchise_name TEXT,
      cookie TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      signed_in_at INTEGER NOT NULL
    )`);
    // The app's sessions: the SHA-256 of each token, never the token itself.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
      hash TEXT PRIMARY KEY,
      franchise_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS logins (ip TEXT NOT NULL, at INTEGER NOT NULL)');
    // Push alerts: the browsers subscribed, whose team each follows and what
    // it wants, alerts already sent (so each goes out once), and state
    // carried between runs.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      prefs TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    // Added with sign-in (build step 7): whose move or device each row is.
    for (const table of ['audit', 'push_subs']) {
      try {
        this.sql.exec(`ALTER TABLE ${table} ADD COLUMN franchise_id TEXT`);
      } catch {
        // Already there.
      }
    }
    // Devices from the single-owner relay belong to nobody now; they subscribe again after signing in.
    this.sql.exec('DELETE FROM push_subs WHERE franchise_id IS NULL');
    this.history = new HistoryStore(this.sql, env);
  }

  getState(k) {
    const row = this.sql.exec('SELECT v FROM state WHERE k = ?', k).toArray()[0];
    return row ? JSON.parse(row.v) : undefined;
  }

  setState(k, v) {
    if (v === undefined) this.sql.exec('DELETE FROM state WHERE k = ?', k);
    else this.sql.exec('INSERT OR REPLACE INTO state (k, v) VALUES (?, ?)', k, JSON.stringify(v));
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    try {
      // Only the scheduled runs reach these; they aren't public routes (index.js).
      if (path === '/alerts') return json(await this.alerts());
      if (path === '/daily') return json(await this.daily());
      if (path === '/history/fill') return json(await this.fillHistory());
      if (path === '/site/refresh') return json(await this.siteRefresh());
      // League history is public data: no sign-in needed.
      if (path === '/history') return json({ ...this.history.summary(), lastFill: this.getState('historyFill') ?? null, siteRefresh: this.getState('siteRefresh') ?? null });
      // The weekly fact sheet the recap is written from: public league data too.
      if (path === '/recap/facts') return reply(await this.facts(url.searchParams.get('week')));
      if (path === '/recap/storylines') return reply(await this.storylines(url.searchParams.get('week')));
      if (path === '/recap' && request.method === 'GET') return reply(this.recap(url.searchParams.get('week'), url.searchParams.get('v') === '2'));
      // The weekly recap task (README) reads its brief, checks drafts and saves the result.
      this.origin = request.headers.get('X-Public-Origin') ?? '';
      if (path === '/recap/brief') return reply(await this.recapBrief(url.searchParams.get('week')));
      if (path === '/recap/check' && request.method === 'POST') {
        return reply(await this.checkRecap(url.searchParams.get('week'), await request.json().catch(() => null)));
      }
      if (path === '/recap/save' && request.method === 'POST') {
        if (!this.recapKeyOk(request)) return json({ error: 'Not allowed' }, 403);
        return reply(await this.saveRecap(url.searchParams.get('week'), await request.json().catch(() => null)));
      }

      if (path === '/login' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        return reply(await this.login(body, request.headers.get('X-Client-IP') ?? 'unknown'));
      }

      // Everything else acts as the signed-in owner.
      const session = await this.session(request);
      if (!session) return json({ error: 'Sign in with your MFL account to make moves.', noSession: true }, 401);
      const o = await this.owner(session.franchiseId);
      if (!o) return json({ error: 'Sign in with your MFL account again.', noSession: true }, 401);

      if (path === '/logout' && request.method === 'POST') {
        return reply(this.logout(o, session, await request.json().catch(() => null)));
      }
      if (path === '/me') return json(await this.me(o));
      if (path === '/audit') return json({ entries: this.audit(o) });
      if (path === '/waivers') return reply(await this.waivers(o));
      if (path === '/trades') return reply(await this.trades(o));
      if (path === '/mine') return reply(await this.mine(o, url.searchParams.get('week')));
      if (path === '/push/key') return json({ publicKey: (await this.vapid()).publicKey });
      if (path === '/push/subscribe' && request.method === 'POST') {
        return reply(this.subscribe(o, await request.json().catch(() => null)));
      }
      if (path === '/push/unsubscribe' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        this.sql.exec('DELETE FROM push_subs WHERE endpoint = ? AND franchise_id = ?', String(body?.endpoint ?? ''), o.franchiseId);
        return json({ ok: true });
      }
      if (path === '/push/test' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        return reply(await this.testPush(o, String(body?.endpoint ?? '')));
      }
      if (path === '/write' && request.method === 'POST') {
        const body = await request.json().catch(() => null);
        return reply(await this.write(o, body?.type, body?.params));
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: e.message }, 500);
    }
  }

  /* ── Sign-in ───────────────────────────────────────────────────────── */

  /** The COOKIE_KEY, imported once. */
  key() {
    this.keyPromise ??= importCookieKey(this.env.COOKIE_KEY);
    return this.keyPromise;
  }

  /**
   * Swaps an owner's MFL username and password for MFL's login cookie,
   * checks the account owns a team in this league, stores the cookie
   * encrypted and starts a session for this device. The password goes
   * nowhere but MFL.
   */
  async login(body, ip) {
    const key = await this.key();
    if (!key) return { error: 'Sign-in isn’t set up on the relay yet (COOKIE_KEY).', status: 503 };
    const username = typeof body?.username === 'string' ? body.username.trim() : '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (!username || !password || username.length > 100 || password.length > 200) {
      return { error: 'Enter your MFL username and password.', status: 400 };
    }

    // Keep the relay from being used to guess MFL passwords.
    const now = Date.now();
    this.sql.exec('DELETE FROM logins WHERE at < ?', now - LOGIN_WINDOW_MS);
    const mine = this.sql.exec('SELECT COUNT(*) AS n FROM logins WHERE ip = ?', ip).one().n;
    const all = this.sql.exec('SELECT COUNT(*) AS n FROM logins').one().n;
    if (mine >= LOGINS_PER_IP || all >= LOGINS_TOTAL) return { error: 'Too many sign-in attempts. Try again in 15 minutes.', status: 429 };
    this.sql.exec('INSERT INTO logins (ip, at) VALUES (?, ?)', ip, now);

    const { MFL_SEASON } = this.env;
    const signIn = await mflLogin({ season: MFL_SEASON, username, password, userAgent: this.env.MFL_USER_AGENT || 'gridlock/1.0' });
    if (signIn.error) return signIn;

    const who = await this.myleagues(signIn.cookie);
    if (who.signedIn === null) return { error: 'MFL accepted the sign-in but didn’t say which team is yours; try again shortly.', status: 502 };
    if (!who.signedIn) return { error: 'That MFL account doesn’t own a team in this league.', status: 403 };

    const franchiseId = who.franchiseId;
    const fp = await fingerprint(signIn.cookie);
    this.sql.exec(
      'INSERT OR REPLACE INTO owners (franchise_id, franchise_name, cookie, fingerprint, signed_in_at) VALUES (?, ?, ?, ?, ?)',
      franchiseId, who.franchiseName, await seal(key, signIn.cookie, franchiseId), fp, now,
    );
    this.sql.exec('INSERT OR IGNORE INTO cookies (fingerprint, first_seen) VALUES (?, ?)', fp, now);
    this.sql.exec('UPDATE cookies SET last_ok = ?, expired_at = NULL, franchise_id = ? WHERE fingerprint = ?', now, franchiseId, fp);

    const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec('INSERT INTO sessions (hash, franchise_id, created_at, last_used) VALUES (?, ?, ?, ?)', await sha256hex(token), franchiseId, now, now);
    this.sql.exec(
      `DELETE FROM sessions WHERE franchise_id = ? AND hash NOT IN (SELECT hash FROM sessions WHERE franchise_id = ? ORDER BY last_used DESC LIMIT ${MAX_SESSIONS})`,
      franchiseId, franchiseId,
    );
    return { session: token, franchiseId, franchiseName: who.franchiseName };
  }

  /** The session a request carries, or null. Idle sessions expire. */
  async session(request) {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') ?? '');
    if (!m) return null;
    const hash = await sha256hex(m[1]);
    const row = this.sql.exec('SELECT franchise_id, last_used FROM sessions WHERE hash = ?', hash).toArray()[0];
    if (!row) return null;
    const now = Date.now();
    if (now - row.last_used > SESSION_IDLE_MS) {
      this.sql.exec('DELETE FROM sessions WHERE hash = ?', hash);
      return null;
    }
    if (now - row.last_used > 3600 * 1000) this.sql.exec('UPDATE sessions SET last_used = ? WHERE hash = ?', now, hash);
    return { hash, franchiseId: row.franchise_id };
  }

  /**
   * A signed-in owner: { franchiseId, franchiseName, value (the MFL cookie),
   * fingerprint, lastOk, expiredAt }, or null when none is stored. A login
   * that no longer decrypts (COOKIE_KEY changed) is dropped, with its sessions.
   */
  async owner(franchiseId) {
    const row = this.sql.exec('SELECT * FROM owners WHERE franchise_id = ?', franchiseId).toArray()[0];
    if (!row) return null;
    const key = await this.key();
    const value = key && (await unseal(key, row.cookie, franchiseId));
    if (!value) {
      if (key) this.forget(franchiseId);
      return null;
    }
    const life = this.sql.exec('SELECT * FROM cookies WHERE fingerprint = ?', row.fingerprint).toArray()[0] ?? {};
    return {
      franchiseId,
      franchiseName: row.franchise_name ?? null,
      value,
      fingerprint: row.fingerprint,
      firstSeen: life.first_seen ?? row.signed_in_at,
      lastOk: life.last_ok ?? null,
      expiredAt: life.expired_at ?? null,
    };
  }

  /** Every owner who has signed in. */
  async owners() {
    const ids = this.sql.exec('SELECT franchise_id FROM owners').toArray().map((r) => r.franchise_id);
    return (await Promise.all(ids.map((id) => this.owner(id)))).filter(Boolean);
  }

  /** Drops an owner's stored login, sessions and devices. */
  forget(franchiseId) {
    this.sql.exec('DELETE FROM owners WHERE franchise_id = ?', franchiseId);
    this.sql.exec('DELETE FROM sessions WHERE franchise_id = ?', franchiseId);
    this.sql.exec('DELETE FROM push_subs WHERE franchise_id = ?', franchiseId);
  }

  /**
   * Signs this device out, and stops its alerts. With `all`, also forgets the
   * owner's MFL login and signs out every device.
   */
  logout(o, session, body) {
    if (body?.all === true) {
      this.forget(o.franchiseId);
      return { ok: true };
    }
    this.sql.exec('DELETE FROM sessions WHERE hash = ?', session.hash);
    if (body?.endpoint) this.sql.exec('DELETE FROM push_subs WHERE endpoint = ? AND franchise_id = ?', String(body.endpoint), o.franchiseId);
    return { ok: true };
  }

  markCookie(o, ok, franchiseName) {
    if (ok) {
      // A working call clears an earlier "expired", which can only have been a misread.
      this.sql.exec('UPDATE cookies SET last_ok = ?, expired_at = NULL WHERE fingerprint = ?', Date.now(), o.fingerprint);
      if (franchiseName) this.sql.exec('UPDATE owners SET franchise_name = ? WHERE franchise_id = ?', franchiseName, o.franchiseId);
      o.expiredAt = null;
    } else {
      this.sql.exec('UPDATE cookies SET expired_at = COALESCE(expired_at, ?) WHERE fingerprint = ?', Date.now(), o.fingerprint);
      o.expiredAt ??= Date.now();
    }
  }

  /**
   * Whether the owner's login is still marked expired after asking MFL
   * again. A mark can be stale (a misread), so it never blocks without a
   * fresh check.
   */
  async expired(o) {
    if (!o.expiredAt) return false;
    const who = await this.me(o);
    return !who.signedIn;
  }

  headers(cookie) {
    return {
      Cookie: `MFL_USER_ID=${cookie}`,
      'User-Agent': this.env.MFL_USER_AGENT || 'gridlock/1.0',
    };
  }

  /**
   * Which team in this league an MFL cookie owns, via myleagues (a
   * user-level call that only api.myfantasyleague.com answers):
   * { signedIn: true, franchiseId, franchiseName }, { signedIn: false,
   * reason, signedOut } or { signedIn: null, reason } when MFL didn't answer.
   */
  async myleagues(cookie) {
    const { MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    let res;
    try {
      res = await fetch(`https://api.myfantasyleague.com/${MFL_SEASON}/export?TYPE=myleagues&FRANCHISE_NAMES=1&JSON=1`, {
        headers: { ...this.headers(cookie), Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch (e) {
      return { signedIn: null, reason: 'mfl-unreachable', error: e.message };
    }
    if (res.status !== 200) return { signedIn: null, reason: `mfl-${res.status}` };
    const body = await res.json().catch(() => ({}));
    if (body.error) {
      const message = body.error.$t ?? 'error';
      return { signedIn: false, reason: 'mfl-error', error: message, signedOut: isSignedOut(message) };
    }
    // The JSON reply's root is "leagues" (the export is myleagues, the element isn't).
    const leagues = (body.leagues ?? body.myleagues)?.league;
    // Each league names itself by its home page URL (…/2026/home/63396); league_id only sometimes.
    const all = Array.isArray(leagues) ? leagues : leagues ? [leagues] : [];
    const league = all.find((l) => l.league_id === MFL_LEAGUE_ID || new RegExp(`/home/${MFL_LEAGUE_ID}(\\D|$)`).test(l.url ?? ''));
    // myleagues answers a dead cookie with an empty list, not an error. A
    // commissioner without a team has no real franchise (0000).
    if (!/^\d{4}$/.test(league?.franchise_id ?? '') || league.franchise_id === '0000') {
      return { signedIn: false, reason: all.length ? 'not-in-league' : 'no-leagues', signedOut: true };
    }
    return { signedIn: true, franchiseId: league.franchise_id, franchiseName: league.franchise_name ?? null };
  }

  /** Is the owner's MFL login still good? Also the daily lifetime check. */
  async me(o) {
    const { MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    const base = { season: MFL_SEASON, league: MFL_LEAGUE_ID, writes: Object.keys(WRITES), franchiseId: o.franchiseId, franchiseName: o.franchiseName };
    const who = await this.myleagues(o.value);
    if (who.signedIn === null) return { ...base, signedIn: null, reason: who.reason, error: who.error, cookie: cookieInfo(o) };
    if (!who.signedIn || who.franchiseId !== o.franchiseId) {
      if (who.signedOut || who.signedIn) this.markCookie(o, false);
      return { ...base, signedIn: false, reason: who.signedIn ? 'other-team' : who.reason, error: who.error, cookie: cookieInfo(o) };
    }
    this.markCookie(o, true, who.franchiseName);
    return { ...base, signedIn: true, franchiseName: who.franchiseName ?? o.franchiseName, cookie: cookieInfo(o) };
  }

  /** The daily run: checks every stored login, which records how long one lasts. */
  async daily() {
    const now = Date.now();
    this.sql.exec('DELETE FROM sessions WHERE last_used < ?', now - SESSION_IDLE_MS);
    const out = {};
    for (const o of await this.owners()) out[o.franchiseId] = (await this.me(o)).signedIn;
    return out;
  }

  /**
   * The scheduled history run (every 15 minutes): reads a few more of MFL's
   * past results into storage (history.js). Needs the week's kickoffs, which
   * the alert run keeps; read here too when nobody has alerts on.
   */
  /**
   * The week lineup alerts are about: MFL's own week until all its games are
   * over (every kickoff more than WEEK_TAIL_MS ago), then the next one. The
   * next week's kickoffs are read once and kept until MFL moves on itself.
   */
  async alertWeek(sched, now, shared, api) {
    const kicks = Object.values(sched.kickoffs ?? {});
    if (!sched.week || !kicks.length || kicks.some((t) => now - t < WEEK_TAIL_MS)) return sched;
    let next = this.getState('schedNext');
    if (!next || next.week !== sched.week + 1 || now - next.at > 6 * 3600 * 1000) {
      try {
        const body = await shared(`${api}&TYPE=nflSchedule&W=${sched.week + 1}`);
        const kickoffs = {};
        for (const g of list(body.nflSchedule?.matchup)) for (const t of list(g.team)) kickoffs[t.id] = Number(g.kickoff) * 1000;
        if (!Object.keys(kickoffs).length) return sched; // season over
        next = { week: sched.week + 1, kickoffs, at: now };
        this.setState('schedNext', next);
      } catch {
        return sched;
      }
    }
    return next;
  }

  async fillHistory() {
    const now = Date.now();
    // The last run's outcome is served with /history, so a stalled backfill can be seen.
    try {
      let sched = this.getState('sched');
      if (!sched || now - sched.at > 6 * 3600 * 1000) {
        const body = await this.history.mfl(`https://api.myfantasyleague.com/${this.env.MFL_SEASON}/export?JSON=1&TYPE=nflSchedule`);
        const kickoffs = {};
        for (const g of list(body.nflSchedule?.matchup)) for (const t of list(g.team)) kickoffs[t.id] = Number(g.kickoff) * 1000;
        sched = { week: Number(body.nflSchedule?.week) || 0, kickoffs, at: now };
        this.setState('sched', sched);
      }
      const r = await this.history.fill({ now, sched });
      this.setState('historyFill', { at: now, reads: r.reads, done: r.done });
      let sent = [];
      if (r.corrections.length) {
        // The site's results, standings and odds are a build: rebuild it (siteRefresh).
        this.setState('correctionPending', now);
        try {
          sent = await this.correctionAlerts(r.corrections);
        } catch (e) {
          sent = [`error: ${e.message}`];
        }
      }
      return { ...r, sent };
    } catch (e) {
      this.setState('historyFill', { at: now, error: e.message });
      throw e;
    }
  }

  /**
   * The fact sheet for a week of this season (facts.js), from the stored
   * history plus that week's transactions, next week's schedule and player
   * names from MFL. Kept for 6 hours. Week defaults to the last one stored.
   */
  async facts(weekParam) {
    if (weekParam && !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    const season = Number(this.env.MFL_SEASON);
    const info = this.history.season(season);
    const stored = Object.keys(info?.weeks ?? {}).map(Number);
    const week = weekParam ? Number(weekParam) : Math.max(0, ...stored);
    if (!stored.includes(week)) return { error: `Week ${week} isn't stored yet`, status: 404 };
    const key = `facts3:${season}:${week}`;
    const cached = this.getState(key);
    if (cached && Date.now() - cached.at < 6 * 3600 * 1000) return cached.facts;

    const teams = this.history.teams(season);
    const latest = Math.max(...stored);
    const seasonMoves = [];
    for (let w = 1; w <= week; w += 1) seasonMoves.push({ week: w, ...(await this.moves(season, w, latest)) });
    const moves = seasonMoves.at(-1);
    const next = [];
    if (week < info.end) {
      const body = await this.history.mfl(this.history.url(season, `TYPE=schedule&W=${week + 1}`));
      for (const m of list(body.schedule?.weeklySchedule?.matchup)) {
        const fs = list(m.franchise);
        if (fs.length === 2) next.push(fs[1]?.isHome === '1' ? [fs[1].id, fs[0].id] : [fs[0].id, fs[1].id]);
      }
    }
    const ids = new Set();
    for (const weeks of Object.values(teams)) for (const p of parsePlayers(weeks[week])) ids.add(p.id);
    const rostered = [...ids];
    for (const m of seasonMoves) {
      for (const t of m.trades) [...t.aGave, ...t.bGave].forEach((id) => /^\d+$/.test(id) && ids.add(id));
      for (const a of m.adds) [a.player, ...a.dropped].forEach((id) => ids.add(id));
    }
    const players = {};
    const all = [...ids].sort();
    for (let i = 0; i < all.length; i += 150) {
      const body = await this.history.mfl(`https://api.myfantasyleague.com/${season}/export?JSON=1&TYPE=players&PLAYERS=${all.slice(i, i + 150).join(',')}`);
      Object.assign(players, playerIndex(body));
    }
    const complete = (info.seasons ?? []).filter((y) => y < season).every((y) => this.history.season(y)?.complete);
    const extras = await this.factExtras(season, week, rostered, week === latest);
    const facts = buildFacts({ season, week, history: this.history.summary(), teams, names: info.names, players, moves, next, regEnd: info.regEnd, seasonMoves, complete, ...extras });
    this.setState(key, { at: Date.now(), facts });
    return facts;
  }

  /**
   * A week's moves (facts.js readMoves): everything after the previous
   * week's games ended, up to the end of this week's games. MFL's own
   * transaction weeks roll over before the games finish (a Sunday trade can
   * land in the next week), so moves are split by time instead. Kept for
   * good once the week is behind us, else 6 hours.
   */
  async moves(season, week, latest) {
    const key = `moves4:${season}:${week}`;
    const cached = this.getState(key);
    if (cached && (week < latest || Date.now() - cached.at < 6 * 3600 * 1000)) return cached.moves;
    const end = await this.weekEnd(season);
    const moves = readMoves(await this.transactions(season), { from: week > 1 ? end(week - 1) : -Infinity, to: end(week) });
    this.setState(key, { at: Date.now(), moves });
    return moves;
  }

  /**
   * Rebuilds the site when MFL has a roster move it hasn't been rebuilt for
   * (siteRefresh.js). Runs every 15 minutes; the outcome is kept in state
   * `siteRefresh` and shown on GET /history as siteRefresh.
   */
  async siteRefresh() {
    if (!this.env.SITE_REBUILD_TOKEN) return { skipped: 'no-token' };
    const before = this.getState('siteRefresh') ?? {};
    const body = await this.history.mfl(this.history.url(this.env.MFL_SEASON, 'TYPE=transactions&TRANS_TYPE=*&DAYS=3'));
    const { seen, rebuild: moved } = decide(before.seen, latestMove(body));
    // A finished week (last game over, then Matchups' Wednesday switch) and
    // stat corrections also change what the static screens show.
    const now = Date.now();
    const sched = this.getState('sched');
    const weeks = dueMilestones({ known: before.milestones, done: before.milestonesDone }, weekMilestones(sched?.kickoffs), now);
    const corrected = !!this.getState('correctionPending');
    const reasons = [moved && 'roster move', weeks.due.length && 'week over', corrected && 'stat correction'].filter(Boolean);
    const state = { ...before, checkedAt: now, milestones: weeks.known, tokenTag: await tokenTag(this.env.SITE_REBUILD_TOKEN) };
    if (!moved) state.seen = seen;
    if (!weeks.due.length) state.milestonesDone = weeks.done;
    if (reasons.length) {
      try {
        await dispatchRebuild(this.env);
        // Only marked done once GitHub took it, so a failed start retries next run.
        Object.assign(state, { seen, milestonesDone: weeks.done, rebuiltAt: now, reason: reasons.join(', '), error: undefined });
        if (corrected) this.setState('correctionPending', undefined);
      } catch (e) {
        state.error = e.message;
        state.milestones = [...weeks.due, ...weeks.known];
      }
    }
    this.setState('siteRefresh', state);
    return state;
  }

  /** The season's trades, waiver adds and drops from MFL, read at most every 10 minutes. */
  async transactions(season) {
    const key = `tx2:${season}`;
    const cached = this.getState(key);
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.body;
    const body = await this.history.mfl(this.history.url(season, 'TYPE=transactions&TRANS_TYPE=TRADE,BBID_WAIVER,FREE_AGENT'));
    this.setState(key, { at: Date.now(), body });
    return body;
  }

  /**
   * When a week's games are over (unix seconds): 10 hours after week 1's
   * last kickoff (Tuesday morning after Monday night), then a week apart.
   */
  async weekEnd(season) {
    const key = `weekEnd1:${season}`;
    let end1 = this.getState(key);
    if (!end1) {
      const body = await this.history.mfl(`https://api.myfantasyleague.com/${season}/export?TYPE=nflSchedule&W=1&JSON=1`);
      const kicks = list(body.nflSchedule?.matchup).map((m) => Number(m.kickoff)).filter(Boolean);
      if (!kicks.length) throw new Error('No week 1 NFL schedule');
      end1 = Math.max(...kicks) + 10 * 3600;
      this.setState(key, end1);
    }
    return (week) => end1 + (week - 1) * 7 * 86400;
  }

  /**
   * Detail for the fact sheet that it can do without: the week's injury
   * report, projections, which NFL teams played, current salaries, the
   * league's lineup limits and (latest week only) future pick ownership.
   * Any read that fails is left out.
   */
  async factExtras(season, week, rostered, isLatest) {
    const out = {};
    const tryRead = async (fn) => { try { await fn(); } catch { /* left out */ } };
    // Pick ownership is only known as of now, so only the latest week gets it.
    if (isLatest) await tryRead(async () => {
      const body = await this.history.mfl(this.history.url(season, 'TYPE=futureDraftPicks'));
      out.futurePicks = list(body.futureDraftPicks?.franchise).flatMap((f) => list(f.futureDraftPick)
        .map((p) => ({ owner: f.id, year: Number(p.year), round: Number(p.round), of: p.originalPickFor })));
    });
    await tryRead(async () => {
      const body = await this.history.mfl(`https://api.myfantasyleague.com/${season}/export?JSON=1&TYPE=injuries&W=${week}`);
      out.injuries = {};
      for (const i of list(body.injuries?.injury)) if (i.id && i.status) out.injuries[i.id] = i.details ? `${i.status} (${i.details})` : i.status;
    });
    await tryRead(async () => {
      const projections = {};
      for (let i = 0; i < rostered.length; i += 150) {
        const body = await this.history.mfl(this.history.url(season, `TYPE=projectedScores&W=${week}&PLAYERS=${rostered.slice(i, i + 150).join(',')}`));
        for (const p of list(body.projectedScores?.playerScore)) if (p.score !== '' && p.score != null) projections[p.id] = Number(p.score);
      }
      out.projections = projections;
    });
    await tryRead(async () => {
      const body = await this.history.mfl(`https://api.myfantasyleague.com/${season}/export?JSON=1&TYPE=nflSchedule&W=${week}`);
      const playing = list(body.nflSchedule?.matchup).flatMap((m) => list(m.team).map((t) => t.id));
      if (playing.length) out.playing = playing;
    });
    await tryRead(async () => {
      const l = await this.leagueShape(season);
      out.salaries = l.salaries;
      if (Object.keys(l.limits).length) out.limits = l.limits;
      Object.assign(out, { vp: l.vp, divisionOf: l.divisionOf, divisionNames: l.divisionNames });
    });
    // Each week's best possible score, as MFL works it out, for the power rankings.
    await tryRead(async () => { out.optPts = await this.optPoints(season, week); });
    return out;
  }

  /**
   * Salaries, lineup limits, victory point rules and each team's division and
   * conference, read from MFL and kept a day.
   */
  async leagueShape(season) {
    const key = `league2:${season}`;
    let l = this.getState(key);
    if (!l || Date.now() - l.at > 24 * 3600 * 1000) {
      const [rosters, body] = [await this.history.mfl(this.history.url(season, 'TYPE=rosters')), await this.history.mfl(this.history.url(season, 'TYPE=league'))];
      const lg = body.league ?? {};
      const salaries = {};
      for (const f of list(rosters.rosters?.franchise)) for (const p of list(f.player)) if (p.salary) salaries[p.id] = Number(p.salary);
      const limits = {};
      for (const p of list(lg.starters?.position)) {
        const [min, max = min] = String(p.limit).split('-').map(Number);
        limits[p.name] = [min, max];
      }
      const confOf = {}, divisionNames = {}, divisionOf = {};
      for (const d of list(lg.divisions?.division)) { confOf[d.id] = d.conference; divisionNames[d.id] = String(d.name ?? '').trim(); }
      for (const f of list(lg.franchises?.franchise)) if (f.division != null) divisionOf[f.id] = { division: String(f.division), conference: confOf[f.division] ?? null };
      const n = (v, d) => (v === undefined || v === '' ? d : Number(v));
      const vp = /VICTORY_POINTS/.test(lg.standingsSort ?? '') ? {
        win: n(lg.victoryPointsWin, 1), tie: n(lg.victoryPointsTie, 0),
        buckets: String(lg.victoryPointsBuckets ?? '').trim().split(/\s+/).filter(Boolean).map(Number),
        start: n(lg.victoryPointsStartWeek, 1), end: n(lg.victoryPointsEndWeek, Number(lg.lastRegularSeasonWeek) || 14),
      } : null;
      l = { at: Date.now(), salaries, limits, vp, divisionOf, divisionNames };
      this.setState(key, l);
    }
    return l;
  }

  /** MFL's optimal-lineup points per team for weeks 1..week: { week: { fid: pts } }. Finished weeks are kept. */
  async optPoints(season, week) {
    const out = {};
    for (let w = 1; w <= week; w += 1) {
      const key = `opt:${season}:${w}`;
      let got = this.getState(key);
      if (!got || (w === week && Date.now() - got.at > 6 * 3600 * 1000)) {
        const body = await this.history.mfl(this.history.url(season, `TYPE=weeklyResults&W=${w}`));
        const pts = {};
        for (const m of list(body.weeklyResults?.matchup)) for (const f of list(m.franchise)) if (f.opt_pts != null) pts[f.id] = Number(f.opt_pts);
        got = { at: Date.now(), pts };
        this.setState(key, got);
      }
      out[w] = got.pts;
    }
    return out;
  }

  /** Player names for these ids, read from MFL once and kept. */
  async playerNames(season, ids) {
    const known = this.getState(`players:${season}`) ?? {};
    const missing = [...new Set(ids)].filter((id) => /^\d+$/.test(id) && !known[id]).sort();
    for (let i = 0; i < missing.length; i += 150) {
      const body = await this.history.mfl(`https://api.myfantasyleague.com/${season}/export?JSON=1&TYPE=players&PLAYERS=${missing.slice(i, i + 150).join(',')}`);
      Object.assign(known, playerIndex(body));
    }
    if (missing.length) this.setState(`players:${season}`, known);
    return known;
  }

  /**
   * The storyline ledger after a week (storylines.js), replayed from week 1:
   * the detectors over each week's results and moves, plus the AI writer's
   * own changes stored for that week (`ledgerAi:season:week`). Returns what
   * the writer sees, and the whole ledger.
   */
  async storylines(weekParam, { skipAiWeek } = {}) {
    if (weekParam && !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    const season = Number(this.env.MFL_SEASON);
    const info = this.history.season(season);
    const stored = Object.keys(info?.weeks ?? {}).map(Number);
    const latest = Math.max(0, ...stored);
    const week = weekParam ? Number(weekParam) : latest;
    if (!stored.includes(week)) return { error: `Week ${week} isn't stored yet`, status: 404 };
    const { games } = this.history.summary();
    const teams = this.history.teams(season);
    let league = {};
    try { league = await this.leagueShape(season); } catch { /* the plain top-6 playoff line */ }
    const allMoves = [];
    for (let w = 1; w <= week; w += 1) allMoves.push(await this.moves(season, w, latest));
    const players = await this.playerNames(season, allMoves.flatMap((m) => [
      ...m.trades.flatMap((t) => [...t.aGave, ...t.bGave]),
      ...m.adds.map((a) => a.player),
    ]));
    let ledger = [];
    for (let w = 1; w <= week; w += 1) {
      ledger = stepLedger(ledger, { season, week: w, games, teams, moves: allMoves[w - 1], names: info.names, players, regEnd: info.regEnd, league });
      if (w !== skipAiWeek) ledger = applyChanges(ledger, w, this.getState(`ledgerAi:${season}:${w}`));
    }
    return { season, week, forWriter: ledgerForWriter(ledger, week, info.names), ledger };
  }

  /**
   * A stored recap: the week asked for, else the latest. `weeks` lists the
   * weeks that have one. With v2 (the Recap tab since the playoff articles),
   * `week` may also be an article id (writer.js ARTICLES), `entries` lists
   * everything in reading order with its label, and the latest may be an
   * article; without it, only weekly recaps are served, as before.
   */
  recap(weekParam, v2 = false) {
    if (weekParam && !WEEK.test(weekParam) && !(v2 && ARTICLE_ID.test(weekParam))) return { error: 'Bad week', status: 400 };
    const season = Number(this.env.MFL_SEASON);
    const ids = this.sql.exec("SELECT k FROM state WHERE k LIKE ?", `recap:${season}:%`).toArray().map((r) => r.k.split(':')[2]);
    const weeks = ids.filter((id) => WEEK.test(id)).map(Number).sort((a, b) => a - b);
    const info = this.history.season(season) ?? {};
    const regEnd = info.regEnd || 14, end = info.end || 17;
    // Reading order: the preview right after the regular season, the roundup after the final.
    const at = (id) => (id === 'preview' ? regEnd + 0.5 : id === 'roundup' ? end + 0.5 : Number(id));
    const entries = ids.filter((id) => WEEK.test(id) || ARTICLE_ID.test(id)).sort((a, b) => at(a) - at(b)).map((id) => ({
      id,
      label: ARTICLES[id]?.label ?? (Number(id) > regEnd ? `Wk ${id} · ${roundName(Number(id) - regEnd).replace(' round', '')}` : `Wk ${id}`),
    }));
    const id = weekParam ?? (v2 ? entries.at(-1)?.id : weeks.at(-1) && String(weeks.at(-1)));
    const stored = id && this.getState(`recap:${season}:${id}`);
    if (!stored) return { error: `No recap for ${id ?? 'any week'} yet`, weeks, ...(v2 && { entries }), status: 404 };
    return { ...stored, weeks, ...(v2 && { entries }) };
  }

  /**
   * Everything the recap task needs to write a week: the instructions (with
   * the RECAP_TONE voice), the JSON shape, the fact sheet, the storylines
   * (without that week's own earlier changes, so a rewrite starts clean) and
   * last week's headline, and the last three recaps' jokes not to reuse.
   * Week defaults to the last one stored.
   */
  async recapBrief(weekParam) {
    if (weekParam === 'roundup') return this.roundupBrief();
    if (weekParam && !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    const facts = await this.facts(weekParam);
    if (facts.error) return facts;
    const { season, week } = facts;
    const info = this.history.season(season) ?? {};
    const finalWeek = Boolean(info.end) && week === info.end;
    // Once the final week's recap is saved, the next brief is the season
    // roundup, if it wasn't written straight after (the final week's
    // instructions ask for both in one run).
    if (!weekParam && finalWeek && this.getState(`recap:${season}:${week}`) && !this.getState(`recap:${season}:roundup`)) return this.roundupBrief();
    const story = await this.storylines(String(week), { skipAiWeek: week });
    if (story.error) return story;
    return {
      season, week,
      written: Boolean(this.getState(`recap:${season}:${week}`)),
      instructions: instructions(this.env.RECAP_TONE || 'roast', { finalWeek, relay: this.origin }),
      schema: RECAP_SCHEMA,
      previousHeadline: this.getState(`recap:${season}:${week - 1}`)?.recap?.headline ?? null,
      // Lines from the last three recaps, so jokes aren't repeated.
      recentJokes: recentJokesFrom([1, 2, 3].map((n) => week - n > 0 && this.getState(`recap:${season}:${week - n}`)?.recap)),
      facts,
      storylines: story.forWriter,
    };
  }

  /**
   * The season roundup's brief, once the final is over: its instructions, the
   * JSON shape, and the season fact sheet (season.js) from the stored
   * history, the season's moves, the storyline ledger and the weekly
   * recaps' headlines.
   */
  async roundupBrief() {
    const season = Number(this.env.MFL_SEASON);
    const info = this.history.season(season);
    const stored = Object.keys(info?.weeks ?? {}).map(Number);
    const latest = Math.max(0, ...stored);
    if (!info?.end || latest < info.end) return { error: `The season roundup comes after week ${info?.end ?? '?'}, the final`, status: 404 };
    const key = `roundupFacts:${season}`;
    let facts = this.getState(key)?.facts;
    if (!facts || Date.now() - this.getState(key).at > 6 * 3600 * 1000) {
      const { regEnd, end } = info;
      const history = this.history.summary();
      const teams = this.history.teams(season);
      const seasonMoves = [];
      for (let w = 1; w <= end; w += 1) seasonMoves.push({ week: w, ...(await this.moves(season, w, latest)) });
      let league = {};
      try { league = await this.leagueShape(season); } catch { /* left out */ }
      let futurePicks = null;
      try {
        const body = await this.history.mfl(this.history.url(season, 'TYPE=futureDraftPicks'));
        futurePicks = list(body.futureDraftPicks?.franchise).flatMap((f) => list(f.futureDraftPick)
          .map((p) => ({ owner: f.id, year: Number(p.year), round: Number(p.round), of: p.originalPickFor })));
      } catch { /* left out */ }
      let optPts = {};
      try { optPts = await this.optPoints(season, regEnd); } catch { /* left out */ }
      const ids = new Set(Object.keys(league.salaries ?? {}));
      for (const weeks of Object.values(teams)) for (const s of Object.values(weeks)) for (const p of parsePlayers(s)) if (p.starter) ids.add(p.id);
      for (const m of seasonMoves) {
        for (const t of m.trades) [...t.aGave, ...t.bGave].forEach((id) => ids.add(id));
        for (const a of m.adds) ids.add(a.player);
      }
      const players = await this.playerNames(season, [...ids]);
      const story = await this.storylines(String(end));
      const headlines = [];
      for (let w = 1; w <= end; w += 1) {
        const h = this.getState(`recap:${season}:${w}`)?.recap?.headline;
        if (h) headlines.push({ week: w, headline: h });
      }
      const complete = (info.seasons ?? []).filter((y) => y < season).every((y) => this.history.season(y)?.complete);
      facts = buildSeasonFacts({
        season, history, teams, names: info.names, players, regEnd, end,
        shape: { vp: league.vp, divisionOf: league.divisionOf ?? {} }, divisionNames: league.divisionNames ?? {},
        salaries: league.salaries ?? {}, optPts, seasonMoves, futurePicks, headlines,
        stories: story.ledger ?? [], complete,
      });
      this.setState(key, { at: Date.now(), facts });
    }
    return {
      season, week: 'roundup',
      written: Boolean(this.getState(`recap:${season}:roundup`)),
      instructions: roundupInstructions(this.env.RECAP_TONE || 'roast', { season, relay: this.origin }),
      schema: ARTICLE_SCHEMA,
      facts,
    };
  }

  /** A draft recap's problems for a week (writer.js `problems`); none means it can be saved. */
  async checkRecap(weekParam, recap) {
    if (ARTICLE_ID.test(weekParam ?? '')) return this.checkArticle(weekParam, recap);
    if (!weekParam || !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    const brief = await this.recapBrief(weekParam);
    if (brief.error) return brief;
    return { week: brief.week, problems: problems(recap, brief) };
  }

  /** The recap task's key (Authorization: Bearer RECAP_KEY). */
  recapKeyOk(request) {
    const key = this.env.RECAP_KEY ?? '';
    const given = (request.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
    return key.length >= 16 && given === key;
  }

  /**
   * Keeps a week's recap if it passes the checks, replacing any earlier one,
   * with its storyline changes (`ledgerAi:season:week`).
   */
  async saveRecap(weekParam, recap) {
    if (ARTICLE_ID.test(weekParam ?? '')) return this.saveArticle(weekParam, recap);
    if (!weekParam || !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    const brief = await this.recapBrief(weekParam);
    if (brief.error) return brief;
    const found = problems(recap, brief);
    if (found.length) return { error: 'The recap has problems', problems: found, status: 422 };
    const { season, week } = brief;
    const regEnd = this.history.season(season)?.regEnd || 14;
    const keep = {
      headline: recap.headline, intro: recap.intro,
      preview: recap.preview.map(({ game, headline, text }) => ({ game, headline, text })),
      matchups: recap.matchups.map(({ headline, winner, loser, text }) => ({ headline, winner, loser, text })),
      storylines: recap.storylines.map(({ title, text }) => ({ title, text })),
      ledger: recap.ledger.slice(0, 5).map(({ op, id, title, teams, text }) => ({ op, id, title: title ?? '', teams: Array.isArray(teams) ? teams : [], text: text ?? '' })),
    };
    this.setState(`ledgerAi:${season}:${week}`, keep.ledger.length ? keep.ledger : undefined);
    const stored = { season, week, writtenAt: Date.now(), tone: this.env.RECAP_TONE || 'roast', ...(week > regEnd && { round: roundName(week - regEnd) }), recap: keep };
    this.setState(`recap:${season}:${week}`, stored);
    return stored;
  }

  /** An article's problems (writer.js `articleProblems`): the roundup is checked against its facts. */
  async checkArticle(id, article) {
    let facts;
    if (id === 'roundup') {
      const brief = await this.roundupBrief();
      if (brief.error) return brief;
      facts = brief.facts;
    }
    return { week: id, problems: articleProblems(id, article, { facts }) };
  }

  /** Keeps an article (the preview as posted, or the roundup once it passes its checks). */
  async saveArticle(id, article) {
    const checked = await this.checkArticle(id, article);
    if (checked.error) return checked;
    if (checked.problems.length) return { error: 'The article has problems', problems: checked.problems, status: 422 };
    const season = Number(this.env.MFL_SEASON);
    const stored = { season, week: id, article: true, label: ARTICLES[id].label, writtenAt: Date.now(), tone: this.env.RECAP_TONE || 'roast', recap: keepArticle(article) };
    this.setState(`recap:${season}:${id}`, stored);
    return stored;
  }

  /** An authenticated MFL export, read fresh. Never cached: it may hold the owner's private data. */
  async read(o, url) {
    const res = await fetch(url, {
      headers: { ...this.headers(o.value), Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (res.status !== 200) throw new Error(`MFL answered ${res.status}`);
    const body = await res.json();
    if (body.error) {
      const message = body.error.$t ?? 'error';
      if (isSignedOut(message)) this.markCookie(o, false);
      throw Object.assign(new Error(message), { signedOut: isSignedOut(message) });
    }
    return body;
  }

  /**
   * The owner's team as MFL has it right now, for the lineup screen: roster
   * with IR and taxi, this week's starters, and each NFL team's kickoff (a
   * player locks at his own). Week defaults to MFL's current one.
   */
  async mine(o, weekParam) {
    if (weekParam && !WEEK.test(weekParam)) return { error: 'Bad week', status: 400 };
    if (await this.expired(o)) return EXPIRED;
    const franchiseId = o.franchiseId;
    const { MFL_HOST, MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    const league = `${MFL_HOST}/${MFL_SEASON}/export?L=${MFL_LEAGUE_ID}&JSON=1`;
    try {
      const w = weekParam ? `&W=${weekParam}` : '';
      let [live, rosters, adjustments] = await Promise.all([
        this.read(o, `${league}&TYPE=liveScoring&DETAILS=1${w}`),
        this.read(o, `${league}&TYPE=rosters&FRANCHISE=${franchiseId}`),
        // Dead cap, carryover and refunds. Optional: the screen falls back to the build's.
        this.read(o, `${league}&TYPE=salaryAdjustments`).catch(() => null),
      ]);
      let week = Number(weekParam || live.liveScoring?.week);
      // nflSchedule isn't league data, so only the api host answers it.
      const scheduleUrl = (n) => `https://api.myfantasyleague.com/${MFL_SEASON}/export?TYPE=nflSchedule&W=${n}&JSON=1`;
      let schedule = await this.read(o, scheduleUrl(week));
      // MFL keeps calling last week "current" for a few days after its last
      // game (into Wednesday or later), so every player would show locked.
      // Once all of its games are over, the week to set is the next one.
      if (!weekParam && weekOver(schedule, Date.now())) {
        const next = await this.read(o, scheduleUrl(week + 1)).catch(() => null);
        if (list(next?.nflSchedule?.matchup).length) {
          week += 1;
          schedule = next;
          live = await this.read(o, `${league}&TYPE=liveScoring&DETAILS=1&W=${week}`);
        }
      }

      const side = list(live.liveScoring?.matchup)
        .flatMap((m) => list(m.franchise))
        .concat(list(live.liveScoring?.franchise))
        .find((f) => f.id === franchiseId);
      const starters = list(side?.players?.player).filter((p) => p.status === 'starter').map((p) => p.id);
      const roster = list(list(rosters.rosters?.franchise)[0]?.player).map((p) => ({
        id: p.id,
        status: p.status ?? 'ROSTER',
        salary: Number(p.salary) || 0,
        contractYear: Number(p.contractYear) || 0,
      }));
      const kickoffs = {};
      for (const g of list(schedule.nflSchedule?.matchup)) {
        for (const t of list(g.team)) kickoffs[t.id] = Number(g.kickoff) * 1000;
      }
      const capAdjust = adjustments
        ? Math.round(list(adjustments.salaryAdjustments?.salaryAdjustment)
          .filter((a) => a.franchise_id === franchiseId)
          .reduce((t, a) => t + (Number(a.amount) || 0), 0) * 100) / 100
        : null;
      // No markCookie here: these reads are public, so they succeed with a dead cookie too.
      return { week, franchiseId, roster, starters, kickoffs, capAdjust, fetchedAt: Date.now() };
    } catch (e) {
      return { error: e.message, signedOut: e.signedOut || undefined, status: e.signedOut ? 401 : 502 };
    }
  }

  /**
   * Live free agents and the owner's pending blind bids, for the claim
   * screen. Bids are private until MFL runs waivers: never cached or logged.
   */
  async waivers(o) {
    if (await this.expired(o)) return EXPIRED;
    const { MFL_HOST, MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    const league = `${MFL_HOST}/${MFL_SEASON}/export?L=${MFL_LEAGUE_ID}&JSON=1`;
    try {
      const [fa, pending] = await Promise.all([
        this.read(o, `${league}&TYPE=freeAgents`),
        this.read(o, `${league}&TYPE=pendingWaivers`),
      ]);
      const freeAgents = list(fa.freeAgents?.leagueUnit)
        .flatMap((u) => list(u.player))
        .map((p) => p.id)
        .filter(Boolean);
      const bids = readPendingBids(pending.pendingWaivers);
      return {
        freeAgents,
        pending: bids,
        // Only when the shape wasn't understood, so the claim screen can say so
        // (and never offer to rewrite a list it couldn't read).
        pendingUnread: bids === null ? JSON.stringify(pending.pendingWaivers ?? null).slice(0, 1500) : undefined,
        fetchedAt: Date.now(),
      };
    } catch (e) {
      return { error: e.message, signedOut: e.signedOut || undefined, status: e.signedOut ? 401 : 502 };
    }
  }

  /**
   * Trade offers waiting on an answer: ones the owner sent and ones sent to
   * them. Private until answered: never cached or logged.
   */
  async trades(o) {
    if (await this.expired(o)) return EXPIRED;
    const { MFL_HOST, MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    try {
      const body = await this.read(o, `${MFL_HOST}/${MFL_SEASON}/export?L=${MFL_LEAGUE_ID}&JSON=1&TYPE=pendingTrades`);
      const trades = readPendingTrades(body.pendingTrades);
      return {
        trades,
        unread: trades === null ? JSON.stringify(body.pendingTrades ?? null).slice(0, 1500) : undefined,
        fetchedAt: Date.now(),
      };
    } catch (e) {
      return { error: e.message, signedOut: e.signedOut || undefined, status: e.signedOut ? 401 : 502 };
    }
  }

  async write(o, type, rawParams) {
    const checked = validateWrite(type, rawParams);
    if (checked.error) return { ok: false, error: checked.error, status: 400 };
    if (await this.expired(o)) return { ok: false, ...EXPIRED };

    const { MFL_HOST, MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    // TYPE and L go in the query, the owner's choices in the POST body.
    const url = `${MFL_HOST}/${MFL_SEASON}/import?TYPE=${encodeURIComponent(type)}&L=${encodeURIComponent(MFL_LEAGUE_ID)}`;
    let outcome;
    let replyText;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...this.headers(o.value), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(checked.params),
        redirect: 'manual',
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      });
      const text = await res.text();
      if (res.status >= 300 && res.status < 400) {
        outcome = { ok: false, message: `MFL redirected the write (${res.status}); not followed`, signedOut: false };
      } else if (res.status === 429 || res.status >= 500) {
        outcome = { ok: null, message: `MFL answered ${res.status}; the move may or may not have gone through`, signedOut: false };
      } else {
        outcome = readImportReply(text);
      }
      replyText = text.slice(0, REPLY_CHARS);
    } catch (e) {
      // Timed out or dropped: MFL may have applied it. Never retry; the caller re-reads the roster.
      outcome = { ok: null, message: `No answer from MFL (${e.name}); the move may or may not have gone through`, signedOut: false };
      replyText = e.message;
    }

    if (outcome.signedOut) this.markCookie(o, false);
    else if (outcome.ok) this.markCookie(o, true);

    this.sql.exec(
      'INSERT INTO audit (at, type, params, outcome, reply, franchise_id) VALUES (?, ?, ?, ?, ?, ?)',
      Date.now(),
      type,
      JSON.stringify(checked.params),
      outcome.ok === true ? 'ok' : outcome.ok === false ? 'error' : 'unknown',
      replyText,
      o.franchiseId,
    );
    this.sql.exec(`DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - 5000`);

    // Your own claim edits aren't waiver results: start the comparison over.
    if (outcome.ok !== false && type === 'blindBidWaiverRequest') this.setState(`pending:${o.franchiseId}`, undefined);
    // Nor are trades you answered or withdrew yourself: no push about them.
    if (outcome.ok !== false && type === 'tradeResponse') {
      const seen = this.getState(`trades:${o.franchiseId}`);
      if (seen) this.setState(`trades:${o.franchiseId}`, seen.filter((t) => t.id !== checked.params.TRADE_ID));
    }

    if (outcome.ok) return { ok: true };
    return {
      ok: outcome.ok,
      error: outcome.signedOut ? EXPIRED.error : outcome.message,
      signedOut: outcome.signedOut || undefined,
      status: outcome.signedOut ? 401 : outcome.ok === null ? 504 : 422,
    };
  }

  /* ── Push alerts ───────────────────────────────────────────────────── */

  /** The relay's VAPID keys, made on first use and kept here, so there's nothing to configure. */
  async vapid() {
    let keys = this.getState('vapid');
    if (!keys) {
      keys = await newVapidKeys();
      this.setState('vapid', keys);
    }
    return keys;
  }

  /** Subscribes a device to its owner's alerts, with what this device wants. */
  subscribe(o, body) {
    const sub = body?.subscription;
    const endpoint = String(sub?.endpoint ?? '');
    const { p256dh, auth } = sub?.keys ?? {};
    if (!/^https:\/\/[^\s]{10,1000}$/.test(endpoint) || typeof p256dh !== 'string' || typeof auth !== 'string') {
      return { error: 'Bad subscription', status: 400 };
    }
    const prefs = {};
    for (const k of ALERT_TYPES) prefs[k] = body?.prefs?.[k] !== false;
    this.sql.exec(
      'INSERT OR REPLACE INTO push_subs (endpoint, p256dh, auth, prefs, created_at, franchise_id) VALUES (?, ?, ?, ?, COALESCE((SELECT created_at FROM push_subs WHERE endpoint = ?), ?), ?)',
      endpoint, p256dh, auth, JSON.stringify(prefs), endpoint, Date.now(), o.franchiseId,
    );
    this.sql.exec(
      `DELETE FROM push_subs WHERE franchise_id = ? AND endpoint NOT IN (SELECT endpoint FROM push_subs WHERE franchise_id = ? ORDER BY created_at DESC LIMIT ${MAX_SUBS})`,
      o.franchiseId, o.franchiseId,
    );
    return { ok: true, prefs };
  }

  subs(franchiseId) {
    const rows = franchiseId
      ? this.sql.exec('SELECT * FROM push_subs WHERE franchise_id = ?', franchiseId).toArray()
      : this.sql.exec('SELECT * FROM push_subs').toArray();
    return rows.map((r) => ({ ...r, prefs: JSON.parse(r.prefs) }));
  }

  async push(sub, alert) {
    const site = (this.env.SITE_URL ?? '').replace(/\/$/, '');
    const message = { title: alert.title, body: alert.body, tag: alert.tag ?? alert.key.split(':')[0], url: `${site}${alert.url ?? '/'}` };
    try {
      const r = await sendPush(sub, message, await this.vapid(), site || 'https://pimpanzee.github.io', { urgency: alert.urgent ? 'high' : 'normal' });
      if (r.gone) this.sql.exec('DELETE FROM push_subs WHERE endpoint = ?', sub.endpoint);
      return r;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async testPush(o, endpoint) {
    const sub = this.subs(o.franchiseId).find((s) => s.endpoint === endpoint);
    if (!sub) return { error: 'This device is not subscribed', status: 404 };
    const r = await this.push(sub, { key: 'test', title: 'Alerts are on', body: 'This is what an alert from THE LIAM looks like.', url: '/settings/' });
    return r.ok ? { ok: true } : { error: `The push service refused it (${r.status ?? r.error})`, status: 502 };
  }

  /**
   * Sends an alert of one type to every device of one owner that wants it,
   * once per key. The key is recorded once a device has it, or when no device
   * wants it; if every push failed it isn't, so the next run tries again.
   */
  async notify(franchiseId, type, alert) {
    const key = `${franchiseId}|${alert?.key}`;
    if (!alert || this.sql.exec('SELECT 1 FROM sent WHERE key = ?', key).toArray().length) return 0;
    const wanted = this.subs(franchiseId).filter((sub) => sub.prefs[type] !== false);
    let n = 0;
    for (const sub of wanted) if ((await this.push(sub, alert)).ok) n += 1;
    if (n || !wanted.length) this.sql.exec('INSERT OR IGNORE INTO sent (key, at) VALUES (?, ?)', key, Date.now());
    return n;
  }

  /**
   * The scheduled alert run (every 15 minutes), for every owner with a
   * device subscribed. League-wide reads (kickoffs, injuries, live scores,
   * results) are made once per run and shared; each owner's pending claims
   * are read with their own login. Nothing is read when nobody is subscribed.
   */
  async alerts() {
    const subscribed = [...new Set(this.subs().map((s) => s.franchise_id))];
    if (!subscribed.length) return { skipped: 'no-subscribers' };
    const owners = [];
    for (const id of subscribed) {
      const o = await this.owner(id);
      if (!o) {
        this.sql.exec('DELETE FROM push_subs WHERE franchise_id = ?', id);
        continue;
      }
      if (o.expiredAt) {
        await this.notify(id, 'login', {
          key: `login:${o.fingerprint}`,
          title: 'Your MFL login expired',
          body: 'Moves are paused until you sign in again: Settings → MFL account.',
          url: '/login/',
        });
        continue;
      }
      owners.push(o);
    }
    if (!owners.length) return { skipped: 'signed-out' };

    const { MFL_HOST, MFL_SEASON, MFL_LEAGUE_ID } = this.env;
    const league = `${MFL_HOST}/${MFL_SEASON}/export?L=${MFL_LEAGUE_ID}&JSON=1`;
    const api = `https://api.myfantasyleague.com/${MFL_SEASON}/export?JSON=1`;
    const now = Date.now();
    const allDone = this.sql.exec('SELECT key FROM sent').toArray().map((r) => r.key);
    this.sql.exec('DELETE FROM sent WHERE at < ?', now - 60 * 24 * 3600 * 1000);
    const sent = [];
    const errors = [];
    const step = async (name, fn) => {
      try {
        await fn();
      } catch (e) {
        errors.push(`${name}: ${e.message}`);
      }
    };
    // League-wide exports are public: read once per run, with the first owner's login.
    const reader = owners[0];
    const memo = new Map();
    const shared = (url) => {
      if (!memo.has(url)) memo.set(url, this.read(reader, url));
      return memo.get(url);
    };

    // The week's kickoffs (re-read every 6 hours) and league basics (daily).
    let sched = this.getState('sched');
    if (!sched || now - sched.at > 6 * 3600 * 1000) {
      const body = await shared(`${api}&TYPE=nflSchedule`);
      const kickoffs = {};
      for (const g of list(body.nflSchedule?.matchup)) for (const t of list(g.team)) kickoffs[t.id] = Number(g.kickoff) * 1000;
      sched = { week: Number(body.nflSchedule?.week) || 0, kickoffs, at: now };
      this.setState('sched', sched);
    }
    let info = this.getState('league');
    if (!info || now - info.at > 24 * 3600 * 1000) {
      const body = await shared(`${league}&TYPE=league`);
      const franchises = {};
      for (const f of list(body.league?.franchises?.franchise)) franchises[f.id] = String(f.name ?? '').trim();
      info = { minStarters: Number(String(body.league?.starters?.count ?? '0').split('-')[0]) || 0, franchises, at: now };
      this.setState('league', info);
    }
    // MFL keeps calling a finished week "current" for days (into Wednesday or
    // later), which would leave lineup alerts on a week nobody can change.
    // Once every game of MFL's week is over, alert on the next one, as /mine
    // does for the lineup screen.
    const { week, kickoffs } = await this.alertWeek(sched, now, shared, api);
    // DETAILS=1 for each player's ESPN id (the inactives check).
    const names = async (ids) => (ids.length ? playerIndex(await shared(`${api}&TYPE=players&DETAILS=1&PLAYERS=${[...new Set(ids)].sort().join(',')}`)) : {});

    // Game-day inactives from ESPN, per NFL team, read once per run and only
    // for teams kicking off within INACTIVES_WINDOW_MS. Null: not posted yet.
    const inactiveDue = Object.values(kickoffs).some((t) => t > now && t - now <= INACTIVES_WINDOW_MS);
    let board = null;
    const inactiveMemo = new Map();
    const inactivesOf = (team) => {
      if (!inactiveMemo.has(team)) {
        inactiveMemo.set(team, (async () => {
          board ??= fetchScoreboard(MFL_SEASON, week);
          const abbr = MFL_TO_ESPN[team] ?? team;
          const game = (await board).find((g) => g.competitors?.[abbr]);
          return game && game.state === 'pre' ? fetchInactives(game.id, game.competitors[abbr]) : null;
        })());
      }
      return inactiveMemo.get(team);
    };

    // Injuries are compared with the last run's once, for everyone.
    let injuries = null;
    let prev = {};
    await step('injuries', async () => {
      // Injuries and players aren't league data, so only the api host answers them.
      injuries = injuryIndex(await shared(`${api}&TYPE=injuries`));
      prev = this.getState('injuries') ?? {};
      this.setState('injuries', injuries);
    });
    const lockDue = Object.values(kickoffs).some((t) => t > now && t - now <= 90 * 60 * 1000);
    const changed = injuries !== null && Object.keys(injuries).some((id) => injuries[id].status !== prev[id]?.status);

    for (const o of owners) {
      const fid = o.franchiseId;
      const prefix = `${fid}|`;
      const done = new Set(allDone.filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));

      // Lineup lock and injuries: starters only matter before their kickoff.
      await step(`${fid} lineup`, async () => {
        if (!week || !injuries || !(lockDue || changed)) return;
        const live = await shared(`${league}&TYPE=liveScoring&DETAILS=1&W=${week}`);
        const side = list(live.liveScoring?.matchup).flatMap((m) => list(m.franchise)).concat(list(live.liveScoring?.franchise)).find((f) => f.id === fid);
        const starters = list(side?.players?.player).filter((p) => p.status === 'starter').map((p) => p.id);
        const players = await names(starters);
        const lock = lockAlerts({ now, week, kickoffs, starters, minStarters: info.minStarters, injuries, players, done });
        for (const key of lock.checked) if (!lock.alerts.some((a) => a.key === key)) this.sql.exec('INSERT OR IGNORE INTO sent (key, at) VALUES (?, ?)', prefix + key, now);
        for (const a of lock.alerts) if (await this.notify(fid, 'lock', { ...a, urgent: true })) sent.push(prefix + a.key);
        // A first run has no earlier statuses to compare with.
        if (Object.keys(prev).length) {
          for (const a of injuryAlerts({ now, week, prev, injuries, starters, kickoffs, players, done })) if (await this.notify(fid, 'injury', a)) sent.push(prefix + a.key);
        }
        if (inactiveDue) {
          const teams = [...new Set(starters.map((id) => players[id]?.team).filter((t) => t && kickoffs[t] > now && kickoffs[t] - now <= INACTIVES_WINDOW_MS))];
          const inactive = {};
          for (const t of teams) {
            const got = await inactivesOf(t).catch((e) => { errors.push(`inactives ${t}: ${e.message}`); return null; });
            if (got) inactive[t] = got;
          }
          for (const a of inactiveAlerts({ now, week, starters, kickoffs, players, injuries, inactive, done })) if (await this.notify(fid, 'inactive', a)) sent.push(prefix + a.key);
        }
      });

      // Waiver results: compare this run's pending claims with the last run's (each owner's own, read with their login).
      await step(`${fid} waivers`, async () => {
        const after = readPendingBids((await this.read(o, `${league}&TYPE=pendingWaivers`)).pendingWaivers);
        if (after === null) return; // a reply we can't read: no comparison, no guesses
        const before = this.getState(`pending:${fid}`);
        this.setState(`pending:${fid}`, after);
        if (!before?.length) return;
        const tx = await shared(`${league}&TYPE=transactions&TRANS_TYPE=BBID_WAIVER&DAYS=2`);
        const recent = bbidAdds(tx).filter((a) => now - a.at < 6 * 3600 * 1000);
        const adds = bbidAdds(tx, fid).filter((a) => now - a.at < 6 * 3600 * 1000);
        const ids = before.flatMap((b) => [b.player, b.drop].filter(Boolean)).concat(adds.flatMap((a) => a.dropped));
        const a = waiverAlert({ before, after, adds, leagueRan: recent.length > 0, players: await names(ids) });
        if (a && (await this.notify(fid, 'waivers', a))) sent.push(prefix + a.key);
      });

      // Trades: compare this run's pending offers with the last run's (read with the owner's login).
      await step(`${fid} trades`, async () => {
        const all = readPendingTrades((await this.read(o, `${league}&TYPE=pendingTrades`)).pendingTrades);
        if (all === null) return; // a reply we can't read: no comparison, no guesses
        const after = all.filter((t) => t.from === fid || t.to === fid);
        const before = this.getState(`trades:${fid}`);
        this.setState(`trades:${fid}`, after);
        if (!before) return; // first look: offers already there aren't news
        const still = new Set(after.map((t) => t.id));
        const gone = before.some((t) => t.from === fid && !still.has(t.id));
        const completed = gone ? completedTrades(await shared(`${league}&TYPE=transactions&TRANS_TYPE=TRADE&DAYS=2`)) : [];
        const ids = before.concat(after).flatMap((t) => [...t.give, ...t.get]).filter((k) => /^\d+$/.test(k));
        const players = ids.length ? await names(ids) : {};
        for (const { type, alert } of tradeAlerts({ me: fid, before, after, completed, now, franchises: info.franchises, players })) {
          if (await this.notify(fid, type, alert)) sent.push(prefix + alert.key);
        }
      });

      // Tuesday recap, from mid-morning Eastern: the written recap once it's
      // saved, or the plain one if none is saved by mid-afternoon.
      await step(`${fid} recap`, async () => {
        const d = new Date(now);
        if (d.getUTCDay() !== 2 || d.getUTCHours() < 14 || !week) return;
        const times = Object.values(kickoffs);
        const recapWeek = times.length && times.every((t) => t < now) ? week : week - 1;
        if (recapWeek < 1 || done.has(`recap:${recapWeek}`)) return;
        const written = this.getState(`recap:${Number(this.env.MFL_SEASON)}:${recapWeek}`);
        if (written) {
          const a = writtenRecapAlert({ week: recapWeek, recap: written.recap, teamName: info.franchises[fid] });
          if (a && (await this.notify(fid, 'recap', a))) sent.push(prefix + a.key);
          return;
        }
        if (d.getUTCHours() < 19) return;
        const results = await shared(`${league}&TYPE=weeklyResults&W=${recapWeek}`);
        const mine = list(results.weeklyResults?.matchup).flatMap((m) => list(m.franchise)).find((f) => f.id === fid);
        const players = await names(list(mine?.player).map((p) => p.id));
        const a = recapAlert({ week: recapWeek, results, franchiseId: fid, franchises: info.franchises, players });
        if (a && (await this.notify(fid, 'recap', a))) sent.push(prefix + a.key);
      });
    }

    return { week, owners: owners.length, sent, errors };
  }

  /**
   * Stat-correction pushes (alerts.js correctionAlert) for each subscribed
   * owner whose game in a re-read week changed. `corrections` comes from
   * HistoryStore.fill(). Returns the keys sent.
   */
  async correctionAlerts(corrections) {
    const subscribed = new Set(this.subs().map((s) => s.franchise_id));
    const sent = [];
    for (const { season, week, changes } of corrections) {
      const mine = changes.filter((c) => subscribed.has(c.home) || subscribed.has(c.away));
      if (!mine.length) continue;
      const info = this.history.season(season) ?? {};
      const ids = mine.flatMap((c) => Object.values(c.players).flatMap((moved) => moved.slice(0, 3).map((p) => p.id)));
      const players = await this.playerNames(season, ids);
      for (const change of mine) {
        for (const fid of [change.home, change.away].filter((id) => subscribed.has(id))) {
          const a = correctionAlert({ season, week, change, franchiseId: fid, franchises: info.names ?? {}, players });
          if (a && (await this.notify(fid, 'correction', a))) sent.push(`${fid}|${a.key}`);
        }
      }
    }
    return sent;
  }

  /** The owner's own moves, newest first. */
  audit(o) {
    return this.sql
      .exec(`SELECT at, type, params, outcome, reply FROM audit WHERE franchise_id = ? ORDER BY id DESC LIMIT ${AUDIT_LIMIT}`, o.franchiseId)
      .toArray()
      .map((r) => ({ ...r, params: JSON.parse(r.params) }));
  }
}

const EXPIRED = { error: 'Your MFL login has expired. Sign in again from Settings.', signedOut: true, status: 401 };


/**
 * The owner's pending blind bids, in priority order, as
 * [{ player, bid, drop }], or null when the reply's shape isn't one we know.
 * MFL doesn't document this export's fields, so this accepts the shapes it
 * plausibly uses: a PICKS-style "player_bid_drop" string, or objects with
 * player/amount/drop fields, and gives up rather than guess.
 */
export function readPendingBids(root) {
  if (root === undefined || root === null || root === '') return [];
  const out = [];
  let understood = true;
  const visit = (node) => {
    if (typeof node === 'string') {
      for (const m of node.matchAll(/(\d{2,8})_(\d{1,4}(?:\.\d{1,2})?)_(\d{2,8})/g)) {
        out.push({ player: m[1], bid: Number(m[2]), drop: m[3] === '0000' ? null : m[3] });
      }
      return;
    }
    if (Array.isArray(node)) return node.forEach(visit);
    if (typeof node !== 'object') return;
    const player = node.player_id ?? node.playerId ?? node.add ?? (typeof node.player === 'string' ? node.player : undefined) ?? node.id;
    const bid = node.amount ?? node.bid ?? node.bbid;
    if (/^\d{2,8}$/.test(String(player ?? '')) && bid !== undefined && !Number.isNaN(Number(bid))) {
      const drop = node.drop ?? node.drop_id ?? node.dropPlayer;
      out.push({ player: String(player), bid: Number(bid), drop: drop && drop !== '0000' ? String(drop) : null });
      return;
    }
    const values = Object.values(node);
    if (!values.length) return;
    values.forEach(visit);
  };
  visit(root);
  // A non-empty reply that yielded nothing is a shape we don't know.
  if (!out.length && JSON.stringify(root).replace(/[^0-9]/g, '').length > 0) understood = false;
  return understood ? out : null;
}

/**
 * MFL's pendingTrades: [{ id, from, to, give, get, comments, expires }] where
 * give/get are what `from` gives up and receives (player ids, FP_/DP_ picks).
 * Null when the reply isn't the shape MFL documents.
 */
export function readPendingTrades(root) {
  if (root === undefined || root === null || root === '') return [];
  const items = list(root.pendingTrade);
  if (!items.length) return Object.keys(root).length ? null : [];
  const assets = (s) => String(s ?? '').split(',').filter(Boolean);
  const out = [];
  for (const t of items) {
    const id = t.trade_id ?? t.id;
    const from = t.offeringteam ?? t.offeringTeam;
    const to = t.offeredto ?? t.offeredTo;
    if (!/^\d+$/.test(String(id ?? '')) || !/^\d{4}$/.test(String(from ?? '')) || !/^\d{4}$/.test(String(to ?? ''))) return null;
    out.push({
      id: String(id), from: String(from), to: String(to),
      give: assets(t.will_give_up), get: assets(t.will_receive),
      comments: t.comments ?? '', expires: Number(t.expires) * 1000 || null, sent: Number(t.timestamp) * 1000 || null,
    });
  }
  return out;
}

/** Alert types a device can turn on or off. */
export const ALERT_TYPES = ['lock', 'injury', 'inactive', 'waivers', 'trade', 'offer', 'recap', 'correction', 'login'];
/** Devices kept per owner at most (oldest dropped). */
const MAX_SUBS = 5;

function cookieInfo(o) {
  return { firstSeen: o.firstSeen, lastOk: o.lastOk ?? null, expiredAt: o.expiredAt ?? null };
}

function json(body, status = 200) {
  const { status: _omit, ...rest } = body;
  return new Response(JSON.stringify(rest), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/** A method's result as a response, with its `status` (if any) as the HTTP status. */
function reply(result) {
  return json(result, result.status ?? 200);
}
