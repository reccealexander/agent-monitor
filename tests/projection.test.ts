import { describe, expect, it } from 'vitest';
import type { AgentEvent, AgentEventType } from '../shared/types.ts';
import {
  EventLog, applyEvent, compareEvents, computeDescendantStats, createState, flattenLanes, project, summarizeWorkspace,
} from '../shared/projection.ts';

const T0 = Date.parse('2026-11-27T12:00:00.000Z');
let n = 0;
function ev(agentId: string, type: AgentEventType, sec: number, extra: Partial<AgentEvent> = {}): AgentEvent {
  return { id: `e${n++}`, workspaceId: 'w', agentId, type, timestamp: new Date(T0 + sec * 1000).toISOString(), ...extra };
}

/** root ─┬─ a ── a1 ── a1x      (3 levels below root)
 *        └─ b                   (b fails; a1 completes before root) */
function treeEvents(): AgentEvent[] {
  n = 0;
  return [
    ev('root', 'agent_started', 0, { payload: { name: 'Root' } }),
    ev('root', 'subagent_spawned', 5, { payload: { childAgentId: 'a', childName: 'A', groupId: 'g1' } }),
    ev('root', 'subagent_spawned', 5, { sequence: 1, payload: { childAgentId: 'b', childName: 'B', groupId: 'g1' } }),
    ev('a', 'agent_started', 6, { parentAgentId: 'root', payload: { name: 'A' } }),
    ev('b', 'agent_started', 6, { parentAgentId: 'root', payload: { name: 'B' } }),
    ev('a', 'subagent_spawned', 10, { parentAgentId: 'root', payload: { childAgentId: 'a1' } }),
    ev('a1', 'agent_started', 11, { parentAgentId: 'a', payload: { name: 'A1' } }),
    ev('a1', 'subagent_spawned', 12, { parentAgentId: 'a', payload: { childAgentId: 'a1x' } }),
    ev('a1x', 'agent_started', 13, { parentAgentId: 'a1', payload: { name: 'A1x' } }),
    ev('b', 'agent_failed', 20, { parentAgentId: 'root', summary: 'boom' }),
    ev('a1x', 'agent_completed', 25, { parentAgentId: 'a1' }),
    ev('a1', 'agent_completed', 30, { parentAgentId: 'a' }),
    ev('root', 'subagent_spawned', 40, { payload: { childAgentId: 'c', childName: 'C' } }),
  ];
}

describe('recursive tree projection', () => {
  it('builds explicit parent/child links of arbitrary depth', () => {
    const s = project(treeEvents());
    expect(s.rootIds).toEqual(['root']);
    expect(s.agents.get('root')!.childIds.sort()).toEqual(['a', 'b', 'c']);
    expect(s.agents.get('a1x')!.depth).toBe(3);
    expect(s.agents.get('a1x')!.parentId).toBe('a1');
  });

  it('groups simultaneous spawns into one marker and keeps later spawns separate', () => {
    const root = project(treeEvents()).agents.get('root')!;
    expect(root.spawns).toHaveLength(2);
    expect(root.spawns[0].childIds).toEqual(['a', 'b']);
    expect(root.spawns[1].childIds).toEqual(['c']);
  });

  it('creates a placeholder for a spawned child before its own events arrive', () => {
    const c = project(treeEvents()).agents.get('c')!;
    expect(c.placeholder).toBe(true);
    expect(c.name).toBe('C');
    expect(c.status).toBe('starting');
  });

  it('flattens lanes only for expanded parents, children ordered by creation time', () => {
    const s = project(treeEvents());
    expect(flattenLanes(s, new Set()).map((r) => r.agentId)).toEqual(['root']);
    expect(flattenLanes(s, new Set(['root'])).map((r) => r.agentId)).toEqual(['root', 'a', 'b', 'c']);
    const deep = flattenLanes(s, new Set(['root', 'a', 'a1']));
    expect(deep.map((r) => `${r.agentId}@${r.depth}`)).toEqual(['root@0', 'a@1', 'a1@2', 'a1x@3', 'b@1', 'c@1']);
    expect(deep[3].parentRow).toBe(2);
  });

  it('expansion state never changes agent state (collapse does not touch execution)', () => {
    const s = project(treeEvents());
    const before = JSON.stringify([...s.agents.values()].map((a) => [a.id, a.status, a.childIds]));
    flattenLanes(s, new Set(['root', 'a']));
    flattenLanes(s, new Set());
    expect(JSON.stringify([...s.agents.values()].map((a) => [a.id, a.status, a.childIds]))).toBe(before);
  });

  it('aggregates descendant statuses for collapsed summaries', () => {
    const stats = computeDescendantStats(project(treeEvents())).get('root')!;
    expect(stats.total).toBe(5);
    expect(stats.byStatus.failed).toBe(1);
    expect(stats.byStatus.completed).toBe(2);
  });

  it('keeps subagents that outlive or finish before their parent', () => {
    const events = [...treeEvents(), ev('root', 'agent_completed', 45), ev('c', 'agent_started', 50, { parentAgentId: 'root' })];
    const s = project(events);
    expect(s.agents.get('root')!.status).toBe('completed');
    expect(s.agents.get('c')!.status).toBe('running');
    expect(s.agents.get('b')!.status).toBe('failed'); // failed subagents stay in the trace
  });

  it('ignores relationships that would create a cycle', () => {
    n = 0;
    const s = project([
      ev('x', 'agent_started', 0),
      ev('y', 'agent_started', 1, { parentAgentId: 'x' }),
      ev('x', 'message_emitted', 2, { parentAgentId: 'y' }),
    ]);
    expect(s.agents.get('x')!.parentId).toBeNull();
    expect(s.agents.get('y')!.parentId).toBe('x');
  });
});

