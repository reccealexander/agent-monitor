/**
 * Ingestion hub: validates and persists events, maintains server-side
 * projections (for workspace summaries), and fans out to WebSocket clients.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WebSocket } from 'ws';
import type {
  AdapterInfo, AgentEvent, AgentIndexEntry, ControlRequest, ControlResult, ServerMessage, TodoItem, Workspace, WorkspaceKind, WorkspaceSummary,
} from '../shared/types.ts';
import { AGENT_EVENT_TYPES, TODO_RUNTIME, todoAgentId, type TodoSnapshot, type TodoUpdatedPayload } from '../shared/types.ts';
import { EventLog, applyEvent, createState, project, summarizeWorkspace } from '../shared/projection.ts';
import type { ProjectedState, SpriteChoice } from '../shared/types.ts';
import type { EventStore } from './store.ts';
import type { AdapterContext, RuntimeAdapter } from './adapters/types.ts';

const VALID_TYPES = new Set<string>(AGENT_EVENT_TYPES);
const MAX_PAYLOAD_BYTES = 64 * 1024;

export function validateEvent(raw: unknown): { ok: true; event: AgentEvent } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'event must be an object' };
  const e = raw as Record<string, unknown>;
  for (const k of ['id', 'workspaceId', 'agentId', 'type', 'timestamp'] as const) {
    if (typeof e[k] !== 'string' || !(e[k] as string).length) return { ok: false, error: `missing or invalid "${k}"` };
  }
  if (!VALID_TYPES.has(e.type as string)) return { ok: false, error: `unknown event type "${String(e.type)}"` };
  if (Number.isNaN(Date.parse(e.timestamp as string))) return { ok: false, error: 'timestamp is not ISO-8601' };
  if (e.parentAgentId !== undefined && e.parentAgentId !== null && typeof e.parentAgentId !== 'string') return { ok: false, error: 'parentAgentId must be a string' };
  if (e.sequence !== undefined && typeof e.sequence !== 'number') return { ok: false, error: 'sequence must be a number' };
  if (e.payload !== undefined && (typeof e.payload !== 'object' || e.payload === null || Array.isArray(e.payload))) return { ok: false, error: 'payload must be an object' };
  if (e.payload && JSON.stringify(e.payload).length > MAX_PAYLOAD_BYTES) return { ok: false, error: 'payload too large' };
  const event: AgentEvent = {
    id: e.id as string, workspaceId: e.workspaceId as string, agentId: e.agentId as string,
    type: e.type as AgentEvent['type'], timestamp: new Date(Date.parse(e.timestamp as string)).toISOString(),
  };
  if (typeof e.parentAgentId === 'string') event.parentAgentId = e.parentAgentId;
  if (typeof e.sequence === 'number') event.sequence = e.sequence;
  if (typeof e.summary === 'string') event.summary = e.summary.slice(0, 500);
  if (typeof e.runtime === 'string') event.runtime = e.runtime;
  if (typeof e.traceId === 'string') event.traceId = e.traceId;
  if (typeof e.spanId === 'string') event.spanId = e.spanId;
  if (e.payload) event.payload = e.payload as Record<string, unknown>;
  return { ok: true, event };
}

/** Canonical form of a directory (resolves symlinks such as macOS /tmp → /private/tmp). */
export function canonicalDir(dir: string): string {
  const abs = path.resolve(dir);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

/** Single line, no control characters, at most 500 characters. */
export function cleanTodoText(text: string): string {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

const ALIAS_PREFIX = 'alias:name:';
const SPRITE_PREFIX = 'sprite:agent:';
const ARCHIVED_PREFIX = 'archived:agent:';
const LANE_ORDER_KEY = 'lane:order';
const MAX_LANE_ORDER = 5000;

const snapshot = (t: TodoItem): TodoSnapshot => ({ id: t.id, text: t.text, done: t.done, position: t.position, createdAt: t.createdAt, completedAt: t.completedAt, dueAt: t.dueAt ?? null });
/** A deadline must be a real time; null clears it. Anything else is ignored. */
export function cleanDueAt(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return v > 0 && v < 8.64e15 ? Math.round(v) : undefined;
}
const fmtDueShort = (ms: number) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const clip = (s: string, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

interface WsProjection { log: EventLog; state: ProjectedState; dirty: boolean; needsRebuild: boolean }

export class Hub {
  readonly bootId = crypto.randomUUID();
  readonly adapters: RuntimeAdapter[] = [];
  private clients = new Set<WebSocket>();
  private projections = new Map<string, WsProjection>();
  private pending: AgentEvent[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private summaryTimer: NodeJS.Timeout;

  constructor(readonly store: EventStore, private log: (m: string) => void = console.log) {
    for (const w of store.listWorkspaces()) this.loadProjection(w.id);
    this.syncTodoLanes();
    this.summaryTimer = setInterval(() => this.broadcastSummaries(false), 1000);
  }

  // -- to-do list lanes -----------------------------------------------------
  //
  // The `todos` table stays the source of truth for tasks. Every change is also
  // written to the event history as a lane (agent `todo:<list id>`, runtime
  // "todo"), so lists sit next to agents on the timeline with the same features:
  // history scrubbing, bubbles, search, hide/archive, sprites and ordering.

  /** Last timestamp used per list, so a list's changes never share a millisecond (their order is their history). */
  private lastTodoAt = new Map<string, number>();

  private todoEvent(workspaceId: string, type: AgentEvent['type'], summary: string | undefined, payload: Record<string, unknown>, opts: { id?: string; at?: number } = {}): AgentEvent {
    const prev = this.lastTodoAt.get(workspaceId) ?? this.projections.get(workspaceId)?.state.agents.get(todoAgentId(workspaceId))?.lastEventAt ?? 0;
    const at = Math.max(opts.at ?? Date.now(), prev + 1);
    this.lastTodoAt.set(workspaceId, at);
    return {
      id: opts.id ?? `todo:${workspaceId}:${crypto.randomUUID()}`,
      workspaceId, agentId: todoAgentId(workspaceId), type, runtime: TODO_RUNTIME,
      timestamp: new Date(at).toISOString(),
      ...(summary ? { summary } : {}), payload,
    };
  }

  private listStarted(w: Workspace, at?: number, rename = false): AgentEvent {
    return this.todoEvent(w.id, 'agent_started', rename ? `Renamed to “${clip(w.name)}”` : `List created: ${clip(w.name)}`,
      { name: w.name, role: 'To-do list', sprite: 'notepad' },
      rename ? { at } : { id: `todo:${w.id}:started`, at });
  }

  private emitTodo(workspaceId: string, payload: TodoUpdatedPayload, summary?: string): void {
    this.ingest([this.todoEvent(workspaceId, 'todo_updated', summary, payload as unknown as Record<string, unknown>)]);
  }

  /** Give lists that predate list lanes (or were restored) a lane with their current tasks. */
  private syncTodoLanes(): void {
    const tasks = this.store.listTodos();
    for (const w of this.store.listWorkspaces()) {
      if (w.kind !== 'todo') continue;
      const p = this.loadProjection(w.id);
      if (p.state.agents.has(todoAgentId(w.id))) continue;
      const created = Date.parse(w.createdAt) || Date.now();
      // Replay in time order so timestamps stay true (todoEvent keeps them strictly increasing).
      const steps: { at: number; make: (at: number) => AgentEvent }[] = [{ at: created, make: (at) => this.listStarted(w, at) }];
      for (const t of tasks.filter((x) => x.workspaceId === w.id)) {
        steps.push({ at: Math.max(created, t.createdAt), make: (at) => this.todoEvent(w.id, 'todo_updated', `Added: ${clip(t.text)}`,
          { op: 'add', task: { ...snapshot(t), done: false, completedAt: null } }, { id: `todo:${w.id}:seed:${t.id}`, at }) });
        if (t.done) {
          steps.push({ at: Math.max(created, t.completedAt ?? t.createdAt), make: (at) => this.todoEvent(w.id, 'todo_updated', `Done: ${clip(t.text)}`,
            { op: 'done', task: snapshot(t) }, { id: `todo:${w.id}:seed:${t.id}:done`, at }) });
        }
      }
      const events = steps.sort((x, y) => x.at - y.at).map((st) => st.make(st.at));
      this.ingest(events);
    }
  }

  // -- lane order -----------------------------------------------------------

  /** User-chosen top-to-bottom order of lanes (agent and list ids), shared by every view. */
  laneOrder(): string[] {
    try { const v = JSON.parse(this.store.getKv(LANE_ORDER_KEY) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
    catch { return []; }
  }

  setLaneOrder(ids: string[]): string[] {
    const clean = [...new Set(ids.filter((x) => typeof x === 'string' && x.length > 0 && x.length <= 300))].slice(0, MAX_LANE_ORDER);
    if (clean.length) this.store.setKv(LANE_ORDER_KEY, JSON.stringify(clean));
    else this.store.deleteKv(LANE_ORDER_KEY);
    this.broadcast({ type: 'lane_order', ids: clean });
    return clean;
  }

  // -- workspaces -----------------------------------------------------------

  private ignoreKey(dir: string): string { return `ignore:dir:${canonicalDir(dir)}`; }

  isIgnoredDirectory(dir: string): boolean { return this.store.getKv(this.ignoreKey(dir)) !== null; }

  ensureWorkspace(opts: { id?: string; directory?: string | null; name?: string; description?: string; source: string }): Workspace | null {
    const all = this.store.listWorkspaces();
    if (opts.id) {
      const found = all.find((w) => w.id === opts.id);
      if (found) return found;
    } else if (opts.directory) {
      const dir = canonicalDir(opts.directory);
      const found = all.find((w) => w.directory && !w.archived && canonicalDir(w.directory) === dir)
        ?? all.find((w) => w.directory && canonicalDir(w.directory) === dir);
      if (found) return found;
      if (this.isIgnoredDirectory(opts.directory)) return null;
    }
    const id = opts.id ?? `ws_${crypto.createHash('sha1').update(opts.directory ?? crypto.randomUUID()).digest('hex').slice(0, 10)}`;
    const w = this.store.upsertWorkspace({
      id, name: opts.name ?? (opts.directory ? path.basename(opts.directory) || opts.directory : 'Workspace'),
      description: opts.description ?? null, directory: opts.directory ? canonicalDir(opts.directory) : null,
      createdAt: new Date().toISOString(), archived: false, source: opts.source,
    });
    this.loadProjection(w.id);
    this.broadcastWorkspaces();
    return w;
  }

  /**
   * Remove a workspace and its stored events. For auto-discovered workspaces the
   * directory is remembered so adapters don't recreate it on the next scan;
   * creating a workspace for that directory again lifts the block.
   */
  deleteWorkspace(id: string): boolean {
    const w = this.store.getWorkspace(id);
    if (!w) return false;
    if (w.directory && w.source !== 'user' && w.source !== 'simulator') this.store.setKv(this.ignoreKey(w.directory), new Date().toISOString());
    this.store.deleteWorkspace(id);
    this.projections.delete(id);
    this.broadcastWorkspaces();
    if (w.kind === 'todo') this.broadcastTodos();
    this.broadcastSummaries(true);
    return true;
  }

  createWorkspace(input: { name: string; description?: string | null; directory?: string | null; kind?: WorkspaceKind }): Workspace {
    const todo = input.kind === 'todo';
    // To-do lists have no directory, so adapters never route sessions into them.
    const directory = todo ? null : input.directory;
    if (directory) this.store.deleteKv(this.ignoreKey(directory));
    const w = this.store.upsertWorkspace({
      id: `ws_${crypto.randomUUID().slice(0, 10)}`, name: input.name.trim() || (todo ? 'To-do' : 'Untitled workspace'),
      description: input.description ?? null, directory: directory ? canonicalDir(directory) : null,
      createdAt: new Date().toISOString(), archived: false, source: 'user', ...(todo ? { kind: 'todo' as const } : {}),
    });
    this.loadProjection(w.id);
    this.broadcastWorkspaces();
    if (todo) this.ingest([this.listStarted(w)]);
    return w;
  }

  updateWorkspace(id: string, patch: Partial<Pick<Workspace, 'name' | 'description' | 'directory' | 'archived'>>): Workspace | null {
    const w = this.store.getWorkspace(id);
    if (!w) return null;
    const next = this.store.upsertWorkspace({
      ...w,
      name: patch.name !== undefined ? patch.name.trim() || w.name : w.name,
      description: patch.description !== undefined ? patch.description : w.description,
      directory: w.kind === 'todo' ? null : patch.directory !== undefined ? (patch.directory ? canonicalDir(patch.directory) : null) : w.directory,
      archived: patch.archived !== undefined ? !!patch.archived : w.archived,
    });
    this.broadcastWorkspaces();
    if (next.kind === 'todo' && next.name !== w.name) this.ingest([this.listStarted(next, undefined, true)]);
    return next;
  }

  /** Drop all events of a workspace (used by the simulator to reset demo history). */
  resetWorkspace(id: string): void {
    this.store.deleteWorkspaceEvents(id);
    this.projections.set(id, { log: new EventLog(), state: createState(), dirty: true, needsRebuild: false });
  }

  private loadProjection(workspaceId: string): WsProjection {
    let p = this.projections.get(workspaceId);
    if (p) return p;
    const log = new EventLog();
    log.insert(this.store.eventsForWorkspace(workspaceId));
    p = { log, state: project(log.events), dirty: true, needsRebuild: false };
    this.projections.set(workspaceId, p);
    return p;
  }

  // -- ingestion ------------------------------------------------------------

  ingest(events: AgentEvent[]): AgentEvent[] {
    if (events.length === 0) return [];
    for (const e of events) {
      if (!this.store.getWorkspace(e.workspaceId)) this.ensureWorkspace({ id: e.workspaceId, name: e.workspaceId, source: e.runtime ?? 'api' });
    }
    const stored = this.store.append(events);
    if (stored.length === 0) return stored;
    const byWs = new Map<string, AgentEvent[]>();
    for (const e of stored) {
      const list = byWs.get(e.workspaceId) ?? [];
      list.push(e);
      byWs.set(e.workspaceId, list);
    }
    for (const [ws, list] of byWs) {
      const p = this.loadProjection(ws);
      const { inserted, outOfOrder } = p.log.insert(list);
      if (outOfOrder) p.needsRebuild = true;
      else for (const e of inserted) applyEvent(p.state, e);
      p.dirty = true;
    }
    this.pending.push(...stored);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 40);
    return stored;
  }

  private flush(): void {
    this.flushTimer = null;
    const batch = this.pending;
    this.pending = [];
    if (batch.length) this.broadcast({ type: 'events', events: batch });
  }

  summaries(): WorkspaceSummary[] {
    const out: WorkspaceSummary[] = [];
    const archived = this.archivedAgents();
    for (const [id, p] of this.projections) {
      if (p.needsRebuild) { p.state = project(p.log.events); p.needsRebuild = false; }
      out.push(summarizeWorkspace(id, p.state, archived));
    }
    return out;
  }

  // -- to-do lists ----------------------------------------------------------

  todos(): TodoItem[] { return this.store.listTodos(); }

  private broadcastTodos(): void { this.broadcast({ type: 'todos', todos: this.todos() }); }

  addTodo(workspaceId: string, text: string, dueAt: number | null = null): TodoItem | { error: string } {
    const w = this.store.getWorkspace(workspaceId);
    if (!w) return { error: 'workspace not found' };
    if (w.kind !== 'todo') return { error: 'not a to-do workspace' };
    const clean = cleanTodoText(text);
    if (!clean) return { error: 'task text is empty' };
    const t: TodoItem = {
      id: `td_${crypto.randomUUID().slice(0, 12)}`, workspaceId, text: clean, done: false,
      createdAt: Date.now(), completedAt: null, position: this.store.maxTodoPosition(workspaceId) + 1, dueAt,
    };
    this.store.saveTodo(t);
    this.broadcastTodos();
    this.emitTodo(workspaceId, { op: 'add', task: snapshot(t) }, `Added: ${clip(t.text)}`);
    return t;
  }

  updateTodo(id: string, patch: { text?: string; done?: boolean; position?: number; dueAt?: number | null }): TodoItem | { error: string } | null {
    const t = this.store.getTodo(id);
    if (!t) return null;
    const next = { ...t };
    if (patch.text !== undefined) {
      const clean = cleanTodoText(patch.text);
      if (!clean) return { error: 'task text is empty' };
      next.text = clean;
    }
    if (patch.done !== undefined && patch.done !== t.done) {
      next.done = patch.done;
      next.completedAt = patch.done ? Date.now() : null;
    }
    if (patch.position !== undefined && Number.isFinite(patch.position)) next.position = patch.position;
    if (patch.dueAt !== undefined) next.dueAt = patch.dueAt;
    this.store.saveTodo(next);
    this.broadcastTodos();
    // One history entry per change, named after its most visible effect.
    if (next.done !== t.done) this.emitTodo(t.workspaceId, { op: next.done ? 'done' : 'reopen', task: snapshot(next) }, `${next.done ? 'Done' : 'Reopened'}: ${clip(next.text)}`);
    else if (next.text !== t.text) this.emitTodo(t.workspaceId, { op: 'edit', task: snapshot(next) }, `Edited: ${clip(next.text)}`);
    else if ((next.dueAt ?? null) !== (t.dueAt ?? null)) {
      this.emitTodo(t.workspaceId, { op: 'due', task: snapshot(next) },
        next.dueAt ? `Due ${fmtDueShort(next.dueAt)}: ${clip(next.text)}` : `Deadline removed: ${clip(next.text)}`);
    }
    else if (next.position !== t.position) this.emitTodo(t.workspaceId, { op: 'move', task: snapshot(next) });
    return next;
  }

  deleteTodo(id: string): boolean {
    const t = this.store.getTodo(id);
    const ok = this.store.deleteTodo(id);
    if (ok) {
      this.broadcastTodos();
      if (t) this.emitTodo(t.workspaceId, { op: 'remove', task: snapshot(t) }, `Removed: ${clip(t.text)}`);
    }
    return ok;
  }

  clearDoneTodos(workspaceId: string): number {
    const removedIds = this.store.listTodos().filter((t) => t.workspaceId === workspaceId && t.done).map((t) => t.id);
    const n = this.store.deleteDoneTodos(workspaceId);
    if (n) {
      this.broadcastTodos();
      this.emitTodo(workspaceId, { op: 'clear', removedIds }, `Cleared ${n} completed`);
    }
    return n;
  }

  // -- nicknames ------------------------------------------------------------

  /** User-assigned display names, keyed by agent id. Never written back into events. */
  aliases(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const { key, value } of this.store.kvWithPrefix(ALIAS_PREFIX)) out[key.slice(ALIAS_PREFIX.length)] = value;
    return out;
  }

  setAlias(agentId: string, name: string | null): void {
    if (name) this.store.setKv(ALIAS_PREFIX + agentId, name);
    else this.store.deleteKv(ALIAS_PREFIX + agentId);
    this.broadcast({ type: 'aliases', aliases: this.aliases() });
    this.broadcastSummaries(true);
  }

  /** User-chosen sprite kind/colour per agent (display only). */
  spriteChoices(): Record<string, SpriteChoice> {
    const out: Record<string, SpriteChoice> = {};
    for (const { key, value } of this.store.kvWithPrefix(SPRITE_PREFIX)) {
      try { out[key.slice(SPRITE_PREFIX.length)] = JSON.parse(value) as SpriteChoice; } catch { /* ignore corrupt rows */ }
    }
    return out;
  }

  setSpriteChoice(agentId: string, choice: SpriteChoice | null): void {
    if (choice && (choice.kind || choice.color)) this.store.setKv(SPRITE_PREFIX + agentId, JSON.stringify(choice));
    else this.store.deleteKv(SPRITE_PREFIX + agentId);
    this.broadcast({ type: 'sprites', sprites: this.spriteChoices() });
  }

  /** Agents the user archived on the dashboard. */
  archivedAgents(): Set<string> {
    return new Set(this.store.kvWithPrefix(ARCHIVED_PREFIX).map(({ key }) => key.slice(ARCHIVED_PREFIX.length)));
  }

  setArchived(agentId: string, archived: boolean): void {
    if (archived) this.store.setKv(ARCHIVED_PREFIX + agentId, new Date().toISOString());
    else this.store.deleteKv(ARCHIVED_PREFIX + agentId);
    this.broadcast({ type: 'archived_agents', ids: [...this.archivedAgents()] });
    this.broadcastSummaries(true);
  }

  /** Every agent in every workspace, newest activity first. */
  agentIndex(): AgentIndexEntry[] {
    const out: AgentIndexEntry[] = [];
    const aliases = this.aliases();
    const archived = this.archivedAgents();
    for (const p of this.projections.values()) {
      if (p.needsRebuild) { p.state = project(p.log.events); p.needsRebuild = false; }
      for (const a of p.state.agents.values()) {
        out.push({
          id: a.id, workspaceId: a.workspaceId, parentId: a.parentId, name: aliases[a.id] ?? a.name, originalName: aliases[a.id] ? a.name : null, archived: archived.has(a.id),
          status: a.status, activity: a.activity,
          runtime: a.runtime, model: a.model, task: a.task ? a.task.slice(0, 200) : null, startedAt: a.startedAt,
          statusSince: a.statusSince, lastEventAt: a.lastEventAt, contextTokens: a.tokens.contextTokens, contextMax: a.tokens.contextMax,
          childCount: a.childIds.length, lastAction: a.lastAction?.summary ?? null,
          attentionDetail: a.pendingApproval?.description ?? a.blockedReason ?? (a.status === 'failed' ? a.errors.at(-1)?.message ?? null : null),
          ...(a.todo ? { todo: { open: a.todo.items.filter((x) => !x.done).length, done: a.todo.items.filter((x) => x.done).length } } : {}),
        });
      }
    }
    return out.sort((x, y) => y.lastEventAt - x.lastEventAt);
  }

  private broadcastSummaries(force: boolean): void {
    let dirty = force;
    for (const p of this.projections.values()) if (p.dirty) { dirty = true; p.dirty = false; }
    if (dirty && this.clients.size) {
      this.broadcast({ type: 'summaries', summaries: this.summaries() });
      this.broadcast({ type: 'agent_index', agents: this.agentIndex() });
    }
  }

  // -- adapters -------------------------------------------------------------

  adapterContext(adapter: RuntimeAdapter): AdapterContext {
    return {
      emit: (events) => {
        const valid: AgentEvent[] = [];
        for (const e of events) {
          const v = validateEvent({ runtime: adapter.runtime, ...e });
          if (v.ok) valid.push(v.event);
          else this.log(`[${adapter.id}] dropped invalid event: ${v.error}`);
        }
        this.ingest(valid);
      },
      ensureWorkspace: (opts) => this.ensureWorkspace(opts),
      getWorkspace: (id) => this.store.getWorkspace(id),
      store: this.store,
      resetWorkspace: (id) => this.resetWorkspace(id),
      infoChanged: () => this.broadcast({ type: 'adapters', adapters: this.adapterInfos() }),
      log: (m) => this.log(`[${adapter.id}] ${m}`),
    };
  }

  async register(adapter: RuntimeAdapter): Promise<void> {
    this.adapters.push(adapter);
    try {
      await adapter.start(this.adapterContext(adapter));
    } catch (err) {
      this.log(`[${adapter.id}] failed to start: ${(err as Error).message}`);
    }
    this.broadcast({ type: 'adapters', adapters: this.adapterInfos() });
  }

  adapterInfos(): AdapterInfo[] {
    return this.adapters.map((a) => a.info());
  }

  async control(req: ControlRequest): Promise<ControlResult> {
    let adapter: RuntimeAdapter | undefined;
    if (req.agentId) adapter = this.adapters.find((a) => req.agentId!.startsWith(a.agentPrefix));
    if (!adapter && req.runtime) adapter = this.adapters.find((a) => a.runtime === req.runtime || a.id === req.runtime);
    if (!adapter) return { ok: false, error: 'No adapter owns this agent' };
    const caps = adapter.info().capabilities.controls;
    if (!adapter.control || !caps.includes(req.action)) {
      return { ok: false, error: `${adapter.info().displayName} does not support "${req.action}"` };
    }
    return adapter.control(req);
  }

  // -- websocket ------------------------------------------------------------

  addClient(ws: WebSocket): void {
    this.clients.add(ws);
    this.send(ws, {
      type: 'hello', bootId: this.bootId, serverTime: Date.now(), latestSeq: this.store.latestSeq(),
      workspaces: this.store.listWorkspaces(), adapters: this.adapterInfos(),
    });
    this.send(ws, { type: 'summaries', summaries: this.summaries() });
    this.send(ws, { type: 'agent_index', agents: this.agentIndex() });
    this.send(ws, { type: 'aliases', aliases: this.aliases() });
    this.send(ws, { type: 'archived_agents', ids: [...this.archivedAgents()] });
    this.send(ws, { type: 'sprites', sprites: this.spriteChoices() });
    this.send(ws, { type: 'lane_order', ids: this.laneOrder() });
    this.send(ws, { type: 'todos', todos: this.todos() });
    ws.on('close', () => this.clients.delete(ws));
    ws.on('message', (data) => {
      let msg: { type?: string; sinceSeq?: number };
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg.type === 'resume' && typeof msg.sinceSeq === 'number') {
        const LIMIT = 50_000;
        if (this.store.countSince(msg.sinceSeq) > LIMIT) {
          this.send(ws, { type: 'resync_required', reason: 'too many missed events' });
          return;
        }
        const events = this.store.eventsSince(msg.sinceSeq, LIMIT);
        for (let i = 0; i < events.length; i += 2000) this.send(ws, { type: 'events', events: events.slice(i, i + 2000), replay: true });
      }
    });
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  broadcast(msg: ServerMessage): void {
    if (!this.clients.size) return;
    const data = JSON.stringify(msg);
    for (const ws of this.clients) if (ws.readyState === ws.OPEN) ws.send(data);
  }

  broadcastWorkspaces(): void {
    this.broadcast({ type: 'workspaces', workspaces: this.store.listWorkspaces() });
  }

  async shutdown(): Promise<void> {
    clearInterval(this.summaryTimer);
    for (const a of this.adapters) await a.stop().catch(() => {});
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flush(); }
  }
}
