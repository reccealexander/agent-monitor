import { describe, expect, it } from 'vitest';
import { EventStore } from '../server/store.ts';
import { Hub } from '../server/hub.ts';
import { flattenLanes, project, summarizeWorkspace } from '../shared/projection.ts';
import { todoAgentId, type AgentEvent } from '../shared/types.ts';

const quiet = () => {};
const laneOf = (hub: Hub, wsId: string) => project(hub.store.eventsForWorkspace(wsId)).agents.get(todoAgentId(wsId))!;

describe('to-do list lanes', () => {
  it('records every list change as a lane in the event history', async () => {
    const hub = new Hub(new EventStore(':memory:'), quiet);
    const w = hub.createWorkspace({ name: 'Errands', kind: 'todo' });
    let lane = laneOf(hub, w.id);
    expect(lane).toMatchObject({ name: 'Errands', runtime: 'todo', role: 'To-do list', sprite: 'notepad', status: 'idle' });
    expect(lane.todo!.items).toEqual([]);

    const a = hub.addTodo(w.id, 'buy milk') as { id: string };
    const b = hub.addTodo(w.id, 'call bank') as { id: string };
    hub.updateTodo(a.id, { done: true });
    hub.updateTodo(b.id, { text: 'call the bank' });
    lane = laneOf(hub, w.id);
    expect(lane.status).toBe('idle');
    expect(lane.todo!.items.map((x) => [x.text, x.done])).toEqual([['buy milk', true], ['call the bank', false]]);

    // Checking the last open task completes the list (the sprite cheers); reopening revives it.
    hub.updateTodo(b.id, { done: true });
    expect(laneOf(hub, w.id).status).toBe('completed');
    hub.updateTodo(b.id, { done: false });
    expect(laneOf(hub, w.id)).toMatchObject({ status: 'idle', endedAt: null });

    hub.clearDoneTodos(w.id);
    hub.deleteTodo(b.id);
    lane = laneOf(hub, w.id);
    expect(lane.todo!.items).toEqual([]);
    const summaries = hub.store.eventsForWorkspace(w.id).map((e) => e.summary).filter(Boolean);
    expect(summaries).toEqual([
      'List created: Errands', 'Added: buy milk', 'Added: call bank', 'Done: buy milk', 'Edited: call the bank',
      'Done: call the bank', 'Reopened: call the bank', 'Cleared 1 completed', 'Removed: call the bank',
    ]);

    // Renaming the list renames its lane.
    hub.updateWorkspace(w.id, { name: 'Weekend' });
    expect(laneOf(hub, w.id).name).toBe('Weekend');
    await hub.shutdown();
  });

  it('reconstructs a list at any point in history', async () => {
    const hub = new Hub(new EventStore(':memory:'), quiet);
    const w = hub.createWorkspace({ name: 'Errands', kind: 'todo' });
    hub.addTodo(w.id, 'one');
    const events = hub.store.eventsForWorkspace(w.id);
    const cut = Date.parse(events.at(-1)!.timestamp);
    // A later change, one second on.
    hub.ingest([{ ...events.at(-1)!, id: 'later', timestamp: new Date(cut + 1000).toISOString(), summary: 'Added: two',
      payload: { op: 'add', task: { id: 't2', text: 'two', done: false, position: 9, createdAt: cut + 1000, completedAt: null } } } as AgentEvent]);
    const all = hub.store.eventsForWorkspace(w.id);
    expect(project(all).agents.get(todoAgentId(w.id))!.todo!.items).toHaveLength(2);
    expect(project(all, cut).agents.get(todoAgentId(w.id))!.todo!.items.map((x) => x.text)).toEqual(['one']);
    await hub.shutdown();
  });

  it('gives lists created before list lanes a lane with their tasks', async () => {
    const store = new EventStore(':memory:');
    const first = new Hub(store, quiet);
    const w = first.createWorkspace({ name: 'Old list', kind: 'todo' });
    const t = first.addTodo(w.id, 'legacy task') as { id: string };
    first.updateTodo(t.id, { done: true });
    store.deleteWorkspaceEvents(w.id); // simulate a database from before lanes existed
    await first.shutdown();

    const hub = new Hub(store, quiet);
    const lane = laneOf(hub, w.id);
    expect(lane.name).toBe('Old list');
    expect(lane.todo!.items).toMatchObject([{ text: 'legacy task', done: true }]);
    expect(lane.status).toBe('completed');
    await hub.shutdown();
  });

  it('keeps lists out of agent counts', async () => {
    const hub = new Hub(new EventStore(':memory:'), quiet);
    const w = hub.createWorkspace({ name: 'Errands', kind: 'todo' });
    hub.addTodo(w.id, 'x');
    const s = summarizeWorkspace(w.id, project(hub.store.eventsForWorkspace(w.id)));
    expect(s.counts.total).toBe(0);
    expect(hub.agentIndex().find((a) => a.id === todoAgentId(w.id))!.todo).toEqual({ open: 1, done: 0 });
    await hub.shutdown();
  });
});

