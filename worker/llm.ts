/**
 * worker/llm.ts — the Worker's own model calls, outside the engine: the smoke test, reading a
 * scanned PDF, and portraits. The engine (worker/engine/) talks to Claude through its port,
 * worker/engine/llm-port.ts; this file uses the same port for text.
 *
 * SETUP
 *   The session agent calls `bindLlm(env)` once (constructor) and the Hono app does it per request.
 *   GENERATION_ENABLED="false" makes every call throw GenerationDisabledError (D-032 kill switch);
 *   so does the app-wide spend cap (worker/spend.ts).
 *
 * MODELS (wrangler.jsonc vars)
 *   MODEL_HEAVY  claude-sonnet-5-5   lives, years, forks, profile, ending, chat
 *   MODEL_FAST   claude-haiku-5-5    small cards, branches, folds, safety, PDF reading, web search
 *   MODEL_IMAGE  a Workers AI image model (binding AI); no key, billed to the Cloudflare account
 *   Text needs the secret ANTHROPIC_API_KEY. There is no temperature on these models: make
 *   outputs differ through prompts.
 *
 * API (all async; all accept opts.signal to stop upstream spend)
 *   generateText(model, prompt, opts?: { system?; maxOutputTokens?; timeoutMs?; signal?; pdf?: Uint8Array })
 *       → Promise<{ text; model; ms; usage }>
 *   streamText(model, prompt, opts?) → AsyncIterable<string>
 *   generateImage(prompt, opts?: { image?: { mimeType; data: base64 }; size?; model?; signal? })
 *       → Promise<{ bytes: Uint8Array; mimeType: string; model: string }>
 *
 *   Voice (text to speech, speech to text) is switched off since the move off Google Cloud:
 *   shared/features.ts VOICE_ENABLED.
 *
 *   Errors: GenerationDisabledError (kill switch, spend cap), LlmError (status, model, retryable).
 *   Never log prompts or outputs (user data).
 */
import Anthropic from "@anthropic-ai/sdk";
import { createClaudeLlm, LlmError, toLlmError, usageFrom, type LlmPort, type LlmUsage } from "./engine/llm-port";
import { overCap, type SpendEnv } from "./spend";

export { LlmError };

export class GenerationDisabledError extends Error {
  constructor() {
    super("generation_disabled");
    this.name = "GenerationDisabledError";
  }
}

export const generationEnabled = (env: { GENERATION_ENABLED?: string }) => String(env.GENERATION_ENABLED).toLowerCase() !== "false";

// ---------------------------------------------------------------------------------------------
// Env binding
// ---------------------------------------------------------------------------------------------

/** The fields this module reads. ANTHROPIC_API_KEY is a secret (.dev.vars / wrangler secret put). */
export type LlmEnv = {
  ANTHROPIC_API_KEY?: string;
  GENERATION_ENABLED?: string;
  MODEL_HEAVY?: string;
  MODEL_FAST?: string;
  MODEL_IMAGE?: string;
  AI?: Ai;
} & Partial<SpendEnv>;

export const DEFAULT_HEAVY = "claude-sonnet-5-5";
export const DEFAULT_FAST = "claude-haiku-5-5";

let ENV: LlmEnv | null = null;

/** Bind the Worker env. Safe to call repeatedly. */
export function bindLlm(env: LlmEnv): void {
  ENV = env;
}
function env(): LlmEnv {
  if (!ENV) throw new Error("llm: bindLlm(env) was not called");
  return ENV;
}
/** True when model calls are allowed (env bound, key present, kill switch off). */
export function llmAvailable(): boolean {
  return !!ENV && !!ENV.ANTHROPIC_API_KEY && generationEnabled(ENV);
}

/** Kill switch, then the app-wide spend cap: both stop a call before it is made. */
async function guard(e: LlmEnv): Promise<void> {
  if (!generationEnabled(e)) throw new GenerationDisabledError();
  if (await overCap(e as SpendEnv)) throw new GenerationDisabledError();
}

function key(e: LlmEnv): string {
  if (!e.ANTHROPIC_API_KEY) throw new LlmError("ANTHROPIC_API_KEY is not set", 500, "", false);
  return e.ANTHROPIC_API_KEY;
}

function port(e: LlmEnv): LlmPort {
  return createClaudeLlm({ apiKey: key(e), retries: 1, guard: () => guard(e) });
}

// ---------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------

export type ModelRef = "heavy" | "fast" | (string & {});

/** Resolve a tier name to its model id; any other string is used as the id. */
export function modelId(ref: ModelRef): string {
  const e = env();
  if (ref === "heavy") return e.MODEL_HEAVY || DEFAULT_HEAVY;
  if (ref === "fast") return e.MODEL_FAST || DEFAULT_FAST;
  return ref;
}

