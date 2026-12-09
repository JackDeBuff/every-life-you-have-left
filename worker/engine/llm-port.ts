/**
 * The engine's thin LLM port. The engine depends only on this interface, so it runs in the
 * Worker and in node scripts (evals) with the same implementation: Claude through the official
 * Anthropic SDK (`@anthropic-ai/sdk`), key in ANTHROPIC_API_KEY.
 *
 * What differs from the Gemini port this replaced (Dec 2026):
 *   - JSON: `output_config.format` (structured outputs) with a schema from shared/schema.ts
 *     modelSchema(). If the API rejects a schema (400), the same call is retried once with the
 *     schema written into the system prompt instead, and that schema skips straight to it next time.
 *   - Thinking: no thinking budget and no temperature on these models. `thinkingLevel` maps to
 *     `output_config.effort`. Haiku with no level runs with thinking off (the fast path); Sonnet
 *     always thinks, so its floor is effort "low". Thinking counts toward max_tokens, so thinking
 *     calls get head-room on top of the caller's maxOutputTokens.
 *   - Caching: the system prompt (a constant per call type) is marked for prompt caching.
 *   - Search: Claude's own web search tool replaces Google Search grounding.
 *
 * Never log keys or request bodies (personal data).
 */
import Anthropic from "@anthropic-ai/sdk";

export type ThinkingLevel = "minimal" | "low" | "medium" | "high";

export interface LlmTurn {
  role: "user" | "assistant";
  text: string;
}

export interface LlmUsage {
  model: string;
  /** Every prompt token: uncached + cache reads + cache writes. */
  inputTokens: number;
  /** Visible output tokens (thinking excluded; see thoughtTokens). */
  outputTokens: number;
  /** Thinking tokens (billed as output). */
  thoughtTokens: number;
  /** Prompt tokens read from the prompt cache (billed at a discount); part of inputTokens. */
  cachedTokens?: number;
  /** Prompt tokens written to the prompt cache (billed at a premium); part of inputTokens. */
  cacheWriteTokens?: number;
  /** Wall time of the whole call. */
  ms: number;
  /** Streaming only: time to the first text. */
  firstTokenMs?: number;
  /** Web searches the model ran (billed per search, pricing.ts). */
  searchQueries?: number;
}

