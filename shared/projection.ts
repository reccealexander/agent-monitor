/**
 * State projection: a pure fold over an ordered event stream.
 *
 *   events (sorted by time, sequence, id) ──applyEvent──▶ ProjectedState
 *
 * The same code runs on the server (workspace summaries) and in the browser
 * (live state + historical reconstruction at an arbitrary timestamp). It never
 * looks at wall-clock time: an agent only changes state when an event says so.
 */
import type {
  AgentEvent, AgentState, AgentStatus, ProjectedState, SpawnGroup, TokenTelemetry, ToolInvocation,
  ContextUpdatedPayload, ContextCompactedPayload, ToolStartedPayload, ToolCompletedPayload,
  SubagentSpawnedPayload, AgentStartedPayload, ApprovalRequestedPayload, MessagePayload, ErrorPayload,
  WorkspaceSummary, Provenance, TodoUpdatedPayload,
} from './types.ts';
import { TERMINAL_STATUSES, TODO_RUNTIME } from './types.ts';

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

const tsCache = new Map<string, number>();
/** Epoch ms of an event's timestamp (memoized on the string). */
export function eventTime(e: AgentEvent): number {
  let t = tsCache.get(e.timestamp);
  if (t === undefined) {
    t = Date.parse(e.timestamp);
    if (Number.isNaN(t)) t = 0;
    if (tsCache.size > 200_000) tsCache.clear();
    tsCache.set(e.timestamp, t);
  }
  return t;
}

