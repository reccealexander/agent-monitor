/**
 * Pure translation of Claude Code transcript JSONL records into AgentEvents.
 *
 * Verified against Claude Code 2.1.x transcripts on disk:
 *   ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl                  root session
 *   ~/.claude/projects/<cwd-slug>/<sessionId>/subagents/agent-<id>.jsonl   subagent
 *   ~/.claude/projects/<cwd-slug>/<sessionId>/subagents/agent-<id>.meta.json
 *     { agentType, description, toolUseId, spawnDepth, requestShape, finished }
 *
 * What the transcripts genuinely provide (and therefore what we show):
 *  - per-request usage (input / cache read / cache write / output) → context occupancy is MEASURED
 *  - model id per assistant message → context window is INFERRED from the model table
 *  - `cost-state` records with totalCostUSD → session cost is REPORTED by Claude Code
 *  - tool_use / tool_result pairs, permission rejections, compact_boundary, api_error
 *  - subagent hierarchy via meta.json toolUseId → the parent's Agent tool_use (explicit)
 * Not provided: pending permission prompts (use the hook bridge), private chain of thought.
 */
import path from 'node:path';
import type { AgentEvent, ContextUpdatedPayload } from '../../shared/types.ts';
import { estimateCostUsd, modelInfo } from '../../shared/pricing.ts';

export interface CcAgentState {
  agentId: string;
  parentAgentId: string | null;
  isRoot: boolean;
  started: boolean;
  name: string | null;
  model: string | null;
  seenMessageIds: Set<string>;
  cum: { in: number; out: number; cr: number; cw: number };
  lastTimestamp: string | null;
  /** Subagent metadata from meta.json. */
  meta?: { agentType?: string; description?: string; toolUseId?: string; spawnDepth?: number; requestShape?: string; finished?: boolean };
}

export interface CcSession {
  sessionId: string;
  workspaceId: string;
  rootAgentId: string;
  cwd: string | null;
  /** tool_use id → who issued it, when, and which assistant message (for spawn grouping). */
  toolUses: Map<string, { agentId: string; timestamp: string; name: string; messageId?: string; description?: string }>;
  agents: Map<string, CcAgentState>;
}

export const ccRootId = (sessionId: string) => `cc:${sessionId}`;
export const ccSubId = (sessionId: string, agentId: string) => `cc:${sessionId}:${agentId.replace(/^agent-/, '')}`;

export function newSession(sessionId: string, workspaceId: string, cwd: string | null): CcSession {
  return { sessionId, workspaceId, rootAgentId: ccRootId(sessionId), cwd, toolUses: new Map(), agents: new Map() };
}

export function agentState(session: CcSession, agentId: string, isRoot: boolean, parentAgentId: string | null): CcAgentState {
  let a = session.agents.get(agentId);
  if (!a) {
    a = { agentId, parentAgentId, isRoot, started: false, name: null, model: null, seenMessageIds: new Set(), cum: { in: 0, out: 0, cr: 0, cw: 0 }, lastTimestamp: null };
    session.agents.set(agentId, a);
  }
  return a;
}

// ---------------------------------------------------------------------------
// Summaries (short, sanitized — never full tool inputs)
// ---------------------------------------------------------------------------

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const base = (p: unknown) => (typeof p === 'string' ? path.basename(p) : '');
function host(u: unknown): string {
  try { return new URL(String(u)).hostname; } catch { return clip(String(u ?? ''), 40); }
}

export function toolInputSummary(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  switch (name) {
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': return base(i.file_path ?? i.notebook_path);
    case 'Bash': return clip(String(i.description ?? i.command ?? ''), 80);
    case 'Grep': return clip(`"${String(i.pattern ?? '')}"${i.path ? ` in ${base(i.path)}` : ''}`, 80);
    case 'Glob': return clip(String(i.pattern ?? ''), 80);
    case 'WebFetch': return host(i.url);
    case 'WebSearch': return clip(String(i.query ?? ''), 80);
    case 'Agent': case 'Task': return clip(`${String(i.subagent_type ?? 'agent')}: ${String(i.description ?? '')}`, 80);
    case 'TodoWrite': return Array.isArray(i.todos) ? `${i.todos.length} items` : '';
    case 'ToolSearch': return clip(String(i.query ?? ''), 60);
    default: {
      const first = Object.values(i).find((v) => typeof v === 'string');
      return first ? clip(String(first), 60) : '';
    }
  }
}

