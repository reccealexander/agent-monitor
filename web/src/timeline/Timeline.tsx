import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { AgentState } from '../../../shared/types.ts';
import { TERMINAL_STATUSES } from '../../../shared/types.ts';
import { TimelineRenderer, LANE_H, RULER_H, type HoverInfo } from './TimelineRenderer.ts';
import { ALL_WS, displayedState, now, useStore, wsData, DEFAULT_MS_PER_PX } from '../state/store.ts';
import { STATUS_COLOR, STATUS_LABEL, fmtAgo, fmtClock, todoCounts, contextRatio, contextTone, fmtInt, fmtTokens, PROVENANCE_LABEL, statusDetail } from '../lib/format.ts';
import { spriteDataUrl } from './sprites.ts';
import { useSprite } from '../lib/sprite.ts';
import { ResizeHandle, fitLimits } from '../components/ResizeHandle.tsx';
import { openAgentInPaseoFromSprite } from '../components/Paseo.tsx';
import { EditableName } from '../components/EditableName.tsx';
import { nameOf } from '../lib/names.ts';
import { latestAgentMessage } from '../lib/messages.ts';
import { areSiblings, dropLane } from '../lib/laneOrder.ts';
import { URGENCY_COLOR, URGENCY_LABEL, fmtDue, listUrgency } from '../lib/urgency.ts';
import { eventTime, type DescendantStats } from '../../../shared/projection.ts';

export let activeRenderer: TimelineRenderer | null = null;

export function fitToRange(from: number, to: number): void {
  const r = activeRenderer;
  if (!r || !r.width) return;
  const span = Math.max(10_000, to - from);
  const mpp = TimelineRenderer.clampZoom((span * 1.08) / Math.max(200, r.width - 140));
  const end = to + r.rightPadMs(mpp);
  useStore.getState().setView({ msPerPx: mpp, endTime: end, follow: Math.abs(to - now()) < 5000 && useStore.getState().view.cursor === null });
}

export function fitAll(): void {
  const st = displayedState();
  if (!st || st.firstEventAt === null) return;
  const cursor = useStore.getState().view.cursor;
  fitToRange(st.firstEventAt, cursor ?? Math.max(st.lastEventAt ?? now(), now()));
}

export function zoomBy(factor: number, anchorX?: number): void {
  const r = activeRenderer;
  const { view, setView } = useStore.getState();
  const mpp = TimelineRenderer.clampZoom(view.msPerPx * factor);
  if (!r) { setView({ msPerPx: mpp }); return; }
  if (view.follow) { setView({ msPerPx: mpp }); return; }
  const ax = anchorX ?? r.width / 2;
  const tAt = r.timeAt(ax);
  setView({ msPerPx: mpp, endTime: tAt + (r.width - ax) * mpp });
}

export function panBy(px: number): void {
  const r = activeRenderer;
  const { view, setView } = useStore.getState();
  const end = (view.follow && r ? r.currentEndTime() : view.endTime) + px * view.msPerPx;
  const liveEnd = now() + (r ? r.rightPadMs(view.msPerPx) : 0);
  if (end >= liveEnd && view.cursor === null) setView({ follow: true });
  else setView({ follow: false, endTime: Math.min(end, liveEnd + 3600_000) });
}

/** Enter historical mode at time t, keeping t in view. */
export function scrubTo(t: number): void {
  const r = activeRenderer;
  const { view, setView } = useStore.getState();
  const st = displayedState();
  const last = Math.max(now(), st?.lastEventAt ?? 0);
  if (t >= now() - 250) { useStore.getState().goLive(); return; }
  const width = r?.width ?? 1000;
  const curEnd = view.follow && r ? r.currentEndTime() : view.endTime;
  const curStart = curEnd - width * view.msPerPx;
  let endTime = curEnd;
  if (t < curStart + width * view.msPerPx * 0.08 || t > curEnd - width * view.msPerPx * 0.08) endTime = t + width * view.msPerPx * 0.35;
  setView({ cursor: Math.min(t, last), follow: false, endTime });
}