describe('event ordering', () => {
  it('orders by timestamp, then sequence, then id', () => {
    n = 0;
    const a = ev('r', 'message_emitted', 1, { sequence: 2 });
    const b = ev('r', 'message_emitted', 1, { sequence: 1 });
    const c = ev('r', 'message_emitted', 0);
    expect([a, b, c].sort(compareEvents)).toEqual([c, b, a]);
  });

  it('produces the same projection regardless of arrival order', () => {
    const events = treeEvents();
    const shuffled = [...events].reverse();
    const log = new EventLog();
    for (const e of shuffled) log.insert([e]);
    expect(log.events.map((e) => e.id)).toEqual([...events].sort(compareEvents).map((e) => e.id));
    const a = project(events), b = project(log.events);
    for (const [id, ag] of a.agents) {
      expect(b.agents.get(id)!.status).toBe(ag.status);
      expect(b.agents.get(id)!.parentId).toBe(ag.parentId);
    }
  });

  it('reports out-of-order inserts so callers can re-project', () => {
    const [e1, e2, e3] = treeEvents();
    const log = new EventLog();
    expect(log.insert([e1, e3]).outOfOrder).toBe(false);
    expect(log.insert([e2]).outOfOrder).toBe(true);
    expect(log.events.map((e) => e.id)).toEqual([e1.id, e2.id, e3.id]);
  });

  it('deduplicates by id (reconnection / re-tailing)', () => {
    const events = treeEvents();
    const log = new EventLog();
    log.insert(events);
    const again = log.insert(events.slice(0, 5));
    expect(again.inserted).toHaveLength(0);
    expect(log.size).toBe(events.length);
  });

  it('links a child whose events arrive before the parent spawn event', () => {
    n = 0;
    const log = new EventLog();
    log.insert([ev('kid', 'agent_started', 5, { parentAgentId: 'p' })]);
    log.insert([ev('p', 'agent_started', 0), ev('p', 'subagent_spawned', 4, { payload: { childAgentId: 'kid' } })]);
    const s = project(log.events);
    expect(s.agents.get('kid')!.parentId).toBe('p');
    expect(s.agents.get('p')!.spawns[0].childIds).toEqual(['kid']);
  });
});

