/**
 * Task MCP Tools for CLI
 *
 * Tool definitions for task management with file persistence.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRecordStore } from './record-store.js';
import { type MCPTool, getProjectCwd } from './types.js';
import { validateIdentifier, validateText } from './validate-input.js';
import { type StoreUpdate, saved, unchanged, updateJsonStore } from './locked-json-store.js';

// Storage paths
const STORAGE_DIR = '.claude-flow';
const TASK_DIR = 'tasks';
const TASK_FILE = 'store.json';

export const TASK_STATUSES = ['pending', 'in_progress', 'completed', 'failed', 'cancelled'] as const;
type TaskStatus = (typeof TASK_STATUSES)[number];

// Spellings agents write for the same five states (seen in the wild: "complete").
const STATUS_ALIASES: Readonly<Record<string, TaskStatus>> = {
  complete: 'completed', done: 'completed', canceled: 'cancelled',
  running: 'in_progress', 'in-progress': 'in_progress', inprogress: 'in_progress',
};

/** The canonical status for a written one (trimmed, any case, known aliases), or null when it is none of the five. */
export function statusOf(value: unknown): TaskStatus | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if ((TASK_STATUSES as readonly string[]).includes(key)) return key as TaskStatus;
  return Object.hasOwn(STATUS_ALIASES, key) ? STATUS_ALIASES[key] : null;
}

interface TaskRecord {
  taskId: string;
  type: string;
  description: string;
  priority: 'low' | 'normal' | 'high' | 'critical';
  status: TaskStatus;
  progress: number;
  assignedTo: string[];
  tags: string[];
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  result?: Record<string, unknown>;
  /** #5154 — the swarm the task was created in, when one existed. */
  swarmId?: string;
}

interface TaskStore {
  tasks: Record<string, TaskRecord>;
  version: string;
}

function getTaskDir(): string {
  return join(getProjectCwd(), STORAGE_DIR, TASK_DIR);
}

function getTaskPath(): string {
  return join(getTaskDir(), TASK_FILE);
}

function loadTaskStore(): TaskStore {
  return readRecordStore(getTaskPath(), 'tasks', () => ({ tasks: {}, version: '3.0.0' }));
}

/**
 * What a locked task change hands back: the tool response, and the agent-store
 * updates to run once the task is saved. Those run after the task lock is
 * released, so a handler never holds two store locks at once, and a failed
 * task save never leaves workers changed.
 */
interface TaskOutcome {
  response: Record<string, unknown>;
  afterSave?: () => Promise<void>;
}

/** Every task write goes through here, under the tasks lock. */
async function updateTasks(mutate: (store: TaskStore) => StoreUpdate<TaskOutcome>): Promise<Record<string, unknown>> {
  const { response, afterSave } = await updateJsonStore(getTaskPath(), loadTaskStore, mutate, 'tasks');
  await afterSave?.();
  return response;
}

type AgentRow = Record<string, unknown>;

/**
 * Apply an agent-state change to every store that holds the agent.
 *
 * `hive-mind_spawn` keeps its workers in `.claude-flow/agents.json`, not the
 * canonical `.claude-flow/agents/store.json` (#1916). Syncing only the
 * canonical store meant assigning a task to a hive worker never marked it
 * busy, and completing one never counted it: `hive-mind status` showed the
 * worker idle with 0 completed while its task sat in the queue.
 */
async function updateAgents(agentIds: string[], mutate: (agent: AgentRow) => void): Promise<void> {
  if (agentIds.length === 0) return;
  const paths = [
    join(getProjectCwd(), STORAGE_DIR, 'agents', 'store.json'),
    join(getProjectCwd(), STORAGE_DIR, 'agents.json'),
  ];
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue;
      // Same lock as agent_* tools, so a concurrent agent write is not lost.
      await updateJsonStore(
        path,
        () => JSON.parse(readFileSync(path, 'utf-8')) as { agents?: Record<string, AgentRow> },
        (store) => {
          if (!store.agents) return unchanged(undefined);
          let touched = false;
          for (const id of agentIds) {
            if (Object.prototype.hasOwnProperty.call(store.agents, id) && store.agents[id]) {
              mutate(store.agents[id]);
              touched = true;
            }
          }
          return { result: undefined, save: touched };
        },
        'agents',
      );
    } catch {
      // Best-effort agent sync: a corrupt agent store must not fail the task op.
    }
  }
}