/** Move the historical cursor to the previous/next event (of the selected agent, if any). */
export function stepEvent(dir: 1 | -1): void {
  const st = useStore.getState();
  const d = st.activeWs ? wsData.get(st.activeWs) : undefined;
  if (!d?.log.size) return;
  const evs = d.log.events;
  const cur = st.view.cursor ?? now();
  const ok = (i: number) => evs[i].type !== 'context_updated' && (!st.selectedAgent || evs[i].agentId === st.selectedAgent);
  let i = d.log.countUntil(cur) - 1;
  if (dir === 1) { i++; while (i < evs.length && (eventTime(evs[i]) <= cur || !ok(i))) i++; }
  else { while (i >= 0 && (eventTime(evs[i]) >= cur || !ok(i))) i--; }
  if (i < 0 || i >= evs.length) return;
  scrubTo(eventTime(evs[i]));
  st.select(evs[i].agentId, evs[i].id);
}

function useRows(r: TimelineRenderer | null) {
  return useSyncExternalStore(
    (cb) => (r ? r.onRows(cb) : () => {}),
    () => (r ? r.rows : EMPTY),
  );
}
const EMPTY: never[] = [];

export function Timeline() {
  const hostRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const rulerRef = useRef<HTMLDivElement>(null);
  const [renderer, setRenderer] = useState<TimelineRenderer | null>(null);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const activeWs = useStore((s) => s.activeWs);
  const scrollY = useStore((s) => s.view.scrollY);
  const reduced = useStore((s) => s.settings.reducedMotion);
  useStore((s) => s.dataVersion);
  const selectedAgent = useStore((s) => s.selectedAgent);
  const workspaces = useStore((s) => s.workspaces);
  const wsNames = useMemo(() => (activeWs === ALL_WS ? new Map(workspaces.map((w) => [w.id, w.name])) : null), [activeWs, workspaces]);

  useEffect(() => {
    const r = new TimelineRenderer(hostRef.current!, bubbleRef.current!, rulerRef.current!);
    let alive = true;
    r.init().then(() => { if (alive) { activeRenderer = r; setRenderer(r); } });
    return () => { alive = false; activeRenderer = null; r.destroy(); };
  }, []);

  const rows = useRows(renderer);
  const state = displayedState();

  // Initial framing per workspace: follow live if recently active, else frame the latest activity.
  const framedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!renderer || !activeWs || framedFor.current === activeWs) return;
    const d = wsData.get(activeWs);
    if (!d?.loaded) return;
    framedFor.current = activeWs;
    const st = d.live;
    if (st.lastEventAt === null) return;
    const t = now();
    if (t - st.lastEventAt < 3 * 60_000) {
      useStore.getState().setView({ follow: true, msPerPx: DEFAULT_MS_PER_PX });
    } else {
      fitToRange(Math.max(st.firstEventAt ?? st.lastEventAt, st.lastEventAt - 30 * 60_000), st.lastEventAt);
      useStore.getState().setView({ follow: false });
    }
  });

  // -- pointer handling ------------------------------------------------------
  const drag = useRef<{ x: number; y: number; end: number; scrollY: number; moved: boolean } | null>(null);
  const local = (e: { clientX: number; clientY: number }) => {
    const rect = hostRef.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!renderer || e.button !== 0) return;
    const { view } = useStore.getState();
    drag.current = { x: e.clientX, y: e.clientY, end: view.follow ? renderer.currentEndTime() : view.endTime, scrollY: view.scrollY, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!renderer) return;
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) > 4) d.moved = true;
      if (d.moved) {
        const { view, setView } = useStore.getState();
        const end = d.end - dx * view.msPerPx;
        const liveEnd = now() + renderer.rightPadMs(view.msPerPx);
        const scroll = Math.max(0, Math.min(renderer.maxScrollY(), d.scrollY - dy));
        if (end >= liveEnd && view.cursor === null) setView({ follow: true, scrollY: scroll });
        else setView({ follow: false, endTime: end, scrollY: scroll });
        setHover(null);
        return;
      }
    }
    const p = local(e);
    const hit = renderer.hitTest(p.x, p.y);
    const info = renderer.describeHit(hit);
    setHover(info ? { ...info, x: p.x, y: p.y } : null);
    hostRef.current!.style.cursor = hit.kind === 'marker' || hit.kind === 'event' || hit.kind === 'sprite' || hit.kind === 'ruler' ? 'pointer' : 'grab';
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!renderer || !d || d.moved) return;
    const p = local(e);
    const hit = renderer.hitTest(p.x, p.y);
    const st = useStore.getState();
    if (hit.kind === 'marker' && hit.agentId) st.toggleExpanded(hit.agentId);
    else if (hit.kind === 'event' && hit.agentId) st.select(hit.agentId, hit.eventId ?? null);
    else if (hit.kind === 'sprite' && hit.agentId) { st.select(hit.agentId); void openAgentInPaseoFromSprite(hit.agentId); }
    else if (hit.kind === 'lane' && hit.agentId) st.select(hit.agentId);
    else if (hit.kind === 'ruler' && hit.time) scrubTo(hit.time);
  };

  // Wheel needs a non-passive listener to prevent page zoom on pinch.
  useEffect(() => {
    const el = hostRef.current;
    if (!el || !renderer) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) { zoomBy(Math.exp(e.deltaY * 0.01), e.clientX - rect.left); return; }
      const horizontal = e.shiftKey ? e.deltaY || e.deltaX : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
      if (horizontal) { panBy(horizontal); return; }
      const { view, setView } = useStore.getState();
      setView({ scrollY: Math.max(0, Math.min(renderer.maxScrollY(), view.scrollY + e.deltaY)) });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [renderer]);

  // Keep scroll in range when rows shrink.
  useEffect(() => {
    if (!renderer) return;
    const max = renderer.maxScrollY();
    if (scrollY > max) useStore.getState().setView({ scrollY: max });
  }, [rows.length, renderer, scrollY]);

  // Keep the selected lane in view (keyboard navigation).
  useEffect(() => {
    if (!renderer || !selectedAgent) return;
    const i = rows.findIndex((r) => r.agentId === selectedAgent);
    if (i < 0) return;
    const { view, setView } = useStore.getState();
    const top = i * LANE_H, bottom = top + LANE_H, viewH = renderer.height - RULER_H;
    if (top < view.scrollY) setView({ scrollY: top });
    else if (bottom > view.scrollY + viewH) setView({ scrollY: bottom - viewH });
  }, [selectedAgent, rows, renderer]);

  // Scrolling over the lane names moves the lanes too (Shift pans time).
  const onHeaderWheel = (e: React.WheelEvent) => {
    if (!renderer) return;
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { panBy(e.shiftKey ? e.deltaY || e.deltaX : e.deltaX); return; }
    const { view, setView } = useStore.getState();
    setView({ scrollY: Math.max(0, Math.min(renderer.maxScrollY(), view.scrollY + e.deltaY)) });
  };

  const headerW = useStore((s) => s.settings.laneHeaderW);
  const first = Math.max(0, Math.floor(scrollY / LANE_H) - 1);
  const visibleCount = Math.ceil((renderer?.height ?? 900) / LANE_H) + 2;
  const visibleRows = rows.slice(first, first + visibleCount);
  const desc = renderer?.descendants;
  const empty = !state || rows.length === 0;
  const [laneDrag, setLaneDrag] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  const listCount = state ? [...state.agents.values()].filter((a) => a.runtime === 'todo').length : 0;
  const agentCount = state ? state.agents.size - listCount : 0;

  return (
    <div className={`flex min-h-0 flex-1 ${reduced ? 'reduced-motion' : ''}`}>
      {/* Lane headers */}
      <div data-lane-column className="relative shrink-0 border-r border-line bg-panel" style={{ width: headerW }} onWheel={onHeaderWheel}>
        <ResizeHandle edge="right" width={headerW} limits={fitLimits('lanes', useStore.getState().settings)} label="Resize lane names"
          onChange={(n) => { if (n.width !== undefined) useStore.getState().setSettings({ laneHeaderW: n.width }); }} />
        <div className="absolute inset-0 overflow-hidden">
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 text-[11px] text-ink-faint" style={{ height: RULER_H }}>
          <span className="truncate">{rows.length} lane{rows.length === 1 ? '' : 's'}{state ? ` · ${agentCount} agents` : ''}</span>
          <span className="flex shrink-0 items-center gap-2">
            <ListsToggle count={listCount} />
            <ExpandAll />
          </span>
        </div>
        <VisibilityBar />
        <div className="absolute left-0 right-0" style={{ top: RULER_H, transform: `translateY(${first * LANE_H - scrollY}px)` }}
          onDragEnd={() => setLaneDrag(null)}>
          {visibleRows.map((row) => {
            const a = state?.agents.get(row.agentId);
            if (!a) return <div key={row.agentId} style={{ height: LANE_H }} />;
            const canDrop = !!laneDrag && laneDrag.id !== a.id && areSiblings(rows, laneDrag.id, a.id);
            return <LaneHeader key={row.agentId} a={a} depth={row.depth} hasChildren={row.hasChildren} expanded={row.expanded} desc={desc?.get(a.id)} selected={selectedAgent === a.id}
              wsLabel={wsNames && row.depth === 0 && a.runtime !== 'todo' ? wsNames.get(a.workspaceId) ?? a.workspaceId : undefined}
              drag={{
                dragging: laneDrag?.id === a.id,
                dropMark: canDrop && laneDrag!.over === a.id ? (laneDrag!.after ? 'after' : 'before') : null,
                onStart: () => setLaneDrag({ id: a.id, over: null, after: false }),
                onOver: (after) => { if (laneDrag && laneDrag.id !== a.id && areSiblings(rows, laneDrag.id, a.id)) setLaneDrag({ ...laneDrag, over: a.id, after }); return canDrop; },
                onDrop: () => { if (laneDrag && canDrop) dropLane(rows, laneDrag.id, a.id, laneDrag.after); setLaneDrag(null); },
              }} />;
          })}
        </div>
        </div>
      </div>

      {/* Canvas */}
      <div
        ref={hostRef}
        className="relative min-w-0 flex-1 touch-none select-none overflow-hidden"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => setHover(null)}
        aria-label="Agent execution timeline"
        role="application"
      >
        <div ref={rulerRef} className="pointer-events-none absolute inset-x-0 top-0" style={{ height: RULER_H }} />
        <div ref={bubbleRef} className="pointer-events-none absolute inset-0 overflow-hidden" style={{ clipPath: `inset(${RULER_H}px 0 0 0)` }} />
        {hover && (
          <div className={`pointer-events-none absolute z-20 rounded-xl border border-line bg-white/95 px-3 py-2 text-[12px] shadow-lift backdrop-blur ${hover.wide ? 'w-max max-w-[360px]' : 'max-w-xs'}`}
            style={{ left: Math.max(4, Math.min(hover.x + 14, (renderer?.width ?? 800) - (hover.wide ? 370 : 260))), top: hover.y + 16 }}>
            <div className="font-bold text-ink">{hover.title}</div>
            {hover.body && <div className={`whitespace-pre-line ${hover.wide ? 'mt-0.5 leading-snug text-ink' : 'text-ink-muted'}`}>{hover.body}</div>}
            {hover.meta && <div className="mt-1 text-[11px] text-ink-faint">{hover.meta}</div>}
          </div>
        )}
        {empty && <EmptyTimeline />}
        {renderer && <LaneScrollbar renderer={renderer} rows={rows.length} scrollY={scrollY} />}
      </div>
    </div>
  );
}

