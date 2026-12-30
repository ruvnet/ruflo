// Preloaded into the bridge by test-tool-policy.mjs (node --import). Replaces
// fetch for the OpenAI chat endpoint with a stub model: on the first turn it
// asks for every tool named in STUB_PROVIDER_CALLS, on the next it answers in
// text. It records the tool names the bridge offered in STUB_PROVIDER_LOG.
import fs from "node:fs";

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url;
  if (url !== "https://api.openai.com/v1/chat/completions") return realFetch(input, init);
  const body = JSON.parse(init?.body || "{}");
  const offered = (body.tools || []).map((t) => t.function?.name);
  fs.appendFileSync(process.env.STUB_PROVIDER_LOG, JSON.stringify({ offered }) + "\n");
  const answered = (body.messages || []).some((m) => m.role === "tool");
  const message = answered
    ? { role: "assistant", content: "done" }
    : {
        role: "assistant",
        content: null,
        tool_calls: process.env.STUB_PROVIDER_CALLS.split(",").map((name, i) => ({
          id: `call_${i}`, type: "function", function: { name, arguments: "{}" },
        })),
      };
  return new Response(JSON.stringify({ choices: [{ message, finish_reason: answered ? "stop" : "tool_calls" }] }), {
    status: 200, headers: { "Content-Type": "application/json" },
  });
};