describe('lane order', () => {
  const ev = (agentId: string, t: number, parentAgentId?: string): AgentEvent => ({
    id: `${agentId}:${t}`, workspaceId: 'w', agentId, type: 'agent_started', timestamp: new Date(t).toISOString(), ...(parentAgentId ? { parentAgentId } : {}),
  });

  it('puts placed lanes first, in order, and new ones after by start time', () => {
    const state = project([ev('a', 1000), ev('b', 2000), ev('c', 3000), ev('d', 4000)]);
    const ids = (order?: string[]) => flattenLanes(state, new Set(), undefined, undefined, order ? new Map(order.map((id, i) => [id, i])) : undefined).map((r) => r.agentId);
    expect(ids()).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(['c', 'a'])).toEqual(['c', 'a', 'b', 'd']);
  });

  it('orders subagents among their siblings', () => {
    const state = project([ev('p', 1000), ev('x', 2000, 'p'), ev('y', 3000, 'p')]);
    const rows = flattenLanes(state, new Set(['p']), undefined, undefined, new Map([['y', 0], ['x', 1]]));
    expect(rows.map((r) => r.agentId)).toEqual(['p', 'y', 'x']);
  });

  it('stores a de-duplicated order on the server', async () => {
    const hub = new Hub(new EventStore(':memory:'), quiet);
    expect(hub.laneOrder()).toEqual([]);
    expect(hub.setLaneOrder(['b', 'a', 'b', '', 'c'])).toEqual(['b', 'a', 'c']);
    expect(hub.laneOrder()).toEqual(['b', 'a', 'c']);
    hub.setLaneOrder([]);
    expect(hub.laneOrder()).toEqual([]);
    await hub.shutdown();
  });
});

describe('task deadlines', () => {
  it('stores deadlines, records changes in the lane, and validates input', async () => {
    const { cleanDueAt } = await import('../server/hub.ts');
    expect(cleanDueAt(null)).toBeNull();
    expect(cleanDueAt('tomorrow')).toBeUndefined();
    expect(cleanDueAt(Number.NaN)).toBeUndefined();
    expect(cleanDueAt(1_800_000_000_000)).toBe(1_800_000_000_000);

    const hub = new Hub(new EventStore(':memory:'), quiet);
    const w = hub.createWorkspace({ name: 'Work', kind: 'todo' });
    const due = Date.now() + 3_600_000;
    const t = hub.addTodo(w.id, 'ship it', due) as { id: string; dueAt: number | null };
    expect(t.dueAt).toBe(due);
    expect(hub.todos()[0].dueAt).toBe(due);
    expect(laneOf(hub, w.id).todo!.items[0].dueAt).toBe(due);

    hub.updateTodo(t.id, { dueAt: null });
    expect(hub.todos()[0].dueAt).toBeNull();
    const last = hub.store.eventsForWorkspace(w.id).at(-1)!;
    expect(last.summary).toBe('Deadline removed: ship it');
    expect((last.payload as { op: string }).op).toBe('due');
    expect(laneOf(hub, w.id).todo!.items[0].dueAt).toBeNull();
    await hub.shutdown();
  });

  it('rates urgency by the most pressing open task', async () => {
    const { listUrgency, urgencyOf, fmtDue } = await import('../web/src/lib/urgency.ts');
    const now = 1_000_000_000_000, h = 3_600_000;
    expect(urgencyOf(null, now)).toBeNull();
    expect(urgencyOf(now - 1, now)).toBe('overdue');
    expect(urgencyOf(now + 5 * h, now)).toBe('day');
    expect(urgencyOf(now + 48 * h, now)).toBe('soon');
    expect(urgencyOf(now + 200 * h, now)).toBe('later');
    const items = [
      { text: 'later', done: false, dueAt: now + 200 * h },
      { text: 'finished', done: true, dueAt: now - h },
      { text: 'soon', done: false, dueAt: now + 30 * h },
      { text: 'none', done: false, dueAt: null },
    ];
    expect(listUrgency(items, now)).toMatchObject({ level: 'soon', text: 'soon', count: 2 });
    expect(listUrgency([{ text: 'x', done: false, dueAt: null }], now)).toBeNull();
    expect(fmtDue(now + 2 * h, now)).toBe('due in 2h');
    expect(fmtDue(now - 30 * 60_000, now)).toBe('overdue by 30m');
  });
});
