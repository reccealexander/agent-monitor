import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { AgentEvent, ServerMessage } from '../shared/types.ts';
import { EventStore } from '../server/store.ts';
import { Hub, validateEvent } from '../server/hub.ts';

const mk = (i: number, extra: Partial<AgentEvent> = {}): AgentEvent => ({
  id: `ev${i}`, workspaceId: 'ws1', agentId: 'a', type: 'message_emitted', timestamp: new Date(Date.UTC(2026, 10, 27, 12, 0, i)).toISOString(), summary: `m${i}`, ...extra,
});

describe('event store + validation', () => {
  it('persists, dedupes and assigns monotonic seq', () => {
    const store = new EventStore(':memory:');
    const first = store.append([mk(1), mk(2)]);
    expect(first.map((e) => e.seq)).toEqual([1, 2]);
    expect(store.append([mk(2), mk(3)]).map((e) => e.id)).toEqual(['ev3']);
    expect(store.eventsSince(1, 10).map((e) => e.id)).toEqual(['ev2', 'ev3']);
    expect(store.eventsForWorkspace('ws1').map((e) => e.summary)).toEqual(['m1', 'm2', 'm3']);
    store.close();
  });

  it('rejects malformed events', () => {
    expect(validateEvent({ ...mk(1), type: 'nope' }).ok).toBe(false);
    expect(validateEvent({ ...mk(1), timestamp: 'yesterday' }).ok).toBe(false);
    expect(validateEvent({ ...mk(1), agentId: '' }).ok).toBe(false);
    expect(validateEvent({ ...mk(1), payload: [1, 2] }).ok).toBe(false);
    expect(validateEvent(mk(1)).ok).toBe(true);
  });
});

describe('websocket streaming and reconnection', () => {
  let server: http.Server;
  let hub: Hub;
  let port = 0;
  beforeAll(async () => {
    hub = new Hub(new EventStore(':memory:'), () => {});
    server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => hub.addClient(ws));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => { await hub.shutdown(); server.close(); });

  const connect = () => new Promise<{ ws: WebSocket; messages: ServerMessage[] }>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages: ServerMessage[] = [];
    ws.on('message', (d) => messages.push(JSON.parse(String(d))));
    ws.on('open', () => resolve({ ws, messages }));
  });
  const until = async (fn: () => boolean) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

  it('streams live events and replays missed ones on resume', async () => {
    const c1 = await connect();
    await until(() => c1.messages.some((m) => m.type === 'hello'));
    hub.ingest([mk(1), mk(2)]);
    await until(() => c1.messages.some((m) => m.type === 'events'));
    const live = c1.messages.filter((m) => m.type === 'events').flatMap((m) => (m as { events: AgentEvent[] }).events);
    expect(live.map((e) => e.id)).toEqual(['ev1', 'ev2']);
    const lastSeq = live[live.length - 1].seq!;
    c1.ws.close();

    hub.ingest([mk(3), mk(4)]); // while disconnected
    hub.ingest([mk(2)]); // duplicate is not re-broadcast

    const c2 = await connect();
    await until(() => c2.messages.some((m) => m.type === 'hello'));
    const hello = c2.messages.find((m) => m.type === 'hello') as Extract<ServerMessage, { type: 'hello' }>;
    expect(hello.bootId).toBe(hub.bootId);
    c2.ws.send(JSON.stringify({ type: 'resume', sinceSeq: lastSeq }));
    await until(() => c2.messages.some((m) => m.type === 'events'));
    const replay = c2.messages.filter((m) => m.type === 'events').flatMap((m) => (m as { events: AgentEvent[] }).events);
    expect(replay.map((e) => e.id)).toEqual(['ev3', 'ev4']);
    c2.ws.close();
  });

  it('publishes a cross-workspace agent index, newest activity first', () => {
    hub.ingest([
      mk(10, { workspaceId: 'ws2', agentId: 'p', type: 'agent_started', payload: { name: 'Parent' } }),
      mk(11, { workspaceId: 'ws2', agentId: 'c', parentAgentId: 'p', type: 'approval_requested', payload: { requestId: 'r', description: 'Edit main.ts' } }),
    ]);
    const idx = hub.agentIndex();
    expect(idx.map((a) => a.id)).toEqual(['c', 'p', 'a']);
    const c = idx.find((a) => a.id === 'c')!;
    expect(c).toMatchObject({ workspaceId: 'ws2', parentId: 'p', status: 'waiting_approval', attentionDetail: 'Edit main.ts' });
    expect(idx.find((a) => a.id === 'p')!.childCount).toBe(1);
  });

  it('applies nicknames to the index without touching stored events', () => {
    hub.setAlias('c', 'Reviewer');
    const c = hub.agentIndex().find((a) => a.id === 'c')!;
    expect(c).toMatchObject({ name: 'Reviewer', originalName: 'agent c' });
    expect(hub.aliases()).toEqual({ c: 'Reviewer' });
    hub.setAlias('c', null);
    expect(hub.agentIndex().find((a) => a.id === 'c')!).toMatchObject({ name: 'agent c', originalName: null });
  });

  it('archives agents: flagged in the index, left out of status counts, reversible', () => {
    const before = hub.summaries().find((x) => x.workspaceId === 'ws2')!.counts.total;
    hub.setArchived('c', true);
    expect(hub.agentIndex().find((a) => a.id === 'c')!.archived).toBe(true);
    expect(hub.summaries().find((x) => x.workspaceId === 'ws2')!.counts.total).toBe(before - 1);
    hub.setArchived('c', false);
    expect(hub.agentIndex().find((a) => a.id === 'c')!.archived).toBe(false);
    expect(hub.summaries().find((x) => x.workspaceId === 'ws2')!.counts.total).toBe(before);
  });

  it('stores per-agent sprite picks and clears them', () => {
    hub.setSpriteChoice('c', { kind: 'owl', color: '#a47b57' });
    hub.setSpriteChoice('p', { kind: 'penguin' });
    expect(hub.spriteChoices()).toEqual({ c: { kind: 'owl', color: '#a47b57' }, p: { kind: 'penguin' } });
    hub.setSpriteChoice('c', null);
    hub.setSpriteChoice('p', {});
    expect(hub.spriteChoices()).toEqual({});
  });

  it('serves workspace summaries from the server-side projection', () => {
    const s = hub.summaries().find((x) => x.workspaceId === 'ws1')!;
    expect(s.eventCount).toBe(4);
    expect(s.counts.total).toBe(1);
  });
});

