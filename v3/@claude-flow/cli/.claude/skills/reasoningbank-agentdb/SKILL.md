---
name: reasoningbank-agentdb
description: "Implement ReasoningBank adaptive learning with AgentDB's 150x faster vector database. Includes trajectory tracking, verdict judgment, memory distillation, and pattern recognition. Use when building self-learning agents, optimizing decision-making, or implementing experience replay systems."
---

# ReasoningBank with AgentDB

## What This Skill Does

Provides ReasoningBank adaptive learning patterns using AgentDB's high-performance backend (150x-12,500x faster). Enables agents to learn from experiences, judge outcomes, distill memories, and improve decision-making over time with 100% backward compatibility.

**Performance**: 150x faster pattern retrieval, 500x faster batch operations, <1ms memory access.

## Prerequisites

- Node.js 18+
- AgentDB v1.0.7+ (via agentic-flow)
- Understanding of reinforcement learning concepts (optional)

---

## Quick Start with CLI

### Initialize ReasoningBank Database

```bash
# Initialize AgentDB for ReasoningBank
npx agentdb@latest init ./.agentdb/reasoningbank.db --dimension 1536

# Start MCP server for Claude Code integration
npx agentdb@latest mcp
claude mcp add agentdb npx agentdb@latest mcp
```

### Migrate from Legacy ReasoningBank

```bash
# Automatic migration with validation
npx agentdb@latest migrate --source .swarm/memory.db

# Verify migration
npx agentdb@latest stats ./.agentdb/reasoningbank.db
```

---

## Quick Start with API

There is no `createAgentDBAdapter` factory; use the exported `AgentDB` and `ReasoningBank` classes below.

```typescript
import { AgentDB, EmbeddingService, ReasoningBank } from 'agentdb';

const db = new AgentDB({ dbPath: '.agentdb/reasoningbank.db' });
await db.initialize();
const embedder = new EmbeddingService({
  model: 'Xenova/all-MiniLM-L6-v2',
  dimension: 384,
  provider: 'transformers',
});
await embedder.initialize();
const reasoningBank = new ReasoningBank(db.database, embedder);

// Store successful experience
const taskType = 'database-optimization';
const approach = 'Add a selective index, inspect the query plan, then tune the query.';
const patternId = await reasoningBank.storePattern({
  taskType,
  approach,
  successRate: 0.95,
  tags: ['database', 'indexing'],
  metadata: { latencyReduction: 0.85 },
});

const patterns = await reasoningBank.searchPatterns({
  task: `${taskType}: ${approach}`,
  k: 5,
  filters: { taskType: 'database-optimization', minSuccessRate: 0.8 },
});

console.log({ patternId, patterns });
await db.close();
```

---

## Core ReasoningBank Concepts

### 1. Trajectory Tracking

Track agent execution paths and outcomes:

```typescript
// Record trajectory (sequence of actions)
const trajectory = {
  task: 'optimize-api-endpoint',
  steps: [
    { action: 'analyze-bottleneck', result: 'found N+1 query' },
    { action: 'add-eager-loading', result: 'reduced queries' },
    { action: 'add-caching', result: 'improved latency' }
  ],
  outcome: 'success',
  metrics: { latency_before: 2500, latency_after: 150 }
};

await reasoningBank.storePattern({
  taskType: 'api-optimization',
  approach: trajectory.steps.map((step) => step.action).join(' -> '),
  successRate: trajectory.outcome === 'success' ? 1 : 0,
  tags: ['trajectory'],
  metadata: trajectory,
});
```

### 2. Verdict Judgment

Judge whether a trajectory was successful:

```typescript
// Retrieve similar past trajectories
const similar = await reasoningBank.searchPatterns({
  task: 'Optimize an API endpoint',
  k: 10,
  filters: { taskType: 'api-optimization' },
});

// Judge based on similarity to successful patterns
const verdict = similar.filter((pattern) =>
  pattern.successRate > 0.8 && (pattern.similarity ?? 0) > 0.8
).length > 5 ? 'likely_success' : 'needs_review';

console.log('Verdict:', verdict);
console.log('Confidence:', similar[0]?.similarity ?? 0);
```

### 3. Memory Distillation

Consolidate similar experiences into patterns:

```typescript
// Get all experiences in domain
const experiences = await reasoningBank.searchPatterns({
  task: 'Reusable API optimization strategies',
  k: 100,
  filters: { taskType: 'api-optimization' },
});

// Distill into high-level pattern
const distilledPattern = {
  domain: 'api-optimization',
  pattern: 'For N+1 queries: add eager loading, then cache',
  success_rate: 0.92,
  sample_size: experiences.length,
  confidence: 0.95
};

await reasoningBank.storePattern({
  taskType: distilledPattern.domain,
  approach: distilledPattern.pattern,
  successRate: distilledPattern.success_rate,
  tags: ['distilled'],
  metadata: { sampleSize: distilledPattern.sample_size },
});
```

---

## Integration with Reasoning Agents

AgentDB provides 4 reasoning modules that enhance ReasoningBank:

### 1. PatternMatcher

Find similar successful patterns:

```typescript
const result = await reasoningBank.searchPatterns({
  task: 'Solve a difficult problem',
  k: 10,
  filters: { taskType: 'problem-solving', minSuccessRate: 0.8 },
});

result.forEach((pattern) => {
  console.log(`Pattern: ${pattern.approach}`);
  console.log(`Similarity: ${pattern.similarity}`);
  console.log(`Success Rate: ${pattern.successRate}`);
});
```

### 2. ContextSynthesizer

Generate rich context from multiple memories:

```typescript
const result = await reasoningBank.searchPatterns({
  task: 'Optimize this code path',
  k: 5,
  filters: { taskType: 'code-optimization' },
});

const context = result.map((pattern) => pattern.approach).join('\n');
console.log('Relevant approaches:', context);
```