/** Return agents still holding `taskId` to idle. */
function releaseAgents(agentIds: string[], taskId: string): Promise<void> {
  return updateAgents(agentIds, (agent) => {
    if (agent.currentTask === taskId) {
      agent.status = 'idle';
      agent.currentTask = null;
    }
  });
}

/**
 * Stores `task_assign` may bind an agent from.
 *
 * The canonical file is `.claude-flow/agents/store.json`. `hive-mind_spawn`
 * writes its workers to `.claude-flow/agents.json` instead (#1916), so an id
 * that exists in either store is a real agent. A corrupt canonical store
 * throws, matching the read this handler already performed, so a bad file is
 * never replaced. The hive file stays best-effort: a corrupt copy must not
 * hide agents that are present in the canonical store.
 */
function assignableAgentStores(): Array<Record<string, AgentRow>> {
  const canonical = readRecordStore<{ agents: Record<string, AgentRow> }>(
    join(getProjectCwd(), STORAGE_DIR, 'agents', 'store.json'),
    'agents',
    () => ({ agents: {} }),
  );
  const stores: Array<Record<string, AgentRow>> = [canonical.agents];
  const hivePath = join(getProjectCwd(), STORAGE_DIR, 'agents.json');
  try {
    if (!existsSync(hivePath)) return stores;
    const parsed = JSON.parse(readFileSync(hivePath, 'utf-8')) as { agents?: unknown };
    const agents = parsed?.agents;
    if (agents && typeof agents === 'object' && !Array.isArray(agents)) {
      stores.push(agents as Record<string, AgentRow>);
    }
  } catch {
    // Best-effort, same as updateAgents.
  }
  return stores;
}

function agentIsAssignable(id: string, stores: Array<Record<string, AgentRow>>): boolean {
  return stores.some((agents) =>
    Object.prototype.hasOwnProperty.call(agents, id) && Boolean(agents[id]),
  );
}

/**
 * #5631 — the error task_assign returns for ids in neither agent store, or
 * null when every id names a real agent. task_create and task_update use it so
 * no entry point can give a task a ghost owner.
 */
function unknownAgentsError(ids: readonly string[]): string | null {
  const stores = assignableAgentStores();
  const missing = ids.filter((id) => !agentIsAssignable(id, stores));
  if (missing.length === 0) return null;
  const listed = missing.join(', ');
  return missing.length === 1 ? `Agent not found: ${listed}` : `Agents not found: ${listed}`;
}

/**
 * #5154 — the swarm a new task belongs to: the swarmId the caller named, else
 * the most recently created swarm, the same default agent_spawn uses for its
 * agents. Undefined when no swarm exists (or the named one does not), so a
 * task made outside any swarm is not attributed to one.
 */
async function resolveTaskSwarmId(requested: unknown): Promise<string | undefined> {
  try {
    const { loadSwarmStore, latestSwarm } = await import('./swarm-tools.js');
    const swarms = loadSwarmStore().swarms;
    if (typeof requested === 'string' && requested) {
      return Object.hasOwn(swarms, requested) ? requested : undefined;
    }
    return latestSwarm(swarms)?.swarmId || undefined;
  } catch {
    return undefined; // swarm store unavailable: the task is still created
  }
}

export type SwarmTaskCounts = { total: number } & Record<TaskStatus, number>;

/**
 * #5154 — count one swarm's tasks from the task store, the store task_summary
 * reads. A task belongs to the swarm when it carries that swarmId. A task with
 * no swarmId (written before #5154, or before any swarm existed) belongs to it
 * when its id is in the legacy `swarm.tasks` list or it is assigned to one of
 * the swarm's member agents — the membership agentCount is computed from.
 */
