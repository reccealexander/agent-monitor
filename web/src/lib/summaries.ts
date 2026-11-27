import type { Provenance, Workspace, WorkspaceSummary } from '../../../shared/types.ts';
import { ALL_WS } from '../state/store.ts';

/** Sum per-workspace summaries (non-archived) into one for the All-agents view. */
export function aggregateSummaries(summaries: Record<string, WorkspaceSummary>, workspaces: Workspace[]): WorkspaceSummary {
  const out: WorkspaceSummary = {
    workspaceId: ALL_WS,
    counts: { total: 0, starting: 0, running: 0, waiting_approval: 0, blocked: 0, paused: 0, idle: 0, completed: 0, failed: 0, cancelled: 0 },
    eventCount: 0, firstEventAt: null, lastEventAt: null, cumulativeTokens: null, costUsd: null, costSource: null,
  };
  const sources = new Set<Provenance>();
  for (const w of workspaces) {
    if (w.archived) continue;
    const s = summaries[w.id];
    if (!s) continue;
    for (const k of Object.keys(out.counts) as (keyof WorkspaceSummary['counts'])[]) out.counts[k] += s.counts[k] ?? 0;
    out.eventCount += s.eventCount;
    if (s.firstEventAt !== null) out.firstEventAt = Math.min(out.firstEventAt ?? Infinity, s.firstEventAt);
    if (s.lastEventAt !== null) out.lastEventAt = Math.max(out.lastEventAt ?? 0, s.lastEventAt);
    if (s.cumulativeTokens !== null) out.cumulativeTokens = (out.cumulativeTokens ?? 0) + s.cumulativeTokens;
    if (s.costUsd !== null) { out.costUsd = (out.costUsd ?? 0) + s.costUsd; if (s.costSource) sources.add(s.costSource); }
  }
  // A total is only as strong as its weakest part.
  out.costSource = sources.size === 0 ? null : sources.size === 1 ? [...sources][0] : 'estimated';
  return out;
}
