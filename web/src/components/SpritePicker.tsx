import { useEffect, useRef, useState } from 'react';
import type { SpriteKind } from '../../../shared/types.ts';
import {
  KINDS_BY_FAMILY, KIND_LABEL, PICKER_COLORS, naturalColor, resolveSprite, spriteDataUrl,
  type SpriteFamily, type SpriteStyle,
} from '../timeline/sprites.ts';
import { useStore } from '../state/store.ts';
import { setAgentSprite, useSprite } from '../lib/sprite.ts';

const FAMILY_LABEL: Record<SpriteFamily, string> = { bird: 'Birds', robot: 'Robots', animal: 'Animals', list: 'Lists' };
const FAMILIES: SpriteFamily[] = ['bird', 'robot', 'animal', 'list'];
/** Agent families for the default style (lists always default to the notepad). */
const AGENT_FAMILIES: SpriteFamily[] = ['bird', 'robot', 'animal'];

function Thumb({ kind, color, size, pose = 'stand' }: { kind: SpriteKind; color: string; size: number; pose?: 'stand' | 'cheer' }) {
  return <img src={spriteDataUrl({ kind, color }, pose, size)} width={size} height={size} alt="" className="pointer-events-none shrink-0 object-contain" style={{ width: size, height: size }} />;
}

/** Inline panel in the inspector: pick this agent's sprite and colour. */
export function AgentSpritePicker({ agentId, hint, onClose }: { agentId: string; hint?: string; onClose: () => void }) {
  const choice = useStore((s) => s.spriteChoices[agentId]);
  const style = useStore((s) => s.settings.spriteStyle);
  const current = useSprite(agentId, hint);
  // Preview each kind exactly as it would look if picked.
  const preview = (kind: SpriteKind) => resolveSprite(agentId, hint, { kind, color: choice?.color }, style).color;
  const pick = (kind: SpriteKind) => void setAgentSprite(agentId, { ...choice, kind });
  const pickColor = (color: string | undefined) => void setAgentSprite(agentId, { kind: choice?.kind, color });
  const natural = naturalColor(current.kind);

  return (
    <div className="mt-3 rounded-2xl border border-line bg-white p-3 shadow-soft" role="group" aria-label="Sprite">
      <div className="mb-2 flex items-baseline gap-2">
        <span className="display text-[13.5px] text-ink">Sprite</span>
        <span className="text-[12px] text-ink-muted">{KIND_LABEL[current.kind]}{choice ? '' : ' (default style)'}</span>
        <span className="flex-1" />
        {choice && <button className="text-[12px] font-semibold text-st-running hover:underline" onClick={() => void setAgentSprite(agentId, null)}>Use default</button>}
        <button className="rounded-md px-1.5 text-ink-faint hover:bg-chip hover:text-ink" onClick={onClose} aria-label="Close sprite picker">✕</button>
      </div>
      {FAMILIES.map((f) => (
        <div key={f} className="mb-2">
          <div className="mb-1 text-[11.5px] font-semibold text-ink-faint">{FAMILY_LABEL[f]}</div>
          <div className="flex flex-wrap gap-1">
            {KINDS_BY_FAMILY[f].map((k) => {
              const on = current.kind === k;
              return (
                <button key={k} onClick={() => pick(k)} title={KIND_LABEL[k]} aria-label={KIND_LABEL[k]} aria-pressed={on}
                  className={`grid h-[50px] w-[50px] place-items-center rounded-xl border ${on ? 'border-st-running bg-[#eef3ff]' : 'border-transparent hover:bg-hover'}`}>
                  <Thumb kind={k} color={preview(k)} size={42} />
                </button>
              );
            })}
          </div>
        </div>
      ))}
      <div className="mb-1 text-[11.5px] font-semibold text-ink-faint">Colour</div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button onClick={() => pickColor(undefined)} aria-pressed={!choice?.color}
          title={natural ? 'Natural colouring' : 'Automatic colour'}
          className={`h-6 rounded-full border px-2 text-[11px] font-semibold ${!choice?.color ? 'border-st-running bg-[#eef3ff] text-st-running' : 'border-line text-ink-muted hover:bg-hover'}`}>
          {natural ? 'Natural' : 'Auto'}
        </button>
        {PICKER_COLORS.map((c) => (
          <button key={c} onClick={() => pickColor(c)} aria-label={`Colour ${c}`} aria-pressed={choice?.color === c}
            className={`h-6 w-6 rounded-full border-2 ${choice?.color === c ? 'border-ink' : 'border-white hover:border-line-strong'}`}
            style={{ background: c, boxShadow: '0 0 0 1px rgba(30,35,60,0.12)' }} />
        ))}
      </div>
    </div>
  );
}

