import { useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.tsx';
import { Inspector } from './components/Inspector.tsx';
import { Scrubber } from './components/Scrubber.tsx';
import { LaunchDialog } from './components/LaunchDialog.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { Timeline, activeRenderer, fitAll, panBy, stepEvent, zoomBy } from './timeline/Timeline.tsx';
import { ALL_WS, displayedState, useStore } from './state/store.ts';
import { AgentPalette } from './components/AgentPalette.tsx';
import { WorkspacePaseoButton } from './components/Paseo.tsx';
import { SpriteStyleMenu } from './components/SpritePicker.tsx';
import { aggregateSummaries } from './lib/summaries.ts';
import { nudgeLane } from './lib/laneOrder.ts';
import { loadWorkspace } from './state/connection.ts';
import { STATUS_COLOR, fmtTokens, fmtUsd, PROVENANCE_LABEL } from './lib/format.ts';
import { TodoView } from './components/TodoView.tsx';
import { isTodoWorkspace } from '../../shared/types.ts';
import type { BubbleDetail, LaneFilter } from './state/store.ts';

export function App() {
  const [launching, setLaunching] = useState(false);
  const activeWs = useStore((s) => s.activeWs);
  const toast = useStore((s) => s.toast);
  const reduced = useStore((s) => s.settings.reducedMotion);
  const todoWs = useStore((s) => s.workspaces.find((w) => w.id === s.activeWs && isTodoWorkspace(w)));

  useEffect(() => { if (activeWs) void loadWorkspace(activeWs); }, [activeWs]);
  useKeyboard();

  return (
    <div className={`flex h-full ${reduced ? 'reduced-motion' : ''}`}>
      <ErrorBoundary label="Sidebar"><Sidebar onLaunch={() => setLaunching(true)} /></ErrorBoundary>
      {todoWs ? (
        <main className="flex min-w-0 flex-1 flex-col">
          <ErrorBoundary label="To-do list"><TodoView ws={todoWs} /></ErrorBoundary>
        </main>
      ) : (
        <>
          <main className="flex min-w-0 flex-1 flex-col">
            <ErrorBoundary label="Top bar"><TopBar /></ErrorBoundary>
            <ErrorBoundary label="Timeline"><Timeline /></ErrorBoundary>
            <ErrorBoundary label="Scrubber"><Scrubber /></ErrorBoundary>
          </main>
          <ErrorBoundary label="Inspector"><Inspector /></ErrorBoundary>
        </>
      )}
      <ErrorBoundary label="Agent search"><AgentPalette /></ErrorBoundary>
      {launching && <ErrorBoundary label="Launch dialog"><LaunchDialog onClose={() => setLaunching(false)} /></ErrorBoundary>}
      {toast && (
        <div role="status" className={`fixed bottom-20 left-1/2 z-50 -translate-x-1/2 rounded-full px-4 py-2 font-semibold text-[12.5px] shadow-xl ${toast.tone === 'error' ? 'bg-st-failed text-white' : 'bg-ink text-white'}`}>
          {toast.text}
        </div>
      )}
    </div>
  );
}

function TopBar() {
  const activeWs = useStore((s) => s.activeWs);
  const workspaces = useStore((s) => s.workspaces);
  const summaries = useStore((s) => s.summaries);
  const agentIndex = useStore((s) => s.agentIndex);
  const inAll = activeWs === ALL_WS;
  const ws = workspaces.find((w) => w.id === activeWs);
  const summary = inAll ? aggregateSummaries(summaries, workspaces) : activeWs ? summaries[activeWs] : undefined;
  const runtimes = [...new Set(agentIndex.map((a) => a.runtime))].sort();
  const liveWorkspaces = workspaces.filter((w) => !w.archived && !isTodoWorkspace(w));
  const settings = useStore((s) => s.settings);
  const view = useStore((s) => s.view);
  useStore((s) => s.dataVersion);
  const state = displayedState();
  // In history mode counts come from the reconstructed state, not the live summary.
  const counts = view.cursor !== null && state
    ? [...state.agents.values()].reduce<Record<string, number>>((m, a) => { if (a.runtime !== 'todo') m[a.status] = (m[a.status] ?? 0) + 1; return m; }, {})
    : (summary?.counts as unknown as Record<string, number> | undefined) ?? {};
  const set = useStore.getState().setSettings;
  const items: [string, string][] = [['running', 'running'], ['waiting_approval', 'approval'], ['blocked', 'blocked'], ['paused', 'paused'], ['idle', 'idle'], ['failed', 'failed'], ['completed', 'done']];

  return (
    <header className="flex h-[58px] shrink-0 items-center gap-4 border-b border-line bg-page px-5">
      <div className="max-w-[240px] min-w-[96px] shrink-0">
        <div className="display truncate text-[16px] leading-tight text-ink">{inAll ? 'All agents' : ws?.name ?? 'No workspace'}</div>
        <div className="truncate text-[11px] text-ink-faint">{inAll ? `${liveWorkspaces.length} workspaces combined` : ws?.directory ?? ws?.description ?? ''}</div>
      </div>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-0 overflow-hidden text-[12px] leading-5 tabular" style={{ maxHeight: 42 }}>
        {items.map(([k, label]) => (counts[k] ?? 0) > 0 && (
          <span key={k} className="flex shrink-0 items-center gap-1.5 text-ink-muted">
            <span className="h-2 w-2 rounded-full" style={{ background: STATUS_COLOR[k as keyof typeof STATUS_COLOR] }} />
            <span className="text-ink">{counts[k]}</span> {label}
          </span>
        ))}
        {summary?.cumulativeTokens != null && view.cursor === null && (
          <span className="shrink-0 text-ink-faint" title="Lifetime tokens processed across all agents (not context occupancy)">· {fmtTokens(summary.cumulativeTokens)} tokens</span>
        )}
        {summary?.costUsd != null && view.cursor === null && (
          <span className="shrink-0 text-ink-faint" title={`Cost is ${summary.costSource ? PROVENANCE_LABEL[summary.costSource] : 'unknown'}`}>
            · {summary.costSource === 'reported' ? '' : '≈'}{fmtUsd(summary.costUsd)} {summary.costSource && summary.costSource !== 'reported' ? summary.costSource : ''}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 text-[12px]">
        {!inAll && <WorkspacePaseoButton directory={ws?.directory} />}
        {inAll && (
          <>
            <PillSelect label="Workspace" value={settings.allWorkspace} onChange={(v) => set({ allWorkspace: v })}
              options={[['all', 'All workspaces'], ...liveWorkspaces.map((w) => [w.id, w.name] as [string, string])]} />
            <PillSelect label="Runtime" value={settings.allRuntime} onChange={(v) => set({ allRuntime: v })}
              options={[['all', 'All runtimes'], ...runtimes.map((r) => [r, r] as [string, string])]} />
          </>
        )}
        <Segmented<BubbleDetail> label="Bubbles" value={settings.bubbleDetail} options={[['minimal', 'Key'], ['normal', 'Normal'], ['verbose', 'All']]} onChange={(v) => set({ bubbleDetail: v })} />
        <Segmented<LaneFilter> label="Lanes" value={settings.laneFilter} options={[['all', 'All'], ['active', 'Active'], ['attention', 'Attention']]} onChange={(v) => set({ laneFilter: v })} />
        <SpriteStyleMenu />
      </div>
    </header>
  );
}

function PillSelect({ label, value, options, onChange }: { label: string; value: string; options: [string, string][]; onChange: (v: string) => void }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
      className={`max-w-[160px] rounded-full border px-3 py-1 font-semibold focus:border-st-running focus:outline-none ${value === 'all' ? 'border-line bg-white text-ink-muted' : 'border-st-running/40 bg-[#eef3ff] text-st-running'}`}>
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex items-center gap-1.5" role="group" aria-label={label}>
      <span className="text-ink-faint">{label}</span>
      <div className="flex rounded-full bg-sunk p-0.5">
        {options.map(([v, l]) => (
          <button key={v} onClick={() => onChange(v)} aria-pressed={value === v}
            className={`rounded-full px-2.5 py-0.5 font-semibold ${value === v ? 'bg-white text-ink shadow-soft' : 'text-ink-muted hover:text-ink'}`}>{l}</button>
        ))}
      </div>
    </div>
  );
}

function useKeyboard() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); useStore.getState().openPalette(); return; }
      if (useStore.getState().paletteOpen) return;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.tagName === 'SELECT' || tgt.isContentEditable)) return;
      // ⌥↑ / ⌥↓ move the selected lane among its siblings.
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const sel = useStore.getState().selectedAgent;
        if (sel && activeRenderer) { e.preventDefault(); nudgeLane(activeRenderer.rows, sel, e.key === 'ArrowUp' ? -1 : 1); }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '/') { e.preventDefault(); useStore.getState().openPalette(); return; }
      const st = useStore.getState();
      const rows = activeRenderer?.rows ?? [];
      const idx = st.selectedAgent ? rows.findIndex((r) => r.agentId === st.selectedAgent) : -1;
      switch (e.key) {
        case 'ArrowDown': e.preventDefault(); if (rows.length) st.select(rows[Math.min(rows.length - 1, idx + 1)].agentId); break;
        case 'ArrowUp': e.preventDefault(); if (rows.length) st.select(rows[Math.max(0, idx - 1)].agentId); break;
        case 'ArrowLeft': e.preventDefault(); e.shiftKey ? stepEvent(-1) : panBy(-120); break;
        case 'ArrowRight': e.preventDefault(); e.shiftKey ? stepEvent(1) : panBy(120); break;
        case 'Enter': case ' ':
          if (st.selectedAgent && rows[idx]?.hasChildren) { e.preventDefault(); st.toggleExpanded(st.selectedAgent); }
          break;
        case '+': case '=': zoomBy(1 / 1.5); break;
        case '-': case '_': zoomBy(1.5); break;
        case 'f': case 'F': fitAll(); break;
        case '[': st.setSettings({ sidebarCollapsed: !st.settings.sidebarCollapsed }); break;
        case ']': st.setSettings({ inspectorCollapsed: !st.settings.inspectorCollapsed }); break;
        case 'l': case 'L': case 'End': st.goLive(); break;
        case 'Escape': if (st.selectedAgent) st.select(null); else st.goLive(); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
