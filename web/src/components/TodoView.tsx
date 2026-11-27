import { useEffect, useMemo, useRef, useState } from 'react';
import { todoAgentId, type TodoItem, type Workspace } from '../../../shared/types.ts';
import { now, useStore } from '../state/store.ts';
import { api } from '../state/connection.ts';
import { fmtAgo } from '../lib/format.ts';
import { URGENCY_COLOR, URGENCY_LABEL, fmtDue, toLocalInput, urgencyOf } from '../lib/urgency.ts';
import { spriteDataUrl } from '../timeline/sprites.ts';
import { useSprite } from '../lib/sprite.ts';

/** Tasks of one to-do workspace: open ones by position, completed ones newest first. */
export function useTodoLists(workspaceId: string): { open: TodoItem[]; done: TodoItem[] } {
  const todos = useStore((s) => s.todos);
  return useMemo(() => {
    const mine = todos.filter((t) => t.workspaceId === workspaceId);
    return {
      open: mine.filter((t) => !t.done).sort((a, b) => a.position - b.position || a.createdAt - b.createdAt),
      done: mine.filter((t) => t.done).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0)),
    };
  }, [todos, workspaceId]);
}

/** Apply a change locally right away; the server's broadcast then confirms it. Reverts on failure. */
async function optimistic(change: (list: TodoItem[]) => TodoItem[], call: () => Promise<unknown>): Promise<void> {
  const prev = useStore.getState().todos;
  useStore.setState({ todos: change(prev) });
  try {
    await call();
  } catch (e) {
    useStore.setState({ todos: prev });
    useStore.getState().showToast((e as Error).message, 'error');
  }
}

const patchTodo = (id: string, patch: Partial<Pick<TodoItem, 'text' | 'done' | 'position' | 'dueAt'>>) =>
  optimistic(
    (list) => list.map((t) => (t.id === id ? { ...t, ...patch, ...(patch.done !== undefined ? { completedAt: patch.done ? now() : null } : {}) } : t)),
    () => api.updateTodo(id, patch),
  );

const removeTodo = (id: string) => optimistic((list) => list.filter((t) => t.id !== id), () => api.deleteTodo(id));

/** Full-width view for a to-do list (replaces the timeline, scrubber and inspector). */
export function TodoView({ ws }: { ws: Workspace }) {
  const { open, done } = useTodoLists(ws.id);
  const sprite = useSprite(todoAgentId(ws.id), 'notepad');
  const clearDone = () => optimistic((list) => list.filter((t) => t.workspaceId !== ws.id || !t.done), () => api.clearDoneTodos(ws.id));

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-[58px] shrink-0 items-center gap-3 border-b border-line bg-page px-5">
        <img src={spriteDataUrl(sprite, open.length === 0 && done.length > 0 ? 'cheer' : 'stand', 34)} width={34} height={34} alt="" className="h-[34px] w-[34px] shrink-0 object-contain" />
        <div className="min-w-0 flex-1">
          <div className="display truncate text-[16px] leading-tight text-ink">{ws.name}</div>
          <div className="truncate text-[11px] text-ink-faint tabular">
            {ws.description ? `${ws.description} · ` : ''}{open.length} open · {done.length} done · also shown as a lane on every timeline
          </div>
        </div>
        {done.length > 0 && (
          <button onClick={() => void clearDone()} className="shrink-0 rounded-full border border-line px-3 py-1 text-[12px] font-semibold text-ink-muted hover:bg-hover hover:text-ink">
            Clear completed ({done.length})
          </button>
        )}
      </header>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto bg-subtle">
        <div className="mx-auto max-w-[680px] px-6 py-6">
          <TodoTasks workspaceId={ws.id} autoFocus />
        </div>
      </div>
    </div>
  );
}

/**
 * The task editor: add, check off, edit, delete and drag to reorder. Used by the
 * full-page list view and by the inspector when a list lane is selected.
 */
