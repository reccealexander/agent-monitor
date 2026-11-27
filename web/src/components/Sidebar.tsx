import { useMemo, useState } from 'react';
import { isTodoWorkspace, type AdapterInfo, type AgentIndexEntry, type Workspace, type WorkspaceKind, type WorkspaceSummary } from '../../../shared/types.ts';
import { ALL_WS, now, useStore } from '../state/store.ts';
import { api, loadWorkspace } from '../state/connection.ts';
import { focusAgent } from '../state/navigation.ts';
import { STATUS_COLOR, STATUS_LABEL, fmtAgo, fmtTokens, fmtUsd } from '../lib/format.ts';
import { aggregateSummaries } from '../lib/summaries.ts';
import { WorkspaceDialog } from './WorkspaceDialog.tsx';
import { Modal } from './Modal.tsx';
import { URGENCY_COLOR, fmtDue, listUrgency } from '../lib/urgency.ts';
import { CollapseButton, ResizeHandle, SIDEBAR_LIMITS, fitLimits } from './ResizeHandle.tsx';

const COUNT_KEYS = [
  ['running', 'running'], ['waiting_approval', 'approval'], ['blocked', 'blocked'], ['failed', 'failed'], ['completed', 'done'],
] as const;

export function Sidebar({ onLaunch }: { onLaunch: () => void }) {
  const workspaces = useStore((s) => s.workspaces);
  const summaries = useStore((s) => s.summaries);
  const activeWs = useStore((s) => s.activeWs);
  const adapters = useStore((s) => s.adapters);
  const showArchived = useStore((s) => s.settings.showArchived);
  const conn = useStore((s) => s.conn);
  const [dialog, setDialog] = useState<{ mode: 'create'; kind: WorkspaceKind } | { mode: 'edit'; ws: Workspace } | null>(null);
  const todos = useStore((s) => s.todos);
  const [removing, setRemoving] = useState<Workspace | null>(null);
  const width = useStore((s) => s.settings.sidebarW);
  const collapsed = useStore((s) => s.settings.sidebarCollapsed);

  // Auto-discovered workspaces with no agents (e.g. a session that never produced events) stay hidden.
  const isEmptyAuto = (w: Workspace) => w.source !== 'user' && w.source !== 'simulator' && (summaries[w.id]?.counts.total ?? 0) === 0 && w.id !== activeWs;
  const shown = workspaces.filter((w) => (showArchived || !w.archived) && !isEmptyAuto(w));
  const list = shown.filter((w) => !isTodoWorkspace(w));
  // Most recently active first, demo workspaces stay near the top for discoverability.
  list.sort((a, b) => (summaries[b.id]?.lastEventAt ?? 0) - (summaries[a.id]?.lastEventAt ?? 0));
  const todoLists = shown.filter(isTodoWorkspace);
  const activeIsTodo = isTodoWorkspace(workspaces.find((w) => w.id === activeWs));
  const todoCounts = useMemo(() => {
    const m: Record<string, { open: number; done: number }> = {};
    for (const t of todos) { const c = (m[t.workspaceId] ??= { open: 0, done: 0 }); if (t.done) c.done++; else c.open++; }
    return m;
  }, [todos]);
  const archivedCount = workspaces.filter((w) => w.archived).length;
  const canLaunch = adapters.some((a) => a.capabilities.controls.includes('launch'));
  const inAll = activeWs === ALL_WS;
  const allSummary = useMemo(() => aggregateSummaries(summaries, workspaces), [summaries, workspaces]);

  const open = (id: string) => {
    useStore.getState().setActiveWs(id);
    void loadWorkspace(id);
  };

  const handle = (
    <ResizeHandle edge="right" width={width} collapsed={collapsed} limits={fitLimits('sidebar', useStore.getState().settings)} label="Resize sidebar"
      onChange={(n) => useStore.getState().setSettings({ ...(n.width !== undefined ? { sidebarW: n.width } : {}), ...(n.collapsed !== undefined ? { sidebarCollapsed: n.collapsed } : {}) })} />
  );

  if (collapsed) {
    return (
      <aside className="relative flex shrink-0 flex-col border-r border-line bg-subtle" style={{ width: SIDEBAR_LIMITS.rail }} aria-label="Sidebar (minimized)">
        {handle}
        <SidebarRail list={list} todoLists={todoLists} summaries={summaries} activeWs={activeWs} conn={conn} canLaunch={canLaunch && !!activeWs && !inAll && !activeIsTodo} onLaunch={onLaunch} onOpen={open} />
      </aside>
    );
  }

  return (
    <aside className="relative flex shrink-0 flex-col border-r border-line bg-subtle" style={{ width }}>
      {handle}
      <div className="flex items-center gap-2 px-4 pt-4 pb-3">
        <Logo />
        <div className="min-w-0 flex-1">
          <div className="display truncate text-[17px] leading-none text-ink">Agent Monitor</div>
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-faint">
            <span className={`h-1.5 w-1.5 rounded-full ${conn === 'open' ? 'bg-st-completed' : conn === 'connecting' ? 'bg-st-approval' : 'bg-st-failed'}`} />
            <span className="truncate">{conn === 'open' ? 'Connected to local backend' : conn === 'connecting' ? 'Connecting…' : 'Backend offline — retrying'}</span>
          </div>
        </div>
        <CollapseButton dir="left" label="Minimize sidebar ( [ )" onClick={() => useStore.getState().setSettings({ sidebarCollapsed: true })} />
      </div>

      <div className="px-3 pb-2">
        <button
          onClick={onLaunch}
          disabled={!canLaunch || !activeWs || inAll || activeIsTodo}
          className="w-full rounded-full bg-st-running px-3 py-2 text-[13px] font-bold text-white shadow-soft hover:brightness-110 disabled:cursor-not-allowed disabled:bg-chip disabled:text-ink-faint"
          title={inAll ? 'Select a workspace to launch an agent into' : activeIsTodo ? 'To-do lists have no agents' : canLaunch ? 'Start a new agent session in the current workspace' : 'No connected runtime supports launching'}
        >
          Launch agent
        </button>
        <button
          onClick={() => useStore.getState().openPalette()}
          className="mt-2 flex w-full items-center gap-2 rounded-full border border-line bg-white px-3 py-1.5 text-[12.5px] text-ink-faint hover:border-line-strong hover:text-ink-muted"
          title="Search every agent in every workspace"
        >
          <svg width="13" height="13" viewBox="0 0 20 20" fill="none"><circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="2.2" /><path d="M14 14l4 4" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
          Search agents
          <kbd className="ml-auto rounded-md border border-line px-1.5 text-[10.5px]">⌘K</kbd>
        </button>
      </div>

      <nav className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2" aria-label="Workspaces">
        <AttentionList />
        <div className="px-2 pt-3 pb-1.5 text-[11.5px] font-bold text-ink-muted">Overview</div>
        <WorkspaceItem
          w={{ id: ALL_WS, name: 'All agents', description: `Every agent across ${workspaces.filter((w) => !w.archived && !isTodoWorkspace(w)).length} workspaces`, createdAt: '', archived: false }}
          s={allSummary} active={inAll} onOpen={() => open(ALL_WS)} virtual
        />
        <div className="flex items-center justify-between px-2 pt-3 pb-1.5 text-[11.5px] font-bold text-ink-muted">
          <span>Workspaces</span>
          <button className="rounded-md px-1.5 text-[15px] leading-none text-ink-muted hover:bg-chip hover:text-ink" title="New workspace or to-do list" aria-label="New workspace" onClick={() => setDialog({ mode: 'create', kind: 'agents' })}>+</button>
        </div>
        {list.map((w) => (
          <WorkspaceItem key={w.id} w={w} s={summaries[w.id]} active={w.id === activeWs} onOpen={() => open(w.id)} onEdit={() => setDialog({ mode: 'edit', ws: w })} onRemove={() => setRemoving(w)} />
        ))}
        <div className="flex items-center justify-between px-2 pt-3 pb-1.5 text-[11.5px] font-bold text-ink-muted">
          <span>To-do lists</span>
          <button className="rounded-md px-1.5 text-[15px] leading-none text-ink-muted hover:bg-chip hover:text-ink" title="New to-do list" aria-label="New to-do list" onClick={() => setDialog({ mode: 'create', kind: 'todo' })}>+</button>
        </div>
        {todoLists.map((w) => (
          <TodoListItem key={w.id} w={w} counts={todoCounts[w.id]} active={w.id === activeWs} onOpen={() => open(w.id)} onEdit={() => setDialog({ mode: 'edit', ws: w })} onRemove={() => setRemoving(w)} />
        ))}
        {todoLists.length === 0 && (
          <button className="w-full rounded-xl border border-dashed border-line-strong px-3 py-2 text-left text-[11.5px] text-ink-faint hover:border-st-running hover:text-st-running"
            onClick={() => setDialog({ mode: 'create', kind: 'todo' })}>
            + New list for your own tasks
          </button>
        )}
        {archivedCount > 0 && (
          <button className="mt-1 w-full rounded-md px-2 py-1 text-left text-[11.5px] text-ink-faint hover:text-ink-muted"
            onClick={() => useStore.getState().setSettings({ showArchived: !showArchived })}>
            {showArchived ? 'Hide archived' : `Show ${archivedCount} archived`}
          </button>
        )}
      </nav>

      <div className="border-t border-line px-4 py-3">
        <div className="mb-1.5 text-[11.5px] font-bold text-ink-muted">Runtimes</div>
        <ul className="space-y-1.5">
          {adapters.map((a) => <AdapterRow key={a.id} a={a} />)}
        </ul>
      </div>
      {removing && <RemoveDialog w={removing} onClose={() => setRemoving(null)} />}
      {dialog && <WorkspaceDialog mode={dialog.mode} ws={dialog.mode === 'edit' ? dialog.ws : undefined} initialKind={dialog.mode === 'create' ? dialog.kind : undefined} onClose={() => setDialog(null)} onCreated={(w) => {
        // Know the new workspace (and its kind) before the server's broadcast arrives.
        useStore.setState((s) => (s.workspaces.some((x) => x.id === w.id) ? s : { workspaces: [...s.workspaces, w] }));
        open(w.id);
      }} />}
    </aside>
  );
}

