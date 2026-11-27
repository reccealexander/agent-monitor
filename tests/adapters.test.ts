import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../shared/types.ts';
import { project, flattenLanes } from '../shared/projection.ts';
import { agentState, newSession, parseRecord, spawnEvents, ccSubId, toolBubble } from '../server/adapters/claude-code-parser.ts';
import { parseCodexRecord, type CodexThread } from '../server/adapters/codex.ts';
import { SimulatorAdapter } from '../server/adapters/simulator.ts';
import type { AdapterContext } from '../server/adapters/types.ts';

// Records modeled on real Claude Code 2.1.x transcripts (contents shortened).
const SID = '07f68ea3-7a11-4ece-abfb-8f0ec0cd291b';
const rootLines: Record<string, unknown>[] = [
  { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-22T20:07:54.533Z', sessionId: SID },
  { type: 'user', uuid: 'u1', timestamp: '2026-11-22T20:07:54.551Z', cwd: '/repo', sessionId: SID, version: '2.1.312', message: { role: 'user', content: [{ type: 'text', text: 'Research the auth module' }] } },
  { type: 'user', uuid: 'u1m', isMeta: true, timestamp: '2026-11-22T20:07:54.552Z', cwd: '/repo', message: { role: 'user', content: '<system-reminder>ignored</system-reminder>' } },
  { type: 'assistant', uuid: 'a1', timestamp: '2026-11-22T20:08:05.729Z', cwd: '/repo', thinkingDisplay: 'summarized', message: { id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'Checking which files matter' }], usage: { input_tokens: 2, cache_creation_input_tokens: 10945, cache_read_input_tokens: 12816, output_tokens: 660 } } },
  // Same message id split across lines: usage must be counted once.
  { type: 'assistant', uuid: 'a2', timestamp: '2026-11-22T20:08:06.000Z', cwd: '/repo', message: { id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { description: 'Audit tokens', subagent_type: 'Explore', prompt: '…' } }], usage: { input_tokens: 2, cache_creation_input_tokens: 10945, cache_read_input_tokens: 12816, output_tokens: 660 } } },
  { type: 'assistant', uuid: 'a3', timestamp: '2026-11-22T20:08:07.000Z', cwd: '/repo', message: { id: 'msg_2', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'rm -rf /', description: 'Dangerous thing' } }], usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 24000, output_tokens: 50 } } },
  { type: 'user', uuid: 'u2', timestamp: '2026-11-22T20:08:08.000Z', cwd: '/repo', permissionDecision: { decision: 'reject', source: 'config' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_B', is_error: true, content: 'Permission denied' }] } },
  { type: 'system', subtype: 'api_error', uuid: 's1', timestamp: '2026-11-22T20:08:09.000Z', cwd: '/repo', error: { formatted: 'Connection lost' }, retryAttempt: 1, maxRetries: 10 },
  { type: 'user', uuid: 'u3', timestamp: '2026-11-22T20:09:04.410Z', cwd: '/repo', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: [{ type: 'text', text: 'report delivered' }] }] }, toolUseResult: { status: 'completed', agentId: 'af2be030749d2fc7f', totalTokens: 21935 } },
  { type: 'system', subtype: 'compact_boundary', uuid: 's2', timestamp: '2026-11-22T20:10:00.000Z', cwd: '/repo', compactMetadata: { trigger: 'auto', preTokens: 968894, postTokens: 19363 } },
  { type: 'assistant', uuid: 'a4', timestamp: '2026-11-22T20:10:05.000Z', cwd: '/repo', message: { id: 'msg_3', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done. Here is the summary.' }], usage: { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 19000, output_tokens: 300 } } },
  { type: 'cost-state', sessionId: SID, totalCostUSD: 2.52 },
];

function parseAll() {
  const session = newSession(SID, 'w', '/repo');
  const root = agentState(session, `cc:${SID}`, true, null);
  const out: AgentEvent[] = [];
  rootLines.forEach((rec, i) => out.push(...parseRecord(rec, { session, agent: root, line: i + 1 })));
  // subagent transcript, attributed via meta.json toolUseId
  const childId = ccSubId(SID, 'af2be030749d2fc7f');
  const child = agentState(session, childId, false, `cc:${SID}`);
  child.meta = { agentType: 'Explore', description: 'Audit tokens', toolUseId: 'toolu_A', spawnDepth: 1, requestShape: 'foreground' };
  out.push(...spawnEvents(session, child));
  out.push(...parseRecord({ type: 'user', uuid: 'c1', isSidechain: true, agentId: 'af2be030749d2fc7f', timestamp: '2026-11-22T20:08:07.500Z', cwd: '/repo', message: { role: 'user', content: 'Audit where tokens are stored' } }, { session, agent: child, line: 1 }));
  out.push(...parseRecord({ type: 'assistant', uuid: 'c2', isSidechain: true, timestamp: '2026-11-22T20:08:30.000Z', cwd: '/repo', message: { id: 'msg_c', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'toolu_C', name: 'Grep', input: { pattern: 'token' } }], usage: { input_tokens: 10, cache_creation_input_tokens: 4000, cache_read_input_tokens: 0, output_tokens: 20 } } }, { session, agent: child, line: 2 }));
  return { out, session, childId };
}

