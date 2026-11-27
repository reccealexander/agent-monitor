/**
 * Imperative PixiJS renderer for the execution timeline.
 *
 * Geometry is a pure function of (event timestamps, viewport): x = W − (endTime − t) / msPerPx.
 * A sprite stands at the timestamp of its agent's latest observable event and
 * walks (in time-space) to the next one when it arrives — it never advances just
 * because wall-clock time passed. Only lanes inside the viewport are drawn.
 */
import { Application, Container, Graphics, Sprite } from 'pixi.js';
import type { AgentEvent, AgentState, ProjectedState } from '../../../shared/types.ts';
import { TERMINAL_STATUSES, TODO_RUNTIME, type TodoUpdatedPayload } from '../../../shared/types.ts';
import { flattenLanes, computeDescendantStats, eventTime, type LaneRow, type DescendantStats } from '../../../shared/projection.ts';
import { ALL_WS, displayedState, laneOrderMap, now, useStore, type BubbleDetail, type LaneFilter } from '../state/store.ts';
import { ACTIVITY_COLOR, STATUS_COLOR, hexToNum, fmtAgo, fmtClock } from '../lib/format.ts';
import { SPRITE_TEX, iconTexture, poseTextures, shadowTexture, type Icon, type Pose, type SpriteIdentity } from './sprites.ts';
import { spriteOf } from '../lib/sprite.ts';
import { URGENCY_COLOR, listUrgency, urgencyOf } from '../lib/urgency.ts';
import { latestAgentMessage } from '../lib/messages.ts';

export const LANE_H = 76;
export const RULER_H = 28;
const TRACK_Y = 60;
/** Displayed sprite height (CSS px) for root and nested agents. */
const SPRITE_D = 38, SPRITE_D_CHILD = 32;
const MIN_MS_PER_PX = 2;
const MAX_MS_PER_PX = 240_000;
const RIGHT_PAD_PX = 110;

const C = {
  laneA: 0xffffff, laneB: 0xfbfcfe, laneChild: 0xf7f8fc, laneSel: 0xeef3ff, laneLine: 0xeef0f5, ruler: 0xffffff, rulerTick: 0xd5d9e3,
  grid: 0xf1f3f7, trace: 0xcfd4e0, now: 0x2f6fed, cursor: 0xe39b00, connector: 0xbfc5d6, future: 0xf3f4f8,
  tool: 0xf2b347, toolErr: 0xe0464e, toolDenied: 0xea6a1f, msg: 0xa3a9bc, reason: 0x7c5ce6, user: 0x1c2030, approval: 0xf2b400,
  error: 0xe0464e, compact: 0x9b7cf0, checkpoint: 0x14a3bd, todoAdd: 0x2f6fed, todoDone: 0x1f9d63, todoGone: 0xa3a9bc, marker: 0xffffff, markerOpen: 0xeef3ff, markerLine: 0xd5d9e3, markerLineOpen: 0x2f6fed,
};

// ---------------------------------------------------------------------------
// Bubbles
// ---------------------------------------------------------------------------

const BUBBLE_TYPES: Record<BubbleDetail, Set<string>> = {
  minimal: new Set(['approval_requested', 'agent_failed', 'agent_completed', 'agent_cancelled', 'agent_blocked', 'context_compacted', 'subagent_spawned', 'error_encountered', 'todo_updated']),
  normal: new Set(['approval_requested', 'agent_failed', 'agent_completed', 'agent_cancelled', 'agent_blocked', 'context_compacted', 'subagent_spawned', 'error_encountered',
    'tool_started', 'message_emitted', 'checkpoint_created', 'agent_started', 'approval_resolved', 'agent_paused', 'agent_resumed', 'agent_unblocked', 'agent_idle', 'todo_updated']),
  verbose: new Set(['approval_requested', 'agent_failed', 'agent_completed', 'agent_cancelled', 'agent_blocked', 'context_compacted', 'subagent_spawned', 'error_encountered',
    'tool_started', 'tool_completed', 'message_emitted', 'checkpoint_created', 'agent_started', 'approval_resolved', 'agent_paused', 'agent_resumed', 'agent_unblocked', 'agent_idle', 'todo_updated']),
};
const PRIORITY: Partial<Record<string, number>> = { approval_requested: 5, agent_failed: 5, agent_blocked: 4, error_encountered: 3, agent_completed: 3, subagent_spawned: 2, context_compacted: 2 };
const BUBBLE_MS = 5200;
const BUBBLE_DWELL_MS = 850;

function toneFor(e: AgentEvent | null, a: AgentState): string {
  if (a.status === 'waiting_approval') return 'approval';
  if (!e) return a.status === 'blocked' ? 'blocked' : a.status === 'failed' ? 'failed' : '';
  if (e.type === 'approval_requested') return 'approval';
  if (e.type === 'agent_failed' || e.type === 'error_encountered') return 'failed';
  if (e.type === 'tool_completed' && (e.payload as { status?: string })?.status !== 'ok') return 'failed';
  if (e.type === 'agent_blocked') return 'blocked';
  if (e.type === 'agent_completed' || e.type === 'checkpoint_created') return 'done';
  if (e.type === 'todo_updated') { const op = (e.payload as { op?: string })?.op; return op === 'done' || op === 'clear' ? 'done' : op === 'remove' ? 'quiet' : ''; }
  if (e.type === 'message_emitted' && (e.payload as { kind?: string })?.kind === 'reasoning_summary') return 'quiet';
  if (e.type === 'agent_idle' || e.type === 'agent_paused') return 'quiet';
  return '';
}

interface BubbleRec { el: HTMLDivElement; text: HTMLSpanElement; more: HTMLSpanElement; eventId: string | null; shownAt: number; key: string; width: number }

// ---------------------------------------------------------------------------
// Sprites
// ---------------------------------------------------------------------------

interface SpriteRec {
  root: Container;
  shadow: Sprite;
  body: Sprite;
  detail: Sprite;
  icon: Sprite;
  shownTime: number | null;
  identity: SpriteIdentity;
  lastPose: Pose | null;
}

