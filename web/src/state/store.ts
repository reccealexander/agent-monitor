/**
 * Client state. Heavy, fast-changing data (event logs, projections) lives in
 * plain mutable objects outside React; zustand carries UI state plus a
 * `dataVersion` counter that React components subscribe to (throttled).
 * The Pixi renderer reads everything directly every frame.
 */
import { create } from 'zustand';
import type { AdapterInfo, AgentEvent, AgentIndexEntry, ProjectedState, SpriteChoice, TodoItem, Workspace, WorkspaceSummary } from '../../../shared/types.ts';
import type { SpriteStyle } from '../timeline/sprites.ts';
import { TODO_RUNTIME } from '../../../shared/types.ts';
import { EventLog, applyEvent, createState, project } from '../../../shared/projection.ts';

export interface WsData {
  log: EventLog;
  live: ProjectedState;
  loaded: boolean;
  loading: boolean;
}

export const wsData = new Map<string, WsData>();

/** Pseudo-workspace id for the combined "All agents" view. Its log merges every non-archived workspace. */
export const ALL_WS = '__all__';

export function getWsData(id: string): WsData {
  let d = wsData.get(id);
  if (!d) {
    d = { log: new EventLog(), live: createState(), loaded: false, loading: false };
    wsData.set(id, d);
  }
  return d;
}

export type BubbleDetail = 'minimal' | 'normal' | 'verbose';

export interface ViewState {
  /** Viewport auto-follows "now". */
  follow: boolean;
  /** null = live state; otherwise reconstruct state at this time (historical mode). */
  cursor: number | null;
  /** Time at the right edge of the viewport when not following. */
  endTime: number;
  msPerPx: number;
  scrollY: number;
}

export type LaneFilter = 'all' | 'active' | 'attention';

interface Settings {
  bubbleDetail: BubbleDetail;
  reducedMotion: boolean;
  laneFilter: LaneFilter;
  showArchived: boolean;
  /** Filters for the All-agents view ('all' = no filter). */
  allWorkspace: string;
  allRuntime: string;
  /** Also rename the agent in Paseo when it is a Paseo agent. */
  syncRenameToPaseo: boolean;
  /** Show hidden / archived agents (dimmed) in the lanes. */
  showHiddenAgents: boolean;
  showArchivedAgents: boolean;
  /** Sprite style for agents without their own pick. */
  spriteStyle: SpriteStyle;
  /** Panel layout (px). Collapsed panels shrink to a slim rail. */
  sidebarW: number;
  sidebarCollapsed: boolean;
  inspectorW: number;
  inspectorCollapsed: boolean;
  laneHeaderW: number;
  /** Show to-do list lanes alongside agents in every timeline view. */
  showLists: boolean;
}

interface Store {
  conn: 'connecting' | 'open' | 'closed';
  bootId: string | null;
  serverOffset: number;
  workspaces: Workspace[];
  adapters: AdapterInfo[];
  summaries: Record<string, WorkspaceSummary>;
  agentIndex: AgentIndexEntry[];
  /** User nicknames by agent id (display only; events keep the runtime name). */
  aliases: Record<string, string>;
  /** User-chosen lane order (server-side), agent and list ids top to bottom. */
  laneOrder: string[];
  /** Per-agent sprite picks (server-side, display only). */
  spriteChoices: Record<string, SpriteChoice>;
  /** Agents archived on the dashboard (server-side). */
  archivedAgents: Record<string, true>;
  /** Tasks in every to-do workspace (server-side). */
  todos: TodoItem[];
  /** Agents hidden from the lanes in this browser (view-only). */
  hiddenAgents: Record<string, true>;
  /** Paseo desktop integration (null until checked). */
  paseo: { available: boolean; reason?: string } | null;
  paletteOpen: false | { preset?: 'attention' };
  activeWs: string | null;
  dataVersion: number;
  view: ViewState;
  /** Expanded agent ids per workspace — preserved across workspace switches and reloads. */
  expanded: Record<string, string[]>;
  selectedAgent: string | null;
  selectedEvent: string | null;
  settings: Settings;
  toast: { text: string; tone: 'info' | 'error' } | null;

  setActiveWs(id: string): void;
  setView(patch: Partial<ViewState>): void;
  toggleExpanded(agentId: string, force?: boolean): void;
  setExpanded(agentIds: string[], value: boolean): void;
  select(agentId: string | null, eventId?: string | null): void;
  setSettings(patch: Partial<Settings>): void;
  goLive(): void;
  showToast(text: string, tone?: 'info' | 'error'): void;
  openPalette(preset?: 'attention'): void;
  setHidden(agentId: string, hidden: boolean): void;
}

const LS_KEY = 'agent-monitor:v1';
const persisted = (() => {
  try { return JSON.parse(localStorage.getItem(LS_KEY) ?? '{}'); } catch { return {}; }
})() as Partial<{ expanded: Record<string, string[]>; settings: Settings; activeWs: string; msPerPx: number; hiddenAgents: Record<string, true> }>;

const prefersReducedMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export const DEFAULT_MS_PER_PX = 120;

export const useStore = create<Store>((set, get) => ({
  conn: 'connecting',
  bootId: null,
  serverOffset: 0,
  workspaces: [],
  adapters: [],
  summaries: {},
  agentIndex: [],
  aliases: {},
  archivedAgents: {},
  spriteChoices: {},
  laneOrder: [],
  todos: [],
  hiddenAgents: persisted.hiddenAgents ?? {},
  paseo: null,
  paletteOpen: false,
  activeWs: persisted.activeWs ?? null,
  dataVersion: 0,
  view: { follow: true, cursor: null, endTime: Date.now(), msPerPx: persisted.msPerPx ?? DEFAULT_MS_PER_PX, scrollY: 0 },
  expanded: persisted.expanded ?? {},
  selectedAgent: null,
  selectedEvent: null,
  settings: { bubbleDetail: 'normal', reducedMotion: prefersReducedMotion, laneFilter: 'all', showArchived: false, allWorkspace: 'all', allRuntime: 'all', syncRenameToPaseo: true, showHiddenAgents: false, showArchivedAgents: false, spriteStyle: 'robots', sidebarW: 252, sidebarCollapsed: false, inspectorW: 360, inspectorCollapsed: false, laneHeaderW: 264, showLists: true, ...(persisted.settings ?? {}) },
  toast: null,

  setActiveWs(id) {
    if (get().activeWs === id) return;
    set({ activeWs: id, selectedAgent: null, selectedEvent: null, view: { ...get().view, follow: true, cursor: null, scrollY: 0 } });
  },
  setView(patch) {
    set({ view: { ...get().view, ...patch } });
  },
  toggleExpanded(agentId, force) {
    const ws = get().activeWs;
    if (!ws) return;
    const cur = new Set(get().expanded[ws] ?? []);
    const on = force ?? !cur.has(agentId);
    if (on) cur.add(agentId); else cur.delete(agentId);
    set({ expanded: { ...get().expanded, [ws]: [...cur] } });
  },
  setExpanded(agentIds, value) {
    const ws = get().activeWs;
    if (!ws) return;
    const cur = new Set(get().expanded[ws] ?? []);
    for (const id of agentIds) if (value) cur.add(id); else cur.delete(id);
    set({ expanded: { ...get().expanded, [ws]: [...cur] } });
  },
  select(agentId, eventId = null) {
    set({ selectedAgent: agentId, selectedEvent: eventId });
  },
  setSettings(patch) {
    set({ settings: { ...get().settings, ...patch } });
  },
  goLive() {
    set({ view: { ...get().view, follow: true, cursor: null } });
  },
  setHidden(agentId, hidden) {
    const next = { ...get().hiddenAgents };
    if (hidden) next[agentId] = true; else delete next[agentId];
    set({ hiddenAgents: next });
  },
  openPalette(preset) {
    set({ paletteOpen: preset ? { preset } : {} });
  },
  showToast(text, tone = 'info') {
    set({ toast: { text, tone } });
    setTimeout(() => { if (get().toast?.text === text) set({ toast: null }); }, 4200);
  },
}));

// Persist small UI state.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
function persistNow(): void {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  const st = useStore.getState();
  localStorage.setItem(LS_KEY, JSON.stringify({ expanded: st.expanded, settings: st.settings, activeWs: st.activeWs, msPerPx: st.view.msPerPx, hiddenAgents: st.hiddenAgents }));
}
useStore.subscribe(() => {
  if (persistTimer) return;
  persistTimer = setTimeout(persistNow, 500);
});
// Don't lose the last half-second of changes (e.g. a panel resize) on reload.
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => { if (persistTimer) persistNow(); });

// ---------------------------------------------------------------------------
// Event ingestion (batched per animation frame)
// ---------------------------------------------------------------------------

let pending: AgentEvent[] = [];
let scheduled = false;
let lastBump = 0;
let bumpTimer: ReturnType<typeof setTimeout> | null = null;

export function ingestEvents(events: AgentEvent[]): void {
  pending.push(...events);
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(flushPending);
}

function flushPending(): void {
  scheduled = false;
  const batch = pending;
  pending = [];
  const byWs = new Map<string, AgentEvent[]>();
  const all = wsData.get(ALL_WS);
  const archived = new Set(useStore.getState().workspaces.filter((w) => w.archived).map((w) => w.id));
  const add = (ws: string, e: AgentEvent) => {
    const list = byWs.get(ws) ?? [];
    list.push(e);
    byWs.set(ws, list);
  };
  const lists = listWorkspaceIds();
  for (const e of batch) {
    const d = wsData.get(e.workspaceId);
    if (d?.loaded || d?.loading) add(e.workspaceId, e); // unopened workspaces: summaries + index cover them
    if (all && !archived.has(e.workspaceId)) add(ALL_WS, e);
    // To-do list lanes also run alongside the agents of every open workspace.
    if (e.runtime === TODO_RUNTIME) {
      for (const [id, od] of wsData) if (id !== ALL_WS && id !== e.workspaceId && !lists.has(id) && (od.loaded || od.loading)) add(id, e);
    }
  }
  for (const [ws, list] of byWs) mergeInto(getWsData(ws), list);
  if (byWs.size) bumpVersion();
}

