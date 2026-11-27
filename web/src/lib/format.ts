import type { AgentState, AgentStatus, Provenance } from '../../../shared/types.ts';

export const STATUS_COLOR: Record<AgentStatus, string> = {
  starting: '#6aa5f5',
  running: '#2f6fed',
  waiting_approval: '#e8a800',
  blocked: '#ea6a1f',
  paused: '#8a90a4',
  idle: '#6371c9',
  completed: '#17975e',
  failed: '#e0464e',
  cancelled: '#9aa0b2',
};

export const STATUS_LABEL: Record<AgentStatus, string> = {
  starting: 'Starting',
  running: 'Running',
  waiting_approval: 'Needs approval',
  blocked: 'Blocked',
  paused: 'Paused',
  idle: 'Waiting for input',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const ACTIVITY_COLOR = { thinking: '#7c5ce6', tool: '#e39612' } as const;

export function hexToNum(hex: string): number {
  return parseInt(hex.slice(1), 16);
}

/** "3 open · 2 done" for a list lane's tasks. */
export function todoCounts(items: { done: boolean }[] | undefined): { open: number; done: number; text: string } {
  const open = items?.filter((x) => !x.done).length ?? 0;
  const done = (items?.length ?? 0) - open;
  const text = open === 0 && done === 0 ? 'Empty list' : open === 0 ? `All ${done} done` : `${open} open${done ? ` · ${done} done` : ''}`;
  return { open, done, text };
}

export function statusDetail(a: AgentState): string {
  if (a.runtime === 'todo') return todoCounts(a.todo?.items).text;
  if (a.status === 'running') return a.activity === 'tool' ? 'Running a tool' : a.activity === 'thinking' ? 'Thinking' : 'Running';
  return STATUS_LABEL[a.status];
}

export function fmtTokens(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 2)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function fmtInt(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : n.toLocaleString('en-US');
}

export function fmtUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n < 0.01 ? `$${n.toFixed(4)}` : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString('en-US')}`;
}

export function fmtClock(t: number, withSeconds = true): string {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}), hour12: false });
}

export function fmtDateTime(t: number): string {
  const d = new Date(t);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? fmtClock(t) : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${fmtClock(t)}`;
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60 ? `${s % 60}s` : ''}`.trim();
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60 ? `${m % 60}m` : ''}`.trim();
  return `${Math.floor(h / 24)}d`;
}

export function fmtAgo(t: number, now: number): string {
  const d = now - t;
  if (d < 2000) return 'just now';
  return `${fmtDuration(d)} ago`;
}

export const PROVENANCE_LABEL: Record<Provenance, string> = {
  measured: 'measured',
  reported: 'reported by runtime',
  inferred: 'inferred',
  estimated: 'estimated',
  simulated: 'simulated',
};

export const PROVENANCE_HELP: Record<Provenance, string> = {
  measured: 'Read directly from runtime telemetry.',
  reported: 'Stated by the runtime itself.',
  inferred: 'Derived by the adapter from other data (e.g. context window from the model id).',
  estimated: 'Computed by the dashboard from list prices; not billed amounts.',
  simulated: 'Synthetic value produced by the demo simulator.',
};

export function contextRatio(a: AgentState): number | null {
  const { contextTokens, contextMax } = a.tokens;
  if (contextTokens === null || !contextMax) return null;
  return contextTokens / contextMax;
}

export function contextTone(r: number | null): 'ok' | 'warn' | 'critical' | 'unknown' {
  if (r === null) return 'unknown';
  if (r >= 0.85) return 'critical';
  if (r >= 0.7) return 'warn';
  return 'ok';
}

/** Stable small hash for sprite identity. */
export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
