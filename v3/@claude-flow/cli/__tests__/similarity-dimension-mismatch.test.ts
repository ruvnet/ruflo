/**
 * Three more cosine helpers scored vectors of different lengths over the
 * shorter one, like memory search did (see memory-search-dimension-mismatch):
 * the ReasoningBank pattern lookup, `embeddings search`, and the distillation
 * dedup clustering. A store can hold vectors from two embedding models (128-dim
 * hash fallback, 384-dim ONNX), and a score over the shared prefix is
 * meaningless: it ranked unrelated patterns and rows as near-perfect hits and
 * merged unrelated rows into one distilled pattern. Vectors of different
 * lengths are now never similar.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandContext, CommandResult } from '../src/types.js';

const QUERY = [1, 0, 0, 0];
vi.mock('../src/memory/memory-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/memory/memory-bridge.js')>()),
  bridgeGenerateEmbedding: vi.fn(async () => null),
}));
vi.mock('../src/memory/memory-initializer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/memory/memory-initializer.js')>()),
  generateEmbedding: vi.fn(async () => ({ embedding: QUERY, dimensions: QUERY.length, model: 'mock', backend: 'mock' as const })),
}));

let dir: string;
let originalCwd: string;
beforeAll(() => { originalCwd = process.cwd(); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sim-dim-mismatch-'));
  // intelligence.ts writes under ./.claude-flow when it exists, else $HOME.
  mkdirSync(join(dir, '.claude-flow'), { recursive: true });
  process.chdir(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  rmSync(dir, { recursive: true, force: true });
});
afterAll(() => { process.chdir(originalCwd); });

describe('ReasoningBank.findSimilar', () => {
  it('does not match a pattern whose vector has another dimension', async () => {
    const intel = await import('../src/memory/intelligence.js');
    intel.clearIntelligence();
    await intel.initializeIntelligence();
    const bank = intel.getReasoningBank()!;

    // Over the shorter length this is the query itself.
    bank.store({ id: 'short', type: 'test', embedding: [1, 0], content: 'other model', confidence: 0.9 });
    bank.store({ id: 'same', type: 'test', embedding: [1, 0, 0, 0], content: 'same model', confidence: 0.9 });

    const ids = bank.findSimilar(QUERY, { k: 10, threshold: 0.5, type: 'test' }).map(r => r.id);
    expect(ids).toContain('same');
    expect(ids).not.toContain('short');
  });
});

describe('embeddings search', () => {
  async function seed(rows: Array<[string, string, number[]]>): Promise<void> {
    const initSqlJs = (await import('sql.js')).default;
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run(`CREATE TABLE memory_entries (
      id TEXT PRIMARY KEY, key TEXT NOT NULL, namespace TEXT DEFAULT 'default',
      content TEXT NOT NULL, embedding TEXT, embedding_dimensions INTEGER,
      status TEXT DEFAULT 'active', updated_at INTEGER NOT NULL)`);
    rows.forEach(([key, content, vec], i) => db.run('INSERT INTO memory_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [key, key, 'default', content, JSON.stringify(vec), vec.length, 'active', 1000 + i]));
    mkdirSync(join(dir, '.swarm'), { recursive: true });
    writeFileSync(join(dir, '.swarm', 'memory.db'), Buffer.from(db.export()));
    db.close();
  }

  it('does not score a row whose vector has another dimension', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed([['same', 'note from the current model', [1, 0, 0, 0]], ['short', 'note from an older model', [1, 0]]]);

    const { embeddingsCommand } = await import('../src/commands/embeddings.js');
    const sub = embeddingsCommand.subcommands!.find(c => c.name === 'search')!;
    const result = (await sub.action!({
      args: [], flags: { _: [], query: 'rotate TLS certs', threshold: '0.5', limit: '10' }, cwd: dir, interactive: false,
    } as unknown as CommandContext)) as CommandResult;

    const keys = (result.data as Array<{ key: string }>).map(r => r.key);
    expect(keys).toContain('same');
    expect(keys).not.toContain('short');
  });
});

let Database: any = null;
try { Database = (await import('better-sqlite3')).default; } catch { /* native dep missing */ }

describe.skipIf(!Database)('runDistillation dedup clustering', () => {
  it('does not merge rows whose vectors have different dimensions', async () => {
    const dbPath = join(dir, 'memory.db');
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE memory_entries (id TEXT PRIMARY KEY, key TEXT, namespace TEXT DEFAULT 'default',
        content TEXT, embedding TEXT, status TEXT DEFAULT 'active');
      CREATE TABLE episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER DEFAULT 0, session_id TEXT NOT NULL,
        task TEXT NOT NULL, input TEXT, output TEXT, critique TEXT, reward REAL DEFAULT 0, success BOOLEAN DEFAULT 0,
        latency_ms INTEGER, tokens_used INTEGER, tags TEXT, metadata JSON, created_at INTEGER DEFAULT 0);
      CREATE TABLE reasoning_patterns (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER DEFAULT 0, task_type TEXT NOT NULL,
        approach TEXT NOT NULL, success_rate REAL NOT NULL DEFAULT 0, uses INTEGER DEFAULT 0, avg_reward REAL DEFAULT 0,
        tags TEXT, metadata TEXT);
      CREATE TABLE pattern_embeddings (pattern_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
      CREATE TABLE causal_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, from_memory_id INTEGER NOT NULL,
        from_memory_type TEXT NOT NULL, to_memory_id INTEGER NOT NULL, to_memory_type TEXT NOT NULL,
        similarity REAL DEFAULT 0, confidence REAL DEFAULT 0.5, mechanism TEXT, metadata JSON, created_at INTEGER DEFAULT 0);`);
    const ins = db.prepare('INSERT INTO memory_entries (id, key, namespace, content, embedding) VALUES (?,?,?,?,?)');
    ins.run('a', 'a', 'notes', 'refactor the auth module in src/auth.ts', JSON.stringify([1, 0, 0, 0]));
    ins.run('b', 'b', 'notes', 'optimize the query in src/db/store.ts', JSON.stringify([1, 0]));
    db.close();

    const { runDistillation } = await import('../src/services/memory-distillation.js');
    const report = await runDistillation({ dbPath, dryRun: true });
    expect(report.skipped).toBeUndefined();
    expect(report.processed).toBe(2);
    expect(report.patterns).toBe(2);
  });
});
