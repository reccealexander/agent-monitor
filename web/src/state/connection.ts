/**
 * WebSocket client with reconnection and state recovery.
 *  - On first connect: receive hello (workspaces, adapters, bootId), load the
 *    active workspace snapshot over HTTP, then apply streamed events (deduped).
 *  - On reconnect to the same server boot: `resume` from the last seen seq; the
 *    server replays everything missed.
 *  - If the server restarted (new bootId) or too much was missed: reload.
 */
import { isTodoWorkspace, type AgentEvent, type ControlRequest, type ControlResult, type ServerMessage, type SpriteChoice, type TodoItem, type Workspace, type WorkspaceKind } from '../../../shared/types.ts';
import { ALL_WS, beginAllView, dropWorkspaceEvents, finishAllView, getWsData, ingestEvents, listWorkspaceIds, loadedListEvents, replaceWorkspaceEvents, resetAllData, useStore, wsData } from './store.ts';

let ws: WebSocket | null = null;
let lastSeq = 0;
let retry = 0;

function trackSeq(events: AgentEvent[]): void {
  for (const e of events) if (e.seq && e.seq > lastSeq) lastSeq = e.seq;
}

export function connect(): void {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  useStore.setState({ conn: 'connecting' });
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => { retry = 0; };
  ws.onmessage = (m) => {
    let msg: ServerMessage;
    try { msg = JSON.parse(m.data); } catch { return; }
    handle(msg);
  };
  ws.onclose = () => {
    useStore.setState({ conn: 'closed' });
    const delay = Math.min(10_000, 500 * 2 ** retry++);
    setTimeout(connect, delay);
  };
}

function handle(msg: ServerMessage): void {
  const st = useStore.getState();
  switch (msg.type) {
    case 'hello': {
      const sameBoot = st.bootId === msg.bootId;
      useStore.setState({ conn: 'open', bootId: msg.bootId, workspaces: msg.workspaces, adapters: msg.adapters, serverOffset: msg.serverTime - Date.now() });
      api.paseoStatus().then((p) => useStore.setState({ paseo: p })).catch(() => useStore.setState({ paseo: { available: false } }));
      if (sameBoot && lastSeq > 0) {
        ws?.send(JSON.stringify({ type: 'resume', sinceSeq: lastSeq }));
      } else {
        resetAllData();
        lastSeq = msg.latestSeq;
        pickWorkspace(msg.workspaces);
      }
      break;
    }
    case 'events':
      trackSeq(msg.events);
      ingestEvents(msg.events);
      break;
    case 'workspaces': {
      const before = useStore.getState().workspaces;
      const ids = new Set(msg.workspaces.map((w) => w.id));
      const removed = before.filter((w) => !ids.has(w.id)).map((w) => w.id);
      useStore.setState({ workspaces: msg.workspaces });
      if (removed.length) {
        const removedLists = before.filter((w) => removed.includes(w.id) && isTodoWorkspace(w)).map((w) => w.id);
        for (const id of removed) wsData.delete(id);
        if (removedLists.length) dropWorkspaceEvents(removedLists);
        wsData.delete(ALL_WS); // rebuilt without the removed workspace
        const active = useStore.getState().activeWs;
        if (active === ALL_WS) void loadWorkspace(ALL_WS);
        else if (active && removed.includes(active)) { useStore.setState({ activeWs: null }); pickWorkspace(msg.workspaces); }
      }
      if (!useStore.getState().activeWs) pickWorkspace(msg.workspaces);
      break;
    }
    case 'adapters':
      useStore.setState({ adapters: msg.adapters });
      break;
    case 'archived_agents':
      useStore.setState({ archivedAgents: Object.fromEntries(msg.ids.map((id) => [id, true as const])) });
      break;
    case 'lane_order':
      useStore.setState({ laneOrder: msg.ids });
      break;
    case 'sprites':
      useStore.setState({ spriteChoices: msg.sprites });
      break;
    case 'todos':
      useStore.setState({ todos: msg.todos });
      break;
    case 'aliases':
      useStore.setState({ aliases: msg.aliases });
      break;
    case 'agent_index':
      useStore.setState({ agentIndex: msg.agents });
      break;
    case 'summaries': {
      const summaries = { ...useStore.getState().summaries };
      for (const s of msg.summaries) summaries[s.workspaceId] = s;
      useStore.setState({ summaries });
      break;
    }
    case 'resync_required':
      resetAllData();
      lastSeq = 0;
      { const a = useStore.getState().activeWs; if (a) void loadWorkspace(a); }
      break;
  }
}

function pickWorkspace(list: Workspace[]): void {
  const st = useStore.getState();
  const visible = list.filter((w) => !w.archived);
  const active = st.activeWs && (st.activeWs === ALL_WS || list.some((w) => w.id === st.activeWs)) ? st.activeWs : visible[0]?.id ?? null;
  if (active) {
    useStore.setState({ activeWs: active });
    void loadWorkspace(active);
  }
}

