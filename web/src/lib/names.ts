import { useStore } from '../state/store.ts';
import { api } from '../state/connection.ts';

/** Display name for an agent: the user's nickname if set, else the runtime-provided name. */
export function nameOf(a: { id: string; name: string }): string {
  return useStore.getState().aliases[a.id] ?? a.name;
}

/** Reactive variant for components. */
export function useAgentName(a: { id: string; name: string }): string {
  return useStore((s) => s.aliases[a.id]) ?? a.name;
}

/** Set (or clear, with null/empty) a nickname. Optimistic; reports the Paseo sync outcome. */
export async function renameAgent(a: { id: string; name: string; parentId: string | null; runtime?: string; workspaceId?: string }, next: string | null): Promise<boolean> {
  const st = useStore.getState();
  const name = (next ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  // A list's name is its workspace name, so renaming the lane renames the list everywhere.
  if (a.runtime === 'todo' && a.workspaceId) {
    if (!name || name === a.name) return true;
    try {
      await api.updateWorkspace(a.workspaceId, { name });
      st.showToast('List renamed');
      return true;
    } catch (err) {
      st.showToast(`Could not rename: ${(err as Error).message}`, 'error');
      return false;
    }
  }
  const prev = st.aliases[a.id];
  if ((name || null) === (prev ?? null) || (name && name === a.name && !prev)) return true;
  const aliases = { ...st.aliases };
  if (name && name !== a.name) aliases[a.id] = name; else delete aliases[a.id];
  useStore.setState({ aliases });
  const clearing = !aliases[a.id];
  const sync = st.settings.syncRenameToPaseo && !!st.paseo?.available;
  try {
    const r = await api.renameAgent(a.id, clearing ? null : name, sync);
    const msg: Record<typeof r.paseo, string> = {
      renamed: 'Renamed here and in Paseo',
      restored: 'Name reset here and in Paseo',
      'not-in-paseo': clearing ? 'Name reset' : a.parentId ? 'Renamed (subagents have no Paseo agent of their own)' : 'Renamed (this session is not in Paseo)',
      skipped: clearing ? 'Name reset' : 'Renamed',
      failed: `Saved here, but Paseo was not updated: ${r.paseoError ?? 'unknown error'}`,
    };
    st.showToast(msg[r.paseo], r.paseo === 'failed' ? 'error' : 'info');
    return true;
  } catch (err) {
    const back = { ...useStore.getState().aliases };
    if (prev) back[a.id] = prev; else delete back[a.id];
    useStore.setState({ aliases: back });
    st.showToast(`Could not rename: ${(err as Error).message}`, 'error');
    return false;
  }
}

/** Archive or unarchive on the dashboard; optionally (one-way) archive in Paseo too. */
export async function setAgentArchived(a: { id: string; name: string }, archived: boolean, alsoPaseo = false): Promise<void> {
  const st = useStore.getState();
  const prev = st.archivedAgents;
  const next = { ...prev };
  if (archived) next[a.id] = true; else delete next[a.id];
  useStore.setState({ archivedAgents: next });
  if (archived && st.selectedAgent === a.id && !st.settings.showArchivedAgents) st.select(null);
  try {
    const r = await api.archiveAgent(a.id, archived, archived && alsoPaseo);
    const label = nameOf(a);
    if (!archived) st.showToast(`Unarchived ${label}`);
    else if (r.paseo === 'archived') st.showToast(`Archived ${label} here and in Paseo`);
    else if (r.paseo === 'failed') st.showToast(`Archived here, but Paseo refused: ${r.paseoError ?? 'unknown error'}`, 'error');
    else if (r.paseo === 'not-in-paseo') st.showToast(`Archived ${label} (not a Paseo agent)`);
    else st.showToast(`Archived ${label}. Show archived agents from the lane list header.`);
  } catch (err) {
    useStore.setState({ archivedAgents: prev });
    st.showToast(`Could not archive: ${(err as Error).message}`, 'error');
  }
}