export interface LlmOpts {
  system?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TextResult {
  text: string;
  model: string;
  ms: number;
  usage: LlmUsage;
}

/** Text deltas from one call. */
export async function* streamText(model: ModelRef, prompt: string, opts: LlmOpts = {}): AsyncIterable<string> {
  for await (const c of port(env()).streamText({ model: modelId(model), prompt, ...opts })) if (c.text) yield c.text;
}

/**
 * One text answer. With `pdf`, the document goes to Claude as a document block (it reads scans
 * and layouts natively) ahead of the prompt.
 */
export async function generateText(model: ModelRef, prompt: string, opts: LlmOpts & { pdf?: Uint8Array } = {}): Promise<TextResult> {
  const e = env();
  const id = modelId(model);
  const t0 = Date.now();
  if (!opts.pdf) {
    let text = "";
    let usage: LlmUsage | undefined;
    for await (const c of port(e).streamText({ model: id, prompt, ...opts })) {
      text += c.text;
      if (c.usage) usage = c.usage;
    }
    return { text, model: id, ms: Date.now() - t0, usage: usage ?? usageFrom(id, undefined, 0) };
  }
  await guard(e);
  const client = new Anthropic({ apiKey: key(e), maxRetries: 1 });
  try {
    // Streamed, so a long document doesn't sit on one silent request.
    const final = await client.messages
      .stream(
        {
          model: id,
          max_tokens: opts.maxOutputTokens ?? 32_000,
          ...(/haiku/.test(id) ? { thinking: { type: "disabled" as const } } : { output_config: { effort: "low" as const } }),
          ...(opts.system ? { system: opts.system } : {}),
          messages: [
            {
              role: "user",
              content: [
                { type: "document", source: { type: "base64", media_type: "application/pdf", data: bytesToB64(opts.pdf) } },
                { type: "text", text: prompt },
              ],
            },
          ],
        },
        { signal: opts.signal, timeout: opts.timeoutMs ?? 30_000 },
      )
      .finalMessage();
    const text = final.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    return { text, model: id, ms: Date.now() - t0, usage: usageFrom(id, final.usage, Date.now() - t0) };
  } catch (err) {
    throw toLlmError(err, id, opts.signal);
  }
}

// ---------------------------------------------------------------------------------------------
// Bytes helpers
// ---------------------------------------------------------------------------------------------

export function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------------------------------------------------------------------------------------------
// Image (portraits) — illustrated only, never photoreal (D-086). Cloudflare Workers AI.
// ---------------------------------------------------------------------------------------------

/**
 * FLUX.2 [klein] on Workers AI: text to image, and image to image from a reference (the selfie,
 * or the base portrait when ageing it). It takes multipart form data even for a prompt alone, a
 * reference goes in as `input_image_0`, and Cloudflare's docs ask for reference images no larger
 * than 512x512, so portraits are drawn at 512 and the browser sends the selfie at 512.
 */
export const IMAGE_MODEL_DEFAULT = "@cf/black-forest-labs/flux-2-klein-4b";
export const IMAGE_SIZE = 512;

export async function generateImage(
  prompt: string,
  opts: { image?: { mimeType: string; data: string }; size?: number; model?: string; signal?: AbortSignal } = {},
): Promise<{ bytes: Uint8Array; mimeType: string; model: string }> {
  const e = env();
  await guard(e);
  const model = opts.model || e.MODEL_IMAGE || IMAGE_MODEL_DEFAULT;
  if (!e.AI) throw new LlmError("the Workers AI binding (AI) is missing", 500, model, false);
  const size = String(opts.size ?? IMAGE_SIZE);
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", size);
  form.append("height", size);
  if (opts.image) form.append("input_image_0", new Blob([b64ToBytes(opts.image.data)], { type: opts.image.mimeType }));
  // FormData has no public serialised body: a Response gives the stream and its boundary header.
  const packed = new Response(form);
  try {
    const run = e.AI.run as unknown as (m: string, input: unknown, o?: { signal?: AbortSignal }) => Promise<unknown>;
    const out = await run.call(e.AI, model, { multipart: { body: packed.body, contentType: packed.headers.get("content-type") ?? "multipart/form-data" } }, { signal: opts.signal });
    const b64 = (out as { image?: unknown } | null)?.image;
    if (typeof b64 !== "string" || !b64) throw new LlmError(`${model}: no image in response`, 502, model, true);
    const bytes = b64ToBytes(b64);
    // JPEG starts FF D8; anything else from these models is PNG.
    const mimeType = bytes[0] === 0xff && bytes[1] === 0xd8 ? "image/jpeg" : "image/png";
    return { bytes, mimeType, model };
  } catch (err) {
    if (err instanceof LlmError || err instanceof GenerationDisabledError) throw err;
    if (opts.signal?.aborted) throw new LlmError("aborted", 499, model, false);
    // Workers AI errors carry no user data; keep the name only.
    throw new LlmError(`${model}: ${err instanceof Error ? err.name : "error"}`, 502, model, true);
  }
}
