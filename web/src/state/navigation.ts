import { TERMINAL_STATUSES, type AgentStatus } from '../../../shared/types.ts';
import { ALL_WS, displayedState, now, useStore } from './store.ts';
import { loadWorkspace } from './connection.ts';
import { activeRenderer } from '../timeline/Timeline.tsx';

const ATTENTION: ReadonlySet<AgentStatus> = new Set(['waiting_approval', 'blocked', 'failed']);

/**
 * Jump to any agent in any workspace: switch workspace (unless the combined view
 * is open), load it, clear filters that would hide it, expand its ancestors,
 * select it and bring its latest activity into view.
 */
export async function focusAgent(agentId: string, workspaceId: string): Promise<void> {
  const st = useStore.getState();
  const inAll = st.activeWs === ALL_WS;
  // A to-do list lane runs on every agent timeline: stay in the current view and show lists.
  const activeIsList = st.workspaces.some((w) => w.id === st.activeWs && w.kind === 'todo');
  if (agentId.startsWith('todo:') && st.activeWs && !activeIsList) {
    if (!st.settings.showLists) st.setSettings({ showLists: true });
    workspaceId = st.activeWs;
  } else if (agentId.startsWith('todo:') && activeIsList) {
    if (st.activeWs !== workspaceId) st.setActiveWs(workspaceId);
    return;
  }
  if (!inAll && useStore.getState().activeWs !== workspaceId) st.setActiveWs(workspaceId);
  await loadWorkspace(inAll ? ALL_WS : workspaceId);

  const state = displayedState();
  const a = state?.agents.get(agentId);
  if (!state || !a) {
    useStore.getState().showToast('That agent is not in the loaded history yet', 'error');
    return;
  }
  // Root of this agent decides lane visibility.
  const chain: string[] = [];
  let cur = a;
  while (cur.parentId && state.agents.get(cur.parentId)) { chain.push(cur.parentId); cur = state.agents.get(cur.parentId)!; }
  const s = useStore.getState().settings;
  const patch: Partial<typeof s> = {};
  if (inAll && s.allWorkspace !== 'all' && s.allWorkspace !== a.workspaceId && a.runtime !== 'todo') patch.allWorkspace = 'all';
  if (inAll && s.allRuntime !== 'all' && s.allRuntime !== cur.runtime) patch.allRuntime = 'all';
  if (s.laneFilter === 'active' || (s.laneFilter === 'attention' && !ATTENTION.has(a.status))) patch.laneFilter = 'all';
  // A deliberately chosen agent must be visible: unhide it, and show archived agents if it is archived.
  const self = [agentId, ...chain];
  for (const id of self) if (useStore.getState().hiddenAgents[id]) useStore.getState().setHidden(id, false);
  if (self.some((id) => useStore.getState().archivedAgents[id]) && !s.showArchivedAgents) patch.showArchivedAgents = true;
  if (Object.keys(patch).length) useStore.getState().setSettings(patch);

  useStore.getState().setExpanded(chain, true);
  useStore.getState().select(agentId);

  // Bring the sprite into view if its latest event is off-screen.
  const { view, setView } = useStore.getState();
  const t = TERMINAL_STATUSES.has(a.status) && a.endedAt ? a.endedAt : a.lastMoveAt;
  const width = activeRenderer?.width ?? 1000;
  const span = width * view.msPerPx;
  const end = view.follow ? now() : view.endTime;
  if (view.cursor !== null || t < end - span * 0.92 || t > end) {
    setView({ cursor: null, follow: now() - t < span * 0.6, endTime: t + span * 0.3 });
  }
}
