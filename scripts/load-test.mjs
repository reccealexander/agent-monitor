// Load generator: streams events for many agents through the public ingestion API.
// Usage: node scripts/load-test.mjs [roots=24] [seconds=90] [port=4317]
// Creates (or reuses) a "Load test" workspace. Each root spawns a 3-level subtree (5 agents per root).
const ROOTS = Number(process.argv[2] ?? 24);
const SECONDS = Number(process.argv[3] ?? 90);
const PORT = Number(process.argv[4] ?? 4317);
const base = `http://127.0.0.1:${PORT}`;
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

const list = await fetch(`${base}/api/workspaces`).then((r) => r.json());
const ws = list.find((w) => w.name === 'Load test') ?? (await post('/api/workspaces', { name: 'Load test', description: 'Synthetic load via POST /api/events' }));
const run = Date.now().toString(36);
let seq = 0;
const agents = [];
const mk = (id, parent, depth, name) => ({ id, parent, depth, name, ctx: 4000 + Math.random() * 20000, n: 0, tool: null, done: false });
for (let r = 0; r < ROOTS; r++) {
  const root = mk(`load:${run}:r${r}`, null, 0, `Load root ${r + 1}`);
  agents.push(root);
  const a = mk(`${root.id}/a`, root, 1, `Helper ${r + 1}.a`);
  const b = mk(`${root.id}/b`, root, 1, `Helper ${r + 1}.b`);
  const c = mk(`${a.id}/c`, a, 2, `Worker ${r + 1}.c`);
  const d = mk(`${c.id}/d`, c, 3, `Worker ${r + 1}.d`);
  agents.push(a, b, c, d);
}
const ev = (a, type, summary, payload) => ({
  id: `${a.id}#${a.n++}`, workspaceId: ws.id, agentId: a.id, parentAgentId: a.parent?.id ?? null, type,
  timestamp: new Date().toISOString(), sequence: ++seq, runtime: 'load-test', summary, payload,
});

const started = new Set();
const t0 = Date.now();
let sent = 0;
const tick = async () => {
  const batch = [];
  for (const a of agents) {
    if (a.done) continue;
    if (!started.has(a.id)) {
      if (a.parent && !started.has(a.parent.id)) continue;
      if (Math.random() > 0.15) continue;
      started.add(a.id);
      if (a.parent) batch.push(ev(a.parent, 'subagent_spawned', `Spawned ${a.name}`, { childAgentId: a.id, childName: a.name }));
      batch.push(ev(a, 'agent_started', `Started ${a.name}`, { name: a.name, task: 'Synthetic load', model: 'load-model' }));
      continue;
    }
    if (Math.random() > 0.3) continue;
    if (a.tool) {
      batch.push(ev(a, 'tool_completed', undefined, { toolCallId: a.tool, toolName: 'Read', status: Math.random() < 0.05 ? 'error' : 'ok' }));
      a.ctx += 1000 + Math.random() * 3000;
      batch.push(ev(a, 'context_updated', undefined, { contextTokens: Math.round(a.ctx), contextMax: 200000, contextSource: 'simulated', contextMaxSource: 'simulated' }));
      a.tool = null;
    } else if (Math.random() < 0.5) {
      a.tool = `${a.id}:t${a.n}`;
      batch.push(ev(a, 'tool_started', `Reading file_${a.n}.ts`, { toolCallId: a.tool, toolName: 'Read', inputSummary: `file_${a.n}.ts` }));
    } else {
      batch.push(ev(a, 'message_emitted', 'Thinking…', { kind: 'reasoning_summary' }));
    }
    if (Date.now() - t0 > SECONDS * 1000 * (0.6 + Math.random() * 0.4) && !a.tool) {
      batch.push(ev(a, Math.random() < 0.1 ? 'agent_failed' : 'agent_completed', 'Done'));
      a.done = true;
    }
  }
  if (batch.length) { const r = await post('/api/events', batch); sent += r.accepted; }
};
console.log(`workspace ${ws.id}: ${agents.length} agents, ${SECONDS}s`);
while (Date.now() - t0 < SECONDS * 1000 && agents.some((a) => !a.done)) {
  await tick();
  await new Promise((r) => setTimeout(r, 200));
}
console.log(`sent ${sent} events`);