const STYLE_CARDS: { style: 'robots' | 'birds' | 'animals' | 'mixed'; label: string; sample: [SpriteKind, string][] }[] = [
  { style: 'birds', label: 'Birds', sample: [['owl', '#a47b57'], ['penguin', '#3b4561'], ['parrot', '#3fbf6a']] },
  { style: 'robots', label: 'Robots', sample: [['robot', '#7aa7f7'], ['robot-crest', '#f59a8f'], ['robot-ears', '#6fcfab']] },
  { style: 'animals', label: 'Animals', sample: [['cat', '#f4a259'], ['fox', '#f2843f'], ['frog', '#6cc46b']] },
  { style: 'mixed', label: 'Mix of all', sample: [['toucan', '#2f3446'], ['robot', '#b49af5'], ['fox', '#f2843f']] },
];

/** Top-bar menu: the default sprite style for agents without their own pick. */
export function SpriteStyleMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const style = useStore((s) => s.settings.spriteStyle);
  const picks = useStore((s) => Object.keys(s.spriteChoices).length);
  const reduced = useStore((s) => s.settings.reducedMotion);
  const set = (v: SpriteStyle) => useStore.getState().setSettings({ spriteStyle: v });

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [open]);

  const card = STYLE_CARDS.find((c) => c.style === style);
  const icon: [SpriteKind, string] = card ? card.sample[0] : [style as SpriteKind, naturalColor(style as SpriteKind) ?? '#7aa7f7'];

  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="dialog"
        className={`flex items-center gap-1 rounded-full py-0.5 pr-3 pl-1.5 font-semibold ${open ? 'bg-chip text-ink' : 'text-ink-muted hover:bg-hover'}`}
        title="Sprite style and motion">
        <Thumb kind={icon[0]} color={icon[1]} size={22} />
        Sprites
        {reduced && <span className="ml-0.5 rounded-full bg-chip px-1.5 text-[10.5px] text-ink-muted" title="Reduced motion is on">still</span>}
      </button>
      {open && (
        <div role="dialog" aria-label="Sprite style" className="absolute top-full right-0 z-40 mt-2 w-[360px] rounded-2xl border border-line bg-white p-3 shadow-xl">
          <div className="display mb-0.5 text-[14px] text-ink">Default sprite style</div>
          <p className="mb-2.5 text-[12px] text-ink-muted">
            For agents without their own sprite.{picks > 0 ? ` ${picks} agent${picks === 1 ? ' has' : 's have'} a custom pick, which stays.` : ' Click an agent’s picture in the inspector to give it its own.'}
          </p>
          <div className="mb-3 grid grid-cols-2 gap-1.5">
            {STYLE_CARDS.map((c) => (
              <button key={c.style} onClick={() => set(c.style)} aria-pressed={style === c.style}
                className={`flex items-center gap-2 rounded-xl border px-2 py-1.5 text-left ${style === c.style ? 'border-st-running bg-[#eef3ff]' : 'border-line hover:bg-hover'}`}>
                <span className="flex -space-x-2">{c.sample.map(([k, col]) => <Thumb key={k} kind={k} color={col} size={30} />)}</span>
                <span className={`text-[12.5px] font-semibold ${style === c.style ? 'text-st-running' : 'text-ink'}`}>{c.label}</span>
              </button>
            ))}
          </div>
          <div className="mb-1 text-[11.5px] font-semibold text-ink-faint">Or make every agent one kind (colours vary per agent)</div>
          <div className="flex flex-wrap gap-0.5">
            {AGENT_FAMILIES.flatMap((f) => KINDS_BY_FAMILY[f]).map((k) => (
              <button key={k} onClick={() => set(k)} title={KIND_LABEL[k]} aria-label={`Every agent as ${KIND_LABEL[k]}`} aria-pressed={style === k}
                className={`grid h-[40px] w-[40px] place-items-center rounded-lg border ${style === k ? 'border-st-running bg-[#eef3ff]' : 'border-transparent hover:bg-hover'}`}>
                <Thumb kind={k} color={naturalColor(k) ?? '#7aa7f7'} size={34} />
              </button>
            ))}
          </div>
          <label className="mt-3 flex cursor-pointer items-center gap-2 border-t border-line pt-2.5 text-[12.5px] text-ink">
            <input type="checkbox" checked={reduced} onChange={(e) => useStore.getState().setSettings({ reducedMotion: e.target.checked })} />
            Reduce motion
            <span className="text-ink-faint">no walking, bobbing or pulsing</span>
          </label>
        </div>
      )}
    </div>
  );
}
