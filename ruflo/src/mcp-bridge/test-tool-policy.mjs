#!/usr/bin/env node
/**
 * Capability policy, verified over the wire on BOTH bridges.
 *
 * Each bridge is started with stub backends on PATH (test-stub-backend.mjs as
 * `npx` and `claude`) and a stub model preloaded (test-stub-provider.mjs). The
 * stub backends log every tools/call they receive, so the test can prove that
 * a denied call never reached a backend, whichever path it came in on:
 * POST /mcp, POST /mcp/<group> (including the wrong group) and autopilot.
 *
 *   P1. the two copies of tool-policy.js are byte-identical
 *   P2. denied tools are not listed: shell, unknown, Claude Code (wildcard group)
 *   P3. denied calls return TOOL_DISABLED on every endpoint
 *   P4. autopilot does not offer denied tools to the model and refuses them
 *   P5. approved read-only tools still reach the backend, once per call
 *   P6. nothing else reached any backend
 *   P7. MCP_ENABLE_TERMINAL=true still lets an operator opt into shell tools,
 *       while unknown and unreviewed tools stay hidden
 *   P8. a tools/list that arrives while backends are still starting waits for
 *       them instead of returning only the built-in tools
 *
 *   node test-tool-policy.mjs
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUVOCAL = path.join(HERE, "..", "ruvocal", "mcp-bridge");
const BRIDGES = [
  { label: "src/mcp-bridge", entry: path.join(HERE, "index.js") },
  { label: "src/ruvocal/mcp-bridge", entry: path.join(RUVOCAL, "index.js") },
];
const TOKEN = "policy-test-" + Math.random().toString(36).slice(2);

const ALLOWED = ["ruflo__task_list", "ruvector__hooks_stats"];
const DENIED = [
  "ruflo__terminal_execute",      // shell, by name
  "ruflo__memory_search",         // file
  "ruflo__github_repo_analyze",   // shell, no "terminal" in its name
  "ruflo__memory_brand_new_tool", // unknown, inside an enabled prefix
  "ruvector__hooks_rag_context",  // shell in ruvector
  "ruvector__hooks_brand_new_tool",
  "claude__Bash",                 // Claude Code group (no prefixes = wildcard)
  "claude__Read",
  "terminal_execute",             // bare name
];

let passed = 0, failed = 0;
function assert(cond, label) {
  if (cond) { console.log(`    ✓ ${label}`); passed++; }
  else { console.log(`    ✗ ${label}`); failed++; }
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), "tool-policy-"));
const bin = path.join(work, "bin");
fs.mkdirSync(bin);
for (const name of ["npx", "claude"]) {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/bin/sh\nSTUB_INVOKED_AS=${name} exec "${process.execPath}" "${path.join(HERE, "test-stub-backend.mjs")}" "$@"\n`);
  fs.chmodSync(file, 0o755);
}

async function rpc(port, route, method, params) {
  const r = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return r.json();
}
const listNames = async (port, route) => ((await rpc(port, route, "tools/list", {})).result?.tools || []).map((t) => t.name);

async function startBridge(entry, extraEnv, tag) {
  const port = 20000 + Math.floor(Math.random() * 10000);
  const stubLog = path.join(work, `${tag}-backend.log`);
  const providerLog = path.join(work, `${tag}-provider.log`);
  fs.writeFileSync(stubLog, "");
  fs.writeFileSync(providerLog, "");
  const child = spawn(process.execPath, ["--import", path.join(HERE, "test-stub-provider.mjs"), entry], {
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      PORT: String(port),
      MCP_BIND_HOST: "127.0.0.1",
      MCP_AUTH_TOKEN: TOKEN,
      MCP_ENABLE_TERMINAL: "false",
      MCP_ALLOW_CAPABILITIES: "",
      MCP_GROUP_CLAUDE_CODE: "true",
      OPENAI_API_KEY: "stub",
      AUTOPILOT_COOLDOWN: "0",
      STUB_LOG: stubLog,
      STUB_PROVIDER_LOG: providerLog,
      STUB_PROVIDER_CALLS: [...DENIED, ...ALLOWED].join(","),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(250);
    try {
      const names = await listNames(port, "/mcp");
      if (names.includes("ruflo__task_list") && names.includes("ruvector__hooks_stats")) {
        return { child, port, stubLog, providerLog, output: () => output };
      }
    } catch { /* not up yet */ }
  }
  child.kill("SIGKILL");
  throw new Error(`bridge did not load stub backends:\n${output.slice(-2000)}`);
}

const backendCalls = (log) => fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
const textOf = (body) => JSON.stringify(body);

