import { useEffect, useMemo, useRef, useState } from 'react';
import { isTodoWorkspace, type AgentIndexEntry, type AgentStatus } from '../../../shared/types.ts';
import { TERMINAL_STATUSES } from '../../../shared/types.ts';
import { now, useStore } from '../state/store.ts';
import { focusAgent } from '../state/navigation.ts';
import { STATUS_COLOR, STATUS_LABEL, fmtAgo, fmtTokens } from '../lib/format.ts';
import { spriteDataUrl } from '../timeline/sprites.ts';
import { spriteOf } from '../lib/sprite.ts';

type StatusFilter = 'all' | 'active' | 'attention' | 'failed' | 'finished' | 'archived';
type Sort = 'recent' | 'name' | 'status' | 'context';

const ATTENTION: ReadonlySet<AgentStatus> = new Set(['waiting_approval', 'blocked', 'failed']);
const STATUS_ORDER: Record<AgentStatus, number> = { waiting_approval: 0, blocked: 1, failed: 2, running: 3, starting: 4, paused: 5, idle: 6, completed: 7, cancelled: 8 };
const LIMIT = 300;

/** Global, searchable list of every agent across all workspaces (⌘K). */
export function AgentPalette() {
  const open = useStore((s) => s.paletteOpen);
  const agents = useStore((s) => s.agentIndex);
  const workspaces = useStore((s) => s.workspaces);
  const aliases = useStore((s) => s.aliases);
  const archivedAgents = useStore((s) => s.archivedAgents);
  const hiddenAgents = useStore((s) => s.hiddenAgents);
  useStore((s) => s.spriteChoices);
  useStore((s) => s.settings.spriteStyle);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [ws, setWs] = useState('all');
  const [runtime, setRuntime] = useState('all');
  const [sort, setSort] = useState<Sort>('recent');
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setStatus(open.preset === 'attention' ? 'attention' : 'all');
    setSel(0);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const wsName = useMemo(() => new Map(workspaces.map((w) => [w.id, w.name])), [workspaces]);
  const archived = useMemo(() => new Set(workspaces.filter((w) => w.archived).map((w) => w.id)), [workspaces]);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const runtimes = useMemo(() => [...new Set(agents.map((a) => a.runtime))].sort(), [agents]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const nm = (a: AgentIndexEntry) => aliases[a.id] ?? a.name;
    const t = now();
    let list = agents.filter((a) => {
      if (ws !== 'all' && a.workspaceId !== ws) return false;
      if (ws === 'all' && archived.has(a.workspaceId) && !q) return false;
      if (runtime !== 'all' && a.runtime !== runtime) return false;
      if (status === 'archived') { if (!archivedAgents[a.id]) return false; }
      else if (archivedAgents[a.id]) return false;
      switch (status) {
        case 'active': if (TERMINAL_STATUSES.has(a.status) || (a.status === 'idle' && t - a.lastEventAt > 10 * 60_000)) return false; break;
        case 'attention': if (!ATTENTION.has(a.status)) return false; break;
        case 'failed': if (a.status !== 'failed') return false; break;
        case 'finished': if (!TERMINAL_STATUSES.has(a.status)) return false; break;
      }
      if (!q) return true;
      return [nm(a), a.originalName ?? '', a.name, a.task ?? '', a.model ?? '', a.runtime, wsName.get(a.workspaceId) ?? '', a.id, a.lastAction ?? ''].some((f) => f.toLowerCase().includes(q));
    });
    list = [...list].sort((x, y) => {
      switch (sort) {
        case 'name': return nm(x).localeCompare(nm(y));
        case 'status': return STATUS_ORDER[x.status] - STATUS_ORDER[y.status] || y.lastEventAt - x.lastEventAt;
        case 'context': return ratio(y) - ratio(x);
        default: return y.lastEventAt - x.lastEventAt;
      }
    });
    return list;
  }, [agents, query, status, ws, runtime, sort, wsName, archived, aliases, archivedAgents]);

  useEffect(() => { setSel(0); }, [query, status, ws, runtime, sort]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  if (!open) return null;
  const close = () => useStore.setState({ paletteOpen: false });
  const choose = (a: AgentIndexEntry) => { close(); void focusAgent(a.id, a.workspaceId); };
  const shown = results.slice(0, LIMIT);
  const counts = {
    all: agents.filter((a) => !archived.has(a.workspaceId) && !archivedAgents[a.id]).length,
    attention: agents.filter((a) => ATTENTION.has(a.status) && !archived.has(a.workspaceId) && !archivedAgents[a.id]).length,
    archivedAgents: agents.filter((a) => archivedAgents[a.id]).length,
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setSel((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter' && shown[sel]) { e.preventDefault(); choose(shown[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };

  const chip = (v: StatusFilter, label: string, n?: number) => (
    <button key={v} onClick={() => setStatus(v)} aria-pressed={status === v}
      className={`rounded-full px-3 py-1 text-[12px] font-semibold ${status === v ? 'bg-ink text-white' : 'bg-chip text-ink-muted hover:bg-chip-strong'}`}>
      {label}{n !== undefined ? <span className="ml-1 opacity-70">{n}</span> : null}
    </button>
  );
  const select = (value: string, onChange: (v: string) => void, options: [string, string][], label: string) => (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
      className="rounded-full border border-line bg-white px-3 py-1 text-[12px] font-semibold text-ink-muted focus:border-st-running focus:outline-none">
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[#1c2030]/20 pt-[9vh] backdrop-blur-[2px]" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div role="dialog" aria-modal="true" aria-label="All agents" className="flex max-h-[78vh] w-[860px] max-w-[94vw] flex-col overflow-hidden rounded-2xl border border-line bg-white shadow-lift" onKeyDown={onKey}>
        <div className="flex items-center gap-3 border-b border-line px-5 py-3.5">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="none" className="shrink-0 text-ink-faint"><circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="2" /><path d="M14 14l4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search agents by name, task, model, workspace…"
            className="min-w-0 flex-1 bg-transparent text-[15px] text-ink placeholder:text-ink-faint focus:outline-none" aria-label="Search agents" />
          <kbd className="rounded-md border border-line px-1.5 text-[11px] text-ink-faint">esc</kbd>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-2.5">
          {chip('all', 'All', counts.all)}
          {chip('active', 'Active')}
          {chip('attention', 'Needs attention', counts.attention)}
          {chip('failed', 'Failed')}
          {chip('finished', 'Finished')}
          {counts.archivedAgents > 0 && chip('archived', 'Archived', counts.archivedAgents)}
          <span className="ml-auto flex gap-2">
            {select(ws, setWs, [['all', 'All workspaces'], ...workspaces.filter((w) => !isTodoWorkspace(w)).map((w) => [w.id, `${w.name}${w.archived ? ' (archived)' : ''}`] as [string, string])], 'Workspace')}
            {select(runtime, setRuntime, [['all', 'All runtimes'], ...runtimes.map((r) => [r, r] as [string, string])], 'Runtime')}
            {select(sort, (v) => setSort(v as Sort), [['recent', 'Recent activity'], ['status', 'Status'], ['name', 'Name'], ['context', 'Context use']], 'Sort')}
          </span>
        </div>
        <div ref={listRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto p-2" role="listbox" aria-label="Agents">
          {shown.length === 0 && <div className="px-4 py-10 text-center text-ink-faint">No agents match.</div>}
          {shown.map((a, i) => {
            const parent = a.parentId ? byId.get(a.parentId) : undefined;
            const r = ratio(a);
            return (
              <div key={a.id} data-idx={i} role="option" aria-selected={i === sel}
                onMouseMove={() => setSel(i)} onClick={() => choose(a)}
                className={`grid cursor-pointer grid-cols-[28px_minmax(0,1fr)_150px_96px_88px] items-center gap-3 rounded-xl px-3 py-2 ${i === sel ? 'bg-[#eef3ff]' : ''}`}>
                <img src={spriteDataUrl(spriteOf(a.id, a.runtime === 'todo' ? 'notepad' : undefined), a.status === 'failed' ? 'fail' : 'stand', 28)} width={28} height={28} alt="" className="h-7 w-7 object-contain" />
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-[13.5px] font-bold text-ink" title={a.originalName ? `Originally “${a.originalName}”` : undefined}>{aliases[a.id] ?? a.name}</span>
                    {parent && <span className="shrink truncate text-[11.5px] text-ink-faint">under {aliases[parent.id] ?? parent.name}</span>}
                    {archivedAgents[a.id] && <span className="shrink-0 rounded-full bg-chip px-1.5 text-[10.5px] font-semibold text-ink-muted">Archived</span>}
                    {hiddenAgents[a.id] && <span className="shrink-0 text-[10.5px] font-semibold text-ink-faint" title="Hidden from the lanes">hidden</span>}
                    {a.childCount > 0 && <span className="shrink-0 rounded-full bg-chip px-1.5 text-[10.5px] font-semibold text-ink-muted">{a.childCount} sub</span>}
                  </div>
                  <div className="truncate text-[11.5px] text-ink-faint">
                    {a.todo ? (
                      <span className="font-semibold text-[#9a5a00]">{a.todo.open ? `${a.todo.open} open` : a.todo.done ? 'All done' : 'Empty'}</span>
                    ) : (
                      <span className="font-semibold" style={{ color: STATUS_COLOR[a.status] }}>{STATUS_LABEL[a.status]}</span>
                    )}
                    {' · '}{a.attentionDetail ?? a.lastAction ?? a.task ?? '—'}
                  </div>
                </div>
                <div className="min-w-0 text-[11.5px]">
                  <div className="truncate font-semibold text-ink-muted">{a.todo ? 'To-do list' : wsName.get(a.workspaceId) ?? a.workspaceId}</div>
                  <div className="truncate text-ink-faint">{a.todo ? `${a.todo.done} of ${a.todo.open + a.todo.done} done` : `${a.runtime}${a.model ? ` · ${a.model}` : ''}`}</div>
                </div>
                <div className="text-[11px] text-ink-faint tabular" title={a.todo ? undefined : a.contextTokens === null ? 'Context not exposed' : `${a.contextTokens} / ${a.contextMax ?? '?'} tokens`}>
                  {a.todo ? (
                    <div className="h-1.5 overflow-hidden rounded-full bg-sunk">
                      {a.todo.open + a.todo.done > 0 && <div className="h-full rounded-full bg-st-completed" style={{ width: `${(a.todo.done / (a.todo.open + a.todo.done)) * 100}%` }} />}
                    </div>
                  ) : a.contextTokens === null ? 'context n/a' : (
                    <>
                      <div className="mb-1 h-1.5 overflow-hidden rounded-full bg-sunk">
                        {r >= 0 && <div className="h-full rounded-full" style={{ width: `${Math.min(100, r * 100)}%`, background: r >= 0.85 ? '#e0464e' : r >= 0.7 ? '#f0901d' : '#2f6fed' }} />}
                      </div>
                      {fmtTokens(a.contextTokens)}{r >= 0 ? ` · ${(r * 100).toFixed(0)}%` : ''}
                    </>
                  )}
                </div>
                <div className="text-right text-[11.5px] text-ink-faint tabular">{fmtAgo(a.lastEventAt, now())}</div>
              </div>
            );
          })}
        </div>
        <div className="flex items-center justify-between border-t border-line px-5 py-2 text-[11.5px] text-ink-faint">
          <span>{results.length > LIMIT ? `Showing ${LIMIT} of ${results.length}` : `${results.length} agent${results.length === 1 ? '' : 's'}`}</span>
          <span>↑↓ to move · Enter to open · Esc to close</span>
        </div>
      </div>
    </div>
  );
}

function ratio(a: AgentIndexEntry): number {
  return a.contextTokens !== null && a.contextMax ? a.contextTokens / a.contextMax : -1;
}
