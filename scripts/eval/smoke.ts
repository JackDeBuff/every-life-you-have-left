/** Quick live check of every model endpoint the engine uses (no prompt text is logged). */
import { nodeLlm } from "./env";

const llm = nodeLlm();
const schema = { type: "object", properties: { city: { type: "string" }, n: { type: "integer" } }, required: ["city", "n"], additionalProperties: false };
for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
  try {
    const r = await llm.generateJSON<{ city: string; n: number }>({
      model,
      prompt: "Name one city in Portugal and a number 1-9. JSON.",
      schema,
      thinkingLevel: model.includes("haiku") ? undefined : "low",
      maxOutputTokens: 2000,
    });
    console.log(model, JSON.stringify(r.json), JSON.stringify(r.usage));
  } catch (e) {
    console.log(model, "ERR", (e as Error).message.slice(0, 200));
  }
}
try {
  let first = 0;
  const t0 = Date.now();
  let out = "";
  for await (const c of llm.streamText({ model: "claude-sonnet-5-5", prompt: "Count from 1 to 30 separated by spaces.", thinkingLevel: "low" })) {
    if (c.text && !first) first = Date.now() - t0;
    out += c.text;
    if (c.usage) console.log("stream usage", JSON.stringify(c.usage));
  }
  console.log("stream first", first, out.slice(0, 60));
} catch (e) {
  console.log("stream ERR", (e as Error).message.slice(0, 200));
}
try {
  const r = await llm.groundedText!({ model: "claude-haiku-5-5", prompt: "What year was the University of Lisbon founded? Answer in one sentence.", timeoutMs: 30_000 });
  console.log("search", r.queries.length, "queries,", r.sources.length, "sources,", r.text.slice(0, 80), JSON.stringify(r.usage));
} catch (e) {
  console.log("search ERR", (e as Error).message.slice(0, 300));
}
