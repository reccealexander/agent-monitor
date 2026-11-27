/**
 * Canonical event schema shared by adapters, the server event store, the state
 * projection, and the visualization. Every runtime adapter normalizes its own
 * telemetry into `AgentEvent`s; nothing downstream knows which runtime produced
 * an event except through `runtime` and opaque `payload` metadata.
 *
 * See docs/EVENT_SCHEMA.md for the prose version of this file.
 */

export type AgentEventType =
  | 'agent_started'
  | 'message_emitted'
  | 'tool_started'
  | 'tool_completed'
  | 'subagent_spawned'
  | 'context_updated'
  | 'context_compacted'
  | 'approval_requested'
  | 'approval_resolved'
  | 'checkpoint_created'
  | 'agent_paused'
  | 'agent_resumed'
  | 'agent_failed'
  | 'agent_completed'
  | 'agent_cancelled'
  // Extensions beyond the suggested schema (documented in docs/EVENT_SCHEMA.md):
  | 'error_encountered' // non-terminal error (tool error, API error, …)
  | 'agent_blocked' // cannot proceed for a reason other than approval (rate limit, lock, …)
  | 'agent_unblocked'
  | 'agent_idle' // interactive session finished a turn and is waiting for user input
  | 'todo_updated'; // a task on a to-do list lane changed (runtime "todo")

export const AGENT_EVENT_TYPES: readonly AgentEventType[] = [
  'agent_started', 'message_emitted', 'tool_started', 'tool_completed', 'subagent_spawned',
  'context_updated', 'context_compacted', 'approval_requested', 'approval_resolved',
  'checkpoint_created', 'agent_paused', 'agent_resumed', 'agent_failed', 'agent_completed',
  'agent_cancelled', 'error_encountered', 'agent_blocked', 'agent_unblocked', 'agent_idle', 'todo_updated',
];

/** Runtime id of to-do list lanes; their agent id is `todo:<list workspace id>`. */
export const TODO_RUNTIME = 'todo';
export const todoAgentId = (workspaceId: string) => `todo:${workspaceId}`;
export function isTodoAgent(a: { runtime?: string } | null | undefined): boolean {
  return a?.runtime === TODO_RUNTIME;
}

/** A task as recorded in a list lane's history (mirrors the authoritative `todos` table). */
export interface TodoSnapshot { id: string; text: string; done: boolean; position: number; createdAt: number; completedAt: number | null; dueAt?: number | null }

export interface TodoUpdatedPayload {
  op: 'add' | 'done' | 'reopen' | 'edit' | 'due' | 'move' | 'remove' | 'clear';
  task?: TodoSnapshot;
  /** For `clear`: the completed tasks that were removed. */
  removedIds?: string[];
}

export interface AgentEvent {
  /** Globally unique and deterministic for a given source record, so re-ingestion dedupes. */
  id: string;
  workspaceId: string;
  agentId: string;
  /** Explicit hierarchy. Never inferred from layout. */
  parentAgentId?: string | null;
  traceId?: string;
  spanId?: string;
  type: AgentEventType;
  /** ISO-8601. The only clock the timeline uses. */
  timestamp: string;
  /** Tie-breaker for events sharing a timestamp (per-source monotonic). */
  sequence?: number;
  /** One-line human summary suitable for a speech bubble. */
  summary?: string;
  /** Which runtime produced the event, e.g. "claude-code", "codex", "simulator". */
  runtime?: string;
  payload?: Record<string, unknown>;
  /** Assigned by the server event store on ingest (monotonic). Used for reconnection. */
  seq?: number;
}

// ---------------------------------------------------------------------------
// Typed payloads. Adapters SHOULD use these shapes; the projection reads them
// defensively because real runtimes expose partial data.
// ---------------------------------------------------------------------------

/** Where a number came from. Rendered next to the value in the inspector. */
export type Provenance =
  | 'measured' // read directly from runtime telemetry
  | 'reported' // runtime stated it (e.g. configured context window)
  | 'inferred' // derived by the adapter from other measured data (e.g. model → window)
  | 'estimated' // computed by the dashboard (e.g. cost from a price table)
  | 'simulated'; // produced by the demo simulator

