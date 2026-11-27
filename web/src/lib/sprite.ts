import { useMemo } from 'react';
import type { SpriteChoice } from '../../../shared/types.ts';
import { resolveSprite, type SpriteIdentity } from '../timeline/sprites.ts';
import { useStore } from '../state/store.ts';
import { api } from '../state/connection.ts';

/** Current sprite for an agent (non-reactive; the Pixi renderer calls this every frame). */
export function spriteOf(agentId: string, hint?: string): SpriteIdentity {
  const st = useStore.getState();
  return resolveSprite(agentId, hint, st.spriteChoices[agentId], st.settings.spriteStyle);
}

/** Reactive version for React components. */
export function useSprite(agentId: string, hint?: string): SpriteIdentity {
  const choice = useStore((s) => s.spriteChoices[agentId]);
  const style = useStore((s) => s.settings.spriteStyle);
  return useMemo(() => resolveSprite(agentId, hint, choice, style), [agentId, hint, choice, style]);
}

/** Save an agent's sprite pick (null = back to the default style). Optimistic. */
export async function setAgentSprite(agentId: string, choice: SpriteChoice | null): Promise<void> {
  const prev = useStore.getState().spriteChoices;
  const next = { ...prev };
  if (choice && (choice.kind || choice.color)) next[agentId] = choice; else delete next[agentId];
  useStore.setState({ spriteChoices: next });
  try {
    await api.setSprite(agentId, choice);
  } catch (e) {
    useStore.setState({ spriteChoices: prev });
    useStore.getState().showToast(`Could not save sprite: ${(e as Error).message}`, 'error');
  }
}