function WorkspaceItem({ w, s, active, onOpen, onEdit, onRemove, virtual }: { w: Workspace; s?: WorkspaceSummary; active: boolean; onOpen: () => void; onEdit?: () => void; onRemove?: () => void; virtual?: boolean }) {
  const archive = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try { await api.updateWorkspace(w.id, { archived: !w.archived }); }
    catch (err) { useStore.getState().showToast((err as Error).message, 'error'); }
  };
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }}
      onDoubleClick={onEdit}
      className={`group mb-1 cursor-pointer rounded-xl border px-3 py-2.5 ${active ? 'border-line bg-white shadow-soft' : 'border-transparent hover:bg-white/70'} ${w.archived ? 'opacity-60' : ''}`}
      aria-current={active ? 'page' : undefined}
    >
      <div className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-[13px] font-bold text-ink" title={w.directory ?? w.description ?? w.name}>{w.name}</span>
        {!virtual && <span className="hidden shrink-0 gap-0.5 group-hover:flex">
          <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-chip-strong hover:text-ink" onClick={(e) => { e.stopPropagation(); onEdit?.(); }} title="Rename / edit">Edit</button>
          <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-chip-strong hover:text-ink" onClick={archive} title={w.archived ? 'Unarchive' : 'Archive (agents keep running)'}>{w.archived ? 'Restore' : 'Archive'}</button>
          {w.source !== 'simulator' && <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-st-failed/10 hover:text-st-failed" onClick={(e) => { e.stopPropagation(); onRemove?.(); }} title="Remove from the dashboard">Remove</button>}
        </span>}
      </div>
      <div className="mt-0.5 truncate text-[11px] text-ink-faint">{w.directory ?? w.description ?? '—'}</div>
      {s && s.counts.total > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-ink-muted tabular">
          {COUNT_KEYS.map(([k, label]) => s.counts[k] > 0 && (
            <span key={k} className="flex items-center gap-1" title={`${s.counts[k]} ${label}`}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR[k] }} />{s.counts[k]}
            </span>
          ))}
          {s.counts.idle > 0 && <span className="flex items-center gap-1" title={`${s.counts.idle} waiting for input`}><span className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR.idle }} />{s.counts.idle}</span>}
          {s.cumulativeTokens !== null && <span className="ml-auto text-ink-faint" title="Lifetime tokens processed (all agents)">{fmtTokens(s.cumulativeTokens)} tok</span>}
          {s.costUsd !== null && <span className="text-ink-faint" title={`Cost (${s.costSource ?? 'unknown'})`}>{s.costSource === 'reported' ? '' : '≈'}{fmtUsd(s.costUsd)}</span>}
        </div>
      )}
    </div>
  );
}

