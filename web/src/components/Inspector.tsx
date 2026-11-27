import { Fragment, useEffect, useMemo, useState } from 'react';
import type { AgentEvent, AgentState, ControlAction, Provenance, ProjectedState } from '../../../shared/types.ts';
import { TERMINAL_STATUSES } from '../../../shared/types.ts';
import { eventTime } from '../../../shared/projection.ts';
import { ALL_WS, displayedState, now, useStore } from '../state/store.ts';
import { loadWorkspace } from '../state/connection.ts';
import { AgentPaseoButton } from './Paseo.tsx';
import { EditableName } from './EditableName.tsx';
import { nameOf, renameAgent, setAgentArchived } from '../lib/names.ts';
import { EyeIcon } from '../timeline/Timeline.tsx';
import { api } from '../state/connection.ts';
import {
  STATUS_COLOR, todoCounts, STATUS_LABEL, PROVENANCE_HELP, PROVENANCE_LABEL, contextRatio, contextTone, fmtAgo, fmtClock, fmtDateTime,
  fmtDuration, fmtInt, fmtTokens, fmtUsd, statusDetail,
} from '../lib/format.ts';
import { spriteDataUrl } from '../timeline/sprites.ts';
import { useSprite } from '../lib/sprite.ts';
import { AgentSpritePicker } from './SpritePicker.tsx';
import { TodoTasks, clearDoneTodos } from './TodoView.tsx';
import { URGENCY_COLOR, fmtDue, listUrgency, urgencyOf } from '../lib/urgency.ts';
import { CollapseButton, INSPECTOR_LIMITS, ResizeHandle, fitLimits } from './ResizeHandle.tsx';
import { activeRenderer, scrubTo } from '../timeline/Timeline.tsx';

export function Inspector() {
  const selectedAgent = useStore((s) => s.selectedAgent);
  const selectedEvent = useStore((s) => s.selectedEvent);
  useStore((s) => s.dataVersion);
  useStore((s) => s.view.cursor);
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  const state = displayedState();
  const a = selectedAgent ? state?.agents.get(selectedAgent) : undefined;

  const width = useStore((s) => s.settings.inspectorW);
  const collapsed = useStore((s) => s.settings.inspectorCollapsed);

  return (
    <aside className="relative flex shrink-0 flex-col border-l border-line bg-panel" style={{ width: collapsed ? INSPECTOR_LIMITS.rail : width }}
      aria-label={collapsed ? 'Agent inspector (minimized)' : 'Agent inspector'}>
      <ResizeHandle edge="left" width={width} collapsed={collapsed} limits={fitLimits('inspector', useStore.getState().settings)} label="Resize inspector"
        onChange={(n) => useStore.getState().setSettings({ ...(n.width !== undefined ? { inspectorW: n.width } : {}), ...(n.collapsed !== undefined ? { inspectorCollapsed: n.collapsed } : {}) })} />
      {collapsed ? <InspectorRail a={a} /> : (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {!a || !state ? <InspectorEmpty state={state} /> : <AgentDetail a={a} state={state} selectedEvent={selectedEvent} />}
        </div>
      )}
    </aside>
  );
}

const minimizeInspector = () => useStore.getState().setSettings({ inspectorCollapsed: true });

function InspectorRail({ a }: { a?: AgentState }) {
  const expand = () => useStore.getState().setSettings({ inspectorCollapsed: false });
  return (
    <div className="flex h-full flex-col items-center gap-2 py-3">
      <CollapseButton dir="left" label="Expand inspector ( ] )" onClick={expand} />
      {a && <RailAvatar a={a} onClick={expand} />}
    </div>
  );
}

function RailAvatar({ a, onClick }: { a: AgentState; onClick: () => void }) {
  const sprite = useSprite(a.id, a.sprite);
  const name = useStore((s) => s.aliases[a.id]) ?? a.name;
  return (
    <button onClick={onClick} title={`${name} · ${statusDetail(a)} — click to expand`} aria-label={`Expand inspector for ${name}`}
      className="relative grid h-10 w-10 place-items-center rounded-xl bg-subtle hover:bg-hover">
      <img src={spriteDataUrl(sprite, a.status === 'failed' ? 'fail' : 'stand', 34)} width={34} height={34} alt="" className="h-[34px] w-[34px] object-contain" />
      <span className="absolute top-0.5 right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-panel" style={{ background: STATUS_COLOR[a.status] }} />
    </button>
  );
}

