import type { LaneRow } from '../../../shared/projection.ts';
import { useStore } from '../state/store.ts';
import { api } from '../state/connection.ts';

/** Ids of the rows that share `row`'s parent (the lanes it can be reordered among), in display order. */
export function siblingIds(rows: readonly LaneRow[], agentId: string): string[] {
  const row = rows.find((r) => r.agentId === agentId);
  if (!row) return [];
  return rows.filter((r) => r.parentRow === row.parentRow && r.depth === row.depth).map((r) => r.agentId);
}

/** Can `dragId` be dropped next to `targetId`? Only among siblings. */
export function areSiblings(rows: readonly LaneRow[], a: string, b: string): boolean {
  const ra = rows.find((r) => r.agentId === a), rb = rows.find((r) => r.agentId === b);
  return !!ra && !!rb && ra.parentRow === rb.parentRow && ra.depth === rb.depth;
}

/**
 * Save a new order for one group of sibling lanes. The global order also holds
 * lanes from other views, so the group is spliced in where it previously began
 * and everything else keeps its relative position.
 */
export async function saveSiblingOrder(seq: string[]): Promise<void> {
  const st = useStore.getState();
  const prev = st.laneOrder;
  const group = new Set(seq);
  const firstAt = prev.findIndex((id) => group.has(id));
  const rest = prev.filter((id) => !group.has(id));
  const before = firstAt < 0 ? rest.length : prev.slice(0, firstAt).filter((id) => !group.has(id)).length;
  const next = [...rest.slice(0, before), ...seq, ...rest.slice(before)];
  if (next.length === prev.length && next.every((id, i) => id === prev[i])) return;
  useStore.setState({ laneOrder: next });
  try {
    await api.setLaneOrder(next);
  } catch (err) {
    useStore.setState({ laneOrder: prev });
    st.showToast(`Could not save the lane order: ${(err as Error).message}`, 'error');
  }
}

/** Drop `dragId` before or after `targetId` within their sibling group. */
export function dropLane(rows: readonly LaneRow[], dragId: string, targetId: string, after: boolean): void {
  if (dragId === targetId || !areSiblings(rows, dragId, targetId)) return;
  const seq = siblingIds(rows, dragId).filter((id) => id !== dragId);
  const i = seq.indexOf(targetId);
  if (i < 0) return;
  seq.splice(after ? i + 1 : i, 0, dragId);
  void saveSiblingOrder(seq);
}

/** Move a lane one step up (-1) or down (+1) among its siblings. Returns false at the edge. */
export function nudgeLane(rows: readonly LaneRow[], agentId: string, delta: -1 | 1): boolean {
  const seq = siblingIds(rows, agentId);
  const i = seq.indexOf(agentId);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= seq.length) return false;
  [seq[i], seq[j]] = [seq[j], seq[i]];
  void saveSiblingOrder(seq);
  return true;
}