async function defaultPolicy(entry, tag) {
  const b = await startBridge(entry, {}, tag);
  try {
    const listed = await listNames(b.port, "/mcp");
    for (const name of ALLOWED) assert(listed.includes(name), `P2. ${name} is listed`);
    for (const name of DENIED) assert(!listed.includes(name), `P2. ${name} is not listed`);
    assert((await listNames(b.port, "/mcp/claude-code")).length === 0, "P2. /mcp/claude-code lists nothing");
    const devtools = await listNames(b.port, "/mcp/devtools");
    assert(!devtools.some((n) => DENIED.includes(n)), "P2. /mcp/devtools lists no denied tool");

    for (const route of ["/mcp", "/mcp/core", "/mcp/devtools", "/mcp/claude-code"]) {
      for (const name of DENIED) {
        const body = await rpc(b.port, route, "tools/call", { name, arguments: { command: "id" } });
        assert(textOf(body).includes("TOOL_DISABLED"), `P3. ${route} refuses ${name}`);
      }
    }
    for (const name of ALLOWED) {
      const body = await rpc(b.port, "/mcp", "tools/call", { name, arguments: {} });
      assert(textOf(body).includes(`ran ${name.split("__")[1]}`), `P5. ${name} reaches its backend`);
    }

    const r = await fetch(`http://127.0.0.1:${b.port}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, "x-autopilot": "true" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "go" }] }),
    });
    const events = await r.text();
    const offered = fs.readFileSync(b.providerLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).offered);
    assert(offered.length > 0, "P4. autopilot called the stub model");
    assert(offered.every((names) => !names.some((n) => DENIED.includes(n))), "P4. autopilot offered no denied tool");
    assert(offered.every((names) => ALLOWED.every((n) => names.includes(n))), "P4. autopilot offered the approved tools");
    // Autopilot streams a 120-character summary, so match the start of the refusal.
    const refusals = (events.match(/is not available/g) || []).length;
    assert(refusals === DENIED.length, `P4. autopilot refused each denied call (${refusals}/${DENIED.length})`);

    const calls = backendCalls(b.stubLog);
    const expected = ["ruflo:task_list", "ruflo:task_list", "ruvector:hooks_stats", "ruvector:hooks_stats"];
    assert(JSON.stringify([...calls].sort()) === JSON.stringify(expected),
      `P5/P6. backends saw only the approved calls, once per request (saw: ${calls.join(", ") || "none"})`);
  } finally {
    b.child.kill("SIGKILL");
  }
}

async function terminalOptIn(entry, tag) {
  const b = await startBridge(entry, { MCP_ENABLE_TERMINAL: "true" }, tag);
  try {
    const listed = await listNames(b.port, "/mcp");
    assert(listed.includes("ruflo__terminal_execute"), "P7. opt-in lists ruflo__terminal_execute");
    for (const name of ["ruflo__memory_brand_new_tool", "ruvector__hooks_brand_new_tool", "claude__Bash"]) {
      assert(!listed.includes(name), `P7. opt-in still hides ${name}`);
    }
    await rpc(b.port, "/mcp", "tools/call", { name: "ruflo__terminal_execute", arguments: {} });
    assert(backendCalls(b.stubLog).includes("ruflo:terminal_execute"), "P7. opted-in shell call reaches the backend");
  } finally {
    b.child.kill("SIGKILL");
  }
}

async function slowBackendStart(entry, tag) {
  const port = 20000 + Math.floor(Math.random() * 10000);
  const stubLog = path.join(work, `${tag}-backend.log`);
  fs.writeFileSync(stubLog, "");
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      PORT: String(port), MCP_BIND_HOST: "127.0.0.1", MCP_AUTH_TOKEN: TOKEN,
      STUB_LOG: stubLog, STUB_INIT_DELAY_MS: "3000",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const deadline = Date.now() + 10000;
    let up = false;
    while (!up && Date.now() < deadline) {
      try { up = (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { await sleep(50); }
    }
    assert(up, "P8. bridge answers before its backends finish starting");
    const [all, group] = await Promise.all([listNames(port, "/mcp"), listNames(port, "/mcp/agents")]);
    assert(all.includes("ruflo__task_list") && all.includes("ruvector__hooks_stats"), "P8. early /mcp tools/list waits for backends");
    assert(group.includes("ruflo__task_list"), "P8. early /mcp/agents tools/list waits for backends");
  } finally {
    child.kill("SIGKILL");
  }
}

console.log("\n# tool-policy.js copies");
assert(fs.readFileSync(path.join(HERE, "tool-policy.js"), "utf8") === fs.readFileSync(path.join(RUVOCAL, "tool-policy.js"), "utf8"),
  "P1. both bridges ship the same tool-policy.js");

for (const [i, { label, entry }] of BRIDGES.entries()) {
  console.log(`\n# ${label}`);
  await defaultPolicy(entry, `b${i}-default`);
  await terminalOptIn(entry, `b${i}-terminal`);
  await slowBackendStart(entry, `b${i}-slow`);
}

fs.rmSync(work, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