function TodoListItem({ w, counts, active, onOpen, onEdit, onRemove }: { w: Workspace; counts?: { open: number; done: number }; active: boolean; onOpen: () => void; onEdit: () => void; onRemove: () => void }) {
  const archive = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try { await api.updateWorkspace(w.id, { archived: !w.archived }); }
    catch (err) { useStore.getState().showToast((err as Error).message, 'error'); }
  };
  const open = counts?.open ?? 0, done = counts?.done ?? 0;
  const urg = listUrgency(useStore((s) => s.todos).filter((t) => t.workspaceId === w.id), now());
  return (
    <div role="button" tabIndex={0} onClick={onOpen} onKeyDown={(e) => { if (e.key === 'Enter') onOpen(); }} onDoubleClick={onEdit}
      className={`group mb-1 cursor-pointer rounded-xl border px-3 py-2.5 ${active ? 'border-line bg-white shadow-soft' : 'border-transparent hover:bg-white/70'} ${w.archived ? 'opacity-60' : ''}`}
      aria-current={active ? 'page' : undefined}>
      <div className="flex items-center gap-1.5">
        <TodoGlyph />
        <span className="min-w-0 flex-1 truncate text-[13px] font-bold text-ink" title={w.description ?? w.name}>{w.name}</span>
        <span className="hidden shrink-0 gap-0.5 group-hover:flex">
          <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-chip-strong hover:text-ink" onClick={(e) => { e.stopPropagation(); onEdit(); }} title="Rename / edit">Edit</button>
          <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-chip-strong hover:text-ink" onClick={archive} title={w.archived ? 'Unarchive' : 'Archive'}>{w.archived ? 'Restore' : 'Archive'}</button>
          <button className="rounded-md px-1 text-[11px] text-ink-faint hover:bg-st-failed/10 hover:text-st-failed" onClick={(e) => { e.stopPropagation(); onRemove(); }} title="Delete this list">Remove</button>
        </span>
      </div>
      <div className="mt-0.5 truncate text-[11px] text-ink-faint tabular">
        {open === 0 && done === 0 ? (w.description ?? 'No tasks yet') : `${open} open · ${done} done`}
        {urg && <span className="font-semibold" style={{ color: urg.level === 'soon' ? '#8a6400' : URGENCY_COLOR[urg.level] }}> · {fmtDue(urg.dueAt, now())}</span>}
      </div>
    </div>
  );
}

function TodoGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden className="shrink-0 text-st-completed">
      <rect x="1" y="1" width="12" height="12" rx="3.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M4.2 7.2l2 2L9.8 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function RemoveDialog({ w, onClose }: { w: Workspace; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const auto = w.source !== 'user';
  const todo = isTodoWorkspace(w);
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteWorkspace(w.id);
      useStore.getState().showToast(`Removed ${w.name}`);
      onClose();
    } catch (err) {
      setBusy(false);
      useStore.getState().showToast((err as Error).message, 'error');
    }
  };
  return (
    <Modal title={`Remove "${w.name}"?`} onClose={onClose}>
      {todo ? (
        <div className="space-y-2 text-[13px] text-ink-muted">
          <p>This deletes the list and all of its tasks. To hide it without deleting anything, use Archive instead.</p>
        </div>
      ) : <div className="space-y-2 text-[13px] text-ink-muted">
        <p>This deletes the workspace and its recorded event history from the dashboard. Running agents are not affected.</p>
        {auto && w.directory && (
          <p>New sessions in <span className="font-semibold text-ink">{w.directory}</span> will no longer be tracked. Creating a workspace for that directory again turns tracking back on.</p>
        )}
        <p>Transcripts on disk (e.g. in <span className="font-semibold text-ink">~/.claude</span>) are never touched. To hide it without deleting anything, use Archive instead.</p>
      </div>}
      <div className="mt-5 flex justify-end gap-2">
        <button className="rounded-full px-4 py-1.5 font-semibold text-ink-muted hover:bg-hover" onClick={onClose}>Cancel</button>
        <button disabled={busy} className="rounded-full bg-st-failed px-4 py-1.5 font-bold text-white disabled:opacity-60" onClick={remove}>{todo ? 'Delete list' : 'Remove workspace'}</button>
      </div>
    </Modal>
  );
}

const ATTENTION_ORDER: Record<string, number> = { waiting_approval: 0, blocked: 1, failed: 2 };
const FAILED_WINDOW_MS = 6 * 3600_000;