export function countSwarmTasks(
  swarmId: string,
  memberIds: readonly string[],
  listedIds: readonly string[] = [],
): SwarmTaskCounts {
  const counts: SwarmTaskCounts = { total: 0, pending: 0, in_progress: 0, completed: 0, failed: 0, cancelled: 0 };
  const members = new Set(memberIds);
  const listed = new Set(listedIds);
  for (const task of Object.values(loadTaskStore().tasks)) {
    if (!task || typeof task !== 'object') continue;
    const belongs = task.swarmId
      ? task.swarmId === swarmId
      : listed.has(task.taskId)
        || (Array.isArray(task.assignedTo) && task.assignedTo.some(id => members.has(id)));
    if (!belongs) continue;
    counts.total++;
    const status = statusOf(task.status);
    if (status) counts[status]++;
  }
  return counts;
}

export const taskTools: MCPTool[] = [
  {
    name: 'task_create',
    description: 'Create a new task Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Task type (feature, bugfix, research, refactor)' },
        description: { type: 'string', description: 'Task description' },
        priority: { type: 'string', description: 'Task priority (low, normal, high, critical)' },
        assignTo: { type: 'array', items: { type: 'string' }, description: 'Agent IDs to assign' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Task tags' },
        swarmId: { type: 'string', description: 'Swarm the task belongs to (default: the most recently created swarm)' },
      },
      required: ['type', 'description'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vType = validateIdentifier(input.type, 'type');
      if (!vType.valid) return { success: false, error: vType.error };
      const vDesc = validateText(input.description, 'description');
      if (!vDesc.valid) return { success: false, error: vDesc.error };
      if (input.assignTo !== undefined && (!Array.isArray(input.assignTo)
        || !input.assignTo.every(id => validateIdentifier(id, 'assignTo').valid))) {
        return { success: false, error: 'assignTo must be an array of agent ids' };
      }
      if (input.swarmId !== undefined) {
        const vSwarm = validateIdentifier(input.swarmId, 'swarmId');
        if (!vSwarm.valid) return { success: false, error: vSwarm.error };
      }
      const swarmId = await resolveTaskSwarmId(input.swarmId);
      // An explicit swarmId must name a swarm, as it must for swarm_status.
      if (input.swarmId && !swarmId) return { success: false, error: `Swarm ${input.swarmId} not found` };

      if (Array.isArray(input.assignTo) && input.assignTo.length > 0) {
        const unknown = unknownAgentsError(input.assignTo as string[]);
        if (unknown) return { success: false, error: unknown };
      }

      const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

      const task: TaskRecord = {
        taskId,
        type: input.type as string,
        description: input.description as string,
        priority: (input.priority as TaskRecord['priority']) || 'normal',
        status: 'pending',
        progress: 0,
        assignedTo: (input.assignTo as string[]) || [],
        tags: (input.tags as string[]) || [],
        createdAt: new Date().toISOString(),
        startedAt: null,
        completedAt: null,
        ...(swarmId ? { swarmId } : {}),
      };

      return updateTasks((store) => {
        store.tasks[taskId] = task;

        return saved({
          response: {
            taskId,
            type: task.type,
            description: task.description,
            priority: task.priority,
            status: task.status,
            createdAt: task.createdAt,
            assignedTo: task.assignedTo,
            tags: task.tags,
            ...(swarmId ? { swarmId } : {}),
          },
          // Assigning at creation must mark the workers busy, as task_assign and task_update do;
          // otherwise they read idle while holding the task, and task_complete or task_cancel,
          // which only release a worker whose currentTask is this task, never free them either.
          afterSave: () => updateAgents(task.assignedTo, (agent) => {
            agent.status = 'busy';
            agent.currentTask = taskId;
          }),
        });
      });
    },
  },
  {
    name: 'task_status',
    description: 'Get task status Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vId = validateIdentifier(input.taskId, 'taskId');
      if (!vId.valid) return { success: false, error: vId.error };

      const store = loadTaskStore();
      const taskId = input.taskId as string;
      const task = store.tasks[taskId];

      if (task) {
        return {
          taskId: task.taskId,
          type: task.type,
          description: task.description,
          status: task.status,
          progress: task.progress,
          priority: task.priority,
          assignedTo: task.assignedTo,
          tags: task.tags,
          createdAt: task.createdAt,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          result: task.result || null,
        };
      }

      return {
        taskId,
        status: 'not_found',
        error: 'Task not found',
      };
    },
  },
  {
    name: 'task_list',
    description: 'List all tasks Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status' },
        type: { type: 'string', description: 'Filter by type' },
        assignedTo: { type: 'string', description: 'Filter by assigned agent' },
        priority: { type: 'string', description: 'Filter by priority' },
        limit: { type: 'number', description: 'Max tasks to return' },
      },
    },
    handler: async (input) => {
      const store = loadTaskStore();
      let tasks = Object.values(store.tasks);

      // Apply filters
      if (input.status) {
        // Support comma-separated status values. 'all' (sent by `status tasks`) means no status filter.
        // Each value goes through statusOf, the reader task_update uses, so "done", "canceled",
        // "running" or "Completed" match the stored status rather than matching nothing.
        const statuses = (input.status as string).split(',').map(s => s.trim()).map(s => statusOf(s) ?? s);
        if (!statuses.includes('all')) {
          tasks = tasks.filter(t => statuses.includes(t.status));
        }
      }
      if (input.type) {
        tasks = tasks.filter(t => t.type === input.type);
      }
      if (input.assignedTo) {
        tasks = tasks.filter(t => t.assignedTo.includes(input.assignedTo as string));
      }
      if (input.priority) {
        tasks = tasks.filter(t => t.priority === input.priority);
      }

      // Sort by creation date (newest first)
      tasks.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      // Count matches before applying the limit so callers can tell when the list was truncated
      const total = tasks.length;

      // Apply limit. slice(0, -1) drops tasks from the end, so a negative or
      // non-finite limit is refused (#5632); 0 keeps meaning "the default".
      if (input.limit !== undefined && input.limit !== null
        && (typeof input.limit !== 'number' || !Number.isFinite(input.limit) || input.limit < 0)) {
        return { success: false, error: 'limit must be a non-negative number' };
      }
      const limit = Math.floor((input.limit as number) || 50);
      tasks = tasks.slice(0, limit);

      return {
        tasks: tasks.map(t => ({
          taskId: t.taskId,
          type: t.type,
          description: t.description,
          status: t.status,
          progress: t.progress,
          priority: t.priority,
          assignedTo: t.assignedTo,
          createdAt: t.createdAt,
        })),
        total,
        filters: {
          status: input.status,
          type: input.type,
          assignedTo: input.assignedTo,
          priority: input.priority,
        },
      };
    },
  },
  {
    name: 'task_complete',
    description: 'Mark task as complete Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID' },
        result: { type: 'object', description: 'Task result data' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vId = validateIdentifier(input.taskId, 'taskId');
      if (!vId.valid) return { success: false, error: vId.error };

      const taskId = input.taskId as string;

      return updateTasks((store) => {
        const task = store.tasks[taskId];

        if (task) {
          if (task.status === 'completed') {
            return unchanged({
              response: { taskId: task.taskId, status: task.status, completedAt: task.completedAt, result: task.result },
            });
          }
          task.status = 'completed';
          task.progress = 100;
          task.completedAt = new Date().toISOString();
          task.result = (input.result as Record<string, unknown>) || {};

          return saved({
            response: {
              taskId: task.taskId,
              status: task.status,
              completedAt: task.completedAt,
              result: task.result,
            },
            // Sync assigned agents back to idle and increment taskCount. Credited only to a worker
            // still holding this task, as task_update does, so completing a reopened task again
            // (complete -> pending -> complete, no reassignment) never counts the same work twice.
            afterSave: () => updateAgents(task.assignedTo, (agent) => {
              if (agent.currentTask === taskId) {
                agent.status = 'idle';
                agent.currentTask = null;
                agent.taskCount = ((agent.taskCount as number) || 0) + 1;
              }
            }),
          });
        }

        return unchanged({
          response: {
            taskId,
            status: 'not_found',
            error: 'Task not found',
          },
        });
      });
    },
  },
  {
    name: 'task_update',
    description: 'Update task status or progress Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID' },
        // No schema enum: the HTTP/WebSocket registry validates enums before the handler, which would refuse the aliases there
        // while stdio accepted them. The handler is the one place that normalises and refuses, for every transport.
        status: { type: 'string', description: 'New status: pending, in_progress, completed, failed or cancelled' },
        progress: { type: 'number', description: 'Progress percentage (0-100)' },
        assignTo: { type: 'array', items: { type: 'string' }, description: 'Agent IDs to assign' },
        result: { type: 'object', description: 'Result data (e.g. the failure of a failed task)' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vId = validateIdentifier(input.taskId, 'taskId');
      if (!vId.valid) return { success: false, error: vId.error };
      // A status outside the five is stored as written otherwise, and every reader that buckets
      // by status (task_list filters, the console kanban) then miscounts it: "complete" read as pending.
      const status = input.status === undefined ? undefined : statusOf(input.status);
      if (status === null) {
        return { success: false, error: `status must be one of ${TASK_STATUSES.join(', ')}` };
      }

      if (input.assignTo !== undefined && (!Array.isArray(input.assignTo)
        || !input.assignTo.every(id => validateIdentifier(id, 'assignTo').valid))) {
        return { success: false, error: 'assignTo must be an array of agent ids' };
      }

      const taskId = input.taskId as string;

      return updateTasks((store) => {
        const task = store.tasks[taskId];

        if (task) {
          // #5631 — refuse a ghost assignee before anything changes, as task_assign does.
          if (Array.isArray(input.assignTo) && input.assignTo.length > 0) {
            const unknown = unknownAgentsError(input.assignTo as string[]);
            if (unknown) {
              return unchanged({ response: { success: false, taskId, status: task.status, error: unknown } });
            }
          }
          // Worker effects run AFTER the task store is saved, as task_complete does: a failed save must not leave
          // workers freed and counted against a task that still reads unfinished.
          let afterSave: (() => Promise<void>) | undefined;
          const previouslyAssigned = Array.isArray(task.assignedTo) ? [...task.assignedTo] : [];
          if (status !== undefined) {
            const newStatus = status;
            const wasCompleted = task.status === 'completed';
            task.status = newStatus;
            if (newStatus === 'in_progress' && !task.startedAt) {
              task.startedAt = new Date().toISOString();
            }
            // Reopening a finished task (completed/failed/cancelled -> pending/in_progress) makes it unfinished
            // again, so it must not keep reporting the completedAt of the run that was undone.
            if (newStatus === 'pending' || newStatus === 'in_progress') {
              task.completedAt = null;
            }
            // A finished task frees its workers, as task_complete and task_cancel do; otherwise a worker
            // whose task was finished through task_update stays `busy` forever, and a later task_complete
            // returns early because the status already reads completed.
            if (newStatus === 'failed' || newStatus === 'cancelled') {
              task.completedAt = new Date().toISOString();
              afterSave = () => releaseAgents(previouslyAssigned, taskId);
            }
            if (newStatus === 'completed' && !wasCompleted) {
              task.completedAt = new Date().toISOString();
              // Credited only to a worker still holding this task, so complete -> pending -> complete
              // (no reassignment in between) never counts the same work twice.
              afterSave = () => updateAgents(previouslyAssigned, (agent) => {
                if (agent.currentTask === taskId) {
                  agent.status = 'idle';
                  agent.currentTask = null;
                  agent.taskCount = ((agent.taskCount as number) || 0) + 1;
                }
              });
            }
          }
          if (typeof input.progress === 'number') {
            task.progress = Math.min(100, Math.max(0, input.progress as number));
          }
          // Completing is 100% whatever progress the same call carried.
          if (task.status === 'completed') task.progress = 100;
          if (input.assignTo) {
            task.assignedTo = input.assignTo as string[];
            // Reassignment must update the same worker stores as task_assign.
            // Terminal transitions release/credit the workers that held the task
            // before this update; replacement assignees did not perform that work.
            if (!['completed', 'failed', 'cancelled'].includes(task.status)) {
              afterSave = async () => {
                await releaseAgents(previouslyAssigned.filter(id => !task.assignedTo.includes(id)), taskId);
                // Echoing retained assignees must not take them from another task or re-credit completed work.
                await updateAgents(task.assignedTo.filter(id => !previouslyAssigned.includes(id)), agent => {
                  agent.status = 'busy';
                  agent.currentTask = taskId;
                });
              };
            } else if (!afterSave) {
              afterSave = () => releaseAgents(previouslyAssigned, taskId);
            }
          }
          if (input.result && typeof input.result === 'object') {
            task.result = input.result as Record<string, unknown>;
          }

          return saved({
            response: {
              success: true,
              taskId: task.taskId,
              status: task.status,
              progress: task.progress,
              assignedTo: task.assignedTo,
            },
            afterSave,
          });
        }

        return unchanged({
          response: {
            success: false,
            taskId,
            error: 'Task not found',
          },
        });
      });
    },
  },
  {
    name: 'task_assign',
    description: 'Assign a task to one or more agents Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID to assign' },
        agentIds: { type: 'array', items: { type: 'string' }, description: 'Agent IDs to assign' },
        unassign: { type: 'boolean', description: 'Unassign all agents from task' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vId = validateIdentifier(input.taskId, 'taskId');
      if (!vId.valid) return { success: false, error: vId.error };

      const taskId = input.taskId as string;

      return updateTasks((store) => {
        const task = store.tasks[taskId];

        if (!task) {
          return unchanged({ response: { success: false, taskId, error: 'Task not found' } });
        }

        // Completed, failed, and cancelled tasks are terminal (#4725, #5630).
        // Assigning a finished task marks the agent busy, and task_complete /
        // task_cancel will not release it, so nothing sets that agent back to
        // idle. Keep `unassign: true` allowed on a failed task so an agent
        // already stuck on one can still be released.
        if (
          task.status === 'completed' ||
          task.status === 'cancelled' ||
          (task.status === 'failed' && !input.unassign)
        ) {
          return unchanged({
            response: {
              success: false,
              taskId,
              status: task.status,
              error: `Cannot assign a ${task.status} task`,
            },
          });
        }

        const previouslyAssigned = [...task.assignedTo];
        const agentStores = assignableAgentStores();
        // Worker effects run after the task is saved, as in task_update.
        let afterSave: () => Promise<void>;
        if (input.unassign) {
          // Revert previously assigned agents to idle
          afterSave = () => releaseAgents(previouslyAssigned, taskId);
          task.assignedTo = [];
        } else {
          const agentIds = (input.agentIds as string[]) || [];
          // An id in neither store is a ghost owner: the task would go
          // in_progress with nobody to do the work (#4725).
          if (Array.isArray(agentIds)) {
            const missing = agentIds.filter((id) => typeof id === 'string' && !agentIsAssignable(id, agentStores));
            if (missing.length > 0) {
              const listed = missing.join(', ');
              return unchanged({
                response: {
                  success: false,
                  taskId,
                  status: task.status,
                  error: missing.length === 1 ? `Agent not found: ${listed}` : `Agents not found: ${listed}`,
                },
              });
            }
          }
          afterSave = async () => {
            // Revert old agents to idle
            await releaseAgents(previouslyAssigned.filter((id) => !agentIds.includes(id)), taskId);
            // Set new agents to active
            await updateAgents(agentIds, (agent) => {
              agent.status = 'busy';
              agent.currentTask = taskId;
            });
          };
          task.assignedTo = agentIds;
          // Auto-transition task to in_progress if pending
          if (task.status === 'pending' && agentIds.length > 0) {
            task.status = 'in_progress';
            if (!task.startedAt) {
              task.startedAt = new Date().toISOString();
            }
          }
        }

        return saved({
          response: {
            taskId: task.taskId,
            assignedTo: task.assignedTo,
            previouslyAssigned,
            status: task.status,
          },
          afterSave,
        });
      });
    },
  },
  {
    name: 'task_cancel',
    description: 'Cancel a task Use when native TodoWrite is wrong because you need cross-session task persistence, agent assignment, dependency tracking, or completion analytics in the .swarm/memory.db. For in-session checklists native TodoWrite is simpler and faster.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task ID' },
        reason: { type: 'string', description: 'Cancellation reason' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      // Validate user-provided input (#1425)
      const vId = validateIdentifier(input.taskId, 'taskId');
      if (!vId.valid) return { success: false, error: vId.error };
      if (input.reason) {
        const v = validateText(input.reason, 'reason');
        if (!v.valid) return { success: false, error: v.error };
      }

      const taskId = input.taskId as string;

      return updateTasks((store) => {
        const task = store.tasks[taskId];

        if (task) {
          const previousStatus = task.status;
          // A finished task keeps its outcome: cancelling it used to overwrite a
          // completed task's result and completedAt with a cancel reason.
          if (previousStatus === 'completed' || previousStatus === 'failed' || previousStatus === 'cancelled') {
            return unchanged({
              response: {
                success: false,
                taskId,
                status: previousStatus,
                previousStatus,
                error: `Task is already ${previousStatus}`,
              },
            });
          }

          task.status = 'cancelled';
          task.completedAt = new Date().toISOString();
          task.result = { cancelReason: input.reason || 'Cancelled by user' };

          return saved({
            response: {
              success: true,
              taskId: task.taskId,
              status: task.status,
              previousStatus,
              cancelledAt: task.completedAt,
            },
            afterSave: () => releaseAgents(task.assignedTo, taskId),
          });
        }

        return unchanged({
          response: {
            success: false,
            taskId,
            error: 'Task not found',
          },
        });
      });
    },
  },
  {
    // #1916: the `ruflo task retry <id>` CLI subcommand referenced an
    // unregistered `task_retry` tool. Re-queues a finished/cancelled task by
    // cloning its spec into a fresh pending task (the original is left intact
    // as history).
    name: 'task_retry',
    description: 'Re-queue a failed/cancelled/completed task by cloning its spec into a fresh pending task (the original record is kept as history). Use when native TodoWrite is wrong because you need the original task\'s persisted spec (type, priority, assignees, tags) and a stable taskId chain across runs rather than hand-retyping a checklist item. For ad-hoc re-runs, native TodoWrite is fine.',
    category: 'task',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'ID of the task to retry' },
        resetState: { type: 'boolean', description: 'Reset progress/result on the new task (default true)' },
      },
      required: ['taskId'],
    },
    handler: async (input) => {
      const v = validateIdentifier(input.taskId, 'taskId');
      if (!v.valid) return { success: false, error: v.error };

      const taskId = input.taskId as string;

      return updateTasks((store) => {
        const original = store.tasks[taskId];
        if (!original) return unchanged({ response: { success: false, taskId, error: 'Task not found' } });

        const retainState = input.resetState === false;
        const newTaskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const retry: TaskRecord = {
          taskId: newTaskId,
          type: original.type,
          description: original.description,
          priority: original.priority,
          status: 'pending',
          progress: retainState ? original.progress ?? 0 : 0,
          assignedTo: [...original.assignedTo],
          tags: [...original.tags, 'retry-of:' + taskId],
          createdAt: new Date().toISOString(),
          startedAt: null,
          completedAt: null,
        };
        if (retainState && original.result !== undefined) retry.result = original.result;
        if (original.swarmId) retry.swarmId = original.swarmId; // #5154: a retry stays in its swarm
        store.tasks[newTaskId] = retry;

        return saved({
          response: {
            taskId,
            newTaskId,
            previousStatus: original.status,
            status: 'pending',
          },
          afterSave: () => updateAgents(retry.assignedTo, (agent) => {
            agent.status = 'busy';
            agent.currentTask = newTaskId;
          }),
        });
      });
    },
  },
];