describe('historical replay', () => {
  it('reconstructs which agents existed and their statuses at a timestamp', () => {
    const events = treeEvents();
    const at15 = project(events, T0 + 15_000);
    expect([...at15.agents.keys()].sort()).toEqual(['a', 'a1', 'a1x', 'b', 'root']);
    expect(at15.agents.get('b')!.status).toBe('running');
    expect(at15.agents.get('a1x')!.status).toBe('running');
    const at35 = project(events, T0 + 35_000);
    expect(at35.agents.get('b')!.status).toBe('failed');
    expect(at35.agents.get('a1')!.status).toBe('completed');
    expect(at35.agents.has('c')).toBe(false);
    expect(project(events, T0 - 1).agents.size).toBe(0);
  });

  it('replaying a prefix equals incremental live application up to that point', () => {
    const events = treeEvents();
    const cut = T0 + 12_000;
    const live = createState();
    for (const e of events) if (Date.parse(e.timestamp) <= cut) applyEvent(live, e);
    const replay = project(events, cut);
    expect([...replay.agents.keys()]).toEqual([...live.agents.keys()]);
    for (const [id, a] of live.agents) expect(replay.agents.get(id)!.status).toBe(a.status);
  });

  it('EventLog.countUntil finds the replay cut point', () => {
    const log = new EventLog();
    log.insert(treeEvents());
    expect(log.countUntil(T0 + 6_000)).toBe(5);
    expect(log.countUntil(T0 - 1)).toBe(0);
  });
});

describe('status and telemetry semantics', () => {
  it('tracks approval, blocking, pause and idle transitions from events only', () => {
    n = 0;
    const events = [
      ev('r', 'agent_started', 0),
      ev('r', 'approval_requested', 1, { payload: { requestId: 'q1', respondable: true } }),
    ];
    let s = project(events);
    expect(s.agents.get('r')!.status).toBe('waiting_approval');
    expect(s.agents.get('r')!.pendingApproval!.respondable).toBe(true);
    events.push(ev('r', 'approval_resolved', 2, { payload: { requestId: 'q1', decision: 'approved' } }));
    events.push(ev('r', 'agent_blocked', 3, { summary: 'Rate limited' }));
    s = project(events);
    expect(s.agents.get('r')!.status).toBe('blocked');
    expect(s.agents.get('r')!.blockedReason).toBe('Rate limited');
    events.push(ev('r', 'tool_started', 4, { payload: { toolCallId: 't', toolName: 'Read' } }));
    s = project(events);
    expect(s.agents.get('r')!.status).toBe('running'); // observable activity unblocks
    expect(s.agents.get('r')!.activity).toBe('tool');
    events.push(ev('r', 'agent_idle', 5));
    events.push(ev('r', 'message_emitted', 6, { payload: { kind: 'user', text: 'next' } }));
    s = project(events);
    expect(s.agents.get('r')!.status).toBe('running');
    expect(s.agents.get('r')!.task).toBe('next');
  });

  it('keeps context occupancy separate from cumulative usage and preserves unknowns', () => {
    n = 0;
    const s = project([
      ev('r', 'agent_started', 0),
      ev('r', 'context_updated', 1, { payload: { contextTokens: 83_000, contextMax: 200_000, contextSource: 'measured', cumulativeInputTokens: 500_000 } }),
      ev('r', 'context_compacted', 2, { payload: { preTokens: 180_000, postTokens: 30_000 } }),
    ]);
    const tk = s.agents.get('r')!.tokens;
    expect(tk.contextTokens).toBe(30_000);
    expect(tk.cumulativeInputTokens).toBe(500_000);
    expect(tk.cumulativeOutputTokens).toBeNull();
    expect(tk.costUsd).toBeNull();
    expect(tk.compactions).toBe(1);
  });

  it('does not let sprite position advance on telemetry-only events', () => {
    n = 0;
    const s = project([ev('r', 'agent_started', 0), ev('r', 'context_updated', 9, { payload: { contextTokens: 1 } })]);
    expect(s.agents.get('r')!.lastMoveAt).toBe(T0);
  });

  it('uses a reported session total instead of summing subagent estimates', () => {
    n = 0;
    const s = project([
      ev('r', 'agent_started', 0),
      ev('r', 'context_updated', 1, { payload: { costUsd: 1, costSource: 'estimated', sessionCostUsd: 3 } }),
      ev('k', 'agent_started', 2, { parentAgentId: 'r' }),
      ev('k', 'context_updated', 3, { parentAgentId: 'r', payload: { costUsd: 0.5, costSource: 'estimated' } }),
      ev('z', 'agent_started', 4),
      ev('z', 'context_updated', 5, { payload: { costUsd: 0.25, costSource: 'estimated' } }),
    ]);
    const sum = summarizeWorkspace('w', s);
    expect(sum.costUsd).toBeCloseTo(3.25);
    expect(sum.costSource).toBe('estimated');
    expect(sum.counts.total).toBe(3);
  });
});