describe('Claude Code transcript parser', () => {
  it('emits a normalized event stream with explicit hierarchy', () => {
    const { out, childId } = parseAll();
    const types = out.map((e) => e.type);
    expect(types[0]).toBe('agent_started');
    expect(types).toContain('subagent_spawned');
    expect(types).toContain('context_compacted');
    expect(types).toContain('agent_blocked');
    expect(types).toContain('agent_idle');
    const s = project([...out].sort((a, b) => a.timestamp.localeCompare(b.timestamp) || (a.sequence ?? 0) - (b.sequence ?? 0)));
    const root = s.agents.get(`cc:${SID}`)!;
    expect(root.name).toBe('Research the auth module');
    expect(root.childIds).toEqual([childId]);
    expect(s.agents.get(childId)!.name).toBe('Audit tokens');
    expect(s.agents.get(childId)!.status).toBe('completed');
    expect(flattenLanes(s, new Set([`cc:${SID}`]))).toHaveLength(2);
    expect(root.status).toBe('idle');
  });

  it('counts usage once per API message and reports occupancy as measured', () => {
    const { out } = parseAll();
    const usage = out.filter((e) => e.type === 'context_updated' && e.agentId === `cc:${SID}` && e.payload?.contextTokens !== undefined);
    expect(usage).toHaveLength(3); // msg_1 (deduped), msg_2, msg_3
    expect(usage[0].payload).toMatchObject({ contextTokens: 2 + 10945 + 12816, contextSource: 'measured', contextMax: 1_000_000, contextMaxSource: 'inferred', cumulativeOutputTokens: 660 });
    const cost = out.find((e) => e.payload?.sessionCostUsd !== undefined)!;
    expect(cost.payload!.sessionCostUsd).toBe(2.52);
    expect(cost.payload!.costSource).toBeUndefined();
  });

  it('marks permission rejections as denied and shows only exposed reasoning summaries', () => {
    const { out } = parseAll();
    const denied = out.find((e) => e.type === 'tool_completed' && e.payload?.toolCallId === 'toolu_B')!;
    expect(denied.payload!.status).toBe('denied');
    const thinking = out.find((e) => e.payload?.kind === 'reasoning_summary')!;
    expect(thinking.summary).toBe('Thinking…');
    expect(thinking.payload!.text).toBe('Checking which files matter');
  });

  it('produces deterministic ids so re-reading a transcript dedupes', () => {
    const a = parseAll().out.map((e) => e.id);
    const b = parseAll().out.map((e) => e.id);
    expect(a).toEqual(b);
    // The only repeated id is the spawn link, emitted from both the parent's Agent result and the
    // child's meta.json on purpose — the store keeps whichever arrives first.
    const dupes = a.filter((id, i) => a.indexOf(id) !== i);
    expect(dupes.every((id) => id.endsWith(':spawned'))).toBe(true);
  });

  it('summarizes tool inputs without dumping them', () => {
    expect(toolBubble('Read', { file_path: '/very/long/path/to/file.ts' })).toBe('Reading file.ts');
    expect(toolBubble('Bash', { command: 'npm test', description: 'Run tests' })).toBe('Running: Run tests');
    expect(toolBubble('mcp__github__create_issue', { title: 'x' })).toBe('create_issue: x');
  });
});

