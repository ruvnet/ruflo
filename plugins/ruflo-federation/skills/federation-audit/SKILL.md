---
name: federation-audit
description: Query federation audit logs with compliance filtering
allowed-tools: Bash(npx *) mcp__plugin_ruflo-core_ruflo__memory_search Read Grep
argument-hint: "[--compliance hipaa|soc2|gdpr] [--since DATE] [--severity critical|error|warn|info]"
---
Query structured federation audit logs.

Steps:
1. Parse compliance mode, date range, and severity from arguments.
2. `npx -y -p @claude-flow/plugin-agent-federation@1.0.8 ruflo-federation audit --since DATE` (omit `--since DATE` if no start date was given).
3. Version 1.0.8 queries by date and limit. Apply any requested compliance or severity filter to the returned events only if they include the relevant field. Otherwise report that the filter is unavailable.
4. Summarize the events, PII detections, threat blocks and trust changes.
5. Highlight any critical or error-severity events.

| Compliance Mode | What's Logged |
|----------------|---------------|
| HIPAA | Full audit trail, no PII in logs, PHI detection, 6-year retention |
| SOC2 | Access control events, change management, availability monitoring |
| GDPR | Data processing records, consent tracking, right to erasure, data residency |