export interface AgentStartedPayload {
  name?: string;
  role?: string;
  model?: string | null;
  task?: string | null;
  cwd?: string | null;
  /** Runtime session reference (e.g. Claude Code session UUID). */
  sessionRef?: string;
  /** Sprite archetype hint. The UI picks one deterministically if absent. */
  sprite?: string;
  /** Runtime-specific metadata, passed through untouched. */
  meta?: Record<string, unknown>;
}

export interface ToolStartedPayload {
  toolCallId: string;
  toolName: string;
  /** Short, already-sanitized description of the input (never the full input). */
  inputSummary?: string;
}

export interface ToolCompletedPayload {
  toolCallId: string;
  toolName?: string;
  status: 'ok' | 'error' | 'denied' | 'cancelled';
  outputSummary?: string;
  durationMs?: number;
}

export interface SubagentSpawnedPayload {
  childAgentId: string;
  childName?: string;
  /** Spawns created by one action (e.g. one message with 3 Agent calls) share a groupId. */
  groupId?: string;
  toolCallId?: string;
}

/**
 * Token telemetry. Every field is optional; `null` means "runtime does not
 * expose this", absence means "not updated by this event".
 *
 * `contextTokens` is the CURRENT context occupancy (prompt size of the latest
 * model request). `cumulative*` fields are lifetime totals across all requests.
 * They are never substituted for one another.
 */
export interface ContextUpdatedPayload {
  contextTokens?: number | null;
  contextMax?: number | null;
  contextSource?: Provenance;
  contextMaxSource?: Provenance;
  /** Breakdown of the latest request. */
  lastInputTokens?: number | null;
  lastOutputTokens?: number | null;
  lastCacheReadTokens?: number | null;
  lastCacheWriteTokens?: number | null;
  /** Lifetime totals. */
  cumulativeInputTokens?: number | null;
  cumulativeOutputTokens?: number | null;
  cumulativeCacheReadTokens?: number | null;
  cumulativeCacheWriteTokens?: number | null;
  cumulativeSource?: Provenance;
  costUsd?: number | null;
  costSource?: Provenance;
  /**
   * Runtime-reported cost for this agent's whole session tree (root agents only,
   * e.g. Claude Code's cost-state). When present, workspace totals use it instead
   * of summing the subtree, so nothing is double counted.
   */
  sessionCostUsd?: number | null;
}

export interface ContextCompactedPayload {
  preTokens?: number | null;
  postTokens?: number | null;
  trigger?: 'auto' | 'manual' | string;
}

export interface ApprovalRequestedPayload {
  requestId: string;
  toolName?: string;
  description?: string;
  /** true only while the adapter can actually deliver a decision back to the runtime. */
  respondable?: boolean;
}

export interface ApprovalResolvedPayload {
  requestId?: string;
  decision: 'approved' | 'denied' | 'unknown';
  /** "user", "policy", "simulator-auto", "inferred" … */
  resolvedBy?: string;
}

export interface MessagePayload {
  /** assistant text, user prompt, exposed reasoning summary, or system notice. */
  kind?: 'assistant' | 'user' | 'reasoning_summary' | 'system' | 'instruction';
  text?: string;
}

export interface ErrorPayload {
  message?: string;
  code?: string;
  retryable?: boolean;
}

// ---------------------------------------------------------------------------
// Workspaces, adapters, control
// ---------------------------------------------------------------------------

export interface Workspace {
  id: string;
  name: string;
  description?: string | null;
  directory?: string | null;
  createdAt: string;
  archived: boolean;
  /** Which adapter created it, if auto-discovered. */
  source?: string | null;
  /** 'todo' = a personal to-do list with no agents. Absent means an agent workspace. */
  kind?: WorkspaceKind;
}

export type WorkspaceKind = 'agents' | 'todo';

export function isTodoWorkspace(w: Pick<Workspace, 'kind'> | null | undefined): boolean {
  return w?.kind === 'todo';
}

/** A task in a to-do workspace. Ordered by `position` (ascending). */
export interface TodoItem {
  id: string;
  workspaceId: string;
  text: string;
  done: boolean;
  createdAt: number;
  completedAt: number | null;
  position: number;
  /** Optional deadline (epoch ms). Drives the list sprite's urgency colour. */
  dueAt: number | null;
}