export async function loadWorkspace(id: string): Promise<void> {
  if (id === ALL_WS) return loadAll();
  const isList = isTodoWorkspace(useStore.getState().workspaces.find((w) => w.id === id));
  const d = getWsData(id);
  if (d.loaded || d.loading) return;
  d.loading = true;
  try {
    // Agent timelines also show every to-do list lane, so make sure lists are loaded too.
    const lists = isList ? Promise.resolve() : loadLists();
    const r = await fetch(`/api/workspaces/${encodeURIComponent(id)}/events`);
    const body = (await r.json()) as { events: AgentEvent[]; latestSeq: number };
    trackSeq(body.events);
    await lists;
    replaceWorkspaceEvents(id, isList ? body.events : [...body.events, ...loadedListEvents()]);
  } catch (err) {
    d.loading = false;
    useStore.getState().showToast(`Could not load workspace: ${(err as Error).message}`, 'error');
  }
}

export interface PaseoResolution {
  available: boolean; reason?: string; paseoAgentId: string | null; target: 'self' | 'parent' | null; importable: boolean;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${r.status}`);
  return data as T;
}

export const api = {
  createWorkspace: (b: { name: string; description?: string; directory?: string; kind?: WorkspaceKind }) => request<Workspace>('POST', '/api/workspaces', b),
  addTodo: (workspaceId: string, text: string, dueAt?: number | null) => request<TodoItem>('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/todos`, { text, dueAt: dueAt ?? null }),
  updateTodo: (id: string, b: Partial<Pick<TodoItem, 'text' | 'done' | 'position' | 'dueAt'>>) => request<TodoItem>('PATCH', `/api/todos/${encodeURIComponent(id)}`, b),
  deleteTodo: (id: string) => request<{ ok: boolean }>('DELETE', `/api/todos/${encodeURIComponent(id)}`),
  clearDoneTodos: (workspaceId: string) => request<{ ok: boolean; removed: number }>('DELETE', `/api/workspaces/${encodeURIComponent(workspaceId)}/todos?done=1`),
  updateWorkspace: (id: string, b: Partial<Pick<Workspace, 'name' | 'description' | 'directory' | 'archived'>>) =>
    request<Workspace>('PATCH', `/api/workspaces/${encodeURIComponent(id)}`, b),
  renameAgent: (agentId: string, name: string | null, syncPaseo: boolean) =>
    request<{ ok: boolean; name: string | null; paseo: 'renamed' | 'restored' | 'not-in-paseo' | 'failed' | 'skipped'; paseoError?: string }>(
      'PUT', `/api/agents/${encodeURIComponent(agentId)}/name`, { name, syncPaseo }),
  setLaneOrder: (ids: string[]) => request<{ ok: boolean; ids: string[] }>('PUT', '/api/lane-order', { ids }),
  setSprite: (agentId: string, choice: SpriteChoice | null) =>
    request<{ ok: boolean; sprite: SpriteChoice | null }>('PUT', `/api/agents/${encodeURIComponent(agentId)}/sprite`, choice ?? {}),
  archiveAgent: (agentId: string, archived: boolean, syncPaseo: boolean) =>
    request<{ ok: boolean; archived: boolean; paseo: 'archived' | 'not-in-paseo' | 'failed' | 'skipped'; paseoError?: string }>(
      'PUT', `/api/agents/${encodeURIComponent(agentId)}/archived`, { archived, syncPaseo }),
  deleteWorkspace: (id: string) => request<{ ok: boolean }>('DELETE', `/api/workspaces/${encodeURIComponent(id)}`),
  paseoStatus: () => request<{ available: boolean; serverId: string | null; reason?: string }>('GET', '/api/paseo/status'),
  paseoResolve: (agentId: string, rootAgentId?: string | null) =>
    request<PaseoResolution>('GET', `/api/paseo/resolve?agentId=${encodeURIComponent(agentId)}${rootAgentId ? `&rootAgentId=${encodeURIComponent(rootAgentId)}` : ''}`),
  paseoWorkspace: (directory: string) => request<{ paseoWorkspaceId: string | null }>('GET', `/api/paseo/workspace?directory=${encodeURIComponent(directory)}`),
  async paseoOpen(body: { agentId?: string; rootAgentId?: string | null; cwd?: string | null; directory?: string; allowImport?: boolean }): Promise<{ ok: boolean; error?: string; imported?: boolean; needsImport?: boolean }> {
    try { return await request('POST', '/api/paseo/open', body); } catch (err) { return { ok: false, error: (err as Error).message }; }
  },
  async control(req: ControlRequest): Promise<ControlResult> {
    try {
      return await request<ControlResult>('POST', '/api/control', req);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },
};

/** Load every to-do list's lane history (small: one lane per list). */
let listsLoad: Promise<void> | null = null;
function loadLists(): Promise<void> {
  const ids = [...listWorkspaceIds()].filter((id) => !wsData.get(id)?.loaded);
  if (!ids.length) return Promise.resolve();
  if (listsLoad) return listsLoad;
  listsLoad = Promise.all(ids.map((id) => loadWorkspace(id))).then(() => { listsLoad = null; });
  return listsLoad;
}

/** Load every non-archived workspace into the combined "All agents" view. */
let allLoad: Promise<void> | null = null;
function loadAll(): Promise<void> {
  if (wsData.get(ALL_WS)?.loaded) return Promise.resolve();
  if (allLoad && wsData.has(ALL_WS)) return allLoad;
  beginAllView();
  const ids = useStore.getState().workspaces.filter((w) => !w.archived).map((w) => w.id);
  allLoad = Promise.all(ids.map((id) => loadWorkspace(id))).then(() => { finishAllView(); allLoad = null; });
  return allLoad;
}