export function toolBubble(name: string, input: Record<string, unknown> | undefined): string {
  const s = toolInputSummary(name, input);
  switch (name) {
    case 'Read': return `Reading ${s}`;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `Editing ${s}`;
    case 'Write': return `Writing ${s}`;
    case 'Bash': return input?.description ? `Running: ${s}` : `$ ${s}`;
    case 'Grep': return `Searching ${s}`;
    case 'Glob': return `Finding ${s}`;
    case 'WebFetch': return `Fetching ${s}`;
    case 'WebSearch': return `Searching web: ${s}`;
    case 'Agent': case 'Task': return `Spawning ${s}`;
    case 'TodoWrite': return 'Updating todo list';
    case 'ToolSearch': return 'Loading tools';
    default: {
      const short = name.startsWith('mcp__') ? name.split('__').slice(-1)[0] : name;
      return s ? `${short}: ${s}` : `Using ${short}`;
    }
  }
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: string }).text ?? '') : '')).join('\n');
  }
  return '';
}

/** User-authored prompt text, or null for harness-injected content. */
export function userPromptText(rec: Record<string, unknown>): string | null {
  if (rec.isMeta || rec.isCompactSummary || rec.isVisibleInTranscriptOnly) return null;
  const msg = rec.message as { content?: unknown } | undefined;
  const c = msg?.content;
  if (Array.isArray(c) && c.some((b) => (b as { type?: string })?.type === 'tool_result')) return null;
  const text = textOf(c).trim();
  if (!text) return null;
  const cmd = text.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmd) return cmd[1].trim();
  if (text.startsWith('<')) return null; // system reminders, local-command output, etc.
  if (text.startsWith('Caveat:')) return null;
  return text;
}

// ---------------------------------------------------------------------------
// Record → events
// ---------------------------------------------------------------------------

export interface ParseContext {
  session: CcSession;
  agent: CcAgentState;
  /** Line index within the file (tie-breaker). */
  line: number;
}

function usageContext(model: string | null, a: CcAgentState, usage: Record<string, number>): ContextUpdatedPayload {
  const input = usage.input_tokens ?? 0;
  const cr = usage.cache_read_input_tokens ?? 0;
  const cw = usage.cache_creation_input_tokens ?? 0;
  const out = usage.output_tokens ?? 0;
  a.cum.in += input; a.cum.cr += cr; a.cum.cw += cw; a.cum.out += out;
  const info = modelInfo(model);
  const ctx = input + cr + cw;
  let max = info?.contextWindow ?? null;
  if (max !== null && ctx > max) max = null; // our table is wrong for this deployment; say unknown rather than guess
  const cost = estimateCostUsd(model, { input: a.cum.in, output: a.cum.out, cacheRead: a.cum.cr, cacheWrite: a.cum.cw });
  return {
    contextTokens: ctx, contextSource: 'measured',
    contextMax: max, contextMaxSource: max !== null ? 'inferred' : undefined,
    lastInputTokens: input, lastOutputTokens: out, lastCacheReadTokens: cr, lastCacheWriteTokens: cw,
    cumulativeInputTokens: a.cum.in, cumulativeOutputTokens: a.cum.out, cumulativeCacheReadTokens: a.cum.cr,
    cumulativeCacheWriteTokens: a.cum.cw, cumulativeSource: 'measured',
    costUsd: cost, costSource: cost !== null ? 'estimated' : undefined,
  };
}

