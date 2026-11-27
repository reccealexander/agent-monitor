import { useEffect, useState } from 'react';
import type { AgentState } from '../../../shared/types.ts';
import { displayedState, useStore } from '../state/store.ts';
import { api, type PaseoResolution } from '../state/connection.ts';

function PaseoMark() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden>
      <rect width="16" height="16" rx="5" fill="currentColor" opacity="0.14" />
      <path d="M5.5 12V4.5h3a2.4 2.4 0 0 1 0 4.8h-3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const btn = 'inline-flex items-center gap-1.5 rounded-full border border-line bg-white px-3 py-1 text-[12px] font-semibold text-ink hover:border-line-strong hover:bg-hover disabled:cursor-not-allowed disabled:opacity-45';

/** "Open in Paseo" for one agent. Subagents open their parent session (Paseo tracks top-level sessions). */
export function AgentPaseoButton({ a, rootId }: { a: AgentState; rootId: string }) {
  const paseo = useStore((s) => s.paseo);
  const [res, setRes] = useState<PaseoResolution | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!paseo?.available) return;
    let alive = true;
    setRes(null);
    api.paseoResolve(a.id, rootId).then((r) => { if (alive) setRes(r); }).catch(() => {});
    return () => { alive = false; };
  }, [a.id, rootId, paseo?.available]);

  if (!paseo?.available || !res) return null;
  const canOpen = !!res.paseoAgentId;
  const label = canOpen ? (res.target === 'parent' ? 'Open parent in Paseo' : 'Open in Paseo') : res.importable ? 'Import into Paseo & open' : 'Open in Paseo';
  const title = canOpen
    ? res.target === 'parent' ? 'Paseo tracks top-level sessions; this opens the session that spawned this subagent.' : 'Open this session in the Paseo app'
    : res.importable ? 'Paseo does not know this session yet. This adds it to Paseo (paseo import), then opens it.' : res.reason ?? 'Not available in Paseo';

  const onClick = async () => {
    setBusy(true);
    const r = await api.paseoOpen({ agentId: a.id, rootAgentId: rootId, cwd: a.cwd });
    setBusy(false);
    useStore.getState().showToast(r.ok ? (r.imported ? 'Imported into Paseo and opened' : 'Opened in Paseo') : r.error ?? 'Could not open Paseo', r.ok ? 'info' : 'error');
    if (r.ok && r.imported) api.paseoResolve(a.id, rootId).then(setRes).catch(() => {});
  };

  return (
    <button className={btn} disabled={busy || (!canOpen && !res.importable)} title={title} onClick={onClick}>
      <PaseoMark />{busy ? 'Opening…' : label}
    </button>
  );
}

/** "Open in Paseo" for a workspace directory (shown only when Paseo has a workspace for it). */
export function WorkspacePaseoButton({ directory }: { directory: string | null | undefined }) {
  const paseo = useStore((s) => s.paseo);
  const [known, setKnown] = useState(false);
  useEffect(() => {
    setKnown(false);
    if (!paseo?.available || !directory) return;
    let alive = true;
    api.paseoWorkspace(directory).then((r) => { if (alive) setKnown(!!r.paseoWorkspaceId); }).catch(() => {});
    return () => { alive = false; };
  }, [directory, paseo?.available]);
  if (!known || !directory) return null;
  return (
    <button className={btn} title="Open this workspace in the Paseo app" onClick={async () => {
      const r = await api.paseoOpen({ directory });
      useStore.getState().showToast(r.ok ? 'Opened in Paseo' : r.error ?? 'Could not open Paseo', r.ok ? 'info' : 'error');
    }}>
      <PaseoMark />Paseo
    </button>
  );
}

/**
 * Sprite click: open the agent in Paseo if Paseo already knows its session.
 * Never imports implicitly; unknown sessions get a hint to use the inspector button.
 */
let lastOpen = { id: '', at: 0 };
/** `explicit`: a deliberate gesture (double-click), so explain when nothing can open. */
export async function openAgentInPaseoFromSprite(agentId: string, explicit = false): Promise<void> {
  const st = useStore.getState();
  const state = displayedState();
  const a = state?.agents.get(agentId);
  if (!a) return;
  // To-do lists aren't Paseo agents: a deliberate double-click opens the list itself.
  if (a.runtime === 'todo') { if (explicit) st.setActiveWs(a.workspaceId); return; }
  if (!st.paseo?.available) { if (explicit) st.showToast(st.paseo?.reason ?? 'Paseo isn’t set up on this Mac', 'error'); return; }
  if (a.runtime === 'simulator') { if (explicit) st.showToast('Simulated agents have nothing to open in Paseo'); return; }
  if (lastOpen.id === agentId && Date.now() - lastOpen.at < 1500) return; // ignore double-clicks
  lastOpen = { id: agentId, at: Date.now() };
  let root = a;
  for (let i = 0; root.parentId && i < 512; i++) { const p = state!.agents.get(root.parentId); if (!p) break; root = p; }
  const r = await api.paseoOpen({ agentId: a.id, rootAgentId: root.id, cwd: a.cwd, allowImport: false });
  if (r.ok) st.showToast(root.id !== a.id ? 'Opened the parent session in Paseo' : 'Opened in Paseo');
  else if (r.needsImport) st.showToast('Not in Paseo yet. Use "Import into Paseo & open" in the inspector.');
  else if (r.error) st.showToast(r.error, 'error');
}