/** Approvals, blocked and recently failed agents from every (non-archived) workspace. */
export function useAttentionItems(): AgentIndexEntry[] {
  const agents = useStore((s) => s.agentIndex);
  const workspaces = useStore((s) => s.workspaces);
  const archivedAgents = useStore((s) => s.archivedAgents);
  return useMemo(() => {
    const archived = new Set(workspaces.filter((w) => w.archived).map((w) => w.id));
    const t = now();
    return agents
      .filter((a) => !archived.has(a.workspaceId) && (!archivedAgents[a.id] || a.status === 'waiting_approval'))
      .filter((a) => (a.status === 'waiting_approval' || a.status === 'blocked' || (a.status === 'failed' && t - a.statusSince < FAILED_WINDOW_MS)))
      .sort((x, y) => ATTENTION_ORDER[x.status] - ATTENTION_ORDER[y.status] || y.statusSince - x.statusSince);
  }, [agents, workspaces, archivedAgents]);
}

function AttentionList() {
  const workspaces = useStore((s) => s.workspaces);
  const [expanded, setExpanded] = useState(false);
  const names = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces]);
  const items = useAttentionItems();
  if (!items.length) return null;
  const shown = expanded ? items.slice(0, 20) : items.slice(0, 4);
  return (
    <section className="mx-0.5 mt-1 rounded-xl border border-[#f2d27a] bg-[#fffbeb] p-1.5" aria-label="Needs attention">
      <div className="flex items-center justify-between px-1.5 pt-0.5 pb-1 text-[11.5px] font-bold text-[#8a5a00]">
        <span>Needs attention · {items.length}</span>
        {items.length > 4 && (
          <button className="font-semibold hover:underline" onClick={() => setExpanded(!expanded)}>{expanded ? 'Less' : 'More'}</button>
        )}
      </div>
      <ul>
        {shown.map((a) => <AttentionRow key={a.id} a={a} ws={names.get(a.workspaceId) ?? a.workspaceId} />)}
      </ul>
      {items.length > shown.length && (
        <button className="w-full px-1.5 pt-1 text-left text-[11.5px] font-semibold text-[#8a5a00] hover:underline" onClick={() => useStore.getState().openPalette('attention')}>
          View all {items.length}
        </button>
      )}
    </section>
  );
}

function AttentionRow({ a, ws }: { a: AgentIndexEntry; ws: string }) {
  const name = useStore((s) => s.aliases[a.id]) ?? a.name;
  return (
    <li>
      <button className="w-full rounded-lg px-1.5 py-1 text-left hover:bg-white" onClick={() => void focusAgent(a.id, a.workspaceId)}
        title={`${name} — ${STATUS_LABEL[a.status]}${a.attentionDetail ? `: ${a.attentionDetail}` : ''}`}>
        <div className="flex items-center gap-1.5">
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: STATUS_COLOR[a.status] }} />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-bold text-ink">{name}</span>
          <span className="shrink-0 text-[10.5px] text-ink-faint">{fmtAgo(a.statusSince, now())}</span>
        </div>
        <div className="truncate pl-3.5 text-[11px] text-ink-muted">{ws} · {a.attentionDetail ?? STATUS_LABEL[a.status]}</div>
      </button>
    </li>
  );
}

function AdapterRow({ a }: { a: AdapterInfo }) {
  const color = a.status === 'connected' ? STATUS_COLOR.completed : a.status === 'error' ? STATUS_COLOR.failed : a.status === 'starting' ? STATUS_COLOR.waiting_approval : STATUS_COLOR.cancelled;
  return (
    <li className="text-[11.5px]" title={(a.notes ?? []).join('\n')}>
      <div className="flex items-center gap-1.5">
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
        <span className="text-ink">{a.displayName}</span>
        <span className="ml-auto text-[10.5px] text-ink-faint">{a.capabilities.controls.length ? 'control' : 'read-only'}</span>
      </div>
      <div className="truncate pl-3 text-[10.5px] text-ink-faint">{a.statusDetail}</div>
    </li>
  );
}

function Logo() {
  return (
    <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden>
      <rect x="2" y="1" width="26" height="28" rx="9" fill="#2f6fed" />
      <rect x="6" y="6" width="18" height="12" rx="6" fill="#ffffff" />
      <ellipse cx="11.5" cy="12" rx="1.8" ry="2.3" fill="#2f6fed" />
      <ellipse cx="18.5" cy="12" rx="1.8" ry="2.3" fill="#2f6fed" />
      <circle cx="15" cy="23" r="2" fill="#ffc94d" />
    </svg>
  );
}

