/**
 * The Claude port (worker/engine/llm-port.ts) and its prices, without a key or a network: request
 * shaping, cost arithmetic, and the port itself against a fake API (a `fetch` that answers with
 * Anthropic-shaped responses).
 */
import { z } from "zod";
import { modelSchema } from "../../shared/schema";
import { buildParams, createClaudeLlm, extractJsonText, LlmError, messagesFor, reasoningFor } from "../../worker/engine/llm-port";
import { costOf, monthOf } from "../../worker/engine/pricing";
import type { CodeCase } from "./code-cases";

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const SCHEMA = modelSchema(z.object({ title: z.string(), score: z.number().int().min(0).max(100), tags: z.array(z.string()).min(1).max(3), note: z.string().nullable() }));

export const CLAUDE_CASES: CodeCase[] = [
  {
    name: "schema for structured outputs: objects closed, no number or list limits, nullable as anyOf, limits kept as words",
    run: () => {
      const s = JSON.stringify(SCHEMA);
      const p = (SCHEMA.properties ?? {}) as Record<string, { description?: string; anyOf?: unknown[] }>;
      const pass = SCHEMA.additionalProperties === false && !/"(minimum|maximum|minItems|maxItems|minLength|maxLength)"/.test(s) && Array.isArray(p.note?.anyOf) && /0 to 100/.test(p.score?.description ?? "") && /1 to 3 items/.test(p.tags?.description ?? "");
      return { pass, detail: s.slice(0, 160) };
    },
  },
  {
    name: "thinking: Haiku off by default, Sonnet never off (effort low), head-room only when it thinks",
    run: () => {
      const h = reasoningFor("claude-haiku-5-5", undefined);
      const h2 = reasoningFor("claude-haiku-5-5", "low");
      const s = reasoningFor("claude-sonnet-5-5", undefined);
      const s2 = reasoningFor("claude-sonnet-5-5", "medium");
      const pass = h.thinking?.type === "disabled" && h.pad === 0 && !h.effort && h2.effort === "low" && !h2.thinking && h2.pad > 0 && s.effort === "low" && !s.thinking && s.pad > 0 && s2.effort === "medium";
      return { pass, detail: JSON.stringify({ h, h2, s, s2 }) };
    },
  },
  {
    name: "request: cached system block, schema as output format, no temperature, user turn first, no empty turns",
    run: () => {
      const p = buildParams({ model: "claude-sonnet-5-5", system: "RULES", prompt: "go", schema: SCHEMA, thinkingLevel: "low", maxOutputTokens: 1000, history: [{ role: "assistant", text: "hi" }, { role: "user", text: " " }] }, "format");
      const sys = Array.isArray(p.system) ? p.system[0] : null;
      const alt = buildParams({ model: "claude-haiku-5-5", system: "RULES", prompt: "go", schema: SCHEMA }, "prompt");
      const altSys = Array.isArray(alt.system) ? alt.system[0]?.text ?? "" : "";
      const pass =
        sys?.cache_control?.type === "ephemeral" && p.output_config?.format?.type === "json_schema" && p.output_config.effort === "low" && p.max_tokens === 5000 &&
        !("temperature" in p) && p.messages[0]?.role === "user" && p.messages.length === 3 && messagesFor(undefined, "").at(-1)?.content === "(continue)" &&
        !alt.output_config?.format && altSys.includes("JSON Schema") && alt.thinking?.type === "disabled" && alt.max_tokens === 16_000;
      return { pass, detail: `max_tokens ${p.max_tokens}, turns ${p.messages.map((m) => m.role).join(">")}` };
    },
  },
  {
    name: "JSON is found inside fences and inside prose on both sides",
    run: () => {
      const a = extractJsonText('```json\n{"a":1}\n```');
      const b = extractJsonText('Here is what I found:\n{"a":[1,2]}\nSources: example.org');
      return { pass: a === '{"a":1}' && b === '{"a":[1,2]}', detail: `${a} | ${b}` };
    },
  },
  {
    name: "cost: cache reads at the model's own rate, cache writes at 1.25x, thinking as output, searches per query",
    run: () => {
      // Sonnet: 10k prompt = 6k plain + 3k read + 1k write; 1k out + 1k thinking; 2 searches.
      const c = costOf({ model: "claude-sonnet-5-5", inputTokens: 10_000, cachedTokens: 3_000, cacheWriteTokens: 1_000, outputTokens: 1_000, thoughtTokens: 1_000, searchQueries: 2 });
      const want = (6_000 * 2 + 3_000 * 0.1 + 1_000 * 2 * 1.25 + 2_000 * 10) / 1e6 + 0.02;
      const list = costOf({ model: "claude-sonnet-5-5", inputTokens: 10_000, cachedTokens: 3_000, cacheWriteTokens: 1_000, outputTokens: 2_000, thoughtTokens: 0 }, { cache: false });
      const haiku = costOf({ model: "claude-haiku-5-5", inputTokens: 1_000_000, outputTokens: 1_000_000, thoughtTokens: 0 });
      return { pass: near(c, want) && near(list, (10_000 * 2 + 2_000 * 10) / 1e6) && near(haiku, 0.6), detail: `${c.toFixed(5)} (want ${want.toFixed(5)}), list ${list.toFixed(5)}, haiku 1M/1M ${haiku}` };
    },
  },
  {
    name: "the spend cap's month is the UTC calendar month (Nov 30 23:59 and Dec 1 00:00 differ)",
    run: () => {
      const a = monthOf(new Date("2026-11-30T23:59:59Z"));
      const b = monthOf(new Date("2026-12-01T00:00:00Z"));
      return { pass: a === "2026-11" && b === "2026-12", detail: `${a} -> ${b}` };
    },
  },
];