export function TodoTasks({ workspaceId, autoFocus = false, compact = false }: { workspaceId: string; autoFocus?: boolean; compact?: boolean }) {
  const { open, done } = useTodoLists(workspaceId);
  const [text, setText] = useState('');
  const [showDone, setShowDone] = useState(!compact);
  const [drag, setDrag] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sprite = useSprite(todoAgentId(workspaceId), 'notepad');
  // Focus after mount effects, so a closing dialog restoring its own focus doesn't win.
  useEffect(() => {
    if (!autoFocus) return;
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [workspaceId, autoFocus]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText('');
    try {
      const t = await api.addTodo(workspaceId, value);
      // The broadcast usually lands first; add it ourselves if not.
      const cur = useStore.getState().todos;
      if (!cur.some((x) => x.id === t.id)) useStore.setState({ todos: [...cur, t] });
    } catch (err) {
      setText(value);
      useStore.getState().showToast((err as Error).message, 'error');
    }
    inputRef.current?.focus();
  };

  /** Drop `id` before or after `targetId` by giving it a position between its new neighbours. */
  const move = (id: string, targetId: string, after: boolean) => {
    if (id === targetId) return;
    const rest = open.filter((t) => t.id !== id);
    const i = rest.findIndex((t) => t.id === targetId);
    if (i < 0) return;
    const at = after ? i + 1 : i;
    const prev = rest[at - 1]?.position;
    const next = rest[at]?.position;
    const position = prev === undefined ? (next ?? 1) - 1 : next === undefined ? prev + 1 : (prev + next) / 2;
    void patchTodo(id, { position });
  };

  const allDone = open.length === 0 && done.length > 0;

  return (
    <>
      <form onSubmit={add} className={`flex items-center gap-2 rounded-2xl border border-line bg-white p-1.5 pl-4 shadow-soft focus-within:border-st-running ${compact ? 'mb-3' : 'mb-5'}`}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden className="shrink-0 text-ink-faint"><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
        <input ref={inputRef} value={text} onChange={(e) => setText(e.target.value)} maxLength={500}
          placeholder="Add a task and press Enter" aria-label="New task"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-[14px] text-ink placeholder:text-ink-faint focus:outline-none" />
        <button type="submit" disabled={!text.trim()} className="shrink-0 rounded-full bg-st-running px-4 py-1.5 text-[12.5px] font-bold text-white shadow-soft hover:brightness-110 disabled:bg-chip disabled:text-ink-faint disabled:shadow-none">
          Add
        </button>
      </form>

      {open.length === 0 && (
        <div className={`flex flex-col items-center text-center ${compact ? 'py-4' : 'py-10'}`}>
          <img src={spriteDataUrl(sprite, allDone ? 'cheer' : 'sleep', compact ? 52 : 72)} width={compact ? 52 : 72} height={compact ? 52 : 72} alt="" />
          <div className="display mt-2 text-[15px] text-ink">{allDone ? 'All done!' : 'Nothing to do yet'}</div>
          <div className="mt-0.5 text-[12.5px] text-ink-muted">{allDone ? 'Every task on this list is checked off.' : 'Tasks you add here are just for you; no agents involved.'}</div>
        </div>
      )}

      {open.length > 0 && (
        <ul className="space-y-1.5" aria-label="Open tasks" onDragEnd={() => setDrag(null)}>
          {open.map((t) => (
            <TodoRow key={t.id} t={t}
              dragging={drag?.id === t.id}
              dropMark={drag && drag.over === t.id && drag.id !== t.id ? (drag.after ? 'after' : 'before') : null}
              onDragStart={() => setDrag({ id: t.id, over: null, after: false })}
              onDragOver={(after) => setDrag((d) => (d ? { ...d, over: t.id, after } : d))}
              onDrop={() => { if (drag) move(drag.id, t.id, drag.after); setDrag(null); }}
            />
          ))}
        </ul>
      )}

      {done.length > 0 && (
        <section className={compact ? 'mt-4' : 'mt-6'} aria-label="Completed tasks">
          <button onClick={() => setShowDone(!showDone)} aria-expanded={showDone}
            className="mb-1.5 flex items-center gap-1.5 px-1 text-[11.5px] font-bold text-ink-muted hover:text-ink">
            <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden className={`transition-transform ${showDone ? 'rotate-90' : ''}`}><path d="M3 1.5L7 5l-4 3.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
            Completed · {done.length}
          </button>
          {showDone && <ul className="space-y-1.5">{done.map((t) => <TodoRow key={t.id} t={t} />)}</ul>}
        </section>
      )}
    </>
  );
}

/** Clear a list's completed tasks (optimistic). */
export const clearDoneTodos = (workspaceId: string) =>
  optimistic((list) => list.filter((t) => t.workspaceId !== workspaceId || !t.done), () => api.clearDoneTodos(workspaceId));

function TodoRow({ t, dragging, dropMark, onDragStart, onDragOver, onDrop }: {
  t: TodoItem;
  dragging?: boolean;
  dropMark?: 'before' | 'after' | null;
  onDragStart?: () => void;
  onDragOver?: (after: boolean) => void;
  onDrop?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(t.text);
  const draggable = !!onDragStart && !editing;

  const save = () => {
    setEditing(false);
    const v = draft.trim();
    if (!v) { setDraft(t.text); return; }
    if (v !== t.text) void patchTodo(t.id, { text: v });
  };

  return (
    <li
      draggable={draggable}
      onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.text); onDragStart?.(); }}
      onDragOver={onDragOver && ((e) => {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        onDragOver(e.clientY > r.top + r.height / 2);
      })}
      onDrop={onDrop && ((e) => { e.preventDefault(); onDrop(); })}
      className={`group relative flex items-center gap-3 rounded-xl border bg-white px-3 py-2.5 ${dragging ? 'opacity-40' : ''} ${t.done ? 'border-transparent bg-white/60' : 'border-line shadow-soft'}`}
    >
      {dropMark && <span className={`pointer-events-none absolute right-2 left-2 h-0.5 rounded-full bg-st-running ${dropMark === 'before' ? '-top-1' : '-bottom-1'}`} />}
      {draggable && (
        <span className="-ml-1 hidden cursor-grab text-ink-faint group-hover:block" title="Drag to reorder" aria-hidden>
          <svg width="8" height="14" viewBox="0 0 8 14" fill="currentColor"><circle cx="2" cy="2" r="1.3" /><circle cx="6" cy="2" r="1.3" /><circle cx="2" cy="7" r="1.3" /><circle cx="6" cy="7" r="1.3" /><circle cx="2" cy="12" r="1.3" /><circle cx="6" cy="12" r="1.3" /></svg>
        </span>
      )}
      <button onClick={() => void patchTodo(t.id, { done: !t.done })} role="checkbox" aria-checked={t.done} aria-label={t.done ? `Mark "${t.text}" as not done` : `Mark "${t.text}" as done`}
        className={`grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border-2 ${t.done ? 'border-st-completed bg-st-completed text-white' : 'border-line-strong text-transparent hover:border-st-completed hover:text-st-completed/50'}`}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 5.2l2 2L8 3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {editing ? (
        <input autoFocus value={draft} maxLength={500} aria-label="Edit task"
          onChange={(e) => setDraft(e.target.value)} onBlur={save}
          onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { e.stopPropagation(); setDraft(t.text); setEditing(false); } }}
          className="min-w-0 flex-1 rounded-md border border-st-running bg-white px-1.5 py-0.5 text-[13.5px] text-ink focus:outline-none" />
      ) : (
        <span onDoubleClick={() => { setDraft(t.text); setEditing(true); }} title="Double-click to edit"
          className={`min-w-0 flex-1 text-[13.5px] break-words ${t.done ? 'text-ink-faint line-through' : 'text-ink'}`}>
          {t.text}
        </span>
      )}
      {!t.done && !editing && <DueControl t={t} />}
      {t.done && t.completedAt && <span className="shrink-0 text-[11px] text-ink-faint" title={new Date(t.completedAt).toLocaleString()}>{fmtAgo(t.completedAt, now())}</span>}
      {!editing && (
        <span className="hidden shrink-0 gap-0.5 group-focus-within:flex group-hover:flex">
          {!t.done && <button className="rounded-md px-1.5 text-[11px] text-ink-faint hover:bg-chip hover:text-ink" onClick={() => { setDraft(t.text); setEditing(true); }}>Edit</button>}
          <button className="rounded-md px-1.5 text-[13px] leading-none text-ink-faint hover:bg-st-failed/10 hover:text-st-failed" onClick={() => void removeTodo(t.id)} aria-label={`Delete "${t.text}"`} title="Delete">✕</button>
        </span>
      )}
    </li>
  );
}