export function parseRecord(rec: Record<string, unknown>, pc: ParseContext): AgentEvent[] {
  const { session, agent } = pc;
  const out: AgentEvent[] = [];
  const sid = session.sessionId;
  const type = rec.type as string | undefined;
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
  if (ts) agent.lastTimestamp = ts;
  const uuid = typeof rec.uuid === 'string' ? rec.uuid : null;
  // Legacy transcripts interleave sidechain messages in the root file without attribution — skip them.
  if (agent.isRoot && rec.isSidechain === true) return out;

  const base = (suffix: string, t: string, evType: AgentEvent['type'], summary?: string, payload?: Record<string, unknown>, seqOff = 0): AgentEvent => ({
    id: `${agent.agentId}:${suffix}`, workspaceId: session.workspaceId, agentId: agent.agentId,
    parentAgentId: agent.parentAgentId, type: evType, timestamp: t, sequence: pc.line * 16 + seqOff,
    runtime: 'claude-code', summary, payload,
  });

  const ensureStarted = (t: string, prompt?: string | null) => {
    if (agent.started) return;
    agent.started = true;
    const m = agent.meta;
    const name = agent.isRoot
      ? (prompt ? clip(prompt, 48) : `Claude ${sid.slice(0, 8)}`)
      : clip(m?.description || m?.agentType || 'subagent', 48);
    agent.name = name;
    out.push(base('start', t, 'agent_started', agent.isRoot ? `Session started: ${name}` : `Started: ${name}`, {
      name, role: agent.isRoot ? 'session' : m?.agentType, task: prompt ?? m?.description ?? null,
      cwd: (rec.cwd as string) ?? session.cwd, sessionRef: sid,
      model: agent.model,
      meta: {
        gitBranch: rec.gitBranch, claudeCodeVersion: rec.version, entrypoint: rec.entrypoint,
        ...(m ? { agentType: m.agentType, spawnDepth: m.spawnDepth, requestShape: m.requestShape } : {}),
      },
    }));
  };

  if (type === 'user' && ts && uuid) {
    const prompt = userPromptText(rec);
    ensureStarted(ts, prompt);
    if (prompt) {
      const interrupted = prompt.startsWith('[Request interrupted');
      if (interrupted) {
        out.push(base(`${uuid}:msg`, ts, 'message_emitted', 'Interrupted by user', { kind: 'system', text: prompt }));
        if (agent.isRoot) out.push(base(`${uuid}:idle`, ts, 'agent_idle', 'Waiting for input', {}, 1));
      } else {
        out.push(base(`${uuid}:msg`, ts, 'message_emitted', agent.isRoot ? `Prompt: ${clip(prompt, 70)}` : `Task: ${clip(prompt, 70)}`,
          { kind: 'user', text: prompt.slice(0, 4000) }));
      }
    }
    const content = (rec.message as { content?: unknown })?.content;
    if (Array.isArray(content)) {
      content.forEach((b, i) => {
        const blk = b as { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown };
        if (blk?.type !== 'tool_result' || !blk.tool_use_id) return;
        const call = session.toolUses.get(blk.tool_use_id);
        const decision = (rec.permissionDecision as { decision?: string } | undefined)?.decision;
        const denied = decision !== undefined && decision !== 'accept';
        const text = textOf(blk.content).trim();
        const status = denied ? 'denied' : blk.is_error ? 'error' : 'ok';
        const toolName = call?.name;
        out.push(base(`${uuid}:r${i}`, ts, 'tool_completed',
          status === 'denied' ? `Permission denied: ${toolName ?? 'tool'}` : status === 'error' ? `${toolName ?? 'Tool'} error: ${clip(text, 60)}` : undefined,
          { toolCallId: blk.tool_use_id, toolName, status, outputSummary: clip(text, 140) }, i + 1));
        // Agent tool results carry the child's id and final status.
        const tur = rec.toolUseResult as { agentId?: string; status?: string; totalTokens?: number } | undefined;
        if ((toolName === 'Agent' || toolName === 'Task') && tur && typeof tur === 'object' && tur.agentId && tur.status && tur.status !== 'async_launched') {
          const childId = ccSubId(sid, tur.agentId);
          const ok = tur.status === 'completed';
          // Same id as spawnEvents(): if the child's own transcript is missing (pruned / outside lookback),
          // this still records the explicit parent→child link and a real name from the Agent call.
          if (call) {
            out.push({
              id: `${childId}:spawned`, workspaceId: session.workspaceId, agentId: agent.agentId, type: 'subagent_spawned',
              timestamp: call.timestamp, sequence: 0, runtime: 'claude-code', summary: `Spawned ${clip(call.description ?? 'subagent', 50)}`,
              payload: { childAgentId: childId, childName: call.description, toolCallId: blk.tool_use_id, groupId: call.messageId },
            });
          }
          out.push({
            id: `${childId}:end`, workspaceId: session.workspaceId, agentId: childId, parentAgentId: agent.agentId,
            type: ok ? 'agent_completed' : 'agent_failed', timestamp: ts, sequence: pc.line * 16 + 10, runtime: 'claude-code',
            summary: ok ? 'Reported back to parent' : `Subagent ended: ${tur.status}`,
            payload: ok ? { status: tur.status } : { status: tur.status, message: `Subagent status: ${tur.status}` },
          });
        }
      });
    }
    return out;
  }

  if (type === 'assistant' && ts && uuid) {
    const msg = rec.message as { id?: string; model?: string; content?: unknown; usage?: Record<string, number>; stop_reason?: string } | undefined;
    if (!msg) return out;
    const model = msg.model && msg.model !== '<synthetic>' ? msg.model : null;
    if (model) agent.model = model;
    ensureStarted(ts, null);
    const content = Array.isArray(msg.content) ? msg.content : [];
    content.forEach((b, i) => {
      const blk = b as { type?: string; text?: string; thinking?: string; id?: string; name?: string; input?: Record<string, unknown> };
      if (blk.type === 'text' && blk.text?.trim()) {
        out.push(base(`${uuid}:b${i}`, ts, 'message_emitted', clip(blk.text, 90), { kind: 'assistant', text: blk.text.slice(0, 4000), model }, i));
      } else if (blk.type === 'thinking') {
        // Only runtime-exposed reasoning summaries are shown; empty/omitted thinking is just "Thinking".
        const summarized = rec.thinkingDisplay === 'summarized' && blk.thinking?.trim();
        out.push(base(`${uuid}:b${i}`, ts, 'message_emitted', 'Thinking…',
          { kind: 'reasoning_summary', text: summarized ? blk.thinking!.slice(0, 4000) : undefined, model }, i));
      } else if (blk.type === 'tool_use' && blk.id && blk.name) {
        session.toolUses.set(blk.id, { agentId: agent.agentId, timestamp: ts, name: blk.name, messageId: msg.id, description: typeof blk.input?.description === 'string' ? blk.input.description : undefined });
        out.push(base(`${uuid}:b${i}`, ts, 'tool_started', toolBubble(blk.name, blk.input),
          { toolCallId: blk.id, toolName: blk.name, inputSummary: toolInputSummary(blk.name, blk.input) }, i));
      }
    });
    if (msg.id && msg.usage && !agent.seenMessageIds.has(msg.id)) {
      agent.seenMessageIds.add(msg.id);
      out.push(base(`${msg.id}:usage`, ts, 'context_updated', undefined, { ...usageContext(agent.model, agent, msg.usage), model }, 15));
    }
    if (agent.isRoot && msg.stop_reason === 'end_turn') out.push(base(`${uuid}:idle`, ts, 'agent_idle', 'Waiting for input', {}, 15));
    return out;
  }

  if (type === 'system' && ts && uuid) {
    ensureStarted(ts, null);
    if (rec.subtype === 'compact_boundary') {
      const m = (rec.compactMetadata ?? {}) as { preTokens?: number; postTokens?: number; trigger?: string };
      const pre = m.preTokens ?? null, post = m.postTokens ?? null;
      out.push(base(`${uuid}:compact`, ts, 'context_compacted',
        pre && post ? `Context compacted (${Math.round(pre / 1000)}k → ${Math.round(post / 1000)}k)` : 'Context compacted',
        { preTokens: pre, postTokens: post, trigger: m.trigger }));
    } else if (rec.subtype === 'api_error') {
      const err = (rec.error ?? {}) as { message?: string; formatted?: string };
      const attempt = rec.retryAttempt, max = rec.maxRetries;
      out.push(base(`${uuid}:blocked`, ts, 'agent_blocked',
        `API error — retrying${attempt ? ` (${attempt}/${max ?? '?'})` : ''}`,
        { reason: err.formatted ?? err.message ?? 'API error', retryInMs: rec.retryInMs }));
    }
    return out;
  }

  if (type === 'file-history-snapshot' && agent.isRoot && rec.isSnapshotUpdate === false) {
    const snap = rec.snapshot as { messageId?: string; timestamp?: string; trackedFileBackups?: Record<string, unknown> } | undefined;
    const n = snap?.trackedFileBackups ? Object.keys(snap.trackedFileBackups).length : 0;
    if (snap?.timestamp && snap.messageId && n > 0 && agent.started) {
      out.push(base(`ckpt:${snap.messageId}`, snap.timestamp, 'checkpoint_created', `Checkpoint (${n} file${n > 1 ? 's' : ''} tracked)`, { files: n }));
    }
    return out;
  }

  if (type === 'cost-state' && agent.isRoot && typeof rec.totalCostUSD === 'number' && agent.lastTimestamp && agent.started) {
    out.push(base(`cost:${rec.totalCostUSD.toFixed(6)}`, agent.lastTimestamp, 'context_updated', undefined,
      { sessionCostUsd: rec.totalCostUSD }, 15)); // provenance of sessionCostUsd is always 'reported'
  }
  return out;
}

/** Events to emit when a subagent file is first attributed to its parent. */
export function spawnEvents(session: CcSession, child: CcAgentState): AgentEvent[] {
  const tu = child.meta?.toolUseId ? session.toolUses.get(child.meta.toolUseId) : undefined;
  if (!tu || !child.parentAgentId) return [];
  return [{
    id: `${child.agentId}:spawned`, workspaceId: session.workspaceId, agentId: child.parentAgentId, type: 'subagent_spawned',
    timestamp: tu.timestamp, sequence: 0, runtime: 'claude-code',
    summary: `Spawned ${clip(child.meta?.description || child.meta?.agentType || 'subagent', 50)}`,
    payload: { childAgentId: child.agentId, childName: child.meta?.description ?? child.meta?.agentType, toolCallId: child.meta?.toolUseId, groupId: tu.messageId },
  }];
}