export interface GenerateJSONRequest {
  model: string;
  system?: string;
  /** The final user turn. */
  prompt: string;
  /** Earlier turns, oldest first. */
  history?: LlmTurn[];
  /** JSON Schema (shared/schema.ts modelSchema()). */
  schema: Record<string, unknown>;
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GenerateJSONResult<T> {
  json: T;
  text: string;
  usage: LlmUsage;
  finishReason?: string;
}

export interface StreamTextRequest extends Omit<GenerateJSONRequest, "schema"> {
  /** Optional JSON Schema; when set the stream is partial JSON text. */
  schema?: Record<string, unknown>;
}

export interface StreamChunk {
  text: string;
  /** Present on the final chunk. */
  usage?: LlmUsage;
  finishReason?: string;
}

/** One call with Claude's web search tool. The answer is JSON asked for in the prompt (see groundedText). */
export interface GroundedRequest {
  model: string;
  system?: string;
  prompt: string;
  /** Optional JSON Schema for the answer. */
  schema?: Record<string, unknown>;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GroundedResult {
  text: string;
  usage: LlmUsage;
  /** The web queries the model ran and the sites it used (titles only). */
  queries: string[];
  sources: string[];
}

export interface LlmPort {
  generateJSON<T = unknown>(req: GenerateJSONRequest): Promise<GenerateJSONResult<T>>;
  streamText(req: StreamTextRequest): AsyncIterable<StreamChunk>;
  /** Optional: an answer checked against the web (createClaudeLlm has it; mocks may not). */
  groundedText?(req: GroundedRequest): Promise<GroundedResult>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly model: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LlmError";
  }
}

/**
 * Pull the JSON out of a reply: code fences and any prose around the object are dropped (a
 * search-backed answer can open with a sentence and close with a source note).
 */
export function extractJsonText(text: string): string {
  const t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1]!.trim();
  const first = t.search(/[[{]/);
  if (first < 0) return t;
  const last = Math.max(t.lastIndexOf("}"), t.lastIndexOf("]"));
  return last > first ? t.slice(first, last + 1) : t.slice(first);
}

/** The schema written into the system prompt, for calls that can't use structured outputs. */
export const jsonInstruction = (system: string | undefined, schema: Record<string, unknown> | undefined) =>
  schema
    ? `${system ?? ""}\n\nReply with one JSON object only (no prose, no code fences), matching this JSON Schema:\n${JSON.stringify(schema)}`.trim()
    : system;

// ---------------------------------------------------------------------------------------------
// Request shaping (exported for the free checks in scripts/qa)
// ---------------------------------------------------------------------------------------------

const DEFAULT_MAX_TOKENS = 16_000;
type Effort = "low" | "medium" | "high";

/**
 * How a model thinks for a given level.
 *   Haiku, no level or "minimal": thinking off, no extra tokens (small cards, branches, folds).
 *   Haiku with a level: adaptive thinking at that effort.
 *   Sonnet / Opus: thinking can't be turned off; "minimal" and no level mean effort "low".
 * `pad` is the head-room added to max_tokens, since thinking is counted against it.
 */
export function reasoningFor(model: string, level: ThinkingLevel | undefined): { thinking?: { type: "disabled" }; effort?: Effort; pad: number } {
  const quiet = level === undefined || level === "minimal";
  if (/haiku/.test(model)) return quiet ? { thinking: { type: "disabled" }, pad: 0 } : { effort: level, pad: 2000 };
  return { effort: quiet ? "low" : level, pad: 4000 };
}

/** Claude needs a user turn first and no empty text blocks. */
export function messagesFor(history: LlmTurn[] | undefined, prompt: string): { role: "user" | "assistant"; content: string }[] {
  const turns = (history ?? []).filter((t) => t.text.trim()).map((t) => ({ role: t.role, content: t.text }));
  if (turns[0]?.role === "assistant") turns.unshift({ role: "user", content: "(The conversation so far.)" });
  turns.push({ role: "user", content: prompt.trim() ? prompt : "(continue)" });
  return turns;
}

export function buildParams(req: StreamTextRequest, mode: "format" | "prompt"): Anthropic.MessageCreateParamsNonStreaming {
  const r = reasoningFor(req.model, req.thinkingLevel);
  const system = mode === "prompt" ? jsonInstruction(req.system, req.schema) : req.system;
  const output_config: Anthropic.OutputConfig = {};
  if (r.effort) output_config.effort = r.effort;
  if (req.schema && mode === "format") output_config.format = { type: "json_schema", schema: req.schema };
  return {
    model: req.model,
    max_tokens: (req.maxOutputTokens ?? DEFAULT_MAX_TOKENS) + r.pad,
    // The system prompt is a constant per call type: cache it (reads bill at a tenth).
    ...(system ? { system: [{ type: "text" as const, text: system, cache_control: { type: "ephemeral" as const } }] } : {}),
    messages: messagesFor(req.history, req.prompt),
    ...(r.thinking ? { thinking: r.thinking } : {}),
    ...(Object.keys(output_config).length ? { output_config } : {}),
  };
}

export function usageFrom(model: string, u: Anthropic.Usage | undefined, ms: number, firstTokenMs?: number): LlmUsage {
  const read = u?.cache_read_input_tokens ?? 0;
  const write = u?.cache_creation_input_tokens ?? 0;
  const out = u?.output_tokens ?? 0;
  const thought = Math.min(out, (u as { output_tokens_details?: { thinking_tokens?: number | null } | null } | undefined)?.output_tokens_details?.thinking_tokens ?? 0);
  const searches = u?.server_tool_use?.web_search_requests ?? 0;
  return {
    model,
    inputTokens: (u?.input_tokens ?? 0) + read + write,
    outputTokens: out - thought,
    thoughtTokens: thought,
    ...(read ? { cachedTokens: read } : {}),
    ...(write ? { cacheWriteTokens: write } : {}),
    ms,
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(searches ? { searchQueries: searches } : {}),
  };
}

const retryable = (s: number) => s === 408 || s === 409 || s === 429 || s >= 500;

/** SDK errors as LlmError. Our own errors (LlmError, the kill switch) pass through untouched. */
export function toLlmError(e: unknown, model: string, signal?: AbortSignal): unknown {
  if (e instanceof LlmError) return e;
  if (signal?.aborted || e instanceof Anthropic.APIUserAbortError) return new LlmError("aborted", 499, model, false);
  if (e instanceof Anthropic.APIConnectionError) return new LlmError(`${model}: ${e.message}`, 504, model, true);
  if (e instanceof Anthropic.APIError) {
    const status = typeof e.status === "number" ? e.status : 500;
    // The message is the API's own error text (not the user's data), kept short.
    return new LlmError(`${model} ${status}: ${String(e.message).slice(0, 300)}`, status, model, retryable(status));
  }
  return e;
}

// ---------------------------------------------------------------------------------------------
// The Claude implementation
// ---------------------------------------------------------------------------------------------

export interface ClaudeLlmConfig {
  apiKey: string;
  /** Retries per call on 408/409/429/5xx and connection errors, before the first byte. Default 2. */
  retries?: number;
  /**
   * Runs before every request; throw to block it (the kill switch and the spend caps do, with
   * GenerationDisabledError). It runs outside the SDK so the error reaches the caller as thrown.
   */
  guard?: () => void | Promise<void>;
  fetchImpl?: typeof fetch;
}

/** Web searches one grounded call may run (each is billed). */
const MAX_SEARCHES = 3;

export function createClaudeLlm(cfg: ClaudeLlmConfig): LlmPort {
  const client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: cfg.retries ?? 2, ...(cfg.fetchImpl ? { fetch: cfg.fetchImpl } : {}) });
  /** Schemas the API refused as structured output: these go straight to the prompt form. */
  const refused = new Set<string>();