const RAIL_BTN = 'relative grid h-9 w-9 place-items-center rounded-xl';

function SidebarRail({ list, todoLists, summaries, activeWs, conn, canLaunch, onLaunch, onOpen }: {
  list: Workspace[]; todoLists: Workspace[]; summaries: Record<string, WorkspaceSummary>; activeWs: string | null; conn: string;
  canLaunch: boolean; onLaunch: () => void; onOpen: (id: string) => void;
}) {
  const attention = useAttentionItems().length;
  const expand = () => useStore.getState().setSettings({ sidebarCollapsed: false });
  const dot = (s?: WorkspaceSummary) => {
    if (!s) return null;
    const k = (['waiting_approval', 'blocked', 'failed', 'running'] as const).find((x) => s.counts[x] > 0);
    return k ? STATUS_COLOR[k] : null;
  };
  const initials = (name: string) => {
    const words = name.replace(/[^\p{L}\p{N}/]+/gu, ' ').trim().split(' ').filter(Boolean);
    if (!words.length) return '·';
    return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
  };
  const wsButton = (id: string, name: string, color: string | null, glyph: React.ReactNode) => (
    <button key={id} onClick={() => onOpen(id)} title={name} aria-label={name} aria-current={activeWs === id ? 'page' : undefined}
      className={`${RAIL_BTN} shrink-0 text-[11.5px] font-bold ${activeWs === id ? 'border border-line bg-white text-ink shadow-soft' : 'text-ink-muted hover:bg-white/70'}`}>
      {glyph}
      {color && <span className="absolute top-0.5 right-0.5 h-2 w-2 rounded-full ring-2 ring-subtle" style={{ background: color }} />}
    </button>
  );
  return (
    <div className="flex h-full flex-col items-center gap-1.5 py-3">
      <button onClick={expand} title={`Expand sidebar ( [ ) · ${conn === 'open' ? 'connected' : conn}`} aria-label="Expand sidebar" className="relative mb-1">
        <Logo />
        <span className={`absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-subtle ${conn === 'open' ? 'bg-st-completed' : conn === 'connecting' ? 'bg-st-approval' : 'bg-st-failed'}`} />
      </button>
      <button onClick={onLaunch} disabled={!canLaunch} title="Launch agent" aria-label="Launch agent"
        className={`${RAIL_BTN} bg-st-running text-white shadow-soft hover:brightness-110 disabled:cursor-not-allowed disabled:bg-chip disabled:text-ink-faint disabled:shadow-none`}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
      </button>
      <button onClick={() => useStore.getState().openPalette()} title="Search agents (⌘K)" aria-label="Search agents"
        className={`${RAIL_BTN} border border-line bg-white text-ink-muted hover:text-ink`}>
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden><circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="2.2" /><path d="M14 14l4 4" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
      </button>
      {attention > 0 && (
        <button onClick={() => useStore.getState().openPalette('attention')} title={`${attention} need${attention === 1 ? 's' : ''} attention`} aria-label={`${attention} agents need attention`}
          className={`${RAIL_BTN} border border-[#f2d27a] bg-[#fffbeb] text-[12px] font-bold text-[#8a5a00]`}>
          {attention > 99 ? '99+' : attention}
        </button>
      )}
      <div className="my-1 h-px w-8 bg-line" />
      <nav className="scroll-thin flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto" aria-label="Workspaces">
        {wsButton(ALL_WS, 'All agents', null,
          <svg width="15" height="15" viewBox="0 0 16 16" fill="currentColor" aria-hidden><rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.6" /><rect x="9" y="1.5" width="5.5" height="5.5" rx="1.6" /><rect x="1.5" y="9" width="5.5" height="5.5" rx="1.6" /><rect x="9" y="9" width="5.5" height="5.5" rx="1.6" /></svg>)}
        {list.map((w) => wsButton(w.id, w.directory ? `${w.name} — ${w.directory}` : w.name, dot(summaries[w.id]), initials(w.name)))}
        {todoLists.length > 0 && <div className="my-1 h-px w-6 shrink-0 bg-line" />}
        {todoLists.map((w) => wsButton(w.id, `${w.name} (to-do list)`, null, <TodoGlyph size={15} />))}
      </nav>
      <CollapseButton dir="right" label="Expand sidebar ( [ )" onClick={expand} />
    </div>
  );
}