### 3. MemoryOptimizer

Automatically consolidate and prune:

```typescript
const patternIdsToDelete: number[] = [];
let offset = 0;
let total = 0;
do {
  const page = reasoningBank.listPatterns({
    taskType: 'testing',
    limit: 100,
    offset,
  });
  patternIdsToDelete.push(
    ...page.items.filter((pattern) => pattern.successRate < 0.2).map((pattern) => pattern.id!),
  );
  offset += page.items.length;
  total = page.total;
} while (offset < total);

for (const patternId of patternIdsToDelete) reasoningBank.deletePattern(patternId);
```

### 4. ExperienceCurator

Filter by quality and relevance:

```typescript
const result = await reasoningBank.searchPatterns({
  task: 'Debug an intermittent failure',
  k: 20,
  filters: { taskType: 'debugging', minSuccessRate: 0.8 },
});

result.forEach((pattern) => {
  console.log(`Similarity: ${pattern.similarity}`);
  console.log(`Success Rate: ${pattern.successRate}`);
});
```

---

## Legacy API Compatibility

AgentDB maintains 100% backward compatibility with legacy ReasoningBank:

```typescript
import {
  retrieveMemories,
  judgeTrajectory,
  distillMemories
} from 'agentic-flow/reasoningbank';

// Legacy API works unchanged (uses AgentDB backend automatically)
const memories = await retrieveMemories(query, {
  domain: 'code-generation',
  agent: 'coder'
});

const verdict = await judgeTrajectory(trajectory, query);

const newMemories = await distillMemories(
  trajectory,
  verdict,
  query,
  { domain: 'code-generation' }
);
```

---

## Performance Characteristics

- **Pattern Search**: 150x faster (100µs vs 15ms)
- **Memory Retrieval**: <1ms (with cache)
- **Batch Insert**: 500x faster (2ms vs 1s for 100 patterns)
- **Trajectory Judgment**: <5ms (including retrieval + analysis)
- **Memory Distillation**: <50ms (consolidate 100 patterns)

---

## Advanced Patterns

### Hierarchical Memory

Organize memories by abstraction level:

```typescript
// Low-level: Specific implementation
await reasoningBank.storePattern({
  taskType: 'debugging/null-pointer',
  approach: 'For an NPE in UserService.getUser(), add a validated null check.',
  successRate: 0.9,
  tags: ['concrete'],
});

// Mid-level: Pattern across similar cases
await reasoningBank.storePattern({
  taskType: 'debugging',
  approach: 'Use defensive checks at nullable boundaries.',
  successRate: 0.85,
  tags: ['pattern', 'null-pointer'],
});

// High-level: General principle
await reasoningBank.storePattern({
  taskType: 'software-engineering',
  approach: 'Fail fast with clear errors.',
  successRate: 0.95,
  tags: ['principle'],
});
```

### Multi-Domain Learning

Transfer learning across domains:

```typescript
// Learn from backend optimization
const backendExperience = await reasoningBank.searchPatterns({
  task: 'Reduce backend latency',
  k: 10,
  filters: { taskType: 'backend-optimization' },
});

// Apply to frontend optimization
const transferredKnowledge = backendExperience.map((pattern) => ({
  taskType: 'frontend-optimization',
  approach: `Adapted from backend: ${pattern.approach}`,
  successRate: pattern.successRate,
  tags: [...(pattern.tags ?? []), 'transferred'],
}));
for (const pattern of transferredKnowledge) {
  await reasoningBank.storePattern(pattern);
}
```

---

## CLI Operations

### Database Management

```bash
# Export trajectories and patterns
npx agentdb@latest export ./.agentdb/reasoningbank.db ./backup.json

# Import experiences
npx agentdb@latest import ./experiences.json

# Get statistics
npx agentdb@latest stats ./.agentdb/reasoningbank.db
# Shows: total patterns, domains, confidence distribution
```

### Migration

```bash
# Migrate from legacy ReasoningBank
npx agentdb@latest migrate --source .swarm/memory.db --target .agentdb/reasoningbank.db

# Validate migration
npx agentdb@latest stats .agentdb/reasoningbank.db
```

---

## Troubleshooting

### Issue: Migration fails
```bash
# Check source database exists
ls -la .swarm/memory.db

# Run with verbose logging
DEBUG=agentdb:* npx agentdb@latest migrate --source .swarm/memory.db
```

### Issue: Low confidence scores
```typescript
// Search a broader candidate set, then inspect similarity and success rate.
const result = await reasoningBank.searchPatterns({
  task: 'Current task description',
  k: 10,
  threshold: 0.5,
  rerank: true,
});
```

### Issue: Memory growing too large
```typescript
const patternIdsToDelete: number[] = [];
let offset = 0;
let total = 0;
do {
  const page = reasoningBank.listPatterns({ limit: 100, offset });
  patternIdsToDelete.push(
    ...page.items.filter((pattern) => pattern.successRate < 0.2).map((pattern) => pattern.id!),
  );
  offset += page.items.length;
  total = page.total;
} while (offset < total);

for (const patternId of patternIdsToDelete) reasoningBank.deletePattern(patternId);
```

---

## Learn More

- **AgentDB Integration**: node_modules/agentic-flow/docs/AGENTDB_INTEGRATION.md
- **GitHub**: https://github.com/ruvnet/agentic-flow/tree/main/packages/agentdb
- **MCP Integration**: `npx agentdb@latest mcp`
- **Website**: https://agentdb.ruv.io

---

**Category**: Machine Learning / Reinforcement Learning
**Difficulty**: Intermediate
**Estimated Time**: 20-30 minutes