function ExpandAll() {
  useStore((s) => s.dataVersion);
  const st = displayedState();
  if (!st) return null;
  const parents = [...st.agents.values()].filter((a) => a.childIds.length > 0).map((a) => a.id);
  if (!parents.length) return null;
  const { setExpanded } = useStore.getState();
  return (
    <span className="flex gap-2">
      <button className="hover:text-ink" onClick={() => setExpanded(parents, true)} title="Expand every subagent tree">Expand all</button>
      <button className="hover:text-ink" onClick={() => setExpanded(parents, false)} title="Collapse every subagent tree">Collapse</button>
    </span>
  );
}

function EmptyTimeline() {
  const ws = useStore((s) => s.workspaces.find((w) => w.id === s.activeWs));
  const inAll = useStore((s) => s.activeWs === ALL_WS);
  const filtered = useStore((s) => s.settings.laneFilter !== 'all' || (inAll && (s.settings.allWorkspace !== 'all' || s.settings.allRuntime !== 'all')));
  const loaded = useStore((s) => (s.activeWs ? wsData.get(s.activeWs)?.loaded : false));
  useStore((s) => s.dataVersion);
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
      <div className="max-w-sm text-center text-ink-muted">
        <div className="display mb-1 text-[15px] text-ink">{loaded === false ? 'Loading history…' : filtered ? 'No agents match the current filters' : inAll ? 'No agents yet' : 'No agents in this workspace yet'}</div>
        {loaded !== false && !filtered && !inAll && (
          <p className="text-[12.5px]">
            {ws?.directory ? <>Sessions started in <span className="text-ink">{ws.directory}</span> appear here automatically. </> : null}
            Use <span className="text-ink">Launch agent</span> to start one, or POST events to <code className="text-ink">/api/events</code>.
          </p>
        )}
      </div>
    </div>
  );
}