export type ControlAction =
  | 'launch'
  | 'pause'
  | 'resume'
  | 'cancel'
  | 'send_instruction'
  | 'approve'
  | 'deny';

export interface AdapterCapabilities {
  /** Streams events live (vs. one-shot import). */
  live: boolean;
  /** Can reconstruct parent/child relationships from runtime data. */
  hierarchy: boolean;
  /** Which token telemetry the runtime genuinely exposes. */
  telemetry: {
    contextOccupancy: Provenance | 'unavailable';
    contextMax: Provenance | 'unavailable';
    cumulativeTokens: Provenance | 'unavailable';
    cost: Provenance | 'unavailable';
  };
  /** Mutations this adapter can perform. Anything absent is disabled in the UI. */
  controls: ControlAction[];
  /**
   * When true, pause/resume/cancel/send_instruction apply only to agents whose
   * agent_started.payload.meta.controls lists the action (e.g. Claude Code
   * sessions launched from the dashboard).
   */
  perAgentControls?: boolean;
  approvals: 'none' | 'observe' | 'respond';
}

export interface AdapterInfo {
  id: string;
  runtime: string;
  displayName: string;
  status: 'connected' | 'disabled' | 'error' | 'starting';
  statusDetail?: string;
  capabilities: AdapterCapabilities;
  /** Free-form notes surfaced in the UI ("read-only: tails transcripts in ~/.claude/projects"). */
  notes?: string[];
}

export interface ControlRequest {
  action: ControlAction;
  workspaceId: string;
  agentId?: string;
  runtime?: string;
  text?: string;
  requestId?: string;
  options?: Record<string, unknown>;
}

export interface ControlResult {
  ok: boolean;
  error?: string;
  agentId?: string;
}

export interface WorkspaceSummary {
  workspaceId: string;
  counts: Record<AgentStatus | 'total', number>;
  eventCount: number;
  firstEventAt: number | null;
  lastEventAt: number | null;
  cumulativeTokens: number | null;
  costUsd: number | null;
  costSource: Provenance | null;
}

/**
 * Compact, cross-workspace view of every agent, derived from the server-side
 * projections. Powers global search and the "needs attention" list without
 * downloading every workspace's full event history.
 */
export interface AgentIndexEntry {
  id: string;
  workspaceId: string;
  parentId: string | null;
  /** Display name: the user's nickname when set, otherwise the runtime-provided name. */
  name: string;
  /** Runtime-provided name when a nickname is set. */
  originalName: string | null;
  /** Archived by the user on the dashboard (kept, but out of lanes, counts and search by default). */
  archived: boolean;
  status: AgentStatus;
  activity: AgentActivity;
  runtime: string;
  model: string | null;
  task: string | null;
  startedAt: number;
  statusSince: number;
  lastEventAt: number;
  contextTokens: number | null;
  contextMax: number | null;
  childCount: number;
  lastAction: string | null;
  /** Approval description or blocked reason, when relevant. */
  attentionDetail: string | null;
  /** To-do list lanes only. */
  todo?: { open: number; done: number };
}

// ---------------------------------------------------------------------------
// WebSocket protocol
// ---------------------------------------------------------------------------

export type ServerMessage =
  | { type: 'hello'; bootId: string; serverTime: number; latestSeq: number; workspaces: Workspace[]; adapters: AdapterInfo[] }
  | { type: 'events'; events: AgentEvent[]; replay?: boolean }
  | { type: 'workspaces'; workspaces: Workspace[] }
  | { type: 'adapters'; adapters: AdapterInfo[] }
  | { type: 'summaries'; summaries: WorkspaceSummary[] }
  | { type: 'agent_index'; agents: AgentIndexEntry[] }
  | { type: 'aliases'; aliases: Record<string, string> }
  | { type: 'archived_agents'; ids: string[] }
  | { type: 'sprites'; sprites: Record<string, SpriteChoice> }
  | { type: 'lane_order'; ids: string[] }
  | { type: 'todos'; todos: TodoItem[] }
  | { type: 'resync_required'; reason: string };

export type ClientMessage =
  | { type: 'resume'; sinceSeq: number }
  | { type: 'ping' };

// ---------------------------------------------------------------------------
// Projected state (output of shared/projection.ts)
// ---------------------------------------------------------------------------