/** Total order: timestamp, then per-source sequence, then id. */
export function compareEvents(a: AgentEvent, b: AgentEvent): number {
  const d = eventTime(a) - eventTime(b);
  if (d !== 0) return d;
  const sa = a.sequence ?? 0;
  const sb = b.sequence ?? 0;
  if (sa !== sb) return sa - sb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Append-mostly sorted event log with id deduplication. Handles out-of-order
 * arrival by binary insertion and reports whether order was violated so the
 * caller can choose between incremental apply and a full re-projection.
 */
export class EventLog {
  readonly events: AgentEvent[] = [];
  private readonly ids = new Set<string>();

  get size(): number { return this.events.length; }
  has(id: string): boolean { return this.ids.has(id); }

  /** Inserts new events. Returns those actually inserted and whether any landed before the tail. */
  insert(batch: AgentEvent[]): { inserted: AgentEvent[]; outOfOrder: boolean } {
    const fresh: AgentEvent[] = [];
    for (const e of batch) {
      if (!e || !e.id || this.ids.has(e.id)) continue;
      this.ids.add(e.id);
      fresh.push(e);
    }
    if (fresh.length === 0) return { inserted: fresh, outOfOrder: false };
    fresh.sort(compareEvents);
    const tail = this.events[this.events.length - 1];
    let outOfOrder = false;
    if (!tail || compareEvents(tail, fresh[0]) <= 0) {
      for (const e of fresh) this.events.push(e);
    } else {
      outOfOrder = true;
      for (const e of fresh) {
        const idx = upperBound(this.events, e);
        this.events.splice(idx, 0, e);
      }
    }
    return { inserted: fresh, outOfOrder };
  }

  /** Number of events with time <= t. */
  countUntil(t: number): number {
    let lo = 0, hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (eventTime(this.events[mid]) <= t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }
}

function upperBound(arr: AgentEvent[], e: AgentEvent): number {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareEvents(arr[mid], e) <= 0) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export function createState(): ProjectedState {
  return { agents: new Map(), rootIds: [], events: new Map(), asOf: 0, firstEventAt: null, lastEventAt: null, appliedCount: 0 };
}

/** Project a sorted event list, optionally only up to (and including) time `until`. */
export function project(events: readonly AgentEvent[], until = Infinity): ProjectedState {
  const state = createState();
  for (const e of events) {
    if (eventTime(e) > until) break;
    applyEvent(state, e);
  }
  if (until !== Infinity) state.asOf = until;
  return state;
}

function emptyTokens(): TokenTelemetry {
  return {
    contextTokens: null, contextMax: null, contextSource: null, contextMaxSource: null,
    lastInputTokens: null, lastOutputTokens: null, lastCacheReadTokens: null, lastCacheWriteTokens: null,
    cumulativeInputTokens: null, cumulativeOutputTokens: null, cumulativeCacheReadTokens: null,
    cumulativeCacheWriteTokens: null, cumulativeSource: null, costUsd: null, costSource: null, sessionCostUsd: null,
    updatedAt: null, compactions: 0,
  };
}

function shortId(id: string): string {
  const tail = id.split(/[:/]/).pop() ?? id;
  return tail.length > 10 ? tail.slice(0, 8) : tail;
}

function ensureAgent(state: ProjectedState, id: string, e: AgentEvent, t: number): AgentState {
  let a = state.agents.get(id);
  if (!a) {
    a = {
      id, workspaceId: e.workspaceId, parentId: null, childIds: [], depth: 0,
      name: `agent ${shortId(id)}`, runtime: e.runtime ?? 'unknown', model: null, task: null, cwd: null, meta: {},
      status: 'starting', activity: 'none', statusSince: t, startedAt: t, endedAt: null, lastEventAt: t, lastMoveAt: t,
      lastAction: null, eventIds: [], tools: [], activeToolIds: [], spawns: [], tokens: emptyTokens(),
      pendingApproval: null, blockedReason: null, errors: [], checkpoints: [], placeholder: true,
    };
    state.agents.set(id, a);
    state.rootIds.push(id);
  }
  return a;
}

function setDepth(state: ProjectedState, a: AgentState, depth: number, guard = 0): void {
  a.depth = depth;
  if (guard > 256) return; // defensive against malformed cyclic input
  for (const cid of a.childIds) {
    const c = state.agents.get(cid);
    if (c) setDepth(state, c, depth + 1, guard + 1);
  }
}

function isAncestor(state: ProjectedState, maybeAncestor: string, of: string): boolean {
  let cur = state.agents.get(of);
  let n = 0;
  while (cur && cur.parentId && n++ < 512) {
    if (cur.parentId === maybeAncestor) return true;
    cur = state.agents.get(cur.parentId);
  }
  return false;
}

/** Attach `child` under `parentId` (explicit relationship from an event). */
function link(state: ProjectedState, child: AgentState, parentId: string, e: AgentEvent, t: number): void {
  if (child.parentId === parentId || parentId === child.id) return;
  if (child.parentId) return; // first explicit parent wins; ignore contradictory later claims
  if (isAncestor(state, child.id, parentId)) return; // would create a cycle
  const parent = ensureAgent(state, parentId, { ...e, agentId: parentId }, t);
  child.parentId = parentId;
  const ri = state.rootIds.indexOf(child.id);
  if (ri >= 0) state.rootIds.splice(ri, 1);
  if (!parent.childIds.includes(child.id)) parent.childIds.push(child.id);
  setDepth(state, child, parent.depth + 1);
}

function setStatus(a: AgentState, s: AgentStatus, t: number): void {
  if (a.status !== s) { a.status = s; a.statusSince = t; }
}

/** Observable activity means the agent is running, unless it is terminal. */
function revive(a: AgentState, t: number): void {
  if (TERMINAL_STATUSES.has(a.status)) return;
  if (a.status !== 'running') {
    if (a.status === 'waiting_approval') a.pendingApproval = null;
    if (a.status === 'blocked') a.blockedReason = null;
    setStatus(a, 'running', t);
  }
}

function finish(a: AgentState, s: AgentStatus, t: number): void {
  setStatus(a, s, t);
  a.endedAt = t;
  a.activity = 'none';
  a.pendingApproval = null;
  for (const id of a.activeToolIds) {
    const tool = a.tools.find((x) => x.toolCallId === id);
    if (tool && tool.status === 'running') { tool.status = 'cancelled'; tool.endedAt = t; }
  }
  a.activeToolIds = [];
}

/**
 * A to-do list lane is never "running": open tasks → idle (waiting on you), every
 * task checked → completed (the sprite cheers), and an empty list → idle.
 */
function todoStatus(a: AgentState, t: number): void {
  const items = (a.todo ??= { items: [] }).items;
  const open = items.filter((x) => !x.done).length;
  a.activity = 'none';
  if (open === 0 && items.length > 0) {
    if (a.status !== 'completed') { setStatus(a, 'completed', t); a.endedAt = t; }
  } else {
    a.endedAt = null;
    setStatus(a, 'idle', t);
  }
}

const num = (v: unknown): number | null | undefined =>
  v === null ? null : typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const SPAWN_GROUP_WINDOW_MS = 2000;

export function applyEvent(state: ProjectedState, e: AgentEvent): void {
  const t = eventTime(e);
  state.events.set(e.id, e);
  state.appliedCount++;
  state.asOf = Math.max(state.asOf, t);
  state.firstEventAt = state.firstEventAt === null ? t : Math.min(state.firstEventAt, t);
  state.lastEventAt = state.lastEventAt === null ? t : Math.max(state.lastEventAt, t);

  const a = ensureAgent(state, e.agentId, e, t);
  if (e.parentAgentId) link(state, a, e.parentAgentId, e, t);
  if (e.runtime && a.runtime === 'unknown') a.runtime = e.runtime;
  a.eventIds.push(e.id);
  a.lastEventAt = Math.max(a.lastEventAt, t);
  if (t < a.startedAt) a.startedAt = t;
  const p = (e.payload ?? {}) as Record<string, unknown>;

  // Pure telemetry and task reordering don't move the sprite.
  if (e.type !== 'context_updated' && !(e.type === 'todo_updated' && p.op === 'move')) {
    a.lastMoveAt = Math.max(a.lastMoveAt, t);
    if (e.summary) a.lastAction = { summary: e.summary, at: t, eventId: e.id, type: e.type };
  }

  switch (e.type) {
    case 'agent_started': {
      const sp = p as AgentStartedPayload;
      a.placeholder = false;
      if (sp.name) a.name = sp.name;
      if (sp.role) a.role = sp.role;
      if (sp.model !== undefined) a.model = sp.model ?? a.model;
      if (sp.task) a.task = sp.task;
      if (sp.cwd) a.cwd = sp.cwd;
      if (sp.sprite) a.sprite = sp.sprite;
      if (sp.meta) a.meta = { ...a.meta, ...sp.meta };
      if (e.runtime) a.runtime = e.runtime;
      if (a.runtime === TODO_RUNTIME) { todoStatus(a, t); break; }
      if (a.status === 'starting' || TERMINAL_STATUSES.has(a.status) || a.status === 'idle') {
        a.endedAt = null;
        setStatus(a, 'running', t);
      }
      break;
    }
    case 'message_emitted': {
      const mp = p as MessagePayload;
      if (mp.kind === 'user' || mp.kind === 'instruction') {
        if (mp.kind === 'user' && mp.text) a.task = mp.text;
        if (TERMINAL_STATUSES.has(a.status) && mp.kind === 'user') a.endedAt = null, setStatus(a, 'running', t);
        revive(a, t);
        a.activity = 'thinking';
      } else if (mp.kind === 'reasoning_summary') {
        revive(a, t);
        a.activity = a.activeToolIds.length ? 'tool' : 'thinking';
      } else {
        revive(a, t);
        a.activity = a.activeToolIds.length ? 'tool' : 'none';
      }
      if (typeof p.model === 'string') a.model = p.model;
      break;
    }
    case 'tool_started': {
      const tp = p as unknown as ToolStartedPayload;
      const id = tp.toolCallId ?? e.id;
      revive(a, t);
      if (!a.tools.some((x) => x.toolCallId === id)) {
        const inv: ToolInvocation = {
          toolCallId: id, toolName: tp.toolName ?? 'tool', inputSummary: tp.inputSummary,
          startedAt: t, status: 'running', startEventId: e.id,
        };
        a.tools.push(inv);
        a.activeToolIds.push(id);
      }
      a.activity = 'tool';
      break;
    }
    case 'tool_completed': {
      const tp = p as unknown as ToolCompletedPayload;
      const id = tp.toolCallId ?? '';
      let inv = a.tools.find((x) => x.toolCallId === id);
      if (!inv) {
        // Completion without a start (start predates the observed window): synthesize.
        inv = { toolCallId: id || e.id, toolName: tp.toolName ?? 'tool', startedAt: t, status: 'running', startEventId: e.id };
        a.tools.push(inv);
      }
      inv.status = tp.status ?? 'ok';
      inv.endedAt = t;
      inv.outputSummary = tp.outputSummary;
      inv.endEventId = e.id;
      a.activeToolIds = a.activeToolIds.filter((x) => x !== inv!.toolCallId);
      revive(a, t);
      a.activity = a.activeToolIds.length ? 'tool' : 'thinking';
      break;
    }
    case 'subagent_spawned': {
      const sp = p as unknown as SubagentSpawnedPayload;
      if (!sp.childAgentId) break;
      revive(a, t);
      const child = ensureAgent(state, sp.childAgentId, { ...e, agentId: sp.childAgentId }, t);
      if (child.placeholder && sp.childName) child.name = sp.childName;
      if (t < child.startedAt) child.startedAt = t;
      link(state, child, a.id, e, t);
      // Explicit groupId wins; otherwise spawns within a short window share one marker.
      const key = sp.groupId ? `g:${sp.groupId}` : null;
      let group: SpawnGroup | undefined = key ? a.spawns.find((g) => g.key === key) : undefined;
      if (!group && !key) {
        const last = a.spawns[a.spawns.length - 1];
        if (last && last.key.startsWith('e:') && t - last.at <= SPAWN_GROUP_WINDOW_MS) group = last;
      }
      if (!group) {
        group = { key: key ?? `e:${e.id}`, at: t, childIds: [], eventId: e.id };
        a.spawns.push(group);
      }
      if (!group.childIds.includes(child.id)) group.childIds.push(child.id);
      break;
    }
    case 'context_updated': {
      const cp = p as ContextUpdatedPayload;
      const tk = a.tokens;
      const keys: (keyof ContextUpdatedPayload)[] = [
        'contextTokens', 'contextMax', 'lastInputTokens', 'lastOutputTokens', 'lastCacheReadTokens',
        'lastCacheWriteTokens', 'cumulativeInputTokens', 'cumulativeOutputTokens', 'cumulativeCacheReadTokens',
        'cumulativeCacheWriteTokens', 'costUsd', 'sessionCostUsd',
      ];
      for (const k of keys) {
        const v = num(cp[k]);
        if (v !== undefined) (tk as unknown as Record<string, number | null>)[k] = v;
      }
      const prov = ['contextSource', 'contextMaxSource', 'cumulativeSource', 'costSource'] as const;
      for (const k of prov) if (cp[k]) (tk as unknown as Record<string, Provenance>)[k] = cp[k] as Provenance;
      tk.updatedAt = t;
      if (typeof p.model === 'string' && !a.model) a.model = p.model;
      break;
    }
    case 'context_compacted': {
      const cp = p as ContextCompactedPayload;
      a.tokens.compactions++;
      const post = num(cp.postTokens);
      if (post !== undefined && post !== null) { a.tokens.contextTokens = post; a.tokens.updatedAt = t; }
      revive(a, t);
      break;
    }
    case 'approval_requested': {
      const ap = p as unknown as ApprovalRequestedPayload;
      if (TERMINAL_STATUSES.has(a.status)) break;
      a.pendingApproval = { requestId: ap.requestId ?? e.id, toolName: ap.toolName, description: ap.description ?? e.summary, respondable: ap.respondable === true, since: t, eventId: e.id };
      setStatus(a, 'waiting_approval', t);
      break;
    }
    case 'approval_resolved': {
      a.pendingApproval = null;
      if (a.status === 'waiting_approval') setStatus(a, 'running', t);
      break;
    }
    case 'checkpoint_created':
      a.checkpoints.push({ at: t, label: e.summary ?? 'checkpoint', eventId: e.id });
      break;
    case 'agent_paused':
      if (!TERMINAL_STATUSES.has(a.status)) setStatus(a, 'paused', t);
      break;
    case 'agent_resumed':
      if (!TERMINAL_STATUSES.has(a.status)) setStatus(a, a.pendingApproval ? 'waiting_approval' : 'running', t);
      break;
    case 'agent_blocked':
      if (!TERMINAL_STATUSES.has(a.status)) {
        a.blockedReason = e.summary ?? (typeof p.reason === 'string' ? p.reason : 'blocked');
        setStatus(a, 'blocked', t);
      }
      break;
    case 'agent_unblocked':
      a.blockedReason = null;
      if (a.status === 'blocked') setStatus(a, 'running', t);
      break;
    case 'agent_idle':
      if (!TERMINAL_STATUSES.has(a.status)) { setStatus(a, 'idle', t); a.activity = 'none'; }
      break;
    case 'error_encountered': {
      const ep = p as ErrorPayload;
      a.errors.push({ at: t, message: ep.message ?? e.summary ?? 'error', eventId: e.id, fatal: false });
      break;
    }
    case 'agent_failed': {
      const ep = p as ErrorPayload;
      a.errors.push({ at: t, message: ep.message ?? e.summary ?? 'failed', eventId: e.id, fatal: true });
      finish(a, 'failed', t);
      break;
    }
    case 'agent_completed':
      finish(a, 'completed', t);
      break;
    case 'todo_updated': {
      const tp = p as unknown as TodoUpdatedPayload;
      const list = (a.todo ??= { items: [] });
      a.placeholder = false;
      if (tp.op === 'remove' && tp.task) list.items = list.items.filter((x) => x.id !== tp.task!.id);
      else if (tp.op === 'clear') { const gone = new Set(tp.removedIds ?? []); list.items = list.items.filter((x) => !gone.has(x.id)); }
      else if (tp.task && typeof tp.task.id === 'string') {
        const i = list.items.findIndex((x) => x.id === tp.task!.id);
        if (i >= 0) list.items[i] = { ...tp.task }; else list.items.push({ ...tp.task });
      }
      todoStatus(a, t);
      break;
    }
    case 'agent_cancelled':
      finish(a, 'cancelled', t);
      break;
  }
}

// ---------------------------------------------------------------------------
// Tree utilities
// ---------------------------------------------------------------------------

export interface LaneRow {
  agentId: string;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  /** Index of the parent's row in the flattened list, or -1 for roots. */
  parentRow: number;
}

const byStart = (state: ProjectedState) => (x: string, y: string) => {
  const a = state.agents.get(x)!, b = state.agents.get(y)!;
  return a.startedAt - b.startedAt || (x < y ? -1 : 1);
};

/**
 * Sibling order: lanes the user placed (in `order`) first, in their chosen order;
 * the rest after them by creation time, so new agents join at the bottom.
 */
const byOrder = (state: ProjectedState, order?: ReadonlyMap<string, number>) => {
  const start = byStart(state);
  if (!order?.size) return start;
  return (x: string, y: string) => {
    const ix = order.get(x), iy = order.get(y);
    if (ix !== undefined && iy !== undefined) return ix - iy;
    if (ix !== undefined) return -1;
    if (iy !== undefined) return 1;
    return start(x, y);
  };
};

/**
 * Flatten the delegation tree into visible lanes. Children appear directly
 * below their parent, only when the parent is expanded. Siblings follow the
 * user's order when given, otherwise creation time.
 */
export function flattenLanes(
  state: ProjectedState,
  expanded: ReadonlySet<string>,
  rootFilter?: (a: AgentState) => boolean,
  /** Applied at every depth; an excluded agent hides its whole subtree. */
  nodeFilter?: (a: AgentState) => boolean,
  /** User-chosen lane order (agent id → rank), applied among siblings. */
  order?: ReadonlyMap<string, number>,
): LaneRow[] {
  const rows: LaneRow[] = [];
  const sort = byOrder(state, order);
  const roots = state.rootIds.filter((id) => state.agents.has(id)).sort(sort);
  const visit = (id: string, depth: number, parentRow: number, guard: number) => {
    const a = state.agents.get(id);
    if (!a || guard > 256) return;
    if (nodeFilter && !nodeFilter(a)) return;
    const kids = nodeFilter ? a.childIds.filter((c) => { const k = state.agents.get(c); return k && nodeFilter(k); }) : a.childIds;
    const isOpen = expanded.has(id) && kids.length > 0;
    const row = rows.length;
    rows.push({ agentId: id, depth, hasChildren: kids.length > 0, expanded: isOpen, parentRow });
    if (isOpen) for (const c of [...kids].sort(sort)) visit(c, depth + 1, row, guard + 1);
  };
  for (const r of roots) {
    const a = state.agents.get(r)!;
    if (rootFilter && !rootFilter(a)) continue;
    visit(r, 0, -1, 0);
  }
  return rows;
}

export interface DescendantStats {
  total: number;
  byStatus: Partial<Record<AgentStatus, number>>;
  lastEventAt: number;
}

/** Post-order aggregate of every agent's descendants (not including itself). */
export function computeDescendantStats(state: ProjectedState): Map<string, DescendantStats> {
  const out = new Map<string, DescendantStats>();
  const visit = (id: string, guard: number): DescendantStats => {
    const cached = out.get(id);
    if (cached) return cached;
    const a = state.agents.get(id)!;
    const s: DescendantStats = { total: 0, byStatus: {}, lastEventAt: 0 };
    out.set(id, s);
    if (guard > 256) return s;
    for (const cid of a.childIds) {
      const c = state.agents.get(cid);
      if (!c) continue;
      s.total++;
      s.byStatus[c.status] = (s.byStatus[c.status] ?? 0) + 1;
      s.lastEventAt = Math.max(s.lastEventAt, c.lastEventAt);
      const cs = visit(cid, guard + 1);
      s.total += cs.total;
      for (const [k, v] of Object.entries(cs.byStatus)) s.byStatus[k as AgentStatus] = (s.byStatus[k as AgentStatus] ?? 0) + (v ?? 0);
      s.lastEventAt = Math.max(s.lastEventAt, cs.lastEventAt);
    }
    return s;
  };
  for (const id of state.agents.keys()) visit(id, 0);
  return out;
}

export function ancestorsOf(state: ProjectedState, id: string): string[] {
  const out: string[] = [];
  let cur = state.agents.get(id);
  while (cur?.parentId && out.length < 512) { out.push(cur.parentId); cur = state.agents.get(cur.parentId); }
  return out;
}

/** `exclude`: agents left out of status counts (e.g. archived by the user). */
export function summarizeWorkspace(workspaceId: string, state: ProjectedState, exclude?: ReadonlySet<string>): WorkspaceSummary {
  const counts = {
    total: 0, starting: 0, running: 0, waiting_approval: 0, blocked: 0, paused: 0, idle: 0, completed: 0, failed: 0, cancelled: 0,
  } as WorkspaceSummary['counts'];
  let tokens: number | null = null;
  for (const a of state.agents.values()) {
    if (a.runtime === TODO_RUNTIME) continue; // to-do lists aren't agents
    if (!exclude?.has(a.id)) {
      counts.total++;
      counts[a.status]++;
    }
    const tk = a.tokens;
    const parts = [tk.cumulativeInputTokens, tk.cumulativeOutputTokens, tk.cumulativeCacheReadTokens, tk.cumulativeCacheWriteTokens];
    if (parts.some((x) => x !== null)) tokens = (tokens ?? 0) + parts.reduce<number>((s, x) => s + (x ?? 0), 0);
  }
  // Cost: a runtime-reported session total covers the whole subtree; otherwise sum per agent.
  let cost: number | null = null;
  const sources = new Set<Provenance>();
  const visit = (id: string, guard: number) => {
    const a = state.agents.get(id);
    if (!a || guard > 256) return;
    if (a.tokens.sessionCostUsd !== null) {
      cost = (cost ?? 0) + a.tokens.sessionCostUsd;
      sources.add('reported');
      return;
    }
    if (a.tokens.costUsd !== null) {
      cost = (cost ?? 0) + a.tokens.costUsd;
      sources.add(a.tokens.costSource ?? 'estimated');
    }
    for (const c of a.childIds) visit(c, guard + 1);
  };
  for (const r of state.rootIds) visit(r, 0);
  const costSource: Provenance | null = sources.size === 0 ? null : sources.size === 1 ? [...sources][0] : 'estimated';
  return {
    workspaceId, counts, eventCount: state.appliedCount, firstEventAt: state.firstEventAt, lastEventAt: state.lastEventAt,
    cumulativeTokens: tokens, costUsd: cost, costSource,
  };
}
