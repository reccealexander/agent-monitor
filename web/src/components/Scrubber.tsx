import { useEffect, useRef } from 'react';
import { useStore, wsData, now } from '../state/store.ts';
import { activeRenderer, scrubTo, fitAll, stepEvent, zoomBy } from '../timeline/Timeline.tsx';
import { eventTime } from '../../../shared/projection.ts';
import { fmtDateTime, fmtDuration } from '../lib/format.ts';

/**
 * Global time scrubber: event-density histogram of the whole workspace, the
 * current viewport window, and the historical cursor. Dragging reconstructs
 * the agent tree at that instant; live execution keeps running underneath.
 */
export function Scrubber() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeWs = useStore((s) => s.activeWs);
  const version = useStore((s) => s.dataVersion);
  const view = useStore((s) => s.view);
  const hist = useRef<{ bins: Float32Array; from: number; to: number; max: number } | null>(null);
  const dragging = useRef(false);

  // Histogram (recomputed at the throttled data rate).
  useEffect(() => {
    const d = activeWs ? wsData.get(activeWs) : undefined;
    const ev = d?.log.events ?? [];
    if (!ev.length) { hist.current = null; return; }
    const from = eventTime(ev[0]);
    const to = Math.max(now(), eventTime(ev[ev.length - 1]));
    const N = 320;
    const bins = new Float32Array(N);
    const span = Math.max(1, to - from);
    for (const e of ev) {
      if (e.type === 'context_updated') continue;
      const i = Math.min(N - 1, Math.floor(((eventTime(e) - from) / span) * N));
      bins[i]++;
    }
    let max = 0;
    for (const b of bins) max = Math.max(max, b);
    hist.current = { bins, from, to, max };
  }, [activeWs, version]);

  // Draw loop (viewport window follows the timeline every frame).
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const c = canvasRef.current;
      if (!c) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = c.clientWidth, h = c.clientHeight;
      if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
      const ctx = c.getContext('2d')!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const H = hist.current;
      if (!H) return;
      const to = Math.max(H.to, now());
      const span = to - H.from;
      const X = (t: number) => ((t - H.from) / span) * w;
      const bw = w / H.bins.length;
      ctx.fillStyle = '#c9cfdc';
      H.bins.forEach((b, i) => {
        if (!b) return;
        const bh = Math.max(1.5, (Math.sqrt(b) / Math.sqrt(H.max)) * (h - 10));
        ctx.fillRect(i * bw * ((H.to - H.from) / span), h - bh - 2, Math.max(1, bw - 0.5), bh);
      });
      const r = activeRenderer;
      const st = useStore.getState();
      if (r && r.width) {
        const end = r.currentEndTime();
        const start = end - r.width * st.view.msPerPx;
        const x0 = Math.max(0, X(start)), x1 = Math.min(w, X(end));
        ctx.fillStyle = 'rgba(47,111,237,0.08)';
        ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
        ctx.strokeStyle = 'rgba(47,111,237,0.55)';
        ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1);
      }
      if (st.view.cursor !== null) {
        const xc = X(st.view.cursor);
        ctx.fillStyle = '#e39b00';
        ctx.fillRect(xc - 1, 0, 2, h);
        ctx.beginPath(); ctx.moveTo(xc - 5, 0); ctx.lineTo(xc + 5, 0); ctx.lineTo(xc, 6); ctx.fill();
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const timeAtClient = (clientX: number) => {
    const c = canvasRef.current!, H = hist.current;
    if (!H) return null;
    const rect = c.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return H.from + f * (Math.max(H.to, now()) - H.from);
  };

  const onDown = (e: React.PointerEvent) => {
    const t = timeAtClient(e.clientX);
    if (t === null) return;
    dragging.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    scrubTo(t);
  };
  const onMove = (e: React.PointerEvent) => {
    if (!dragging.current) return;
    const t = timeAtClient(e.clientX);
    if (t !== null) scrubTo(t);
  };

  const H = hist.current;
  const live = view.cursor === null;
  return (
    <div className="flex h-[58px] shrink-0 items-center gap-3 border-t border-line bg-panel px-3">
      <div className="flex shrink-0 items-center gap-1">
        <IconBtn label="Previous event (Shift+←)" onClick={() => stepEvent(-1)}><path d="M9 2 L3 6 L9 10 Z" /></IconBtn>
        <IconBtn label="Next event (Shift+→)" onClick={() => stepEvent(1)}><path d="M3 2 L9 6 L3 10 Z" /></IconBtn>
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex justify-between text-[10.5px] text-ink-faint tabular">
          <span>{H ? fmtDateTime(H.from) : '—'}</span>
          <span className={live ? 'text-st-running' : 'text-[#b26b00]'}>
            {live ? (view.follow ? 'Live — following' : 'Live state — viewport detached') : `Viewing state at ${fmtDateTime(view.cursor!)} · ${fmtDuration(now() - view.cursor!)} ago`}
          </span>
          <span>now</span>
        </div>
        <canvas
          ref={canvasRef}
          className="h-[26px] w-full cursor-ew-resize rounded-lg bg-subtle"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={() => { dragging.current = false; }}
          role="slider"
          aria-label="Time scrubber"
          aria-valuetext={live ? 'live' : fmtDateTime(view.cursor!)}
          tabIndex={-1}
        />
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <IconBtn label="Zoom out (−)" onClick={() => zoomBy(1.6)}><path d="M2 6 H10" stroke="currentColor" strokeWidth="1.8" /></IconBtn>
        <IconBtn label="Zoom in (+)" onClick={() => zoomBy(1 / 1.6)}><path d="M2 6 H10 M6 2 V10" stroke="currentColor" strokeWidth="1.8" /></IconBtn>
        <button className="rounded-md px-2 py-1 text-[12px] text-ink-muted hover:bg-chip hover:text-ink" onClick={fitAll} title="Fit the whole history (F)">Fit</button>
        <button
          className={`ml-1 flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-bold ${live && view.follow ? 'bg-st-running/15 text-st-running' : 'bg-st-running text-white hover:brightness-110'}`}
          onClick={() => useStore.getState().goLive()}
          title="Return to live (L)"
        >
          <span className={`h-1.5 w-1.5 rounded-full ${live && view.follow ? 'bg-st-running animate-pulse' : 'bg-white'}`} />
          {live && view.follow ? 'Live' : 'Go live'}
        </button>
      </div>
    </div>
  );
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button className="flex h-7 w-7 items-center justify-center rounded-md text-ink-muted hover:bg-chip hover:text-ink" onClick={onClick} title={label} aria-label={label}>
      <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">{children}</svg>
    </button>
  );
}
