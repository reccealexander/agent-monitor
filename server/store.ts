/**
 * SQLite event store (node:sqlite, no native build step).
 *
 * Events are append-only and keyed by their deterministic `id`, so adapters can
 * re-read a source (restart, reconnection, re-tail) without creating duplicates.
 * `seq` is a server-assigned monotonic cursor used for client reconnection.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentEvent, TodoItem, Workspace } from '../shared/types.ts';
import { eventTime } from '../shared/projection.ts';

export class EventStore {
  private db: DatabaseSync;
  private insertStmt: StatementSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        directory TEXT,
        created_at TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        source TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        parent_agent_id TEXT,
        type TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        sequence INTEGER,
        runtime TEXT,
        summary TEXT,
        trace_id TEXT,
        span_id TEXT,
        payload TEXT
      );
      CREATE INDEX IF NOT EXISTS events_ws_ts ON events (workspace_id, ts_ms, sequence);
      CREATE INDEX IF NOT EXISTS events_agent ON events (agent_id);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        text TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        completed_at INTEGER,
        position REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS todos_ws ON todos (workspace_id, position);
    `);
    // Older databases predate workspace kinds.
    const cols = this.db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[];
    if (!cols.some((c) => c.name === 'kind')) this.db.exec('ALTER TABLE workspaces ADD COLUMN kind TEXT');
    // ...and task deadlines.
    const todoCols = this.db.prepare('PRAGMA table_info(todos)').all() as { name: string }[];
    if (!todoCols.some((c) => c.name === 'due_at')) this.db.exec('ALTER TABLE todos ADD COLUMN due_at INTEGER');
    this.insertStmt = this.db.prepare(`
      INSERT OR IGNORE INTO events
        (id, workspace_id, agent_id, parent_agent_id, type, ts_ms, timestamp, sequence, runtime, summary, trace_id, span_id, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  close(): void { this.db.close(); }

  // -- events ---------------------------------------------------------------

  /** Inserts events, skipping duplicates. Returns the newly stored events with `seq` set. */
  append(events: AgentEvent[]): AgentEvent[] {
    const stored: AgentEvent[] = [];
    if (events.length === 0) return stored;
    this.db.exec('BEGIN');
    try {
      for (const e of events) {
        const r = this.insertStmt.run(
          e.id, e.workspaceId, e.agentId, e.parentAgentId ?? null, e.type, eventTime(e), e.timestamp,
          e.sequence ?? null, e.runtime ?? null, e.summary ?? null, e.traceId ?? null, e.spanId ?? null,
          e.payload ? JSON.stringify(e.payload) : null,
        );
        if (r.changes === 1) stored.push({ ...e, seq: Number(r.lastInsertRowid) });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return stored;
  }

  latestSeq(): number {
    const r = this.db.prepare('SELECT MAX(seq) AS s FROM events').get() as { s: number | null };
    return r.s ?? 0;
  }

  eventsForWorkspace(workspaceId: string, opts: { untilMs?: number } = {}): AgentEvent[] {
    const rows = opts.untilMs !== undefined
      ? this.db.prepare('SELECT * FROM events WHERE workspace_id = ? AND ts_ms <= ? ORDER BY ts_ms, sequence, id').all(workspaceId, opts.untilMs)
      : this.db.prepare('SELECT * FROM events WHERE workspace_id = ? ORDER BY ts_ms, sequence, id').all(workspaceId);
    return rows.map(rowToEvent);
  }

  eventsSince(seq: number, limit: number): AgentEvent[] {
    return this.db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit).map(rowToEvent);
  }

  countSince(seq: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE seq > ?').get(seq) as { n: number }).n;
  }

  /** Runtime that owns an agent (from its earliest event). */
  agentRuntime(agentId: string): { runtime: string | null; workspaceId: string } | null {
    const r = this.db.prepare('SELECT runtime, workspace_id FROM events WHERE agent_id = ? ORDER BY seq LIMIT 1').get(agentId) as
      | { runtime: string | null; workspace_id: string } | undefined;
    return r ? { runtime: r.runtime, workspaceId: r.workspace_id } : null;
  }

  deleteWorkspace(id: string): void {
    this.db.prepare('DELETE FROM events WHERE workspace_id = ?').run(id);
    this.db.prepare('DELETE FROM todos WHERE workspace_id = ?').run(id);
    this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
  }

  deleteKv(key: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

  deleteWorkspaceEvents(workspaceId: string): number {
    return Number(this.db.prepare('DELETE FROM events WHERE workspace_id = ?').run(workspaceId).changes);
  }

  // -- workspaces -----------------------------------------------------------

  listWorkspaces(): Workspace[] {
    return this.db.prepare('SELECT * FROM workspaces ORDER BY created_at').all().map(rowToWorkspace);
  }

  getWorkspace(id: string): Workspace | null {
    const r = this.db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return r ? rowToWorkspace(r) : null;
  }

  upsertWorkspace(w: Workspace): Workspace {
    this.db.prepare(`
      INSERT INTO workspaces (id, name, description, directory, created_at, archived, source, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description,
        directory = excluded.directory, archived = excluded.archived
    `).run(w.id, w.name, w.description ?? null, w.directory ?? null, w.createdAt, w.archived ? 1 : 0, w.source ?? null, w.kind === 'todo' ? 'todo' : null);
    return this.getWorkspace(w.id)!;
  }

  // -- to-do items -----------------------------------------------------------

  listTodos(): TodoItem[] {
    return this.db.prepare('SELECT * FROM todos ORDER BY workspace_id, position, created_at').all().map(rowToTodo);
  }

  getTodo(id: string): TodoItem | null {
    const r = this.db.prepare('SELECT * FROM todos WHERE id = ?').get(id);
    return r ? rowToTodo(r) : null;
  }

  maxTodoPosition(workspaceId: string): number {
    const r = this.db.prepare('SELECT MAX(position) AS p FROM todos WHERE workspace_id = ?').get(workspaceId) as { p: number | null };
    return r.p ?? 0;
  }

  saveTodo(t: TodoItem): void {
    this.db.prepare(`
      INSERT INTO todos (id, workspace_id, text, done, created_at, completed_at, position, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET text = excluded.text, done = excluded.done, completed_at = excluded.completed_at, position = excluded.position, due_at = excluded.due_at
    `).run(t.id, t.workspaceId, t.text, t.done ? 1 : 0, t.createdAt, t.completedAt, t.position, t.dueAt ?? null);
  }

  deleteTodo(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM todos WHERE id = ?').run(id).changes) > 0;
  }

  deleteDoneTodos(workspaceId: string): number {
    return Number(this.db.prepare('DELETE FROM todos WHERE workspace_id = ? AND done = 1').run(workspaceId).changes);
  }

  // -- adapter cursors / small state ---------------------------------------

  getKv(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  kvWithPrefix(prefix: string): { key: string; value: string }[] {
    return this.db.prepare('SELECT key, value FROM kv WHERE key LIKE ?').all(`${prefix}%`) as { key: string; value: string }[];
  }
}

function rowToEvent(r: Record<string, unknown>): AgentEvent {
  const e: AgentEvent = {
    id: r.id as string,
    seq: r.seq as number,
    workspaceId: r.workspace_id as string,
    agentId: r.agent_id as string,
    type: r.type as AgentEvent['type'],
    timestamp: r.timestamp as string,
  };
  if (r.parent_agent_id) e.parentAgentId = r.parent_agent_id as string;
  if (r.sequence !== null && r.sequence !== undefined) e.sequence = r.sequence as number;
  if (r.runtime) e.runtime = r.runtime as string;
  if (r.summary) e.summary = r.summary as string;
  if (r.trace_id) e.traceId = r.trace_id as string;
  if (r.span_id) e.spanId = r.span_id as string;
  if (r.payload) e.payload = JSON.parse(r.payload as string);
  return e;
}

function rowToWorkspace(r: Record<string, unknown>): Workspace {
  return {
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    directory: (r.directory as string | null) ?? null,
    createdAt: r.created_at as string,
    archived: !!r.archived,
    source: (r.source as string | null) ?? null,
    ...(r.kind === 'todo' ? { kind: 'todo' as const } : {}),
  };
}

function rowToTodo(r: Record<string, unknown>): TodoItem {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    text: r.text as string,
    done: !!r.done,
    createdAt: Number(r.created_at),
    completedAt: r.completed_at == null ? null : Number(r.completed_at),
    position: Number(r.position),
    dueAt: r.due_at == null ? null : Number(r.due_at),
  };
}
