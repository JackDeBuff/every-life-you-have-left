/**
 * Loads the Claude API key for node scripts from the environment or the repo's gitignored
 * .dev.vars. Never prints values.
 */
import { existsSync, readFileSync } from "node:fs";
import { createClaudeLlm, type LlmPort } from "../../worker/engine/llm-port";

export function loadEnv(): { apiKey: string } {
  const vars: Record<string, string> = {};
  const file = new URL("../../.dev.vars", import.meta.url);
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) vars[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
  const apiKey = process.env.ANTHROPIC_API_KEY || vars.ANTHROPIC_API_KEY || "";
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY missing: add it to .dev.vars in the repo root (it is gitignored).");
  return { apiKey };
}

export function nodeLlm(): LlmPort {
  return createClaudeLlm({ apiKey: loadEnv().apiKey, retries: 2 });
}