  async function* streamText(req: StreamTextRequest): AsyncGenerator<StreamChunk> {
    const t0 = Date.now();
    const key = req.schema ? JSON.stringify(req.schema) : "";
    const modes: ("format" | "prompt")[] = req.schema && !refused.has(key) ? ["format", "prompt"] : [req.schema ? "prompt" : "format"];
    for (const mode of modes) {
      await cfg.guard?.();
      if (req.signal?.aborted) throw new LlmError("aborted", 499, req.model, false);
      const stream = client.messages.stream(buildParams(req, mode), { signal: req.signal, timeout: req.timeoutMs ?? 30_000 });
      let firstTokenMs: number | undefined;
      let sent = false;
      try {
        for await (const ev of stream) {
          if (ev.type !== "content_block_delta" || ev.delta.type !== "text_delta" || !ev.delta.text) continue;
          firstTokenMs ??= Date.now() - t0;
          sent = true;
          yield { text: ev.delta.text };
        }
        const final = await stream.finalMessage();
        if (mode === "prompt" && req.schema && modes.length > 1) refused.add(key); // the prompt form worked where the format didn't
        yield { text: "", usage: usageFrom(req.model, final.usage, Date.now() - t0, firstTokenMs), finishReason: final.stop_reason ?? undefined };
        return;
      } catch (e) {
        // A 400 before any text, with a schema in the request: most likely the schema. Try the prompt form once.
        const schemaRefused = e instanceof Anthropic.BadRequestError && !sent && mode === "format" && modes.length > 1;
        if (!schemaRefused) throw toLlmError(e, req.model, req.signal);
      } finally {
        stream.abort(); // a consumer that stops early (a lost hedge) stops the upstream spend
      }
    }
  }

  async function generateJSON<T>(req: GenerateJSONRequest): Promise<GenerateJSONResult<T>> {
    // Collected over the stream (no long silent request); timeoutMs covers the whole answer here.
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, req.timeoutMs ?? 60_000);
    try {
      let text = "";
      let usage: LlmUsage | undefined;
      let finishReason: string | undefined;
      for await (const c of streamText({ ...req, signal: ac.signal, timeoutMs: Math.min(req.timeoutMs ?? 60_000, 30_000) })) {
        text += c.text;
        if (c.usage) usage = c.usage;
        if (c.finishReason) finishReason = c.finishReason;
      }
      let json: T;
      try {
        json = JSON.parse(extractJsonText(text)) as T;
      } catch {
        throw new LlmError(`${req.model}: response was not valid JSON (finish ${finishReason ?? "?"})`, 502, req.model, true);
      }
      return { json, text, usage: usage ?? usageFrom(req.model, undefined, 0), finishReason };
    } catch (e) {
      if (timedOut && !req.signal?.aborted) throw new LlmError(`${req.model}: timeout`, 504, req.model, true);
      throw e;
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }

  /**
   * One answer with Claude's web search tool. Search results carry citations, which structured
   * outputs don't allow, so the schema goes into the system prompt and the caller parses the text
   * (extractJsonText). Only the text after the last search counts as the answer.
   */
  async function groundedText(req: GroundedRequest): Promise<GroundedResult> {
    const t0 = Date.now();
    await cfg.guard?.();
    const params = buildParams({ model: req.model, system: req.system, prompt: req.prompt, schema: req.schema, maxOutputTokens: req.maxOutputTokens }, "prompt");
    try {
      const res = await client.messages.create(
        { ...params, tools: [{ type: "web_search_20250305", name: "web_search", max_uses: MAX_SEARCHES }] },
        { signal: req.signal, timeout: req.timeoutMs ?? 20_000, maxRetries: 0 }, // never retried: each try bills its searches
      );
      const queries: string[] = [];
      const sources: string[] = [];
      let text = "";
      for (const b of res.content) {
        if (b.type === "server_tool_use") {
          const q = (b.input as { query?: unknown } | null)?.query;
          if (typeof q === "string" && q) queries.push(q);
          text = "";
        } else if (b.type === "web_search_tool_result") {
          if (Array.isArray(b.content)) for (const r of b.content) if (r.type === "web_search_result" && r.title) sources.push(r.title);
          text = "";
        } else if (b.type === "text") text += b.text;
      }
      const usage = usageFrom(req.model, res.usage, Date.now() - t0);
      return { text, usage: { ...usage, searchQueries: usage.searchQueries ?? queries.length }, queries, sources };
    } catch (e) {
      throw toLlmError(e, req.model, req.signal);
    }
  }

  return { generateJSON, streamText, groundedText };
}
