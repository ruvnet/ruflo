#!/usr/bin/env node
/**
 * ADR-166 §6 acceptance #9 — anti-regression lock for the MCP-bridge
 * security surface. Runs on the source of BOTH bridge files (the ruvocal
 * variant that ships in docker-compose, and the sibling REST bridge).
 *
 * Fails if any of the following load-bearing controls silently disappears:
 *   1. `MCP_BIND_HOST` default is `127.0.0.1` (loopback default — Phase 1a)
 *   2. Public bind without `MCP_AUTH_TOKEN` calls `process.exit(1)` at boot (Phase 1b)
 *   3. `requireAuth` middleware exists and is mounted with `app.use(requireAuth)` (Phase 1c)
 *   4. `requireAuth` uses `timingSafeEqual` (constant-time compare)
 *   5. `executeTool` refuses any tool the capability policy (tool-policy.js) does not allow (Phase 1d + 2a)
 *   6. CORS respects `MCP_CORS_ORIGIN` allowlist (Phase 3b)
 *   9. Both production images use the supported Node 24 LTS line (#2847)
 *
 * Runs offline (no server, no deps). CI-safe.
 *
 *   node test-security-lock.js       # → exit 0 on green, exit 1 on regression
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGES = [
  path.join(HERE, "index.js"),                           // ruflo/src/mcp-bridge/index.js
  path.join(HERE, "..", "ruvocal", "mcp-bridge", "index.js"), // ruvocal variant (deployed)
];
const DOCKERFILES = [
  path.join(HERE, "Dockerfile"),
  path.join(HERE, "..", "ruvocal", "mcp-bridge", "Dockerfile"),
];

const CHECKS = [
  {
    id: "1. bind-loopback-default",
    rx: /BIND_HOST\s*=\s*process\.env\.MCP_BIND_HOST\s*\|\|\s*["']127\.0\.0\.1["']/,
    hint: "MCP_BIND_HOST must default to 127.0.0.1 (ADR-166 §6 Phase 1a)",
  },
  {
    id: "2. fail-closed-public-bind",
    rx: /isPublic\s*&&\s*!process\.env\.MCP_AUTH_TOKEN[\s\S]*?process\.exit\(\s*1\s*\)/,
    hint: "public bind without MCP_AUTH_TOKEN must process.exit(1) at boot (Phase 1b)",
  },
  {
    id: "3. auth-middleware-mounted",
    rx: /app\.use\(\s*requireAuth\s*\)/,
    hint: "requireAuth middleware must be mounted via app.use() (Phase 1c)",
  },
  {
    id: "4. constant-time-token-compare",
    rx: /timingSafeEqual\s*\(/,
    hint: "auth compare must use timingSafeEqual (Phase 1c)",
  },
  {
    id: "5. capability-gate-server-side",
    rx: /import\s*\{\s*createToolPolicy\s*\}\s*from\s*["']\.\/tool-policy\.js["'][\s\S]*?if \(!toolPolicy\.allows\(backendName, t\._originalName\)\) continue;[\s\S]*?async function executeTool\(name, args\) \{\s*(?:await waitForBackends\(\);\s*)?\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(!isToolPermitted\(name\)\) \{[\s\S]*?TOOL_DISABLED/,
    hint: "executeTool must refuse, as its first step, any tool the capability policy does not allow, and getActiveTools must filter by it (Phase 1d + 2a)",
  },
  {
    id: "6. cors-allowlist-respected",
    rx: /MCP_CORS_ORIGIN[\s\S]*?CORS_ALLOWLIST/,
    hint: "CORS must respect MCP_CORS_ORIGIN allowlist (Phase 3b)",
  },
  {
    id: "7. streamable-http-delete-handler (#2425)",
    rx: /app\.delete\(\s*["']\/mcp["']\s*,/,
    hint: "DELETE /mcp must be handled for streamable-HTTP session cleanup (#2425)",
  },
  {
    id: "8. mcp-session-id-header (#2425)",
    rx: /Mcp-Session-Id/,
    hint: "Mcp-Session-Id header must be echoed on /mcp* responses (#2425)",
  },
  {
    id: "10. outbound-url-guard-resolves-dns",
    rx: /import\s*\{\s*assertPublicUrl\s*\}\s*from\s*["']\.\/url-guard\.js["'][\s\S]*?async function callCloudFunction[\s\S]*?await assertPublicUrl\(url\)[\s\S]*?redirect:\s*["']error["']/,
    hint: "callCloudFunction must await assertPublicUrl (./url-guard.js) and refuse redirects",
  },
  {
    id: "11. backends-do-not-inherit-bridge-token",
    rx: /delete env\.MCP_AUTH_TOKEN[\s\S]*?env:\s*backendEnv\(\)/,
    hint: "spawned backends must not receive MCP_AUTH_TOKEN",
  },
];

let hardFail = false;
for (const bridge of BRIDGES) {
  if (!fs.existsSync(bridge)) {
    console.error(`FAIL: bridge missing: ${bridge}`);
    hardFail = true;
    continue;
  }
  const src = fs.readFileSync(bridge, "utf-8");
  const rel = path.relative(path.join(HERE, "..", ".."), bridge);
  console.log(`\n# ${rel}`);
  const tagged = src.match(/["'`][\w@/.-]+@(?:alpha|beta|next|latest|canary)["'`]/g);
  if (tagged) {
    console.log(`  ✗ 12. no-dist-tag-backend-specs: ${tagged.join(", ")}`);
    console.log("    hint: a backend spec must be a bare first-party name or an exact version, never a moving dist-tag");
    hardFail = true;
  } else {
    console.log("  ✓ 12. no-dist-tag-backend-specs");
  }
  for (const check of CHECKS) {
    if (check.rx.test(src)) {
      console.log(`  ✓ ${check.id}`);
    } else {
      console.log(`  ✗ ${check.id}`);
      console.log(`    hint: ${check.hint}`);
      hardFail = true;
    }
  }
}

for (const dockerfile of DOCKERFILES) {
  if (!fs.existsSync(dockerfile)) {
    console.error(`FAIL: Dockerfile missing: ${dockerfile}`);
    hardFail = true;
    continue;
  }
  const source = fs.readFileSync(dockerfile, "utf-8");
  const rel = path.relative(path.join(HERE, "..", ".."), dockerfile);
  console.log(`\n# ${rel}`);
  if (/^COPY\s+tool-policy\.js\s/m.test(source)) {
    console.log("  ✓ 14. image-includes-tool-policy");
  } else {
    console.log("  ✗ 14. image-includes-tool-policy");
    console.log("    hint: the image must COPY tool-policy.js or the bridge fails to start");
    hardFail = true;
  }
  if (/^COPY\s+url-guard\.js\s/m.test(source)) {
    console.log("  ✓ 13. image-includes-url-guard");
  } else {
    console.log("  ✗ 13. image-includes-url-guard");
    console.log("    hint: the image must COPY url-guard.js or the bridge fails to start");
    hardFail = true;
  }
  if (/^FROM\s+node:24(?:[.-][^\s]+)?\s*$/m.test(source)) {
    console.log("  ✓ 9. supported-node-lts-runtime (#2847)");
  } else {
    console.log("  ✗ 9. supported-node-lts-runtime (#2847)");
    console.log("    hint: production images must use the supported node:24 LTS line");
    hardFail = true;
  }
}

if (hardFail) {
  console.error("\nADR-166 security lock FAILED — a load-bearing control was removed or drifted.");
  process.exit(1);
}
console.log("\nADR-166 security lock: OK");
