import { useState } from 'react';
import { useStore } from '../state/store.ts';
import { api } from '../state/connection.ts';
import { Modal, Field, inputCls } from './Modal.tsx';

export function LaunchDialog({ onClose }: { onClose: () => void }) {
  const allAdapters = useStore((s) => s.adapters);
  const adapters = allAdapters.filter((a) => a.capabilities.controls.includes('launch'));
  const ws = useStore((s) => s.workspaces.find((w) => w.id === s.activeWs));
  const [runtime, setRuntime] = useState(() => (ws?.directory && adapters.some((a) => a.id === 'claude-code') ? 'claude-code' : adapters[0]?.id ?? ''));
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('');
  const [permissionMode, setPermissionMode] = useState('default');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!ws) return null;
  const isClaude = runtime === 'claude-code';
  const needsDir = isClaude && !ws.directory;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const r = await api.control({ action: 'launch', workspaceId: ws.id, runtime, text: prompt, options: isClaude ? { model: model || undefined, permissionMode } : {} });
    setBusy(false);
    if (!r.ok) { setError(r.error ?? 'Launch failed'); return; }
    useStore.getState().goLive();
    if (r.agentId) useStore.getState().select(r.agentId);
    useStore.getState().showToast(isClaude ? 'Claude Code session launched' : 'Simulated agent launched');
    onClose();
  };

  return (
    <Modal title="Launch agent" onClose={onClose} width={500}>
      <form onSubmit={submit} className="space-y-3">
        <Field label="Runtime">
          <select className={inputCls} value={runtime} onChange={(e) => setRuntime(e.target.value)}>
            {adapters.map((a) => <option key={a.id} value={a.id}>{a.displayName}{a.id === 'simulator' ? ' (synthetic, no real work)' : ''}</option>)}
          </select>
        </Field>
        <Field label={isClaude ? 'Prompt' : 'Task'} hint={isClaude ? `Runs headless: claude -p in ${ws.directory ?? '(no directory)'}` : 'The simulator invents plausible steps for this task.'}>
          <textarea autoFocus required={isClaude} rows={4} className={inputCls} value={prompt} onChange={(e) => setPrompt(e.target.value)}
            placeholder={isClaude ? 'Describe the task for Claude Code…' : 'e.g. Add retry with jitter to the API client'} />
        </Field>
        {isClaude && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Model" hint="Optional, e.g. sonnet">
              <input className={inputCls} value={model} onChange={(e) => setModel(e.target.value)} placeholder="default" />
            </Field>
            <Field label="Permission mode" hint="Headless runs cannot show prompts">
              <select className={inputCls} value={permissionMode} onChange={(e) => setPermissionMode(e.target.value)}>
                <option value="default">default (asks → denied)</option>
                <option value="plan">plan (read-only)</option>
                <option value="acceptEdits">acceptEdits</option>
              </select>
            </Field>
          </div>
        )}
        {needsDir && <p className="text-[12px] text-st-blocked">This workspace has no working directory. Edit the workspace to set one first.</p>}
        {error && <p className="text-[12px] text-st-failed">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="rounded-full px-4 py-1.5 font-semibold text-ink-muted hover:bg-hover" onClick={onClose}>Cancel</button>
          <button type="submit" disabled={busy || needsDir || !runtime} className="rounded-full bg-st-running px-4 py-1.5 font-bold text-white shadow-soft disabled:opacity-50">Launch</button>
        </div>
      </form>
    </Modal>
  );
}