/** Next 5 pm (today if it's still ahead, else tomorrow): a sensible default deadline. */
function defaultDue(): number {
  const d = new Date(now());
  d.setHours(17, 0, 0, 0);
  if (d.getTime() <= now() + 30 * 60_000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Deadline chip for an open task: shows urgency, click to set, change or clear it. */
export function DueControl({ t }: { t: TodoItem }) {
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  // Re-render every 30s so "due in …" and the colour stay current.
  useEffect(() => { if (!t.dueAt) return; const id = setInterval(() => tick((x) => x + 1), 30_000); return () => clearInterval(id); }, [t.dueAt]);
  const level = urgencyOf(t.dueAt, now());
  const set = (dueAt: number | null) => { setOpen(false); if (dueAt !== (t.dueAt ?? null)) void patchTodo(t.id, { dueAt }); };

  if (open) {
    return (
      <span className="flex shrink-0 items-center gap-1" onMouseDown={(e) => e.stopPropagation()}>
        <input type="datetime-local" autoFocus aria-label={`Deadline for "${t.text}"`}
          defaultValue={toLocalInput(t.dueAt ?? defaultDue())}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
            if (e.key === 'Enter') { const v = Date.parse((e.target as HTMLInputElement).value); if (!Number.isNaN(v)) set(v); }
          }}
          onBlur={(e) => { const v = Date.parse(e.target.value); if (!Number.isNaN(v)) set(v); else setOpen(false); }}
          className="rounded-md border border-st-running bg-white px-1 py-0.5 text-[11.5px] text-ink focus:outline-none" />
        {t.dueAt && <button className="rounded-md px-1.5 text-[11px] font-semibold text-ink-faint hover:bg-chip hover:text-ink" onMouseDown={(e) => { e.preventDefault(); set(null); }}>Clear</button>}
      </span>
    );
  }
  if (!t.dueAt || !level) {
    return (
      <button onClick={() => setOpen(true)} title="Set a deadline" aria-label={`Set a deadline for "${t.text}"`}
        className="hidden shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-semibold text-ink-faint hover:bg-chip hover:text-ink group-focus-within:flex group-hover:flex">
        <CalendarIcon />Deadline
      </button>
    );
  }
  const color = URGENCY_COLOR[level];
  return (
    <button onClick={() => setOpen(true)} title={`${URGENCY_LABEL[level]} · ${new Date(t.dueAt).toLocaleString()} · click to change`}
      className="flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold"
      style={{ color: level === 'soon' ? '#8a6400' : color, background: `${color}22` }}>
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      {fmtDue(t.dueAt, now())}
    </button>
  );
}

function CalendarIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
      <rect x="2" y="3" width="12" height="11" rx="2.5" /><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" strokeLinecap="round" />
    </svg>
  );
}
