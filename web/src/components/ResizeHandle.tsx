import { useRef, useState } from 'react';

export interface PanelLimits { min: number; max: number; def: number; rail?: number }

/**
 * Drag handle on a panel's inner edge. Drag to resize; for collapsible panels,
 * dragging well below the minimum collapses to a rail and dragging a rail outward
 * expands it again. Double-click collapses/expands (or resets width if the panel
 * can't collapse). Arrow keys resize when focused.
 */
export function ResizeHandle({ edge, width, collapsed = false, limits, onChange, label }: {
  /** Which edge of the panel the handle sits on. */
  edge: 'left' | 'right';
  width: number;
  collapsed?: boolean;
  limits: PanelLimits;
  onChange: (next: { width?: number; collapsed?: boolean }) => void;
  label: string;
}) {
  const drag = useRef<{ x: number; start: number } | null>(null);
  const [active, setActive] = useState(false);
  const canCollapse = limits.rail !== undefined;
  const sign = edge === 'right' ? 1 : -1;
  const clamp = (w: number) => Math.round(Math.max(limits.min, Math.min(limits.max, w)));

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, start: collapsed ? limits.rail! : width };
    setActive(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const raw = d.start + sign * (e.clientX - d.x);
    if (canCollapse && raw < limits.min * 0.6) { if (!collapsed) onChange({ collapsed: true }); return; }
    onChange({ width: clamp(raw), ...(collapsed ? { collapsed: false } : {}) });
  };
  const end = () => {
    drag.current = null;
    setActive(false);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  };
  const onDoubleClick = () => {
    if (canCollapse) onChange({ collapsed: !collapsed });
    else onChange({ width: limits.def });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      const grow = (e.key === 'ArrowRight') === (edge === 'right');
      if (collapsed) { if (grow) onChange({ collapsed: false }); return; }
      onChange({ width: clamp(width + (grow ? step : -step)) });
    } else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onDoubleClick(); }
  };

  return (
    <div
      role="separator" aria-orientation="vertical" aria-label={label} tabIndex={0}
      aria-valuenow={collapsed ? 0 : width} aria-valuemin={limits.min} aria-valuemax={limits.max}
      title={`Drag to resize${canCollapse ? ' · double-click to ' + (collapsed ? 'expand' : 'minimize') : ' · double-click to reset'}`}
      onMouseDown={(e) => e.preventDefault() /* mouse drags shouldn't leave keyboard focus behind */}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end}
      onDoubleClick={onDoubleClick} onKeyDown={onKeyDown}
      className="group absolute top-0 bottom-0 z-30 w-[9px] cursor-col-resize outline-none"
      style={edge === 'right' ? { right: -5 } : { left: -5 }}
    >
      <span className={`absolute top-0 bottom-0 left-[3.5px] w-[2px] rounded-full transition-colors ${active ? 'bg-st-running' : 'bg-transparent group-hover:bg-st-running/50 group-focus-visible:bg-st-running'}`} />
    </div>
  );
}

/** Space the centre column (lane names + timeline) always keeps. */
const MIN_CENTER = 620;
const MIN_CANVAS = 320;

interface LayoutSettings { sidebarW: number; sidebarCollapsed: boolean; inspectorW: number; inspectorCollapsed: boolean; laneHeaderW: number }

/** Limits with `max` reduced so the other panels and the timeline still fit the window. */
export function fitLimits(panel: 'sidebar' | 'inspector' | 'lanes', s: LayoutSettings): PanelLimits {
  const vw = typeof window === 'undefined' ? 1600 : window.innerWidth;
  const side = s.sidebarCollapsed ? SIDEBAR_LIMITS.rail! : s.sidebarW;
  const insp = s.inspectorCollapsed ? INSPECTOR_LIMITS.rail! : s.inspectorW;
  const base = panel === 'sidebar' ? SIDEBAR_LIMITS : panel === 'inspector' ? INSPECTOR_LIMITS : LANES_LIMITS;
  const room = panel === 'sidebar' ? vw - insp - MIN_CENTER
    : panel === 'inspector' ? vw - side - MIN_CENTER
    : vw - side - insp - MIN_CANVAS;
  return { ...base, max: Math.max(base.min, Math.min(base.max, room)) };
}

export const SIDEBAR_LIMITS: PanelLimits = { min: 200, max: 440, def: 252, rail: 56 };
export const INSPECTOR_LIMITS: PanelLimits = { min: 300, max: 680, def: 360, rail: 48 };
export const LANES_LIMITS: PanelLimits = { min: 150, max: 520, def: 264 };

/** Small panel icon button used to minimize/expand side panels. */
export function CollapseButton({ dir, label, onClick }: { dir: 'left' | 'right'; label: string; onClick: () => void }) {
  return (
    <button onClick={onClick} title={label} aria-label={label}
      className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-faint hover:bg-chip hover:text-ink">
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="1.5" y="2.5" width="13" height="11" rx="2.5" />
        <path d={dir === 'left' ? 'M5.5 2.5v11' : 'M10.5 2.5v11'} />
        <path d={dir === 'left' ? 'M10.5 6.5L8.5 8l2 1.5' : 'M5.5 6.5L7.5 8l-2 1.5'} />
      </svg>
    </button>
  );
}