interface LaneDrag {
  dragging: boolean;
  dropMark: 'before' | 'after' | null;
  onStart: () => void;
  /** Returns whether this lane accepts the drop. */
  onOver: (after: boolean) => boolean;
  onDrop: () => void;
}

function LaneHeader({ a, depth, hasChildren, expanded, desc, selected, wsLabel, drag }: { a: AgentState; depth: number; hasChildren: boolean; expanded: boolean; desc?: DescendantStats; selected: boolean; wsLabel?: string; drag?: LaneDrag }) {
  const isList = a.runtime === 'todo';
  const { toggleExpanded, select, setHidden } = useStore.getState();
  const [renaming, setRenaming] = useState(false);
  const hidden = useStore((s) => !!s.hiddenAgents[a.id]);
  const archived = useStore((s) => !!s.archivedAgents[a.id]);
  const ratio = contextRatio(a);
  const tone = contextTone(ratio);
  const t = now();
  const stale = !isList && !TERMINAL_STATUSES.has(a.status) && a.status !== 'idle' && t - a.lastEventAt > 5 * 60_000;
  const tasks = isList ? todoCounts(a.todo?.items) : null;
  const urg = isList ? listUrgency(a.todo?.items, useStore.getState().view.cursor ?? t) : null;
  const sprite = useSprite(a.id, a.sprite);
  const avatar = useMemo(() => spriteDataUrl(sprite, a.status === 'failed' ? 'fail' : isList && a.status === 'completed' ? 'cheer' : 'stand', 26), [sprite, a.status, isList]);
  const tk = a.tokens;
  const ctxTitle = [
    `Current context: ${tk.contextTokens === null ? 'not exposed' : `${fmtInt(tk.contextTokens)} tokens`}${tk.contextSource ? ` (${PROVENANCE_LABEL[tk.contextSource]})` : ''}`,
    `Context window: ${tk.contextMax === null ? 'unknown' : fmtInt(tk.contextMax)}${tk.contextMaxSource ? ` (${PROVENANCE_LABEL[tk.contextMaxSource]})` : ''}`,
    tk.cumulativeInputTokens !== null || tk.cumulativeOutputTokens !== null
      ? `Lifetime (cumulative, not context): in ${fmtTokens(tk.cumulativeInputTokens)} · cache read ${fmtTokens(tk.cumulativeCacheReadTokens)} · cache write ${fmtTokens(tk.cumulativeCacheWriteTokens)} · out ${fmtTokens(tk.cumulativeOutputTokens)}`
      : 'Lifetime tokens: not exposed',
    tk.compactions ? `Compacted ${tk.compactions}×` : '',
  ].filter(Boolean).join('\n');
  const barColor = tone === 'critical' ? '#e0464e' : tone === 'warn' ? '#f0901d' : '#2f6fed';
  const descDots = desc && desc.total > 0 ? Object.entries(desc.byStatus).filter(([, n]) => n) as [keyof typeof STATUS_COLOR, number][] : [];

  return (
    <div
      className={`group relative flex cursor-pointer flex-col justify-center gap-[3px] border-b border-line pr-3 ${selected ? 'bg-[#eef3ff]' : 'hover:bg-hover'} ${hidden || archived ? 'opacity-55' : ''} ${drag?.dragging ? 'opacity-40' : ''}`}
      style={{ height: LANE_H, paddingLeft: 8 + depth * 14 }}
      onClick={() => select(a.id)}
      draggable={!!drag && !renaming}
      onDragStart={drag && ((e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', nameOf(a)); drag.onStart(); })}
      onDragOver={drag && ((e) => {
        const r = e.currentTarget.getBoundingClientRect();
        if (drag.onOver(e.clientY > r.top + r.height / 2)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
      })}
      onDrop={drag && ((e) => { e.preventDefault(); drag.onDrop(); })}
    >
      {drag?.dropMark && <span className={`pointer-events-none absolute right-1 left-1 z-10 h-[3px] rounded-full bg-st-running ${drag.dropMark === 'before' ? '-top-[2px]' : '-bottom-[2px]'}`} />}
      {drag && (
        <span className="pointer-events-none absolute top-1/2 left-0.5 hidden -translate-y-1/2 text-ink-faint group-hover:block" aria-hidden title="Drag to reorder">
          <svg width="6" height="12" viewBox="0 0 6 12" fill="currentColor"><circle cx="1.5" cy="1.5" r="1.1" /><circle cx="4.5" cy="1.5" r="1.1" /><circle cx="1.5" cy="6" r="1.1" /><circle cx="4.5" cy="6" r="1.1" /><circle cx="1.5" cy="10.5" r="1.1" /><circle cx="4.5" cy="10.5" r="1.1" /></svg>
        </span>
      )}
      {depth > 0 && <span className="absolute top-0 bottom-0 border-l border-line-strong" style={{ left: depth * 14 - 2 }} />}
      <div className="flex min-w-0 items-center gap-1.5">
        {hasChildren ? (
          <button
            className="-ml-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-md text-ink-muted hover:bg-chip-strong hover:text-ink"
            onClick={(e) => { e.stopPropagation(); toggleExpanded(a.id); }}
            aria-expanded={expanded}
            aria-label={`${expanded ? 'Collapse' : 'Expand'} subagents of ${nameOf(a)}`}
          >
            <svg width="8" height="8" viewBox="0 0 8 8" className={`transition-transform ${expanded ? 'rotate-90' : ''}`}><path d="M2 1 L6 4 L2 7 Z" fill="currentColor" /></svg>
          </button>
        ) : <span className="w-3 shrink-0" />}
        <MessageHover a={a}>
          <img src={avatar} width={26} height={26} alt="" className="h-[26px] w-[26px] object-contain" style={{ opacity: a.status === 'cancelled' ? 0.5 : 1 }} />
        </MessageHover>
        <span className="min-w-0 truncate" onDoubleClick={(e) => { e.stopPropagation(); setRenaming(true); }}>
          <EditableName a={a} editing={renaming} onEditingChange={setRenaming} className="display block w-full truncate text-[13.5px] text-ink"
            title={`${a.task ?? nameOf(a)}\nDouble-click to rename`} />
        </span>
        {archived && <span className="shrink-0 rounded-full bg-chip px-1.5 py-px text-[10px] font-semibold text-ink-muted">Archived</span>}
        {isList && <span className="ml-auto shrink-0 rounded-full bg-[#fff4e3] px-2 py-px text-[10.5px] font-semibold text-[#9a5a00]" title="To-do list">List</span>}
        {wsLabel && <span className="ml-auto max-w-[96px] shrink-0 truncate rounded-full bg-chip px-2 py-px text-[10.5px] font-semibold text-ink-muted" title={`Workspace: ${wsLabel}`}>{wsLabel}</span>}
        <button
          className={`${wsLabel || isList ? '' : 'ml-auto'} shrink-0 rounded-md p-0.5 text-ink-faint hover:bg-chip hover:text-ink ${hidden ? '' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'}`}
          onClick={(e) => { e.stopPropagation(); setHidden(a.id, !hidden); }}
          title={hidden ? 'Show this agent in the lanes' : 'Hide this agent from the lanes (view only)'}
          aria-label={hidden ? `Show ${nameOf(a)}` : `Hide ${nameOf(a)}`}
          aria-pressed={hidden}
        ><EyeIcon off={hidden} /></button>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 pl-[22px] text-[11px]">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: urg ? URGENCY_COLOR[urg.level] : STATUS_COLOR[a.status] }} />
        <span className="shrink-0 text-ink-muted">{statusDetail(a)}</span>
        {urg && (
          <span className="min-w-0 truncate font-semibold" style={{ color: urg.level === 'soon' ? '#8a6400' : URGENCY_COLOR[urg.level] }}
            title={`${URGENCY_LABEL[urg.level]}: ${urg.text} (${new Date(urg.dueAt).toLocaleString()})${urg.count > 1 ? ` · ${urg.count} tasks have deadlines` : ''}`}>
            · {urg.text.length > 18 ? `${urg.text.slice(0, 17)}…` : urg.text} {fmtDue(urg.dueAt, useStore.getState().view.cursor ?? t)}
          </span>
        )}
        {stale && <span className="shrink-0 text-st-blocked" title="No events for over 5 minutes">· quiet {Math.round((t - a.lastEventAt) / 60_000)}m</span>}
        {hasChildren && !expanded && desc && (
          <span className="ml-auto flex shrink-0 items-center gap-1 text-ink-faint" title={descDots.map(([s, n]) => `${n} ${STATUS_LABEL[s]}`).join(', ')}>
            {desc.total} sub
            {descDots.slice(0, 4).map(([s, n]) => (
              <span key={s} className="flex items-center gap-0.5"><span className="h-1.5 w-1.5 rounded-full" style={{ background: STATUS_COLOR[s] }} />{n}</span>
            ))}
          </span>
        )}
      </div>
      {tasks ? (
        <div className="flex items-center gap-2 pl-[22px]" title={`${tasks.done} of ${tasks.open + tasks.done} tasks done`}>
          <div className="h-[5px] min-w-0 flex-1 overflow-hidden rounded-full bg-sunk">
            {tasks.open + tasks.done > 0 && <div className="h-full rounded-full" style={{ width: `${(tasks.done / (tasks.open + tasks.done)) * 100}%`, background: urg ? URGENCY_COLOR[urg.level] : '#1f9d63' }} />}
          </div>
          <span className="tabular shrink-0 text-[10.5px] text-ink-faint">{tasks.done}/{tasks.open + tasks.done} done</span>
        </div>
      ) : (
      <div className="flex items-center gap-2 pl-[22px]" title={ctxTitle}>
        <div className="h-[5px] min-w-0 flex-1 overflow-hidden rounded-full bg-sunk">
          {ratio !== null && <div className="h-full rounded-full" style={{ width: `${Math.min(100, ratio * 100)}%`, background: barColor }} />}
        </div>
        <span className={`tabular shrink-0 text-[10.5px] ${tone === 'critical' ? 'text-st-failed' : tone === 'warn' ? 'text-[#c76a00]' : 'text-ink-faint'}`}>
          {tk.contextTokens === null ? 'context n/a' : `${fmtTokens(tk.contextTokens)} / ${tk.contextMax ? fmtTokens(tk.contextMax) : '?'}${ratio !== null ? ` · ${(ratio * 100).toFixed(1)}%` : ''}`}
        </span>
      </div>
      )}
    </div>
  );
}

/** Show or hide to-do list lanes in every timeline. */
function ListsToggle({ count }: { count: number }) {
  const on = useStore((s) => s.settings.showLists);
  const hasLists = useStore((s) => s.workspaces.some((w) => w.kind === 'todo' && !w.archived));
  if (!hasLists) return null;
  return (
    <button onClick={() => useStore.getState().setSettings({ showLists: !on })} aria-pressed={on}
      title={on ? 'Hide to-do list lanes' : 'Show to-do lists as lanes next to the agents'}
      className={`rounded-full px-1.5 font-semibold ${on ? 'bg-[#fff4e3] text-[#9a5a00]' : 'text-ink-faint hover:text-ink'}`}>
      Lists{on && count ? ` ${count}` : ''}
    </button>
  );
}

export function EyeIcon({ off }: { off?: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden>
      <path d="M2 10s3-5.5 8-5.5S18 10 18 10s-3 5.5-8 5.5S2 10 2 10z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <circle cx="10" cy="10" r="2.4" stroke="currentColor" strokeWidth="1.6" />
      {off && <path d="M3.5 3.5l13 13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
    </svg>
  );
}

/** "N hidden · N archived" with show/hide toggles for the current view. */
function VisibilityBar() {
  useStore((s) => s.dataVersion);
  const hiddenMap = useStore((s) => s.hiddenAgents);
  const archivedMap = useStore((s) => s.archivedAgents);
  const showHidden = useStore((s) => s.settings.showHiddenAgents);
  const showArchived = useStore((s) => s.settings.showArchivedAgents);
  const state = displayedState();
  if (!state) return null;
  let hidden = 0, archived = 0;
  for (const id of state.agents.keys()) { if (hiddenMap[id]) hidden++; if (archivedMap[id]) archived++; }
  if (!hidden && !archived) return null;
  const set = useStore.getState().setSettings;
  const chip = (on: boolean, label: string, onClick: () => void) => (
    <button onClick={onClick} aria-pressed={on}
      className={`rounded-full px-2 py-0.5 font-semibold ${on ? 'bg-ink text-white' : 'bg-chip text-ink-muted hover:bg-chip-strong'}`}>{label}</button>
  );
  return (
    <div className="absolute inset-x-0 bottom-0 z-10 flex items-center gap-1.5 border-t border-line bg-white/95 px-3 py-1.5 text-[11px] backdrop-blur">
      <span className="text-ink-faint">Not shown:</span>
      {hidden > 0 && chip(showHidden, `${hidden} hidden`, () => set({ showHiddenAgents: !showHidden }))}
      {archived > 0 && chip(showArchived, `${archived} archived`, () => set({ showArchivedAgents: !showArchived }))}
      {hidden > 0 && showHidden && (
        <button className="ml-auto font-semibold text-ink-muted hover:text-ink hover:underline" onClick={() => {
          const st = useStore.getState();
          const next = { ...st.hiddenAgents };
          for (const id of state.agents.keys()) delete next[id];
          useStore.setState({ hiddenAgents: next });
        }}>Unhide all</button>
      )}
    </div>
  );
}

/** Slim, draggable vertical scrollbar for the lanes (shown only when they overflow). */
function LaneScrollbar({ renderer, rows, scrollY }: { renderer: TimelineRenderer; rows: number; scrollY: number }) {
  const drag = useRef<{ y: number; scroll: number } | null>(null);
  const viewH = Math.max(1, renderer.height - RULER_H);
  const contentH = rows * LANE_H + 8;
  if (contentH <= viewH + 1) return null;
  const trackH = viewH - 8;
  const thumbH = Math.max(28, (viewH / contentH) * trackH);
  const max = renderer.maxScrollY();
  const top = RULER_H + 4 + (max ? (scrollY / max) * (trackH - thumbH) : 0);
  const setScroll = (v: number) => useStore.getState().setView({ scrollY: Math.max(0, Math.min(max, v)) });
  return (
    <div className="absolute right-0.5 z-10 w-2.5" style={{ top: RULER_H + 4, height: trackH }}
      onPointerDown={(e) => {
        e.stopPropagation();
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const y = e.clientY - rect.top;
        if (y < top - RULER_H - 4 || y > top - RULER_H - 4 + thumbH) setScroll(((y - thumbH / 2) / (trackH - thumbH)) * max);
      }}>
      <div
        className="absolute right-0 w-1.5 cursor-grab rounded-full bg-[#c4cad8] hover:w-2 hover:bg-[#a9b1c4] active:cursor-grabbing"
        style={{ top: top - RULER_H - 4, height: thumbH }}
        role="scrollbar" aria-orientation="vertical" aria-valuemin={0} aria-valuemax={Math.round(max)} aria-valuenow={Math.round(scrollY)} aria-label="Scroll lanes"
        onPointerDown={(e) => { e.stopPropagation(); drag.current = { y: e.clientY, scroll: scrollY }; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => { const d = drag.current; if (d) setScroll(d.scroll + ((e.clientY - d.y) / (trackH - thumbH)) * max); }}
        onPointerUp={() => { drag.current = null; }}
      />
    </div>
  );
}

/**
 * Hover card with the agent's latest message, matching the timeline's sprite hover.
 * Rendered in a portal because the lane list is clipped and transformed.
 */
function MessageHover({ a, children }: { a: AgentState; children: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const cursor = useStore((s) => s.view.cursor);
  const name = useStore((s) => s.aliases[a.id]) ?? a.name;
  // Open just past the lane column so the lane's own name stays visible.
  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    const col = ref.current?.closest('[data-lane-column]')?.getBoundingClientRect();
    if (r) setPos({ x: (col?.right ?? r.right) + 10, y: r.top - 6 });
  };
  let card: React.ReactNode = null;
  if (pos) {
    const state = displayedState();
    const msg = state ? latestAgentMessage(state, a.eventIds) : null;
    const at = msg ? eventTime(msg.event) : 0;
    card = createPortal(
      <div role="tooltip" className="pointer-events-none fixed z-50 w-max max-w-[360px] rounded-xl border border-line bg-white/95 px-3 py-2 text-[12px] shadow-lift backdrop-blur"
        style={{ left: Math.min(pos.x, window.innerWidth - 370), top: Math.min(pos.y, window.innerHeight - 160) }}>
        <div className="font-bold text-ink">{name}</div>
        <div className="mt-0.5 leading-snug text-ink">{msg ? msg.text : 'No messages from this agent yet'}</div>
        {msg && <div className="mt-1 text-[11px] text-ink-faint">{fmtAgo(at, cursor ?? now())} · {fmtClock(at)}</div>}
        {(() => {
          const u = a.runtime === 'todo' ? listUrgency(a.todo?.items, cursor ?? now()) : null;
          return u && (
            <div className="mt-1.5 flex items-center gap-1.5 border-t border-line pt-1.5 text-[11.5px] font-semibold" style={{ color: u.level === 'soon' ? '#8a6400' : URGENCY_COLOR[u.level] }}>
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: URGENCY_COLOR[u.level] }} />
              Next: {u.text} · {fmtDue(u.dueAt, cursor ?? now())}
            </div>
          );
        })()}
      </div>,
      document.body,
    );
  }
  return (
    <span ref={ref} className="-my-1 flex shrink-0 cursor-pointer" onMouseEnter={show} onMouseLeave={() => setPos(null)}
      onDoubleClick={(e) => { e.stopPropagation(); void openAgentInPaseoFromSprite(a.id, true); }}>
      {children}
      {card}
    </span>
  );
}