export interface Hit { kind: 'marker' | 'event' | 'sprite' | 'lane' | 'ruler'; agentId?: string; eventId?: string; groupKey?: string; time?: number }
export interface HoverInfo { x: number; y: number; title: string; body?: string; meta?: string; wide?: boolean }

type RowsListener = () => void;

export class TimelineRenderer {
  app = new Application();
  private ready = false;
  private destroyed = false;
  private bg = new Graphics();
  private tracks = new Graphics();
  private overlay = new Graphics();
  private spriteLayer = new Container();
  private sprites = new Map<string, SpriteRec>();
  private bubbles = new Map<string, BubbleRec>();
  private rulerLabels: HTMLDivElement[] = [];
  private markerHits: { x0: number; x1: number; y0: number; y1: number; agentId: string; groupKey: string }[] = [];
  private tickHits: { x: number; y: number; eventId: string; agentId: string }[] = [];
  private lastFrame = performance.now();
  private lastStateRef: ProjectedState | null = null;
  private lastApplied = -1;
  private lastExpandedRef: unknown = null;
  private lastFilterKey: string | null = null;
  private lastHiddenRef: unknown = null;
  private lastArchivedRef: unknown = null;
  private lastOrderRef: unknown = null;
  private lastWorkspacesRef: unknown = null;
  private lastWs: string | null = null;
  rows: LaneRow[] = [];
  descendants = new Map<string, DescendantStats>();
  private rowsListeners = new Set<RowsListener>();
  width = 0;
  height = 0;
  endTime = Date.now();

  constructor(private host: HTMLElement, private bubbleLayer: HTMLElement, private rulerLayer: HTMLElement) {}

