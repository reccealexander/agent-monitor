import type { AgentEvent, MessagePayload, ProjectedState } from '../../../shared/types.ts';

const MESSAGE_PREVIEW = 320;

/** Light markdown cleanup for a one-paragraph preview. */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?(```|$)/g, ' [code] ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The agent's most recent message of its own (assistant text), as of the
 * displayed time. Prompts, system notices and reasoning summaries are skipped.
 * For to-do list lanes, the latest task change ("Done: …") plays that role.
 */
export function latestAgentMessage(state: ProjectedState, eventIds: string[]): { text: string; event: AgentEvent } | null {
  for (let i = eventIds.length - 1, seen = 0; i >= 0 && seen < 5000; i--, seen++) {
    const e = state.events.get(eventIds[i]);
    if (!e) continue;
    if (e.type === 'todo_updated' || (e.type === 'agent_started' && e.runtime === 'todo')) {
      if (e.summary) return { text: e.summary, event: e };
      continue;
    }
    if (e.type !== 'message_emitted') continue;
    const p = (e.payload ?? {}) as MessagePayload;
    if (p.kind && p.kind !== 'assistant') continue;
    const raw = plainText(p.text ?? e.summary ?? '');
    if (!raw) continue;
    return { text: raw.length > MESSAGE_PREVIEW ? `${raw.slice(0, MESSAGE_PREVIEW - 1).trimEnd()}…` : raw, event: e };
  }
  return null;
}
