/**
 * Spend guard (owner, Sat Nov 7: "make sure it's not gonna exceed 100").
 *
 * One ledger for the whole app in D1 (`spend_ledger`, one row per UTC day). Every model call adds
 * its cost: the session agent's usage sink (Claude, priced by worker/engine/pricing.ts) and the
 * media routes (portraits at a per-call estimate, PDF reading by its tokens). Two caps read it:
 *
 *   SPEND_CAP_USD          (default 30) a MONTHLY cap: the spend of the current UTC calendar month
 *                          (owner, Dec 9 2026). It starts again at zero when the month changes;
 *                          earlier months stay in the table for /admin. At the cap, every model
 *                          call throws GenerationDisabledError, exactly like the D-032 kill
 *                          switch: new sessions get the offline engine, running ones finish on it.
 *                          Until Dec 2026 this was one total since Nov 7 (the hackathon's Gemini spend).
 *   SESSION_SOFT_CAP_USD   (default 2.5) one session: no more small cards for the rest of the life.
 *   SESSION_HARD_CAP_USD   (default 5) one session: no more model calls (the offline engine finishes it).
 *
 * The total is cached per isolate for a few seconds, so the check costs no D1 read on most calls.
 * Any D1 failure fails OPEN (a ledger hiccup must not stall a life): the kill switch and the
 * Claude Console's own spend limit are the backstop.
 */
import { monthOf } from "./engine/pricing";

export type SpendEnv = { DB?: D1Database; SPEND_CAP_USD?: string };

const TTL_MS = 5_000;
const day = () => new Date().toISOString().slice(0, 10);

let ensured: Promise<void> | null = null;
let cache: { total: number; at: number; month: string } | null = null;
let pending = 0;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** Per-call estimates for calls that don't report tokens to us. */
export const MEDIA_USD = {
  /**
   * One Workers AI portrait (FLUX.2 klein, 512x512, sometimes with a reference image). ESTIMATE,
   * rounded up on purpose: the real charge is in neurons on the Cloudflare bill, not on this ledger's
   * provider. Check it against the Workers AI dashboard before trusting the total.
   */
  image: 0.01,
} as const;

export const capUsd = (env: SpendEnv) => {
  const n = Number(env.SPEND_CAP_USD);
  return Number.isFinite(n) && n > 0 ? n : 30;
};

function ensure(db: D1Database): Promise<void> {
  // The table also has a migration (0005_spend.sql); creating it here means a deploy never depends on it.
  ensured ??= db
    .prepare("CREATE TABLE IF NOT EXISTS spend_ledger (day TEXT PRIMARY KEY, usd REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')))")
    .run()
    .then(() => undefined)
    .catch((e) => {
      ensured = null;
      throw e;
    });
  return ensured;
}

async function readTotal(db: D1Database, month: string): Promise<number> {
  await ensure(db);
  const r = await db.prepare("SELECT COALESCE(SUM(usd), 0) AS t FROM spend_ledger WHERE substr(day, 1, 7) = ?1").bind(month).first<{ t: number }>();
  return Number(r?.t ?? 0);
}

/** This UTC month's recorded spend (USD), including what this isolate hasn't flushed yet. */
export async function spendTotal(env: SpendEnv): Promise<number> {
  if (!env.DB) return pending;
  const month = monthOf();
  // A cache from last month is stale the moment the month changes, whatever its age.
  if (!cache || cache.month !== month || Date.now() - cache.at > TTL_MS) cache = { total: await readTotal(env.DB, month), at: Date.now(), month };
  return cache.total + pending;
}

/** True once this month's app-wide cap is reached. Fails open. */
export async function overCap(env: SpendEnv): Promise<boolean> {
  if (!env.DB) return false;
  try {
    return (await spendTotal(env)) >= capUsd(env);
  } catch {
    return false;
  }
}

async function flush(db: D1Database): Promise<void> {
  const x = pending;
  if (x <= 0) return;
  pending = 0;
  try {
    await ensure(db);
    await db
      .prepare("INSERT INTO spend_ledger (day, usd) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET usd = usd + ?2, updated_at = datetime('now')")
      .bind(day(), x)
      .run();
    if (cache && cache.month === monthOf()) cache.total += x;
  } catch {
    pending += x; // try again with the next flush
  }
}

/**
 * Add spend to the ledger. Batched: written within ~2 s (one D1 write per batch). `now: true`
 * writes immediately (Worker routes, which may not outlive their response).
 */
export async function recordSpend(env: SpendEnv, usd: number, opts: { now?: boolean } = {}): Promise<void> {
  if (!env.DB || !(usd > 0)) return;
  pending += usd;
  if (opts.now) return flush(env.DB);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flush(env.DB!);
  }, 2_000);
}

/** The per-session caps (SESSION_SOFT_CAP_USD / SESSION_HARD_CAP_USD; same defaults as the session agent). */
export function sessionCaps(env: object): { soft: number; hard: number } {
  const e = env as { SESSION_SOFT_CAP_USD?: unknown; SESSION_HARD_CAP_USD?: unknown };
  const num = (v: unknown, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return { soft: num(e.SESSION_SOFT_CAP_USD, 2.5), hard: num(e.SESSION_HARD_CAP_USD, 5) };
}

/** For /admin: the ledger, one row per UTC day, newest first. */
export async function spendRows(env: SpendEnv): Promise<{ day: string; usd: number; updated_at: string }[]> {
  if (!env.DB) return [];
  await ensure(env.DB);
  return (await env.DB.prepare("SELECT day, usd, updated_at FROM spend_ledger ORDER BY day DESC").all<{ day: string; usd: number; updated_at: string }>()).results;
}

/** For /api/health and /admin. */
export async function spendStatus(env: SpendEnv): Promise<{ usd: number; cap: number; capped: boolean; month: string } | null> {
  if (!env.DB) return null;
  try {
    const usd = await spendTotal(env);
    return { usd: Math.round(usd * 100) / 100, cap: capUsd(env), capped: usd >= capUsd(env), month: monthOf() };
  } catch {
    return null;
  }
}
