import { useState } from 'react';
import { isTodoWorkspace, type Workspace, type WorkspaceKind } from '../../../shared/types.ts';
import { api } from '../state/connection.ts';
import { useStore } from '../state/store.ts';
import { Modal, Field, inputCls } from './Modal.tsx';

export function WorkspaceDialog({ mode, ws, initialKind = 'agents', onClose, onCreated }: { mode: 'create' | 'edit'; ws?: Workspace; initialKind?: WorkspaceKind; onClose: () => void; onCreated: (w: Workspace) => void }) {
  const [kind, setKind] = useState<WorkspaceKind>(ws ? (isTodoWorkspace(ws) ? 'todo' : 'agents') : initialKind);
  const todo = kind === 'todo';
  const [name, setName] = useState(ws?.name ?? '');
  const [description, setDescription] = useState(ws?.description ?? '');
  const [directory, setDirectory] = useState(ws?.directory ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'create') {
        const w = await api.createWorkspace({ name, description: description || undefined, directory: todo ? undefined : directory || undefined, kind });
        onCreated(w);
      } else if (ws) {
        await api.updateWorkspace(ws.id, todo ? { name, description } : { name, description, directory });
      }
      const noun = todo ? 'To-do list' : 'Workspace';
      useStore.getState().showToast(mode === 'create' ? `${noun} created` : `${noun} saved`);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={mode === 'create' ? (todo ? 'New to-do list' : 'New workspace') : (todo ? 'Edit to-do list' : 'Edit workspace')} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {mode === 'create' && (
          <div role="radiogroup" aria-label="Workspace type" className="grid grid-cols-2 gap-1.5">
            {([['agents', 'Agent workspace', 'Watch and launch agent sessions'], ['todo', 'To-do list', 'Tasks for yourself, no agents']] as const).map(([k, label, hint]) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => setKind(k)}
                className={`rounded-xl border px-3 py-2 text-left ${kind === k ? 'border-st-running bg-[#eef3ff]' : 'border-line hover:bg-hover'}`}>
                <div className={`text-[12.5px] font-bold ${kind === k ? 'text-st-running' : 'text-ink'}`}>{label}</div>
                <div className="text-[11px] text-ink-faint">{hint}</div>
              </button>
            ))}
          </div>
        )}
        <Field label="Name"><input autoFocus required className={inputCls} placeholder={todo ? 'e.g. Errands' : undefined} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Description" hint="Optional"><input className={inputCls} value={description} onChange={(e) => setDescription(e.target.value)} /></Field>
        {!todo && (
          <Field label="Working directory" hint="Sessions started in this directory are grouped here. Required to launch Claude Code.">
            <input className={inputCls} placeholder="/path/to/repo" value={directory} onChange={(e) => setDirectory(e.target.value)} />
          </Field>
        )}
        {error && <p className="text-[12px] text-st-failed">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="rounded-full px-4 py-1.5 font-semibold text-ink-muted hover:bg-hover" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy} className="rounded-full bg-st-running px-4 py-1.5 font-bold text-white shadow-soft disabled:opacity-60">{mode === 'create' ? (todo ? 'Create list' : 'Create workspace') : 'Save'}</button>
        </div>
      </form>
    </Modal>
  );
}
