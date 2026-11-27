/**
 * Deadline urgency for to-do lists. A list takes the urgency of its most pressing
 * open task, and its sprite is tinted to match:
 *   overdue → red · due within a day → orange · within 3 days → yellow · later → green.
 * Everything is relative to `now` (the live clock, or the cursor when scrubbing).
 */
import type { TodoSnapshot } from '../../../shared/types.ts';

export type Urgency = 'overdue' | 'day' | 'soon' | 'later';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const URGENCY_COLOR: Record<Urgency, string> = {
  overdue: '#e0464e',
  day: '#f0821d',
  soon: '#f2c230',
  later: '#3dbb7e',
};

export const URGENCY_LABEL: Record<Urgency, string> = {
  overdue: 'Overdue',
  day: 'Due within a day',
  soon: 'Due within 3 days',
  later: 'Due later',
};

export function urgencyOf(dueAt: number | null | undefined, now: number): Urgency | null {
  if (!dueAt) return null;
  const left = dueAt - now;
  if (left <= 0) return 'overdue';
  if (left <= DAY) return 'day';
  if (left <= 3 * DAY) return 'soon';
  return 'later';
}

/** The open task with the earliest deadline, and its urgency. */
export function listUrgency(items: readonly Pick<TodoSnapshot, 'done' | 'dueAt' | 'text'>[] | undefined, now: number): { level: Urgency; dueAt: number; text: string; count: number } | null {
  let best: { dueAt: number; text: string } | null = null;
  let count = 0;
  for (const t of items ?? []) {
    if (t.done || !t.dueAt) continue;
    count++;
    if (!best || t.dueAt < best.dueAt) best = { dueAt: t.dueAt, text: t.text };
  }
  if (!best) return null;
  return { level: urgencyOf(best.dueAt, now)!, dueAt: best.dueAt, text: best.text, count };
}

/** "overdue by 2h", "due in 45m", "due in 3d", "due Fri, Dec 4". */
export function fmtDue(dueAt: number, now: number): string {
  const left = dueAt - now;
  const span = (ms: number) => {
    const m = Math.round(ms / 60_000);
    if (m < 60) return `${Math.max(1, m)}m`;
    const h = Math.round(ms / HOUR);
    if (h < 48) return `${h}h`;
    return `${Math.round(ms / DAY)}d`;
  };
  if (left <= 0) return `overdue by ${span(-left)}`;
  if (left < 7 * DAY) return `due in ${span(left)}`;
  return `due ${new Date(dueAt).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}`;
}

/** Value for <input type="datetime-local"> in local time. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
