import { useEffect, useRef, useState } from 'react';
import type { AgentState } from '../../../shared/types.ts';
import { renameAgent, useAgentName } from '../lib/names.ts';

/**
 * Agent name that turns into a text field for renaming.
 * Enter saves, Esc cancels, blur saves. An empty name resets to the original.
 */
export function EditableName({ a, className, editing, onEditingChange, title }: {
  a: AgentState; className: string; editing: boolean; onEditingChange: (v: boolean) => void; title?: string;
}) {
  const name = useAgentName(a);
  const [draft, setDraft] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    if (!editing) return;
    done.current = false;
    setDraft(name);
    setTimeout(() => { input.current?.focus(); input.current?.select(); }, 0);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    onEditingChange(false);
    if (save) void renameAgent(a, draft.trim() === a.name ? null : draft);
  };

  if (!editing) return <span className={className} title={title ?? name}>{name}</span>;
  return (
    <input
      ref={input}
      value={draft}
      maxLength={120}
      aria-label={`Rename ${name}`}
      placeholder={a.name}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') finish(true);
        else if (e.key === 'Escape') finish(false);
      }}
      onBlur={() => finish(true)}
      className={`${className} min-w-0 rounded-md border border-st-running bg-white px-1.5 outline-none`}
    />
  );
}