describe('to-do workspaces', () => {
  it('creates an agent-less list, stores tasks in order, and toggles, edits and clears them', () => {
    const store = new EventStore(':memory:');
    const hub = new Hub(store, () => {});
    const w = hub.createWorkspace({ name: 'Errands', directory: '/tmp', kind: 'todo' });
    expect(w).toMatchObject({ kind: 'todo', directory: null, source: 'user' });
    expect(hub.updateWorkspace(w.id, { directory: '/tmp' })!.directory).toBeNull();

    const a = hub.addTodo(w.id, '  buy\n milk  ') as { id: string; text: string; position: number };
    const b = hub.addTodo(w.id, 'call bank') as { id: string; position: number };
    expect(a.text).toBe('buy milk');
    expect(b.position).toBeGreaterThan(a.position);
    expect(hub.addTodo(w.id, '   ')).toEqual({ error: 'task text is empty' });

    const agents = hub.createWorkspace({ name: 'Repo' });
    expect(agents.kind).toBeUndefined();
    expect(hub.addTodo(agents.id, 'nope')).toEqual({ error: 'not a to-do workspace' });

    const done = hub.updateTodo(a.id, { done: true }) as { done: boolean; completedAt: number | null };
    expect(done.done).toBe(true);
    expect(done.completedAt).not.toBeNull();
    hub.updateTodo(b.id, { text: 'call the bank', position: a.position - 1 });
    expect(hub.todos().map((t) => t.text)).toEqual(['call the bank', 'buy milk']);

    expect(hub.clearDoneTodos(w.id)).toBe(1);
    expect(hub.todos().map((t) => t.id)).toEqual([b.id]);
    expect(hub.deleteTodo(b.id)).toBe(true);
    expect(hub.deleteTodo(b.id)).toBe(false);

    hub.addTodo(w.id, 'left behind');
    hub.deleteWorkspace(w.id);
    expect(hub.todos()).toEqual([]);
    void hub.shutdown();
    store.close();
  });
});