function InspectorEmpty({ state }: { state: ProjectedState | null }) {
  const attention = state ? [...state.agents.values()].filter((a) => a.status === 'waiting_approval' || a.status === 'blocked' || a.status === 'failed') : [];
  return (
    <div className="p-5 text-ink-muted">
      <div className="mb-2 flex items-center justify-between">
        <span className="display text-[16px] text-ink">Inspector</span>
        <CollapseButton dir="right" label="Minimize inspector ( ] )" onClick={minimizeInspector} />
      </div>
      <p className="text-[12.5px]">Click a sprite, lane, bubble or timeline mark to inspect an agent. Click a delegation badge to reveal its subagents.</p>
      {attention.length > 0 && (
        <div className="mt-5">
          <div className="mb-2 text-[12px] font-bold text-ink-muted">Needs attention</div>
          <ul className="space-y-1">
            {attention.slice(0, 12).map((a) => (
              <li key={a.id}>
                <button className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-chip" onClick={() => revealAgent(a.id)}>
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: STATUS_COLOR[a.status] }} />
                  <span className="min-w-0 flex-1 truncate text-ink">{nameOf(a)}</span>
                  <span className="shrink-0 text-[11px]">{STATUS_LABEL[a.status]}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <Shortcuts />
    </div>
  );
}

function Shortcuts() {
  const rows: [string, string][] = [
    ['↑ ↓', 'Select lane'], ['Enter', 'Expand / collapse subagents'], ['← →', 'Pan time'], ['Shift ← →', 'Step through events'],
    ['+ −', 'Zoom'], ['F', 'Fit history'], ['L', 'Return to live'], ['Esc', 'Clear selection'],
    ['Wheel', 'Scroll lanes'], ['Shift / trackpad', 'Pan'], ['Pinch / ⌘ wheel', 'Zoom'],
    ['[  ]', 'Minimize / expand sidebar, inspector'], ['Drag edges', 'Resize panels'],
    ['Drag a lane', 'Reorder lanes'], ['⌥↑ ⌥↓', 'Move the selected lane'],
  ];
  return (
    <div className="mt-6">
      <div className="mb-2 text-[12px] font-bold text-ink-muted">Keyboard and mouse</div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px]">
        {rows.map(([k, v]) => (<Fragment key={k}><dt className="text-ink tabular">{k}</dt><dd>{v}</dd></Fragment>))}
      </dl>
    </div>
  );
}

/** Make sure every ancestor is expanded, then select. */
export function revealAgent(id: string): void {
  const st = displayedState();
  if (!st) return;
  const chain: string[] = [];
  let cur = st.agents.get(id);
  while (cur?.parentId) { chain.push(cur.parentId); cur = st.agents.get(cur.parentId); }
  useStore.getState().setExpanded(chain, true);
  useStore.getState().select(id);
}

function centerOn(t: number): void {
  const r = activeRenderer;
  const { view, setView } = useStore.getState();
  if (!r) return;
  setView({ follow: false, endTime: t + (r.width / 2) * view.msPerPx });
}

// ---------------------------------------------------------------------------

function AgentDetail({ a, state, selectedEvent }: { a: AgentState; state: ProjectedState; selectedEvent: string | null }) {
  const adapters = useStore((s) => s.adapters);
  const cursor = useStore((s) => s.view.cursor);
  const t = cursor ?? now();
  const adapter = adapters.find((x) => x.runtime === a.runtime);
  const simulated = a.runtime === 'simulator';
  const isList = a.runtime === 'todo';
  const sprite = useSprite(a.id, a.sprite);
  const avatar = spriteDataUrl(sprite, a.status === 'failed' ? 'fail' : a.status === 'completed' ? 'cheer' : a.status === 'waiting_approval' ? 'raise' : 'stand', 52);
  const [picking, setPicking] = useState(false);
  useEffect(() => setPicking(false), [a.id]);
  const parent = a.parentId ? state.agents.get(a.parentId) : null;
  const ev = selectedEvent ? state.events.get(selectedEvent) : undefined;

  return (
    <div className="pb-8">
      {/* Header */}
      <div className="border-b border-line p-4">
        <div className="flex gap-3">
          <button onClick={() => setPicking((v) => !v)} aria-expanded={picking} aria-label="Change sprite" title="Change sprite"
            className={`group relative h-[52px] w-[52px] shrink-0 self-start rounded-2xl ${picking ? 'bg-[#eef3ff] ring-2 ring-st-running/50' : 'bg-subtle hover:bg-hover'}`}>
            <img src={avatar} width={52} height={52} alt="" className="h-[52px] w-[52px] object-contain" />
            <span className="absolute -right-1 -bottom-1 grid h-5 w-5 place-items-center rounded-full border border-line bg-white text-ink-muted opacity-0 shadow-soft group-hover:opacity-100 group-focus-visible:opacity-100" aria-hidden>
              <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 2.5l2.5 2.5L6 12.5H3.5V10z" /></svg>
            </span>
          </button>
          <div className="min-w-0 flex-1">
            <NameHeader a={a} />
            <div className="mt-1 flex items-center gap-1.5 text-[12px]">
              <span className="h-2 w-2 rounded-full" style={{ background: (() => { const u = isList ? listUrgency(a.todo?.items, t) : null; return u ? URGENCY_COLOR[u.level] : STATUS_COLOR[a.status]; })() }} />
              <span className="text-ink">{statusDetail(a)}</span>
              <span className="text-ink-faint">· {fmtDuration(t - a.statusSince)}</span>
            </div>
            <div className="mt-0.5 truncate text-[11.5px] text-ink-faint">
              {isList ? 'To-do list' : <>{adapter?.displayName ?? a.runtime}{a.model ? ` · ${a.model}` : ' · model not reported'}{a.role ? ` · ${a.role}` : ''}</>}
            </div>
          </div>
          <div className="flex shrink-0 items-start gap-0.5 self-start">
            <CollapseButton dir="right" label="Minimize inspector ( ] )" onClick={minimizeInspector} />
            <button className="grid h-7 w-7 place-items-center rounded-lg text-ink-faint hover:bg-chip hover:text-ink" onClick={() => useStore.getState().select(null)} aria-label="Close inspector" title="Clear selection">✕</button>
          </div>
        </div>
        {picking && <AgentSpritePicker agentId={a.id} hint={a.sprite} onClose={() => setPicking(false)} />}
        <ArchivedBanner id={a.id} />
        {simulated && <Banner tone="info">Simulated agent. Every number here is synthetic demo data.</Banner>}
        {a.placeholder && <Banner tone="info">Known only from its parent's spawn record; this agent's own events have not been observed.</Banner>}
        {cursor !== null && <Banner tone="history">Showing reconstructed state at {fmtDateTime(cursor)}.</Banner>}
        {!isList && <WorkspaceLine a={a} />}
        <div className="mt-3 flex flex-wrap gap-2">
          {isList && <button className={pill} onClick={() => useStore.getState().setActiveWs(a.workspaceId)} title="Open this list full-page">Open list</button>}
          {!simulated && !isList && <AgentPaseoButton a={a} rootId={rootOf(state, a)} />}
          <VisibilityActions a={a} />
        </div>
        {parent && (
          <div className="mt-2 text-[11.5px] text-ink-faint">
            Spawned by <button className="text-ink-muted underline decoration-line-strong underline-offset-2 hover:text-ink" onClick={() => revealAgent(parent.id)}>{nameOf(parent)}</button>
            {' '}at {fmtClock(a.startedAt)}
          </div>
        )}
      </div>

      {isList ? <ListTasks a={a} live={cursor === null} /> : <>
      <Section title="Current task">
        <p className="line-clamp-4 text-[12.5px] text-ink" title={a.task ?? undefined}>{a.task ?? <span className="text-ink-faint">Not reported by the runtime</span>}</p>
        {a.lastAction && (
          <div className="mt-2 text-[12px]">
            <span className="text-ink-faint">Latest: </span>
            <button className="text-left text-ink-muted hover:text-ink" onClick={() => useStore.getState().select(a.id, a.lastAction!.eventId)}>{a.lastAction.summary}</button>
            <span className="text-ink-faint"> · {fmtAgo(a.lastAction.at, t)}</span>
          </div>
        )}
      </Section>

      {a.pendingApproval && <ApprovalBox a={a} live={cursor === null} />}
      {a.status === 'blocked' && a.blockedReason && <Section title="Blocked"><p className="text-[12.5px] text-st-blocked">{a.blockedReason}</p></Section>}

      <ContextSection a={a} />
      <Controls a={a} live={cursor === null} />
      <Subagents a={a} state={state} />
      {a.errors.length > 0 && (
        <Section title={`Errors (${a.errors.length})`}>
          <ul className="space-y-1.5">
            {[...a.errors].reverse().slice(0, 20).map((er) => (
              <li key={er.eventId}>
                <button className="w-full text-left text-[12px]" onClick={() => { useStore.getState().select(a.id, er.eventId); centerOn(er.at); }}>
                  <span className={er.fatal ? 'text-st-failed' : 'text-st-failed'}>{er.fatal ? 'Fatal: ' : ''}{er.message}</span>
                  <span className="text-ink-faint"> · {fmtClock(er.at)}</span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <ToolsSection a={a} t={t} />
      <Artifacts a={a} />
      </>}
      {ev && <EventDetail e={ev} />}
      <EventLog a={a} state={state} selected={selectedEvent} />
      <Section title="Identifiers">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]">
          <dt className="text-ink-faint">{isList ? 'Lane' : 'Agent'}</dt><dd className="truncate text-ink-muted" title={a.id}>{a.id}</dd>
          {a.cwd && <><dt className="text-ink-faint">Directory</dt><dd className="truncate text-ink-muted" title={a.cwd}>{a.cwd}</dd></>}
          <dt className="text-ink-faint">Started</dt><dd className="text-ink-muted">{fmtDateTime(a.startedAt)}</dd>
          {a.endedAt && <><dt className="text-ink-faint">Ended</dt><dd className="text-ink-muted">{fmtDateTime(a.endedAt)} ({fmtDuration(a.endedAt - a.startedAt)})</dd></>}
          <dt className="text-ink-faint">Events</dt><dd className="text-ink-muted">{fmtInt(a.eventIds.length)}</dd>
        </dl>
      </Section>
    </div>
  );
}

/** Tasks of a list lane: the live editor, or a read-only snapshot when viewing history. */
function ListTasks({ a, live }: { a: AgentState; live: boolean }) {
  const items = a.todo?.items ?? [];
  const counts = todoCounts(items);
  const cursorAt = useStore((s) => s.view.cursor) ?? now();
  const liveDone = useStore((s) => s.todos.filter((x) => x.workspaceId === a.workspaceId && x.done).length);
  if (live) {
    return (
      <Section title="Tasks" right={liveDone > 0 ? (
        <button className="text-[11.5px] font-semibold text-ink-muted hover:text-ink" onClick={() => void clearDoneTodos(a.workspaceId)}>Clear completed ({liveDone})</button>
      ) : undefined}>
        <TodoTasks workspaceId={a.workspaceId} compact />
      </Section>
    );
  }
  const open = items.filter((x) => !x.done).sort((x, y) => x.position - y.position);
  const done = items.filter((x) => x.done).sort((x, y) => (y.completedAt ?? 0) - (x.completedAt ?? 0));
  return (
    <Section title={`Tasks at this moment · ${counts.text}`}>
      {items.length === 0 ? <p className="text-[12.5px] text-ink-faint">The list was empty.</p> : (
        <ul className="space-y-1">
          {[...open, ...done].map((x) => (
            <li key={x.id} className="flex items-center gap-2 text-[12.5px]">
              <span className={`grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border-2 ${x.done ? 'border-st-completed bg-st-completed' : 'border-line-strong'}`} aria-hidden />
              <span className={x.done ? 'text-ink-faint line-through' : 'text-ink'}>{x.text}</span>
              {!x.done && x.dueAt && <span className="ml-auto shrink-0 text-[11px] font-semibold" style={{ color: URGENCY_COLOR[urgencyOf(x.dueAt, cursorAt)!] }}>{fmtDue(x.dueAt, cursorAt)}</span>}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-[11.5px] text-ink-faint">Return to live to edit tasks.</p>
    </Section>
  );
}

function NameHeader({ a }: { a: AgentState }) {
  const [editing, setEditing] = useState(false);
  const alias = useStore((s) => s.aliases[a.id]);
  const paseo = useStore((s) => s.paseo?.available);
  const sync = useStore((s) => s.settings.syncRenameToPaseo);
  return (
    <div className="min-w-0">
      <div className="group flex min-w-0 items-center gap-1">
        <EditableName a={a} editing={editing} onEditingChange={setEditing} className="display min-w-0 truncate text-[17px] leading-tight text-ink" />
        {!editing && (
          <button className="shrink-0 rounded-md p-1 text-ink-faint opacity-60 hover:bg-hover hover:text-ink group-hover:opacity-100" onClick={() => setEditing(true)} aria-label="Rename agent" title="Rename">
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none"><path d="M10.5 2.5l3 3L6 13H3v-3l7.5-7.5z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" /></svg>
          </button>
        )}
      </div>
      {editing && paseo && a.runtime !== 'todo' && (
        <label className="mt-1 flex items-center gap-1.5 text-[11.5px] text-ink-muted" onMouseDown={(e) => e.preventDefault()}>
          <input type="checkbox" checked={sync} onChange={(e) => useStore.getState().setSettings({ syncRenameToPaseo: e.target.checked })} />
          Also rename in Paseo{a.parentId ? ' (top-level sessions only)' : ''}
        </label>
      )}
      {alias && !editing && (
        <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11px] text-ink-faint">
          <span className="min-w-0 truncate" title={a.name}>Originally “{a.name}”</span>
          <button className="shrink-0 font-semibold text-ink-muted hover:text-ink hover:underline" onClick={() => void renameAgent(a, null)}>Reset name</button>
        </div>
      )}
    </div>
  );
}

const pill = 'inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-3 py-1 text-[12px] font-semibold text-ink hover:border-line-strong hover:bg-hover disabled:opacity-45';

/** Hide (view-only, this browser) and Archive (dashboard-wide, reversible; optionally Paseo, one-way). */
function VisibilityActions({ a }: { a: AgentState }) {
  const hidden = useStore((s) => !!s.hiddenAgents[a.id]);
  const archived = useStore((s) => !!s.archivedAgents[a.id]);
  const isList = a.runtime === 'todo';
  const paseoOk = useStore((s) => !!s.paseo?.available) && a.runtime !== 'simulator' && !isList && !a.parentId;
  const [confirming, setConfirming] = useState(false);
  const [alsoPaseo, setAlsoPaseo] = useState(false);
  useEffect(() => { setConfirming(false); setAlsoPaseo(false); }, [a.id]);
  const { setHidden } = useStore.getState();
  return (
    <>
      <button className={pill} onClick={() => setHidden(a.id, !hidden)} title={hidden ? 'Show this agent in the lanes again' : 'Hide this agent from the lanes in this browser. Nothing else changes.'}>
        <EyeIcon off={!hidden} />{hidden ? 'Show in lanes' : 'Hide'}
      </button>
      {archived ? (
        <button className={pill} onClick={() => void setAgentArchived(a, false)} title="Bring this agent back into lanes, search and counts">Unarchive</button>
      ) : !confirming ? (
        <button className={pill} onClick={() => setConfirming(true)} title="Archive: keep the history but remove it from lanes, search, counts and the attention list">Archive</button>
      ) : (
        <div className="w-full rounded-xl border border-line bg-subtle p-2.5 text-[12px]">
          <div className="mb-1.5 text-ink">Archive {nameOf(a)}{a.childIds.length ? ' and hide its subagents' : ''}?</div>
          <div className="mb-2 text-[11.5px] text-ink-muted">{isList
            ? 'Its lane leaves the timelines, search and counts. The list and its tasks stay in the sidebar, and you can unarchive it any time.'
            : 'It stays recorded and can be unarchived any time. The agent itself keeps running if it is running.'}</div>
          {paseoOk && (
            <label className="mb-2 flex items-start gap-1.5 text-[11.5px] text-ink-muted">
              <input type="checkbox" className="mt-0.5" checked={alsoPaseo} onChange={(e) => setAlsoPaseo(e.target.checked)} />
              <span>Also archive in Paseo. This can only be undone in Paseo, and Paseo refuses running agents.</span>
            </label>
          )}
          <div className="flex gap-1.5">
            <button className="rounded-full bg-ink px-3 py-1 font-bold text-white" onClick={() => { setConfirming(false); void setAgentArchived(a, true, alsoPaseo); }}>Archive</button>
            <button className="rounded-full px-3 py-1 font-semibold text-ink-muted hover:bg-hover" onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        </div>
      )}
    </>
  );
}

function rootOf(state: ProjectedState, a: AgentState): string {
  let cur = a;
  for (let i = 0; cur.parentId && i < 512; i++) { const p = state.agents.get(cur.parentId); if (!p) break; cur = p; }
  return cur.id;
}

function WorkspaceLine({ a }: { a: AgentState }) {
  const inAll = useStore((s) => s.activeWs === ALL_WS);
  const ws = useStore((s) => s.workspaces.find((w) => w.id === a.workspaceId));
  if (!inAll) return null;
  const open = () => {
    const st = useStore.getState();
    st.setActiveWs(a.workspaceId);
    void loadWorkspace(a.workspaceId).then(() => useStore.getState().select(a.id));
  };
  return (
    <div className="mt-2 text-[11.5px] text-ink-faint">
      In workspace <button className="font-semibold text-ink-muted underline decoration-line-strong underline-offset-2 hover:text-ink" onClick={open}>{ws?.name ?? a.workspaceId}</button>
    </div>
  );
}

function ArchivedBanner({ id }: { id: string }) {
  const archived = useStore((s) => !!s.archivedAgents[id]);
  return archived ? <Banner tone="info">Archived. Hidden from lanes, search, counts and the attention list.</Banner> : null;
}

function Banner({ tone, children }: { tone: 'info' | 'history'; children: React.ReactNode }) {
  return (
    <div className={`mt-3 rounded-xl px-3 py-2 text-[11.5px] ${tone === 'history' ? 'bg-[#fff6e0] text-[#b26b00]' : 'bg-chip text-ink-muted'}`}>{children}</div>
  );
}

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="border-b border-line px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[12px] font-bold text-ink-muted">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

function Prov({ p }: { p: Provenance | null | 'unavailable' }) {
  if (!p) return null;
  if (p === 'unavailable') return <span className="ml-1.5 rounded-full bg-chip px-1.5 py-px text-[10px] font-semibold text-ink-faint">not exposed</span>;
  const tone = p === 'measured' || p === 'reported' ? 'bg-st-completed/10 text-st-completed' : p === 'simulated' ? 'bg-st-thinking/10 text-st-thinking' : 'bg-[#fff3d1] text-[#9a6b00]';
  return <span className={`ml-1.5 rounded-full px-1.5 py-px text-[10px] font-semibold ${tone}`} title={PROVENANCE_HELP[p]}>{PROVENANCE_LABEL[p]}</span>;
}

function ContextSection({ a }: { a: AgentState }) {
  const tk = a.tokens;
  const ratio = contextRatio(a);
  const tone = contextTone(ratio);
  const barColor = tone === 'critical' ? '#e0464e' : tone === 'warn' ? '#f0901d' : '#2f6fed';
  const hasCum = [tk.cumulativeInputTokens, tk.cumulativeOutputTokens, tk.cumulativeCacheReadTokens, tk.cumulativeCacheWriteTokens].some((x) => x !== null);
  const total = hasCum ? (tk.cumulativeInputTokens ?? 0) + (tk.cumulativeOutputTokens ?? 0) + (tk.cumulativeCacheReadTokens ?? 0) + (tk.cumulativeCacheWriteTokens ?? 0) : null;
  const Row = ({ label, value, prov }: { label: string; value: React.ReactNode; prov?: Provenance | null | 'unavailable' }) => (
    <div className="flex items-baseline justify-between gap-2 py-[1px] text-[12px]">
      <span className="text-ink-faint">{label}</span>
      <span className="text-right text-ink tabular">{value}<Prov p={prov ?? null} /></span>
    </div>
  );
  return (
    <Section title="Context window" right={tk.compactions ? <span className="text-[11px] text-st-thinking">compacted {tk.compactions}×</span> : undefined}>
      <div className="mb-1 flex items-baseline justify-between">
        <span className="display text-[18px] text-ink tabular">
          {tk.contextTokens === null ? 'Not exposed' : `${fmtTokens(tk.contextTokens)} / ${tk.contextMax ? fmtTokens(tk.contextMax) : '?'}`}
        </span>
        <span className={`text-[13px] font-bold tabular ${tone === 'critical' ? 'text-st-failed' : tone === 'warn' ? 'text-[#c76a00]' : 'text-ink-muted'}`}>
          {ratio === null ? '' : `${(ratio * 100).toFixed(1)}%`}
        </span>
      </div>
      <div className="mb-3 h-2 overflow-hidden rounded-full bg-sunk" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={ratio === null ? undefined : Math.round(ratio * 100)} aria-label="Context utilization">
        {ratio !== null && <div className="h-full rounded-full" style={{ width: `${Math.min(100, ratio * 100)}%`, background: barColor }} />}
      </div>
      {tone === 'critical' && <p className="mb-2 text-[11.5px] text-st-failed">Near capacity: expect compaction soon.</p>}
      <Row label="Occupied context (latest request)" value={tk.contextTokens === null ? '—' : fmtInt(tk.contextTokens)} prov={tk.contextTokens === null ? 'unavailable' : tk.contextSource} />
      <Row label="Context window" value={tk.contextMax === null ? 'unknown' : fmtInt(tk.contextMax)} prov={tk.contextMax === null ? 'unavailable' : tk.contextMaxSource} />
      {(tk.lastInputTokens !== null || tk.lastOutputTokens !== null) && (
        <>
          <div className="mt-2 mb-0.5 text-[11px] text-ink-faint">Latest request</div>
          <Row label="Uncached input" value={fmtInt(tk.lastInputTokens)} />
          <Row label="Cache read" value={tk.lastCacheReadTokens === null ? '—' : fmtInt(tk.lastCacheReadTokens)} />
          <Row label="Cache write" value={tk.lastCacheWriteTokens === null ? 'n/a' : fmtInt(tk.lastCacheWriteTokens)} />
          <Row label="Output" value={fmtInt(tk.lastOutputTokens)} />
        </>
      )}
      <div className="mt-2 mb-0.5 text-[11px] text-ink-faint">Lifetime consumption (cumulative, not occupancy)</div>
      {hasCum ? (
        <>
          <Row label="Uncached input" value={fmtInt(tk.cumulativeInputTokens)} prov={tk.cumulativeSource} />
          <Row label="Cache read" value={fmtInt(tk.cumulativeCacheReadTokens)} />
          <Row label="Cache write" value={tk.cumulativeCacheWriteTokens === null ? 'n/a' : fmtInt(tk.cumulativeCacheWriteTokens)} />
          <Row label="Output" value={fmtInt(tk.cumulativeOutputTokens)} />
          <Row label="Total processed" value={fmtInt(total)} />
        </>
      ) : <Row label="Token totals" value="—" prov="unavailable" />}
      <div className="mt-2" />
      <Row label="Cost (this agent)" value={tk.costUsd === null ? '—' : fmtUsd(tk.costUsd)} prov={tk.costUsd === null ? 'unavailable' : tk.costSource} />
      {tk.sessionCostUsd !== null && <Row label="Session total (incl. subagents)" value={fmtUsd(tk.sessionCostUsd)} prov="reported" />}
    </Section>
  );
}

const CONTROL_LABEL: Record<ControlAction, string> = {
  launch: 'Launch', pause: 'Pause', resume: 'Resume', cancel: 'Cancel', send_instruction: 'Send', approve: 'Approve', deny: 'Deny',
};

function useControlGate(a: AgentState, live: boolean) {
  const adapters = useStore((s) => s.adapters);
  const adapter = adapters.find((x) => x.runtime === a.runtime);
  const agentControls = Array.isArray(a.meta.controls) ? (a.meta.controls as string[]) : null;
  return (action: ControlAction): { ok: boolean; why?: string } => {
    if (!live) return { ok: false, why: 'Viewing history. Go live to control agents.' };
    if (!adapter) return { ok: false, why: 'No adapter connected for this runtime' };
    if (!adapter.capabilities.controls.includes(action)) return { ok: false, why: `${adapter.displayName} adapter does not support ${CONTROL_LABEL[action].toLowerCase()}` };
    if (action !== 'approve' && action !== 'deny' && (agentControls ? !agentControls.includes(action) : adapter.capabilities.perAgentControls)) {
      return { ok: false, why: 'Only sessions launched from this dashboard can be controlled' };
    }
    const terminal = TERMINAL_STATUSES.has(a.status);
    switch (action) {
      case 'pause': return a.status === 'paused' || terminal ? { ok: false, why: terminal ? 'Agent has finished' : 'Already paused' } : { ok: true };
      case 'resume': return a.status === 'paused' ? { ok: true } : { ok: false, why: 'Agent is not paused' };
      case 'cancel': return terminal ? { ok: false, why: 'Agent has finished' } : a.runtime === 'claude-code' && a.status === 'idle' ? { ok: false, why: 'No turn is running' } : { ok: true };
      case 'send_instruction': return terminal && a.runtime === 'simulator' ? { ok: false, why: 'Agent has finished' } : { ok: true };
      case 'approve': case 'deny':
        return a.pendingApproval?.respondable ? { ok: true } : { ok: false, why: a.pendingApproval ? 'This approval must be answered in the runtime itself' : 'No pending approval' };
      default: return { ok: true };
    }
  };
}

async function runControl(a: AgentState, action: ControlAction, extra: { text?: string; requestId?: string } = {}) {
  const r = await api.control({ action, workspaceId: a.workspaceId, agentId: a.id, ...extra });
  if (!r.ok) useStore.getState().showToast(r.error ?? 'Request failed', 'error');
  return r.ok;
}

function Controls({ a, live }: { a: AgentState; live: boolean }) {
  const gate = useControlGate(a, live);
  const [text, setText] = useState('');
  const Btn = ({ action, tone }: { action: ControlAction; tone?: 'danger' }) => {
    const g = gate(action);
    return (
      <button
        disabled={!g.ok}
        title={g.ok ? undefined : g.why}
        onClick={() => runControl(a, action)}
        className={`rounded-full px-3.5 py-1.5 text-[12px] font-bold disabled:cursor-not-allowed disabled:opacity-40 ${tone === 'danger' ? 'bg-st-failed/10 text-st-failed hover:bg-st-failed/20' : 'border border-line-strong bg-white text-ink hover:bg-hover'}`}
      >{CONTROL_LABEL[action]}</button>
    );
  };
  const send = gate('send_instruction');
  const anyEnabled = (['pause', 'resume', 'cancel', 'send_instruction'] as ControlAction[]).some((x) => gate(x).ok);
  return (
    <Section title="Controls">
      <div className="flex flex-wrap gap-1.5">
        {a.status === 'paused' ? <Btn action="resume" /> : <Btn action="pause" />}
        <Btn action="cancel" tone="danger" />
      </div>
      <form className="mt-2 flex gap-1.5" onSubmit={async (e) => { e.preventDefault(); if (text.trim() && (await runControl(a, 'send_instruction', { text }))) setText(''); }}>
        <input
          className="min-w-0 flex-1 rounded-full border border-line-strong bg-white px-3 py-1.5 text-[12px] text-ink placeholder:text-ink-faint focus:border-st-running focus:outline-none disabled:opacity-40"
          placeholder={send.ok ? 'Send an instruction…' : send.why}
          value={text}
          disabled={!send.ok}
          onChange={(e) => setText(e.target.value)}
          aria-label="Instruction"
        />
        <button type="submit" disabled={!send.ok || !text.trim()} className="rounded-full bg-st-running px-3.5 text-[12px] font-bold text-white disabled:opacity-40">Send</button>
      </form>
      {!anyEnabled && <p className="mt-2 text-[11px] text-ink-faint">{gate('pause').why}</p>}
    </Section>
  );
}

function ApprovalBox({ a, live }: { a: AgentState; live: boolean }) {
  const gate = useControlGate(a, live);
  const p = a.pendingApproval!;
  const g = gate('approve');
  return (
    <section className="mx-3 my-3 rounded-2xl border border-[#f2d27a] bg-[#fff8e1] px-4 py-3">
      <div className="mb-1 text-[12px] font-bold text-st-approval">Waiting for approval · {fmtDuration(now() - p.since)}</div>
      <p className="mb-2 text-[12.5px] text-ink">{p.description ?? p.toolName ?? 'Permission requested'}</p>
      <div className="flex gap-1.5">
        <button disabled={!g.ok} title={g.why} onClick={() => runControl(a, 'approve', { requestId: p.requestId })}
          className="rounded-full bg-[#f5b800] px-4 py-1.5 text-[12px] font-bold text-[#3d2a00] disabled:opacity-40">Approve</button>
        <button disabled={!g.ok} title={g.why} onClick={() => runControl(a, 'deny', { requestId: p.requestId })}
          className="rounded-full border border-line-strong bg-white px-4 py-1.5 text-[12px] font-bold text-ink disabled:opacity-40">Deny</button>
      </div>
      {!g.ok && <p className="mt-1.5 text-[11px] text-ink-faint">{g.why}</p>}
    </section>
  );
}

const NO_IDS: string[] = [];

function Subagents({ a, state }: { a: AgentState; state: ProjectedState }) {
  const expanded = useStore((s) => (s.activeWs ? s.expanded[s.activeWs] : undefined)) ?? NO_IDS;
  if (!a.childIds.length) return null;
  const kids = a.childIds.map((id) => state.agents.get(id)!).filter(Boolean).sort((x, y) => x.startedAt - y.startedAt);
  const open = expanded.includes(a.id);
  return (
    <Section title={`Subagents (${kids.length})`} right={
      <button className="text-[11.5px] text-ink-muted hover:text-ink" onClick={() => useStore.getState().toggleExpanded(a.id)}>{open ? 'Collapse in timeline' : 'Expand in timeline'}</button>
    }>
      <ul className="space-y-0.5">
        {kids.map((k) => (
          <li key={k.id}>
            <button className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-chip" onClick={() => revealAgent(k.id)}>
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: STATUS_COLOR[k.status] }} />
              <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{nameOf(k)}</span>
              {k.childIds.length > 0 && <span className="shrink-0 text-[11px] text-ink-faint">+{k.childIds.length}</span>}
              <span className="shrink-0 text-[11px] text-ink-faint">{STATUS_LABEL[k.status]}</span>
            </button>
          </li>
        ))}
      </ul>
    </Section>
  );
}

function ToolsSection({ a, t }: { a: AgentState; t: number }) {
  const [all, setAll] = useState(false);
  if (!a.tools.length) return null;
  const list = [...a.tools].reverse();
  const shown = all ? list.slice(0, 500) : list.slice(0, 12);
  return (
    <Section title={`Tool calls (${a.tools.length})`} right={list.length > 12 ? <button className="text-[11.5px] text-ink-muted hover:text-ink" onClick={() => setAll(!all)}>{all ? 'Show fewer' : 'Show all'}</button> : undefined}>
      <ul className="space-y-0.5">
        {shown.map((tool) => {
          const col = tool.status === 'running' ? '#d98a0b' : tool.status === 'ok' ? '#17975e' : tool.status === 'denied' ? '#ea6a1f' : tool.status === 'cancelled' ? '#8a90a4' : '#e0464e';
          return (
            <li key={tool.toolCallId}>
              <button className="grid w-full grid-cols-[auto_1fr_auto] items-baseline gap-2 rounded-md px-1.5 py-0.5 text-left text-[12px] hover:bg-chip"
                onClick={() => { useStore.getState().select(a.id, tool.endEventId ?? tool.startEventId); centerOn(tool.startedAt); }}
                title={tool.outputSummary ? `Output: ${tool.outputSummary}` : undefined}>
                <span className="font-bold" style={{ color: col }}>{tool.toolName}</span>
                <span className="truncate text-ink-muted">{tool.inputSummary}</span>
                <span className="text-[11px] text-ink-faint tabular">{tool.status === 'running' ? `${fmtDuration(t - tool.startedAt)}…` : tool.endedAt ? fmtDuration(tool.endedAt - tool.startedAt) : ''}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

const ARTIFACT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);
function Artifacts({ a }: { a: AgentState }) {
  const files = useMemo(() => {
    const m = new Map<string, number>();
    for (const tool of a.tools) if (ARTIFACT_TOOLS.has(tool.toolName) && tool.inputSummary && tool.status !== 'denied') m.set(tool.inputSummary, (m.get(tool.inputSummary) ?? 0) + 1);
    return [...m];
  }, [a.tools, a.tools.length]);
  if (!files.length && !a.checkpoints.length) return null;
  return (
    <Section title="Artifacts">
      {files.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1">
          {files.map(([f, n]) => <span key={f} className="rounded-md bg-chip px-1.5 py-0.5 text-[11.5px] text-ink-muted">{f}{n > 1 ? ` ×${n}` : ''}</span>)}
        </div>
      )}
      {a.checkpoints.map((c) => (
        <button key={c.eventId} className="block text-left text-[12px] text-[#0e8fa8] hover:underline" onClick={() => scrubTo(c.at)}>⚑ {c.label} · {fmtClock(c.at)}</button>
      ))}
    </Section>
  );
}

function EventDetail({ e }: { e: AgentEvent }) {
  return (
    <Section title="Selected event" right={<button className="text-[11.5px] text-ink-muted hover:text-ink" onClick={() => scrubTo(eventTime(e))}>View state at this moment</button>}>
      <div className="text-[12.5px] text-ink">{e.summary ?? e.type}</div>
      <div className="mt-0.5 text-[11px] text-ink-faint tabular">{e.type} · {fmtDateTime(eventTime(e))}{e.sequence !== undefined ? ` · seq ${e.sequence}` : ''}</div>
      {e.payload && Object.keys(e.payload).length > 0 && (
        <pre className="scroll-thin mt-2 max-h-56 overflow-auto rounded-xl bg-subtle p-2.5 text-[11px] leading-snug whitespace-pre-wrap text-ink-muted">{JSON.stringify(e.payload, null, 2)}</pre>
      )}
    </Section>
  );
}

const TYPE_COLOR: Partial<Record<string, string>> = {
  tool_started: '#c77c06', tool_completed: '#a3762a', message_emitted: '#7a8095', subagent_spawned: '#4f5fd0', approval_requested: '#b88400',
  approval_resolved: '#b88400', agent_failed: '#e0464e', error_encountered: '#e0464e', agent_completed: '#17975e', context_compacted: '#7c5ce6',
  agent_blocked: '#ea6a1f', checkpoint_created: '#0e8fa8', context_updated: '#9aa0b2',
};

function EventLog({ a, state, selected }: { a: AgentState; state: ProjectedState; selected: string | null }) {
  const [limit, setLimit] = useState(60);
  const [showTelemetry, setShowTelemetry] = useState(false);
  const ids = a.eventIds;
  const list: AgentEvent[] = [];
  for (let i = ids.length - 1; i >= 0 && list.length < limit; i--) {
    const e = state.events.get(ids[i]);
    if (!e || (!showTelemetry && e.type === 'context_updated')) continue;
    list.push(e);
  }
  return (
    <Section title="Event log" right={
      <label className="flex items-center gap-1 text-[11px] text-ink-faint"><input type="checkbox" checked={showTelemetry} onChange={(e) => setShowTelemetry(e.target.checked)} /> token updates</label>
    }>
      <ol className="space-y-px">
        {list.map((e) => (
          <li key={e.id}>
            <button
              className={`grid w-full grid-cols-[52px_1fr] gap-2 rounded-md px-1.5 py-[3px] text-left text-[12px] ${selected === e.id ? 'bg-chip-strong' : 'hover:bg-chip'}`}
              onClick={() => { useStore.getState().select(a.id, e.id); centerOn(eventTime(e)); }}
              onDoubleClick={() => scrubTo(eventTime(e))}
              title="Click to locate · double-click to view the state at this moment"
            >
              <span className="text-[11px] text-ink-faint tabular">{fmtClock(eventTime(e))}</span>
              <span className="min-w-0">
                <span className="block truncate text-ink">{e.summary ?? describe(e)}</span>
                <span className="text-[10.5px]" style={{ color: TYPE_COLOR[e.type] ?? '#8a90a4' }}>{e.type.replace(/_/g, ' ')}</span>
              </span>
            </button>
          </li>
        ))}
      </ol>
      {ids.length > limit && <button className="mt-1 text-[11.5px] text-ink-muted hover:text-ink" onClick={() => setLimit(limit + 200)}>Show older events</button>}
    </Section>
  );
}

function describe(e: AgentEvent): string {
  if (e.type === 'context_updated') {
    const p = e.payload as { contextTokens?: number; sessionCostUsd?: number };
    if (p?.sessionCostUsd !== undefined) return `Session cost ${fmtUsd(p.sessionCostUsd)}`;
    return p?.contextTokens !== undefined ? `Context ${fmtTokens(p.contextTokens)}` : 'Telemetry update';
  }
  if (e.type === 'tool_completed') return `${(e.payload as { toolName?: string })?.toolName ?? 'Tool'} finished`;
  return e.type.replace(/_/g, ' ');
}