function mergeInto(d: WsData, events: AgentEvent[]): void {
  const { inserted, outOfOrder } = d.log.insert(events);
  if (!inserted.length) return;
  if (outOfOrder) d.live = project(d.log.events);
  else for (const e of inserted) applyEvent(d.live, e);
  historyCache = null;
}

/** Throttled notification for React consumers (≈4 Hz). */
export function bumpVersion(): void {
  const now = performance.now();
  const run = () => { lastBump = performance.now(); bumpTimer = null; useStore.setState((s) => ({ dataVersion: s.dataVersion + 1 })); };
  if (now - lastBump > 250) run();
  else if (!bumpTimer) bumpTimer = setTimeout(run, 250 - (now - lastBump));
}

/** Ids of to-do list workspaces. */
export function listWorkspaceIds(): Set<string> {
  return new Set(useStore.getState().workspaces.filter((w) => w.kind === 'todo').map((w) => w.id));
}

/** Every loaded list-lane event, for seeding an agent workspace's timeline. */
export function loadedListEvents(): AgentEvent[] {
  const out: AgentEvent[] = [];
  for (const id of listWorkspaceIds()) { const d = wsData.get(id); if (d?.loaded) out.push(...d.log.events); }
  return out;
}

/** Remove events of deleted workspaces (e.g. a deleted list) from every other view's log. */
export function dropWorkspaceEvents(ids: string[]): void {
  const gone = new Set(ids);
  for (const [id, d] of wsData) {
    if (gone.has(id) || !d.log.events.some((e) => gone.has(e.workspaceId))) continue;
    const keep = d.log.events.filter((e) => !gone.has(e.workspaceId));
    d.log = new EventLog();
    d.log.insert(keep);
    d.live = project(d.log.events);
  }
  historyCache = null;
  bumpVersion();
}

export function replaceWorkspaceEvents(ws: string, events: AgentEvent[]): void {
  const d = getWsData(ws);
  const prev = d.log.events; // keep anything streamed in while the snapshot was loading
  d.log = new EventLog();
  d.log.insert(events);
  d.log.insert(prev);
  d.live = project(d.log.events);
  d.loaded = true;
  d.loading = false;
  historyCache = null;
  const all = wsData.get(ALL_WS);
  if (all && ws !== ALL_WS && !useStore.getState().workspaces.find((w) => w.id === ws)?.archived) mergeInto(all, d.log.events);
  // A list that finished loading after some agent workspaces: add its lane to them.
  const lists = listWorkspaceIds();
  if (lists.has(ws)) for (const [id, od] of wsData) if (id !== ALL_WS && !lists.has(id) && od.loaded) mergeInto(od, d.log.events);
  bumpVersion();
}

let orderCache: { ids: string[]; map: Map<string, number> } | null = null;
/** Lane order as id → rank (memoised on the array identity). */
export function laneOrderMap(): Map<string, number> {
  const ids = useStore.getState().laneOrder;
  if (orderCache?.ids !== ids) orderCache = { ids, map: new Map(ids.map((id, i) => [id, i])) };
  return orderCache.map;
}

/** Start the combined view: seed it with already-loaded workspaces; the caller loads the rest. */
export function beginAllView(): WsData {
  let all = wsData.get(ALL_WS);
  if (all) return all;
  all = getWsData(ALL_WS);
  all.loading = true;
  const archived = new Set(useStore.getState().workspaces.filter((w) => w.archived).map((w) => w.id));
  const seed: AgentEvent[] = [];
  for (const [id, d] of wsData) if (id !== ALL_WS && !archived.has(id)) seed.push(...d.log.events);
  if (seed.length) mergeInto(all, seed);
  return all;
}

export function finishAllView(): void {
  const all = wsData.get(ALL_WS);
  if (!all) return;
  all.loading = false;
  all.loaded = true;
  bumpVersion();
}

export function resetAllData(): void {
  wsData.clear();
  historyCache = null;
}

// ---------------------------------------------------------------------------
// Displayed state: live projection, or a reconstruction at the cursor
// ---------------------------------------------------------------------------

let historyCache: { ws: string; cursor: number; size: number; state: ProjectedState } | null = null;

export function displayedState(): ProjectedState | null {
  const { activeWs, view } = useStore.getState();
  if (!activeWs) return null;
  const d = wsData.get(activeWs);
  if (!d) return null;
  if (view.cursor === null) return d.live;
  if (historyCache && historyCache.ws === activeWs && historyCache.cursor === view.cursor && historyCache.size === d.log.size) return historyCache.state;
  const state = project(d.log.events, view.cursor);
  historyCache = { ws: activeWs, cursor: view.cursor, size: d.log.size, state };
  return state;
}

/** Server-corrected wall clock. */
export function now(): number {
  return Date.now() + useStore.getState().serverOffset;
}