export type AgentStatus =
  | 'starting'
  | 'running'
  | 'waiting_approval'
  | 'blocked'
  | 'paused'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'cancelled';

export const TERMINAL_STATUSES: ReadonlySet<AgentStatus> = new Set(['completed', 'failed', 'cancelled']);

export type AgentActivity = 'none' | 'thinking' | 'tool';

export interface ToolInvocation {
  toolCallId: string;
  toolName: string;
  inputSummary?: string;
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'ok' | 'error' | 'denied' | 'cancelled';
  outputSummary?: string;
  startEventId: string;
  endEventId?: string;
}

export interface SpawnGroup {
  /** Stable key: groupId or first spawn event id. */
  key: string;
  at: number;
  childIds: string[];
  eventId: string;
}

export interface TokenTelemetry {
  contextTokens: number | null;
  contextMax: number | null;
  contextSource: Provenance | null;
  contextMaxSource: Provenance | null;
  lastInputTokens: number | null;
  lastOutputTokens: number | null;
  lastCacheReadTokens: number | null;
  lastCacheWriteTokens: number | null;
  cumulativeInputTokens: number | null;
  cumulativeOutputTokens: number | null;
  cumulativeCacheReadTokens: number | null;
  cumulativeCacheWriteTokens: number | null;
  cumulativeSource: Provenance | null;
  costUsd: number | null;
  costSource: Provenance | null;
  sessionCostUsd: number | null;
  updatedAt: number | null;
  compactions: number;
}

export interface PendingApproval {
  requestId: string;
  toolName?: string;
  description?: string;
  respondable: boolean;
  since: number;
  eventId: string;
}

export interface AgentState {
  id: string;
  workspaceId: string;
  parentId: string | null;
  childIds: string[];
  depth: number;
  name: string;
  role?: string;
  runtime: string;
  model: string | null;
  task: string | null;
  sprite?: string;
  cwd: string | null;
  meta: Record<string, unknown>;
  status: AgentStatus;
  activity: AgentActivity;
  statusSince: number;
  /** First event time (spawn or start). */
  startedAt: number;
  endedAt: number | null;
  lastEventAt: number;
  /** Time of the latest event that should move the sprite (all except pure telemetry). */
  lastMoveAt: number;
  lastAction: { summary: string; at: number; eventId: string; type: AgentEventType } | null;
  /** Event ids for this agent in timeline order. */
  eventIds: string[];
  tools: ToolInvocation[];
  activeToolIds: string[];
  spawns: SpawnGroup[];
  tokens: TokenTelemetry;
  pendingApproval: PendingApproval | null;
  blockedReason: string | null;
  errors: { at: number; message: string; eventId: string; fatal: boolean }[];
  checkpoints: { at: number; label: string; eventId: string }[];
  /** true when created from a spawn/child reference before its own agent_started arrived. */
  placeholder: boolean;
  /** To-do list lanes only: the tasks as of this point in history. */
  todo?: { items: TodoSnapshot[] };
}

export interface ProjectedState {
  agents: Map<string, AgentState>;
  rootIds: string[];
  events: Map<string, AgentEvent>;
  /** Highest event time included. */
  asOf: number;
  firstEventAt: number | null;
  lastEventAt: number | null;
  appliedCount: number;
}

// ---------------------------------------------------------------------------
// Sprite appearance (display only, chosen by the user)
// ---------------------------------------------------------------------------

export const SPRITE_KINDS = [
  'owl', 'penguin', 'duck', 'parrot', 'toucan', 'flamingo', 'chick', 'robin', 'crow', 'bluejay',
  'eagle', 'galah', 'woodcock', 'little-penguin', 'quail', 'swan', 'woodpecker',
  'robot', 'robot-crest', 'robot-ears',
  'cat', 'fox', 'frog',
  'notepad',
] as const;
export type SpriteKind = typeof SPRITE_KINDS[number];

/** A user's per-agent sprite pick. Missing fields fall back to the default style. */
export interface SpriteChoice { kind?: SpriteKind; color?: string }

export function isSpriteKind(v: unknown): v is SpriteKind {
  return typeof v === 'string' && (SPRITE_KINDS as readonly string[]).includes(v);
}