// ---------------------------------------------------------------------------------------------
// The port against a fake API
// ---------------------------------------------------------------------------------------------

const sse = (events: Record<string, unknown>[]) =>
  new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

const streamOf = (pieces: string[], usage: Record<string, unknown>) =>
  sse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0, ...usage } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...pieces.map((text) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ]);

const bad = () => new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "output_config.format.schema: unsupported" } }), { status: 400, headers: { "content-type": "application/json" } });

type Sent = { system?: { text: string }[]; output_config?: { format?: unknown }; tools?: unknown[] };

export async function claudeAsync(): Promise<{ name: string; pass: boolean; detail: string }[]> {
  const out: { name: string; pass: boolean; detail: string }[] = [];

  // 1. A streamed JSON answer, with usage (cache read + write) mapped onto our fields.
  {
    const sent: Sent[] = [];
    const llm = createClaudeLlm({
      apiKey: "test",
      retries: 0,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)) as Sent);
        return streamOf(['{"title":', '"ok"}'], { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 });
      }) as typeof fetch,
    });
    const r = await llm.generateJSON<{ title: string }>({ model: "claude-haiku-5-5", system: "S", prompt: "p", schema: SCHEMA });
    const u = r.usage;
    out.push({
      name: "a streamed JSON answer parses; usage counts cache reads and writes inside the prompt tokens",
      pass: r.json.title === "ok" && u.inputTokens === 150 && u.cachedTokens === 40 && u.cacheWriteTokens === 10 && u.outputTokens === 7 && r.finishReason === "end_turn" && !!sent[0]?.output_config?.format,
      detail: JSON.stringify(u),
    });
  }

  // 2. The API refuses the schema: one retry with the schema in the prompt, remembered for next time.
  {
    const sent: Sent[] = [];
    const llm = createClaudeLlm({
      apiKey: "test",
      retries: 0,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Sent;
        sent.push(body);
        return body.output_config?.format ? bad() : streamOf(['{"title":"ok"}'], { input_tokens: 5 });
      }) as typeof fetch,
    });
    const a = await llm.generateJSON<{ title: string }>({ model: "claude-haiku-5-5", system: "S", prompt: "p", schema: SCHEMA });
    const b = await llm.generateJSON<{ title: string }>({ model: "claude-haiku-5-5", system: "S", prompt: "p", schema: SCHEMA });
    const shapes = sent.map((s) => (s.output_config?.format ? "format" : s.system?.[0]?.text.includes("JSON Schema") ? "prompt" : "?")).join(",");
    out.push({ name: "a refused schema falls back to the prompt form once, then goes straight there", pass: a.json.title === "ok" && b.json.title === "ok" && shapes === "format,prompt,prompt", detail: shapes });
  }

  // 3. The guard (kill switch / spend cap) stops a call before any request, and its error arrives as thrown.
  {
    let requests = 0;
    class Stop extends Error {}
    const llm = createClaudeLlm({
      apiKey: "test",
      guard: () => {
        throw new Stop("capped");
      },
      fetchImpl: (async () => (requests++, streamOf(["x"], {}))) as typeof fetch,
    });
    let caught: unknown;
    try {
      for await (const _ of llm.streamText({ model: "claude-haiku-5-5", prompt: "p" })) void _;
    } catch (e) {
      caught = e;
    }
    out.push({ name: "a blocked call makes no request and throws the guard's own error", pass: requests === 0 && caught instanceof Stop, detail: `${requests} requests, ${caught instanceof Error ? caught.constructor.name : "nothing thrown"}` });
  }

  // 4. Errors: 429 is retryable, 401 is not; neither leaks the request.
  {
    const errs: LlmError[] = [];
    for (const status of [429, 401]) {
      const llm = createClaudeLlm({ apiKey: "test", retries: 0, fetchImpl: (async () => new Response(JSON.stringify({ type: "error", error: { type: "x", message: "nope" } }), { status, headers: { "content-type": "application/json" } })) as typeof fetch });
      try {
        for await (const _ of llm.streamText({ model: "claude-haiku-5-5", prompt: "SECRET-PROMPT" })) void _;
      } catch (e) {
        if (e instanceof LlmError) errs.push(e);
      }
    }
    out.push({ name: "API errors become LlmError: 429 retryable, 401 not, the prompt never in the message", pass: errs.length === 2 && errs[0]!.retryable && errs[0]!.status === 429 && !errs[1]!.retryable && errs.every((e) => !e.message.includes("SECRET")), detail: errs.map((e) => `${e.status}:${e.retryable}`).join(" ") });
  }

  // 5. Web search: only the text after the last search is the answer; searches are counted for billing.
  {
    const sent: Sent[] = [];
    const llm = createClaudeLlm({
      apiKey: "test",
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)) as Sent);
        return new Response(
          JSON.stringify({
            id: "msg_2", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
            content: [
              { type: "text", text: "I'll look that up." },
              { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "SAS Institute headquarters" } },
              { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [{ type: "web_search_result", title: "SAS: About", url: "https://example.org", encrypted_content: "x", page_age: null }] },
              { type: "text", text: '{"facts":' },
              { type: "text", text: "[]}" },
            ],
            usage: { input_tokens: 900, output_tokens: 30, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    const r = await llm.groundedText!({ model: "claude-haiku-5-5", system: "S", prompt: "p", schema: SCHEMA });
    out.push({
      name: "a web-search answer: text after the last search only, queries and sources listed, one search billed",
      pass: r.text === '{"facts":[]}' && r.queries.length === 1 && r.sources[0] === "SAS: About" && r.usage.searchQueries === 1 && Array.isArray(sent[0]?.tools) && !sent[0]?.output_config?.format,
      detail: `${r.text} · ${r.queries.join("|")} · ${r.sources.join("|")}`,
    });
  }
  return out;
}
