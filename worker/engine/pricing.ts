/**
 * Token prices (USD per 1M tokens). Thinking tokens bill as output.
 * Shared by the eval (scripts/eval/pricing.ts), the session agent's per-session cost tally and the
 * app-wide spend ledger (worker/spend.ts).
 *
 * Claude prices are Anthropic's list prices as of Dec 2026 (first-party API). NOT yet checked
 * against a real invoice: compare with the Claude Console usage page after the first live runs.
 * Haiku 5.5 has a second, higher rate card for prompts over 100K tokens ($0.50 / $2.50); no call
 * in this app comes near that, so it is not modelled.
 */
export const PRICES: Record<string, { in: number; out: number; cached?: number; note?: string }> = {
  "claude-sonnet-5-5": { in: 2.0, out: 10.0, cached: 0.1 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cached: 0.01 },
  "claude-opus-5-5": { in: 4.0, out: 20.0, cached: 0.2, note: "eval judge only" },
  // Before Dec 2026 the app ran on Gemini (Google Cloud). Kept so /admin still prices old sessions.
  "gemini-3.8-flash": { in: 1.5, out: 7.5, note: "historical" },
  "gemini-3.6-flash": { in: 1.5, out: 7.5, note: "historical" },
  "gemini-3.5-flash-lite": { in: 0.3, out: 2.5, note: "historical" },
  "gemini-4-argon": { in: 4.0, out: 20.0, note: "historical" },
};

/** Cache reads bill at this share of the input price when a model has no `cached` price of its own. */
export const CACHED_INPUT_FACTOR = 0.1;
/** Writing a prompt to the 5-minute cache bills at 1.25x the input price. */
export const CACHE_WRITE_FACTOR = 1.25;

/**
 * Claude's web search tool bills per search the model runs, on top of tokens. ASSUMPTION: $10 per
 * 1,000 searches (Anthropic's list price; check the Console).
 */
export const SEARCH_QUERY_USD = 0.01;

export function costOf(
  u: { model: string; inputTokens: number; outputTokens: number; thoughtTokens: number; cachedTokens?: number; cacheWriteTokens?: number; searchQueries?: number },
  opts: { cache?: boolean } = {},
): number {
  const p = PRICES[u.model] ?? { in: 2, out: 10 };
  // inputTokens counts every prompt token; cache reads and writes are parts of it at their own rates.
  const read = opts.cache === false ? 0 : Math.min(u.inputTokens, u.cachedTokens ?? 0);
  const write = opts.cache === false ? 0 : Math.min(u.inputTokens - read, u.cacheWriteTokens ?? 0);
  const plain = u.inputTokens - read - write;
  const readPrice = p.cached ?? p.in * CACHED_INPUT_FACTOR;
  return (plain * p.in + read * readPrice + write * p.in * CACHE_WRITE_FACTOR + (u.outputTokens + u.thoughtTokens) * p.out) / 1_000_000 + (u.searchQueries ?? 0) * SEARCH_QUERY_USD;
}

/**
 * The UTC calendar month of a date, "YYYY-MM": the app-wide spend cap (worker/spend.ts) counts the
 * ledger days that start with it, so it starts again at zero when the month changes.
 */
export const monthOf = (d: Date = new Date()) => d.toISOString().slice(0, 7);
