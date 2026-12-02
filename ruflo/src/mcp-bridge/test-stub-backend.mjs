#!/usr/bin/env node
// Stub MCP stdio backend for test-tool-policy.mjs. The test puts it on PATH as
// `npx` and `claude`, so the bridge spawns it in place of the real backends.
// It offers a fixed tool list per backend and appends every tools/call it
// receives to STUB_LOG, so the test can prove what reached a backend.
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const invokedAs = path.basename(process.env.STUB_INVOKED_AS || "");
const backend = invokedAs === "claude" ? "claude"
  : argv.includes("ruvector") ? "ruvector"
  : argv.includes("ruflo") ? "ruflo"
  : "other";

const TOOLS = {
  ruflo: ["task_list", "memory_search", "terminal_execute", "github_repo_analyze", "memory_brand_new_tool"],
  ruvector: ["hooks_stats", "hooks_rag_context", "hooks_brand_new_tool"],
  claude: ["Bash", "Read"],
  other: [],
};

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");

createInterface({ input: process.stdin, terminal: false }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    // STUB_INIT_DELAY_MS simulates a backend that is slow to start.
    const delay = Number(process.env.STUB_INIT_DELAY_MS) || 0;
    if (delay) return void setTimeout(() => reply(msg.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: `stub-${backend}`, version: "0" } }), delay);
    reply(msg.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: `stub-${backend}`, version: "0" } });
  } else if (msg.method === "tools/list") {
    reply(msg.id, { tools: TOOLS[backend].map((name) => ({ name, description: `stub ${name}`, inputSchema: { type: "object", properties: {} } })) });
  } else if (msg.method === "tools/call") {
    fs.appendFileSync(process.env.STUB_LOG, `${backend}:${msg.params?.name}\n`);
    reply(msg.id, { content: [{ type: "text", text: `stub ${backend} ran ${msg.params?.name}` }] });
  }
});