  async init(): Promise<void> {
    await this.app.init({
      resizeTo: this.host, backgroundAlpha: 0, antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2), autoDensity: true,
    });
    if (this.destroyed) { this.app.destroy(true); return; }
    this.host.prepend(this.app.canvas);
    this.app.canvas.style.position = 'absolute';
    this.app.canvas.style.inset = '0';
    this.app.stage.addChild(this.bg, this.tracks, this.spriteLayer, this.overlay);
    this.app.ticker.add(() => this.frame());
    // Pixi only follows window resizes; panels resizing also changes the host size.
    this.resizeObs = new ResizeObserver(() => { if (!this.destroyed) this.app.resize(); });
    this.resizeObs.observe(this.host);
    this.ready = true;
  }

  private resizeObs: ResizeObserver | null = null;

  destroy(): void {
    this.destroyed = true;
    this.resizeObs?.disconnect();
    if (this.ready) this.app.destroy(true, { children: true });
    this.bubbleLayer.innerHTML = '';
    this.rulerLayer.innerHTML = '';
  }

  onRows(fn: RowsListener): () => void {
    this.rowsListeners.add(fn);
    return () => this.rowsListeners.delete(fn);
  }

  // -- coordinate helpers ---------------------------------------------------

  x(t: number, msPerPx: number): number {
    return this.width - (this.endTime - t) / msPerPx;
  }
  timeAt(x: number): number {
    return this.endTime - (this.width - x) * useStore.getState().view.msPerPx;
  }
  /** End time the viewport currently shows (resolves follow mode). */
  currentEndTime(): number { return this.endTime; }
  rightPadMs(msPerPx: number): number { return RIGHT_PAD_PX * msPerPx; }
  maxScrollY(): number { return Math.max(0, this.rows.length * LANE_H - (this.height - RULER_H) + 40); }

  static clampZoom(v: number): number { return Math.min(MAX_MS_PER_PX, Math.max(MIN_MS_PER_PX, v)); }

  // -- frame ----------------------------------------------------------------

  private frame(): void {
    const t0 = performance.now();
    const dt = Math.min(64, t0 - this.lastFrame);
    this.lastFrame = t0;
    // app.screen is in CSS pixels regardless of devicePixelRatio.
    this.width = this.app.screen.width;
    this.height = this.app.screen.height;
    const st = useStore.getState();
    const { view, settings } = st;
    const state = displayedState();
    const tNow = now();
    if (st.activeWs !== this.lastWs) { this.resetSprites(); this.lastWs = st.activeWs; }

    this.endTime = view.follow ? tNow + this.rightPadMs(view.msPerPx) : view.endTime;
    const head = view.cursor ?? tNow;
    this.updateRows(state, st.expanded[st.activeWs ?? ''], laneFilterKey(st.activeWs, settings), settings, tNow, st.hiddenAgents, st.archivedAgents, st.laneOrder, st.workspaces);

    const bg = this.bg, tr = this.tracks, ov = this.overlay;
    bg.clear(); tr.clear(); ov.clear();
    this.markerHits = [];
    this.tickHits = [];
    const mpp = view.msPerPx;
    const W = this.width, H = this.height;

    // Ruler + vertical grid
    bg.rect(0, 0, W, RULER_H).fill(C.ruler);
    bg.rect(0, RULER_H - 1, W, 1).fill(C.laneLine);
    const step = rulerStep(mpp);
    const firstTick = Math.ceil(this.timeAt(0) / step) * step;
    let li = 0;
    for (let t = firstTick; t <= this.endTime; t += step) {
      const x = Math.round(this.x(t, mpp)) + 0.5;
      bg.moveTo(x, RULER_H - 7).lineTo(x, RULER_H).stroke({ width: 1, color: C.rulerTick });
      const label = this.rulerLabel(li++);
      label.textContent = fmtRuler(t, step);
      label.style.transform = `translate(${x + 4}px, 5px)`;
      label.style.display = '';
    }
    for (; li < this.rulerLabels.length; li++) this.rulerLabels[li].style.display = 'none';

    if (!state) { this.hideAll(); return; }

    const first = Math.max(0, Math.floor(view.scrollY / LANE_H));
    const last = Math.min(this.rows.length - 1, Math.ceil((view.scrollY + H - RULER_H) / LANE_H));
    const rowY = (i: number) => RULER_H + i * LANE_H - view.scrollY;
    const tMin = this.timeAt(-20), tMax = this.endTime;
    const visibleAgents = new Set<string>();

    for (let i = first; i <= last; i++) {
      const row = this.rows[i];
      const a = state.agents.get(row.agentId);
      if (!a) continue;
      const y0 = rowY(i);
      const selected = st.selectedAgent === a.id;
      bg.rect(0, y0, W, LANE_H).fill(selected ? C.laneSel : row.depth > 0 ? C.laneChild : i % 2 ? C.laneB : C.laneA);
      bg.rect(0, y0 + LANE_H - 1, W, 1).fill({ color: C.laneLine });
      if (row.depth > 0) bg.rect(0, y0, 2 + row.depth, LANE_H).fill({ color: C.connector, alpha: 0.5 });
      for (let t = firstTick; t <= this.endTime; t += step) {
        const x = Math.round(this.x(t, mpp)) + 0.5;
        bg.moveTo(x, y0).lineTo(x, y0 + LANE_H - 1).stroke({ width: 1, color: C.grid });
      }
      this.drawAgent(a, row, y0, head, mpp, tMin, tMax, state, selected);
      visibleAgents.add(a.id);
    }

    // Connectors: parent spawn marker → child lane start (drawn across lanes).
    for (let i = 0; i < this.rows.length; i++) {
      const row = this.rows[i];
      if (row.parentRow < 0) continue;
      const pr = row.parentRow;
      if ((i < first && pr < first) || (i > last && pr > last)) continue;
      const child = state.agents.get(row.agentId);
      const parent = state.agents.get(this.rows[pr].agentId);
      if (!child || !parent) continue;
      const group = parent.spawns.find((g) => g.childIds.includes(child.id));
      const xs = this.x(group ? group.at : child.startedAt, mpp);
      const xc = this.x(child.startedAt, mpp);
      const ys = rowY(pr) + TRACK_Y + 8, yc = rowY(i) + TRACK_Y;
      tr.moveTo(xs, ys).lineTo(xs, yc - 4).quadraticCurveTo(xs, yc, xs + 4, yc).lineTo(Math.max(xs + 4, xc), yc)
        .stroke({ width: 1.5, color: C.connector });
    }

    // Future shading (historical cursor) and now line.
    const xHead = this.x(head, mpp);
    if (view.cursor !== null) {
      if (xHead < W) ov.rect(xHead, RULER_H, W - xHead, H - RULER_H).fill({ color: C.future, alpha: 0.7 });
      ov.rect(xHead - 1, 0, 2, H).fill({ color: C.cursor });
      ov.circle(xHead, 5, 4.5).fill({ color: C.cursor });
      const xn = this.x(tNow, mpp);
      if (xn > 0 && xn < W) ov.rect(xn, 0, 1, H).fill({ color: C.now, alpha: 0.35 });
    } else {
      ov.rect(xHead - 0.5, 0, 1.5, H).fill({ color: C.now, alpha: 0.5 });
      ov.circle(xHead + 0.25, 5, 4).fill({ color: C.now });
    }

    this.updateSprites(state, visibleAgents, rowY, head, mpp, dt, settings.reducedMotion, t0);
    this.updateBubbles(state, visibleAgents, rowY, head, mpp, settings.bubbleDetail, t0);
  }

  private rulerLabel(i: number): HTMLDivElement {
    let el = this.rulerLabels[i];
    if (!el) {
      el = document.createElement('div');
      el.className = 'absolute left-0 top-0 text-[10.5px] text-ink-faint tabular pointer-events-none select-none';
      this.rulerLayer.appendChild(el);
      this.rulerLabels[i] = el;
    }
    return el;
  }

  private updateRows(
    state: ProjectedState | null, expanded: string[] | undefined, filterKey: string,
    settings: { laneFilter: LaneFilter; allWorkspace: string; allRuntime: string; showHiddenAgents: boolean; showArchivedAgents: boolean; showLists: boolean },
    tNow: number, hidden: Record<string, true>, archived: Record<string, true>,
    laneOrder: string[], workspaces: { id: string; archived: boolean }[],
  ): void {
    if (!state) {
      if (this.rows.length) { this.rows = []; this.emitRows(); }
      return;
    }
    if (state === this.lastStateRef && state.appliedCount === this.lastApplied && expanded === this.lastExpandedRef && filterKey === this.lastFilterKey
      && hidden === this.lastHiddenRef && archived === this.lastArchivedRef && laneOrder === this.lastOrderRef && workspaces === this.lastWorkspacesRef) return;
    this.lastHiddenRef = hidden;
    this.lastArchivedRef = archived;
    this.lastOrderRef = laneOrder;
    this.lastWorkspacesRef = workspaces;
    this.lastStateRef = state;
    this.lastApplied = state.appliedCount;
    this.lastExpandedRef = expanded;
    this.lastFilterKey = filterKey;
    this.descendants = computeDescendantStats(state);
    const archivedWs = new Set(workspaces.filter((w) => w.archived).map((w) => w.id));
    const filter = rootFilter(filterKey.startsWith('all|'), { ...settings, archivedWs }, this.descendants, tNow);
    const visible = (a: AgentState) => (settings.showHiddenAgents || !hidden[a.id]) && (settings.showArchivedAgents || !archived[a.id]);
    const next = flattenLanes(state, new Set(expanded ?? []), filter, visible, laneOrderMap());
    const changed = next.length !== this.rows.length || next.some((r, i) => r.agentId !== this.rows[i]?.agentId || r.expanded !== this.rows[i]?.expanded);
    this.rows = next;
    if (changed) this.emitRows();
    else this.emitRows(true);
  }

  private emitRowsScheduled = false;
  private emitRows(soft = false): void {
    if (soft) return; // descendant stats refresh is picked up by React via dataVersion
    if (this.emitRowsScheduled) return;
    this.emitRowsScheduled = true;
    queueMicrotask(() => { this.emitRowsScheduled = false; for (const fn of this.rowsListeners) fn(); });
  }

  // -- per-agent drawing ----------------------------------------------------

  private drawAgent(a: AgentState, row: LaneRow, y0: number, head: number, mpp: number, tMin: number, tMax: number, state: ProjectedState, selected: boolean): void {
    const tr = this.tracks;
    const isList = a.runtime === TODO_RUNTIME;
    const urg = isList ? listUrgency(a.todo?.items, head) : null;
    const color = hexToNum(urg ? URGENCY_COLOR[urg.level] : STATUS_COLOR[a.status]);
    const ty = y0 + TRACK_Y;
    const terminal = TERMINAL_STATUSES.has(a.status) && !isList;
    const xs = this.x(a.startedAt, mpp);
    // A list is "observed" right up to now: it runs with the clock.
    const tObs = isList ? head : Math.min(head, terminal && a.endedAt ? a.endedAt : a.lastMoveAt);
    const xo = this.x(tObs, mpp);
    // Observed trace: neutral history, status colour only since the latest status change.
    if (xo >= -10 && xs <= this.width + 10) {
      const x0 = Math.max(-2, xs), x1 = Math.min(this.width + 2, xo);
      tr.roundRect(x0, ty - 1.5, Math.max(3, x1 - x0), 3, 1.5).fill({ color: C.trace });
      const xStatus = Math.max(x0, this.x(Math.min(a.statusSince, tObs), mpp));
      if (x1 > xStatus) tr.roundRect(xStatus, ty - 1.5, Math.max(3, x1 - xStatus), 3, 1.5).fill({ color, alpha: 0.9 });
    }
    // Deadlines of open tasks: a small flag on the track in the task's urgency colour.
    if (isList) {
      for (const t of a.todo?.items ?? []) {
        if (t.done || !t.dueAt || t.dueAt < tMin || t.dueAt > tMax) continue;
        const x = this.x(t.dueAt, mpp);
        const c = hexToNum(URGENCY_COLOR[urgencyOf(t.dueAt, head)!]);
        tr.roundRect(x - 0.75, ty - 13, 1.5, 13, 0.75).fill({ color: c });
        tr.poly([x + 0.6, ty - 13, x + 8, ty - 10.5, x + 0.6, ty - 8]).fill({ color: c });
      }
    }
    // Open segment: alive, but no events since tObs (dotted — nothing is implied about progress)
    if (!terminal && !isList) {
      const xh = this.x(head, mpp);
      for (let x = Math.max(xo + 4, -4); x < Math.min(xh, this.width); x += 7) tr.circle(x, ty, 1.1).fill({ color, alpha: 0.45 });
    }
    // start cap
    if (xs > -6 && xs < this.width) tr.circle(xs, ty, 3.2).fill({ color: 0xffffff }).stroke({ width: 2, color: C.trace });

    // Tool spans (merged when sub-pixel)
    let runX0 = -1e9, runX1 = -1e9, runColor = 0;
    const flush = () => { if (runX1 > runX0) tr.roundRect(runX0, ty - 9, Math.max(3, runX1 - runX0), 5, 2.5).fill({ color: runColor, alpha: 0.95 }); };
    for (const tool of a.tools) {
      const end = tool.endedAt ?? head;
      if (end < tMin || tool.startedAt > tMax || tool.startedAt > head) continue;
      const x0 = this.x(tool.startedAt, mpp), x1 = this.x(Math.min(end, head), mpp);
      const col = tool.status === 'error' ? C.toolErr : tool.status === 'denied' ? C.toolDenied : C.tool;
      if (x0 <= runX1 + 1.5 && col === runColor) runX1 = Math.max(runX1, x1);
      else { flush(); runX0 = x0; runX1 = Math.max(x0 + 2, x1); runColor = col; }
    }
    flush();

    // Event ticks (clustered: at most one tick per 3px per lane row band)
    let lastMsgX = -1e9, lastMarkX = -1e9;
    for (let i = a.eventIds.length - 1; i >= 0; i--) {
      const e = state.events.get(a.eventIds[i]);
      if (!e) continue;
      const t = eventTime(e);
      if (t > tMax) continue;
      if (t < tMin) break;
      const x = this.x(t, mpp);
      switch (e.type) {
        case 'message_emitted': {
          if (Math.abs(lastMsgX - x) < 3) break;
          lastMsgX = x;
          const kind = (e.payload as { kind?: string })?.kind;
          const col = kind === 'reasoning_summary' ? C.reason : kind === 'user' || kind === 'instruction' ? C.user : C.msg;
          tr.circle(x, ty - 14, kind === 'user' || kind === 'instruction' ? 2.4 : 1.8).fill({ color: col, alpha: 0.85 });
          this.tickHits.push({ x, y: ty - 14, eventId: e.id, agentId: a.id });
          break;
        }
        case 'approval_requested':
          tr.roundPoly(x, ty, 6.5, 4, 1.5, Math.PI / 4).fill({ color: C.approval }).stroke({ width: 1.5, color: 0xffffff });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          lastMarkX = x;
          break;
        case 'error_encountered':
        case 'agent_failed':
          tr.circle(x, ty, 5.5).fill({ color: C.error }).stroke({ width: 1.5, color: 0xffffff });
          tr.moveTo(x - 2.2, ty - 2.2).lineTo(x + 2.2, ty + 2.2).moveTo(x + 2.2, ty - 2.2).lineTo(x - 2.2, ty + 2.2).stroke({ width: 1.6, color: 0xffffff, cap: 'round' });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          lastMarkX = x;
          break;
        case 'context_compacted':
          tr.roundRect(x - 3.5, ty - 7, 2.5, 14, 1.25).fill({ color: C.compact }).roundRect(x + 1, ty - 7, 2.5, 14, 1.25).fill({ color: C.compact });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          lastMarkX = x;
          break;
        case 'checkpoint_created':
          tr.roundRect(x - 0.75, ty - 12, 1.5, 12, 0.75).fill({ color: C.checkpoint }).roundRect(x + 0.5, ty - 12, 7, 5, 1.5).fill({ color: C.checkpoint });
          this.tickHits.push({ x, y: ty - 6, eventId: e.id, agentId: a.id });
          break;
        case 'agent_blocked':
          tr.roundPoly(x, ty - 1, 6, 3, 1.5).fill({ color: hexToNum(STATUS_COLOR.blocked) }).stroke({ width: 1.5, color: 0xffffff });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          break;
        case 'agent_completed':
          tr.circle(x, ty, 5).fill({ color: hexToNum(STATUS_COLOR.completed) }).stroke({ width: 1.5, color: 0xffffff });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          break;
        case 'agent_cancelled':
          tr.roundRect(x - 4, ty - 4, 8, 8, 2).fill({ color: hexToNum(STATUS_COLOR.cancelled) }).stroke({ width: 1.5, color: 0xffffff });
          this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
          break;
        case 'tool_started':
          if (Math.abs(lastMarkX - x) >= 6) this.tickHits.push({ x, y: ty - 5, eventId: e.id, agentId: a.id });
          break;
        case 'todo_updated': {
          const op = (e.payload as unknown as TodoUpdatedPayload | undefined)?.op;
          if (op === 'move') break;
          if (op === 'done' || op === 'clear') {
            tr.circle(x, ty, 4.6).fill({ color: C.todoDone }).stroke({ width: 1.5, color: 0xffffff });
            tr.moveTo(x - 2, ty + 0.1).lineTo(x - 0.5, ty + 1.6).lineTo(x + 2.2, ty - 1.4).stroke({ width: 1.4, color: 0xffffff, cap: 'round', join: 'round' });
            this.tickHits.push({ x, y: ty, eventId: e.id, agentId: a.id });
            lastMarkX = x;
          } else {
            if (Math.abs(lastMsgX - x) < 3) break;
            lastMsgX = x;
            const col = op === 'add' ? C.todoAdd : op === 'remove' ? C.todoGone : C.msg;
            tr.circle(x, ty - 14, op === 'add' ? 2.4 : 1.9).fill({ color: col, alpha: 0.9 });
            this.tickHits.push({ x, y: ty - 14, eventId: e.id, agentId: a.id });
          }
          break;
        }
        default:
          break;
      }
    }

    // Delegation markers: one badge per spawn group, dots = child statuses.
    for (const g of a.spawns) {
      if (g.at > head) continue;
      const x = this.x(g.at, mpp);
      const kids = g.childIds.map((id) => state.agents.get(id)).filter(Boolean) as AgentState[];
      const n = Math.min(kids.length, 6);
      const w = 10 + n * 7 + (kids.length > 6 ? 7 : 0);
      if (x + w < -4 || x > this.width + 4) continue;
      const by = ty + 4;
      const open = row.expanded;
      tr.moveTo(x, ty).lineTo(x, by).stroke({ width: 1.5, color: open ? C.markerLineOpen : C.markerLine });
      tr.roundRect(x - 4, by, w, 12, 6).fill({ color: open ? C.markerOpen : C.marker }).stroke({ width: 1.5, color: open ? C.markerLineOpen : C.markerLine });
      for (let k = 0; k < n; k++) tr.circle(x + 3 + k * 7, by + 6, 2.6).fill({ color: hexToNum(STATUS_COLOR[kids[k].status]) });
      if (kids.length > 6) tr.rect(x + 3 + n * 7 - 2, by + 5.25, 5, 1.5).fill(0x5a6075).rect(x + 3 + n * 7 - 0.25, by + 3.5, 1.5, 5).fill(0x5a6075);
      this.markerHits.push({ x0: x - 6, x1: x - 4 + w + 2, y0: by - 3, y1: by + 15, agentId: a.id, groupKey: g.key });
    }

    if (selected) {
      const xsSel = this.sprites.get(a.id)?.shownTime;
      if (xsSel != null) tr.ellipse(this.x(xsSel, mpp), ty - 3, 17, 4.5).fill({ color: C.now, alpha: 0.14 }).stroke({ width: 1.5, color: C.now, alpha: 0.6 });
    }
  }

  // -- sprites --------------------------------------------------------------

  private resetSprites(): void {
    for (const s of this.sprites.values()) s.root.destroy({ children: true });
    this.sprites.clear();
    for (const b of this.bubbles.values()) b.el.remove();
    this.bubbles.clear();
  }

  private hideAll(): void {
    for (const s of this.sprites.values()) s.root.visible = false;
    for (const b of this.bubbles.values()) b.el.style.opacity = '0';
  }

  private spriteFor(a: AgentState): SpriteRec {
    let s = this.sprites.get(a.id);
    if (!s) {
      const identity = spriteOf(a.id, a.sprite);
      const tex = poseTextures('stand', identity.kind);
      const root = new Container();
      const body = new Sprite(tex.body);
      const detail = new Sprite(tex.detail);
      const icon = new Sprite(iconTexture('alert', '#f2b400'));
      const shadow = new Sprite(shadowTexture());
      shadow.position.set((SPRITE_TEX - 64) / 2, SPRITE_TEX - 11);
      body.tint = identity.colorNum;
      icon.visible = false;
      icon.width = icon.height = 38;
      icon.position.set(SPRITE_TEX - 30, -4);
      root.addChild(shadow, body, detail, icon);
      this.spriteLayer.addChild(root);
      s = { root, shadow, body, detail, icon, shownTime: null, identity, lastPose: null };
      this.sprites.set(a.id, s);
    } else {
      // Picks and the default style can change at any time.
      const identity = spriteOf(a.id, a.sprite);
      if (identity.key !== s.identity.key) {
        s.identity = identity;
        s.body.tint = identity.colorNum;
        s.lastPose = null;
      }
    }
    return s;
  }

  private updateSprites(state: ProjectedState, visible: Set<string>, rowY: (i: number) => number, head: number, mpp: number, dt: number, reduced: boolean, clock: number): void {
    for (const [id, s] of this.sprites) if (!visible.has(id)) { s.root.visible = false; if (!state.agents.has(id)) { s.root.destroy({ children: true }); this.sprites.delete(id); } }
    this.rows.forEach((row, i) => {
      if (!visible.has(row.agentId)) return;
      const a = state.agents.get(row.agentId)!;
      const s = this.spriteFor(a);
      const terminal = TERMINAL_STATUSES.has(a.status);
      const isList = a.runtime === TODO_RUNTIME;
      // Lists aren't doing work in bursts: their sprite travels with the clock.
      const target = isList ? head : Math.min(head, terminal && a.endedAt ? a.endedAt : a.lastMoveAt);
      if (isList) {
        // Tint by the most pressing deadline; the sprite's own colour when there is none.
        const urg = listUrgency(a.todo?.items, head);
        const tint = urg ? hexToNum(URGENCY_COLOR[urg.level]) : s.identity.colorNum;
        if (s.body.tint !== tint) s.body.tint = tint;
      }
      // Walk forward in time-space toward the latest event; snap backwards and on big jumps.
      let walking = false;
      if (s.shownTime === null || target < s.shownTime || reduced) s.shownTime = target;
      else {
        const diffPx = (target - s.shownTime) / mpp;
        if (diffPx > 700) s.shownTime = target;
        else if (diffPx > 0.4) {
          const stepPx = Math.max(1.4, diffPx * 0.14) * (dt / 16.7);
          s.shownTime = Math.min(target, s.shownTime + stepPx * mpp);
          walking = true;
        } else s.shownTime = target;
      }
      const D = row.depth > 0 ? SPRITE_D_CHILD : SPRITE_D;
      const scale = D / SPRITE_TEX;
      const x = this.x(s.shownTime, mpp);
      const y = rowY(i) + TRACK_Y - D - 1; // feet rest just above the track, clear of event marks
      const { pose, icon, iconColor, alpha, bob } = this.poseFor(a, walking, clock, reduced, head);
      if (pose !== s.lastPose) {
        const tex = poseTextures(pose, s.identity.kind);
        s.body.texture = tex.body;
        s.detail.texture = tex.detail;
        s.lastPose = pose;
      }
      s.root.visible = x > -40 && x < this.width + 40;
      s.root.scale.set(scale);
      s.root.position.set(x - D / 2, y + bob);
      const st2 = useStore.getState();
      s.root.alpha = st2.hiddenAgents[a.id] || st2.archivedAgents[a.id] ? alpha * 0.4 : alpha;
      if (icon) {
        s.icon.texture = iconTexture(icon, iconColor);
        s.icon.width = s.icon.height = 38;
        s.icon.visible = true;
        s.icon.alpha = !reduced && (a.status === 'waiting_approval') ? 0.55 + 0.45 * Math.sin(clock / 180) : 1;
      } else s.icon.visible = false;
    });
  }

  private poseFor(a: AgentState, walking: boolean, clock: number, reduced: boolean, head: number): { pose: Pose; icon: Icon | null; iconColor: string; alpha: number; bob: number } {
    const alt = (period: number) => (!reduced && Math.floor(clock / period) % 2 === 1);
    const bob = (period: number) => (reduced ? 0 : Math.floor(clock / period) % 2 === 1 ? -1 : 0);
    if (walking) return { pose: alt(120) ? 'walk2' : 'walk1', icon: null, iconColor: '', alpha: 1, bob: 0 };
    if (a.runtime === TODO_RUNTIME) {
      // Lists: standing by while tasks are open, cheering when everything is checked, dozing when empty.
      if (a.status === 'completed') {
        const celebrating = a.endedAt !== null && head - a.endedAt < 2200;
        return { pose: celebrating ? (alt(220) ? 'cheer' : 'stand') : 'cheer', icon: 'check', iconColor: STATUS_COLOR.completed, alpha: 1, bob: 0 };
      }
      // Keeping pace with the clock: a steady stroll while live, standing still when scrubbing history.
      const live = useStore.getState().view.cursor === null;
      const urg = listUrgency(a.todo?.items, head);
      const icon: Icon | null = urg?.level === 'overdue' ? 'alert' : null;
      if (live && !reduced) return { pose: alt(urg?.level === 'overdue' ? 160 : 300) ? 'walk2' : 'walk1', icon, iconColor: URGENCY_COLOR.overdue, alpha: 1, bob: 0 };
      return { pose: 'stand', icon, iconColor: URGENCY_COLOR.overdue, alpha: 1, bob: 0 };
    }
    switch (a.status) {
      case 'waiting_approval': return { pose: 'raise', icon: 'alert', iconColor: STATUS_COLOR.waiting_approval, alpha: 1, bob: 0 };
      case 'blocked': return { pose: 'brace', icon: 'warn', iconColor: STATUS_COLOR.blocked, alpha: 1, bob: 0 };
      case 'paused': return { pose: 'stand', icon: 'pause', iconColor: STATUS_COLOR.paused, alpha: 0.6, bob: 0 };
      case 'idle': return { pose: 'sleep', icon: 'zz', iconColor: STATUS_COLOR.idle, alpha: 0.9, bob: bob(1400) };
      case 'failed': return { pose: 'fail', icon: 'cross', iconColor: STATUS_COLOR.failed, alpha: 1, bob: 1 };
      case 'cancelled': return { pose: 'sleep', icon: 'stop', iconColor: STATUS_COLOR.cancelled, alpha: 0.5, bob: 0 };
      case 'completed': {
        const celebrating = a.endedAt !== null && head - a.endedAt < 2200;
        return { pose: celebrating ? (alt(220) ? 'cheer' : 'stand') : 'stand', icon: 'check', iconColor: STATUS_COLOR.completed, alpha: celebrating ? 1 : 0.8, bob: 0 };
      }
      case 'starting': return { pose: 'stand', icon: null, iconColor: '', alpha: 0.7, bob: 0 };
      default:
        if (a.activity === 'tool') return { pose: alt(260) ? 'work2' : 'work1', icon: 'gear', iconColor: ACTIVITY_COLOR.tool, alpha: 1, bob: 0 };
        if (a.activity === 'thinking') return { pose: 'think', icon: 'dots', iconColor: ACTIVITY_COLOR.thinking, alpha: 1, bob: bob(500) };
        return { pose: 'stand', icon: null, iconColor: '', alpha: 1, bob: bob(700) };
    }
  }

  // -- bubbles --------------------------------------------------------------

  private updateBubbles(state: ProjectedState, visible: Set<string>, rowY: (i: number) => number, head: number, mpp: number, detail: BubbleDetail, clock: number): void {
    const used = new Set<string>();
    const allowed = BUBBLE_TYPES[detail];
    this.rows.forEach((row, i) => {
      if (!visible.has(row.agentId)) return;
      const a = state.agents.get(row.agentId)!;
      const s = this.sprites.get(a.id);
      if (!s || s.shownTime === null || !s.root.visible) return;
      // Candidates: most recent eligible events within the bubble window.
      // The latest event wins, except a recent important one (failure, approval…) isn't hidden by chatter.
      let latest: AgentEvent | null = null;
      let important: AgentEvent | null = null;
      let recent = 0;
      for (let k = a.eventIds.length - 1; k >= 0; k--) {
        const e = state.events.get(a.eventIds[k])!;
        const t = eventTime(e);
        if (head - t > BUBBLE_MS) break;
        if (t > head || !allowed.has(e.type) || !e.summary) continue;
        if (e.type === 'tool_completed' && detail !== 'verbose' && (e.payload as { status?: string })?.status === 'ok') continue;
        if (head - t < 1600) recent++;
        if (!latest) latest = e;
        if (!important && (PRIORITY[e.type] ?? 0) >= 3 && head - t < 2600) important = e;
      }
      let cand: AgentEvent | null = important ?? latest;
      let text: string | null = null;
      let key = '';
      if (a.status === 'waiting_approval' && a.pendingApproval) {
        text = `Waiting for approval${a.pendingApproval.description ? `: ${a.pendingApproval.description}` : ''}`;
        key = `ap:${a.pendingApproval.eventId}`;
        cand = state.events.get(a.pendingApproval.eventId) ?? cand;
      } else if (a.status === 'blocked' && (!cand || cand.type !== 'agent_blocked')) {
        text = a.blockedReason ?? 'Blocked';
        key = `bl:${a.statusSince}`;
      } else if (a.status === 'paused' && (!cand || cand.type !== 'agent_paused')) {
        text = 'Paused';
        key = `pa:${a.statusSince}`;
      } else if (cand) {
        if (cand.type === 'subagent_spawned') {
          const g = a.spawns.find((sg) => sg.childIds.includes((cand!.payload as { childAgentId?: string })?.childAgentId ?? ''));
          text = g && g.childIds.length > 1 ? `Spawning ${g.childIds.length} agents…` : cand.summary!;
          key = `sp:${g?.key ?? cand.id}`;
        } else {
          text = cand.summary!;
          key = cand.id;
        }
      }
      if (!text) return;
      let b = this.bubbles.get(a.id);
      if (!b) b = this.createBubble(a.id);
      // Dwell: keep the current bubble briefly unless the new one is more important.
      if (b.key !== key) {
        const curPri = PRIORITY[state.events.get(b.eventId ?? '')?.type ?? ''] ?? 0;
        const newPri = cand ? PRIORITY[cand.type] ?? 0 : 4;
        if (clock - b.shownAt < BUBBLE_DWELL_MS && newPri <= curPri && b.el.style.opacity === '1') { used.add(a.id); this.placeBubble(b, s, row, rowY(i), mpp); return; }
        b.key = key;
        b.eventId = cand?.id ?? null;
        b.shownAt = clock;
        b.text.textContent = text;
        b.el.title = text;
        b.el.dataset.tone = toneFor(cand, a);
        b.el.dataset.eventId = b.eventId ?? '';
        b.width = 0;
      }
      b.more.textContent = recent > 1 ? `+${recent - 1}` : '';
      used.add(a.id);
      this.placeBubble(b, s, row, rowY(i), mpp);
    });
    for (const [id, b] of this.bubbles) {
      if (!used.has(id)) {
        b.el.style.opacity = '0';
        b.el.style.pointerEvents = 'none';
        if (!state.agents.has(id)) { b.el.remove(); this.bubbles.delete(id); }
      }
    }
  }

  private createBubble(agentId: string): BubbleRec {
    const el = document.createElement('div');
    el.className = 'bubble';
    el.style.opacity = '0';
    el.setAttribute('role', 'button');
    const text = document.createElement('span');
    const more = document.createElement('span');
    more.className = 'more';
    el.append(text, more);
    el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      useStore.getState().select(agentId, el.dataset.eventId || null);
    });
    this.bubbleLayer.appendChild(el);
    const rec: BubbleRec = { el, text, more, eventId: null, shownAt: 0, key: '', width: 0 };
    this.bubbles.set(agentId, rec);
    return rec;
  }

  private placeBubble(b: BubbleRec, s: SpriteRec, row: LaneRow, y0: number, mpp: number): void {
    if (!b.width) b.width = b.el.offsetWidth || 120;
    const sx = this.x(s.shownTime!, mpp);
    const left = Math.max(4, Math.min(this.width - b.width - 6, sx - 14));
    const D = row.depth > 0 ? SPRITE_D_CHILD : SPRITE_D;
    const top = y0 + TRACK_Y - D - 22;
    b.el.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(y0 + 2, top))}px)`;
    b.el.style.setProperty('--tail', `${Math.max(6, Math.min(b.width - 12, sx - left - 4))}px`);
    b.el.style.opacity = '1';
    b.el.style.pointerEvents = 'auto';
    b.el.style.visibility = y0 + LANE_H < RULER_H || y0 > this.height ? 'hidden' : 'visible';
  }

  // -- hit testing ----------------------------------------------------------

  hitTest(px: number, py: number): Hit {
    if (py < RULER_H) return { kind: 'ruler', time: this.timeAt(px) };
    for (const m of this.markerHits) if (px >= m.x0 && px <= m.x1 && py >= m.y0 && py <= m.y1) return { kind: 'marker', agentId: m.agentId, groupKey: m.groupKey };
    const view = useStore.getState().view;
    const rowIdx = Math.floor((py - RULER_H + view.scrollY) / LANE_H);
    const row = this.rows[rowIdx];
    // Sprites are drawn above event marks, so they win the hit test.
    const s = row ? this.sprites.get(row.agentId) : undefined;
    if (row && s && s.root.visible) {
      const b = s.root.getBounds();
      if (px >= b.x - 2 && px <= b.x + b.width + 2 && py >= b.y - 2 && py <= b.y + b.height + 2) return { kind: 'sprite', agentId: row.agentId };
    }
    let best: { d: number; eventId: string; agentId: string } | null = null;
    for (const t of this.tickHits) {
      const d = Math.hypot(t.x - px, (t.y - py) * 0.6);
      if (d < 7 && (!best || d < best.d)) best = { d, eventId: t.eventId, agentId: t.agentId };
    }
    if (best) return { kind: 'event', eventId: best.eventId, agentId: best.agentId };
    if (!row) return { kind: 'lane' };
    return { kind: 'lane', agentId: row.agentId, time: this.timeAt(px) };
  }

  describeHit(h: Hit): Omit<HoverInfo, 'x' | 'y'> | null {
    const state = displayedState();
    if (!state) return null;
    if (h.kind === 'marker' && h.agentId) {
      const a = state.agents.get(h.agentId)!;
      const g = a.spawns.find((x) => x.key === h.groupKey);
      if (!g) return null;
      const counts = new Map<string, number>();
      for (const id of g.childIds) { const s = state.agents.get(id)?.status ?? 'starting'; counts.set(s, (counts.get(s) ?? 0) + 1); }
      const row = this.rows.find((r) => r.agentId === a.id);
      return {
        title: `${g.childIds.length} subagent${g.childIds.length > 1 ? 's' : ''} spawned at ${fmtClock(g.at)}`,
        body: `${[...counts].map(([s, n]) => `${n} ${s.replace('_', ' ')}`).join(' · ')}\n${row?.expanded ? 'Click to collapse' : 'Click to expand'}`,
      };
    }
    if (h.kind === 'event' && h.eventId) {
      const e = state.events.get(h.eventId);
      if (!e) return null;
      return { title: e.summary ?? e.type.replace(/_/g, ' '), body: `${e.type} · ${fmtClock(eventTime(e))}` };
    }
    if (h.kind === 'ruler' && h.time) return { title: fmtClock(h.time), body: 'Click to inspect the state at this moment' };
    if (h.kind === 'sprite' && h.agentId) {
      const a = state.agents.get(h.agentId);
      if (!a) return null;
      const name = useStore.getState().aliases[a.id] ?? a.name;
      const msg = latestAgentMessage(state, a.eventIds);
      if (!msg) return { title: name, body: 'No messages from this agent yet', wide: true };
      const at = eventTime(msg.event);
      const ref = useStore.getState().view.cursor ?? now();
      return { title: name, body: msg.text, meta: `${fmtAgo(at, ref)} · ${fmtClock(at)}`, wide: true };
    }
    return null;
  }
}

// ---------------------------------------------------------------------------

const STEPS = [1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000, 86_400_000];
function rulerStep(mpp: number): number {
  for (const s of STEPS) if (s / mpp >= 96) return s;
  return STEPS[STEPS.length - 1];
}
function fmtRuler(t: number, step: number): string {
  const d = new Date(t);
  if (step >= 86_400_000) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  if (step >= 60_000) {
    const s = fmtClock(t, false);
    return d.getHours() === 0 && d.getMinutes() === 0 ? d.toLocaleDateString([], { month: 'short', day: 'numeric' }) : s;
  }
  return fmtClock(t, true);
}

// ---------------------------------------------------------------------------
// Lane filters (root-level; a root stays visible if it or a descendant matches)
// ---------------------------------------------------------------------------

const ATTENTION = new Set(['waiting_approval', 'blocked', 'failed']);

function laneFilterKey(activeWs: string | null, st: { laneFilter: LaneFilter; allWorkspace: string; allRuntime: string; showHiddenAgents: boolean; showArchivedAgents: boolean; showLists: boolean }): string {
  const vis = `${st.showHiddenAgents ? 'H' : ''}${st.showArchivedAgents ? 'A' : ''}${st.showLists ? 'L' : ''}`;
  return activeWs === ALL_WS ? `all|${st.laneFilter}|${st.allWorkspace}|${st.allRuntime}|${vis}` : `ws|${st.laneFilter}|${vis}`;
}

export function rootFilter(
  isAll: boolean, st: { laneFilter: LaneFilter; allWorkspace: string; allRuntime: string; showLists?: boolean; archivedWs?: Set<string> },
  desc: Map<string, DescendantStats>, tNow: number,
): ((a: AgentState) => boolean) | undefined {
  const checks: ((a: AgentState) => boolean)[] = [];
  const isList = (a: AgentState) => a.runtime === TODO_RUNTIME;
  // List lanes: shown in every view unless turned off or the list is archived.
  checks.push((a) => !isList(a) || (st.showLists !== false && !st.archivedWs?.has(a.workspaceId)));
  // Lists don't belong to an agent workspace, so the workspace filter leaves them in.
  if (isAll && st.allWorkspace !== 'all') checks.push((a) => isList(a) || a.workspaceId === st.allWorkspace);
  if (isAll && st.allRuntime !== 'all') checks.push((a) => a.runtime === st.allRuntime);
  if (st.laneFilter === 'active') {
    checks.push((a) => {
      if (isList(a)) return a.status === 'idle' && (a.todo?.items.some((x) => !x.done) ?? false);
      const d = desc.get(a.id);
      const recent = Math.max(a.lastEventAt, d?.lastEventAt ?? 0) > tNow - 10 * 60_000;
      return recent || (!TERMINAL_STATUSES.has(a.status) && a.status !== 'idle');
    });
  } else if (st.laneFilter === 'attention') {
    checks.push((a) => !isList(a) && ATTENTION.has(a.status) || Object.entries(desc.get(a.id)?.byStatus ?? {}).some(([k, n]) => ATTENTION.has(k) && (n ?? 0) > 0));
  }
  return (a) => checks.every((c) => c(a));
}