describe('Codex rollout parser', () => {
  const thread = (id: string): CodexThread => ({ threadId: id, agentId: `codex:${id}`, parentAgentId: null, workspaceId: null, model: null, started: false, isSubagent: false, toolNames: new Map() });
  const resolve = () => 'w';

  it('links spawned threads to their parent and reports measured context', () => {
    const parent = thread('P');
    const child = thread('C');
    const out: AgentEvent[] = [
      ...parseCodexRecord({ timestamp: '2026-07-31T15:30:10.210Z', ordinal: 0, type: 'session_meta', payload: { id: 'P', cwd: '/repo', source: 'vscode' } }, parent, 1, resolve),
      ...parseCodexRecord({ timestamp: '2026-07-31T15:30:20.000Z', ordinal: 5, type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'call_1', arguments: '{"task_name":"audit"}' } }, parent, 2, resolve),
      ...parseCodexRecord({ timestamp: '2026-07-31T15:30:35.234Z', ordinal: 0, type: 'session_meta', payload: { id: 'C', parent_thread_id: 'P', cwd: '/repo', source: { subagent: { thread_spawn: { parent_thread_id: 'P', depth: 1, agent_path: '/root/persistence_sync_audit' } } } } }, child, 1, resolve),
      ...parseCodexRecord({ timestamp: '2026-07-31T15:30:40.000Z', ordinal: 7, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 16344, cached_input_tokens: 9984, output_tokens: 214 }, total_token_usage: { input_tokens: 16344, cached_input_tokens: 9984, output_tokens: 214 }, model_context_window: 258400 } } }, child, 2, resolve),
      ...parseCodexRecord({ timestamp: '2026-07-31T15:31:00.000Z', ordinal: 9, type: 'event_msg', payload: { type: 'task_complete' } }, child, 3, resolve),
    ];
    const s = project(out.sort((a, b) => a.timestamp.localeCompare(b.timestamp)));
    expect(s.agents.get('codex:C')!.parentId).toBe('codex:P');
    expect(s.agents.get('codex:C')!.name).toBe('persistence_sync_audit');
    expect(s.agents.get('codex:P')!.spawns[0].childIds).toEqual(['codex:C']);
    const tk = s.agents.get('codex:C')!.tokens;
    expect(tk).toMatchObject({ contextTokens: 16344, contextMax: 258400, contextSource: 'measured', contextMaxSource: 'reported', costUsd: null });
    expect(s.agents.get('codex:C')!.status).toBe('idle');
    expect(s.agents.get('codex:P')!.tools[0].toolName).toBe('spawn_agent');
  });
});

describe('simulator scenario', () => {
  it('meets the demo requirements: ≥5 roots, ≥10 subagents, ≥3 levels, mixed states', async () => {
    let clock = Date.parse('2026-11-27T12:00:00Z');
    const events: AgentEvent[] = [];
    const ctx: AdapterContext = {
      emit: (e) => events.push(...e),
      ensureWorkspace: (o) => ({ id: o.id ?? 'w', name: o.name ?? 'w', createdAt: '', archived: false }),
      getWorkspace: (id) => ({ id, name: id, createdAt: '', archived: false }),
      store: { getKv: () => null, setKv: () => {}, kvWithPrefix: () => [] },
      resetWorkspace: () => {},
      infoChanged: () => {},
      log: () => {},
    };
    const sim = new SimulatorAdapter({ ambient: false, now: () => clock });
    await sim.start(ctx);
    await sim.stop();
    const seen = new Set<string>();
    for (let i = 0; i < 1200; i++) { // 20 simulated minutes
      clock += 1000;
      sim.advance(clock);
      sim.flush();
      const s = project(events);
      for (const a of s.agents.values()) seen.add(a.status);
    }
    const s = project(events);
    const main = [...s.agents.values()].filter((a) => a.workspaceId === 'ws_demo');
    expect(main.filter((a) => !a.parentId).length).toBeGreaterThanOrEqual(5);
    expect(main.filter((a) => a.parentId).length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...main.map((a) => a.depth))).toBeGreaterThanOrEqual(3);
    expect([...seen].sort()).toEqual(expect.arrayContaining(['blocked', 'completed', 'failed', 'running', 'waiting_approval']));
    const types = new Set(events.map((e) => e.type));
    for (const t of ['agent_blocked', 'approval_requested', 'agent_failed', 'context_compacted', 'checkpoint_created', 'error_encountered']) expect(types.has(t as AgentEvent['type'])).toBe(true);
    expect(main.some((a) => a.tokens.compactions > 0)).toBe(true);
    // every number is labeled synthetic
    expect(main.every((a) => a.tokens.contextSource === null || a.tokens.contextSource === 'simulated')).toBe(true);
  });
});
