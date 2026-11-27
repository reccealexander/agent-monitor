import { project, flattenLanes } from '../shared/projection.ts';
const ws = process.argv[2];
const r = await fetch(`http://127.0.0.1:${process.env.PORT ?? 4317}/api/workspaces/${ws}/events`).then((r) => r.json());
const st = project(r.events);
const rows = flattenLanes(st, new Set(st.agents.keys()));
console.log(r.events.length, 'events', st.agents.size, 'agents');
for (const row of rows.slice(0, 40)) {
  const a = st.agents.get(row.agentId)!;
  const tk = a.tokens;
  console.log('  '.repeat(row.depth) + `${a.name} [${a.status}/${a.activity}] model=${a.model} ctx=${tk.contextTokens}/${tk.contextMax}(${tk.contextSource}/${tk.contextMaxSource}) cost=${tk.costUsd?.toFixed(3)} sess=${tk.sessionCostUsd} tools=${a.tools.length} spawns=${a.spawns.map(s=>s.childIds.length).join(',')} last="${a.lastAction?.summary}"`);
}
