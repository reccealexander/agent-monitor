/**
 * OpenAI Codex CLI adapter (read-only).
 *
 * Tails rollout files in ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (and reads
 * finished, zstd-compressed `.jsonl.zst` rollouts once). Verified against
 * codex-cli 0.13x–0.15x rollouts:
 *  - every thread (including spawned subagents) has its own rollout file whose
 *    session_meta carries `parent_thread_id` and `source.subagent.thread_spawn`
 *    → explicit hierarchy
 *  - event_msg/token_count carries last_token_usage + model_context_window
 *    → context occupancy MEASURED, window REPORTED
 *  - reasoning is encrypted unless a summary is exposed; only summaries are shown
 *  - no cost data → cost unavailable
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AdapterInfo, AgentEvent } from '../../shared/types.ts';
import type { AdapterContext, RuntimeAdapter } from './types.ts';

export interface CodexThread {
  threadId: string;
  agentId: string;
  parentAgentId: string | null;
  workspaceId: string | null;
  model: string | null;
  started: boolean;
  isSubagent: boolean;
  toolNames: Map<string, string>;
}

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

function contentText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((x) => (x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string' ? (x as { text: string }).text : '')).join('\n');
}

function toolSummary(name: string, args: unknown): string {
  let a: Record<string, unknown> = {};
  if (typeof args === 'string') { try { a = JSON.parse(args); } catch { a = { input: args }; } }
  else if (args && typeof args === 'object') a = args as Record<string, unknown>;
  const cmd = a.cmd ?? a.command;
  if (cmd) return `$ ${clip(Array.isArray(cmd) ? cmd.join(' ') : String(cmd), 60)}`;
  if (name === 'spawn_agent') return `Spawning ${String(a.task_name ?? a.agent_nickname ?? 'agent')}`;
  if (name === 'apply_patch') return 'Applying patch';
  if (name === 'exec' && typeof a.input === 'string') {
    const m = a.input.match(/"cmd"\s*:\s*"([^"]{1,80})/);
    return m ? `$ ${clip(m[1], 60)}` : 'Running script';
  }
  return `Using ${name}`;
}

/**
 * Translate one rollout record. `resolveWorkspace` maps a cwd to a workspace id.
 * Exported for tests.
 */
export function parseCodexRecord(
  rec: Record<string, unknown>, th: CodexThread, line: number, resolveWorkspace: (cwd: string) => string | null,
): AgentEvent[] {
  const out: AgentEvent[] = [];
  const ts = typeof rec.timestamp === 'string' ? rec.timestamp : null;
  const p = (rec.payload ?? {}) as Record<string, unknown>;
  if (!ts) return out;
  const seq = typeof rec.ordinal === 'number' ? rec.ordinal : line;
  const ev = (suffix: string, type: AgentEvent['type'], summary?: string, payload?: Record<string, unknown>, agentId = th.agentId): AgentEvent => ({
    id: `${th.agentId}:${suffix}`, workspaceId: th.workspaceId!, agentId, parentAgentId: agentId === th.agentId ? th.parentAgentId : null,
    type, timestamp: ts, sequence: seq, runtime: 'codex', summary, payload,
  });

  if (rec.type === 'session_meta') {
    if (th.started) return out;
    const cwd = typeof p.cwd === 'string' ? p.cwd : null;
    if (!cwd) return out;
    th.workspaceId = resolveWorkspace(cwd);
    if (!th.workspaceId) return out; // workspace removed by the user: stay unstarted, drop the thread
    const src = p.source as Record<string, unknown> | string | undefined;
    const sub = src && typeof src === 'object' ? (src.subagent as Record<string, unknown> | undefined) : undefined;
    const spawnInfo = sub?.thread_spawn as Record<string, unknown> | undefined;
    const parent = typeof p.parent_thread_id === 'string' ? p.parent_thread_id : (spawnInfo?.parent_thread_id as string | undefined);
    th.parentAgentId = parent ? `codex:${parent}` : null;
    th.isSubagent = !!sub;
    const agentPath = typeof spawnInfo?.agent_path === 'string' ? spawnInfo.agent_path : null;
    const name = agentPath ? agentPath.split('/').pop()! : typeof sub?.other === 'string' ? sub.other : sub ? 'subagent' : `Codex ${th.threadId.slice(-8)}`;
    th.started = true;
    out.push(ev('start', 'agent_started', `Started: ${name}`, {
      name, role: sub ? (typeof sub.other === 'string' ? sub.other : 'subagent') : 'session', cwd, sessionRef: th.threadId,
      meta: { originator: p.originator, cliVersion: p.cli_version, agentPath, depth: spawnInfo?.depth },
    }));
    if (th.parentAgentId) {
      out.push({ ...ev('spawned', 'subagent_spawned', `Spawned ${name}`, { childAgentId: th.agentId, childName: name }, th.parentAgentId), id: `${th.agentId}:spawned` });
    }
    return out;
  }
  if (!th.started || !th.workspaceId) return out;

  if (rec.type === 'turn_context' && typeof p.model === 'string') th.model = p.model;

  if (rec.type === 'event_msg') {
    const t = p.type as string;
    if (t === 'thread_settings_applied') {
      const m = (p.thread_settings as { model?: string } | undefined)?.model;
      if (m) th.model = m;
    } else if (t === 'task_started') {
      const max = typeof p.model_context_window === 'number' ? p.model_context_window : null;
      if (max) out.push(ev(`${seq}:ctxmax`, 'context_updated', undefined, { contextMax: max, contextMaxSource: 'reported', model: th.model }));
    } else if (t === 'user_message' && typeof p.message === 'string' && !p.message.startsWith('<')) {
      out.push(ev(`${seq}:user`, 'message_emitted', `Prompt: ${clip(p.message, 70)}`, { kind: 'user', text: p.message.slice(0, 4000) }));
    } else if (t === 'item_completed') {
      const item = (p.item ?? {}) as { type?: string; content?: unknown; id?: string };
      if (item.type === 'UserMessage') {
        const text = contentText(item.content).trim();
        if (text && !text.startsWith('<')) out.push(ev(`${seq}:user`, 'message_emitted', `Prompt: ${clip(text, 70)}`, { kind: 'user', text: text.slice(0, 4000) }));
      } else if (item.type === 'AgentMessage') {
        const text = contentText(item.content).trim();
        if (text) out.push(ev(`${seq}:msg`, 'message_emitted', clip(text, 90), { kind: 'assistant', text: text.slice(0, 4000), model: th.model }));
      }
    } else if (t === 'agent_message' && typeof p.message === 'string') {
      out.push(ev(`${seq}:msg`, 'message_emitted', clip(p.message, 90), { kind: 'assistant', text: p.message.slice(0, 4000), model: th.model }));
    } else if (t === 'token_count') {
      const info = (p.info ?? null) as { last_token_usage?: Record<string, number>; total_token_usage?: Record<string, number>; model_context_window?: number } | null;
      if (info?.last_token_usage) {
        const last = info.last_token_usage, total = info.total_token_usage ?? {};
        out.push(ev(`${seq}:tokens`, 'context_updated', undefined, {
          // OpenAI input_tokens include cached tokens; the latest request's prompt is the occupied context.
          contextTokens: last.input_tokens ?? null, contextSource: 'measured',
          contextMax: info.model_context_window ?? null, contextMaxSource: info.model_context_window ? 'reported' : undefined,
          lastInputTokens: (last.input_tokens ?? 0) - (last.cached_input_tokens ?? 0), lastCacheReadTokens: last.cached_input_tokens ?? null,
          lastOutputTokens: last.output_tokens ?? null, lastCacheWriteTokens: null,
          cumulativeInputTokens: (total.input_tokens ?? 0) - (total.cached_input_tokens ?? 0), cumulativeCacheReadTokens: total.cached_input_tokens ?? null,
          cumulativeOutputTokens: total.output_tokens ?? null, cumulativeCacheWriteTokens: null, cumulativeSource: 'measured',
          costUsd: null, model: th.model,
        }));
      }
    } else if (t === 'task_complete') {
      out.push(ev(`${seq}:idle`, 'agent_idle', th.isSubagent ? 'Finished turn' : 'Waiting for input'));
    } else if (t === 'turn_aborted') {
      out.push(ev(`${seq}:abort`, 'message_emitted', 'Turn aborted', { kind: 'system' }), ev(`${seq}:idle`, 'agent_idle', 'Waiting for input'));
    } else if (/approval_request|request_permissions/.test(t)) {
      const requestId = String(p.call_id ?? p.id ?? `${seq}`);
      const cmd = p.command ? (Array.isArray(p.command) ? p.command.join(' ') : String(p.command)) : t.replace(/_/g, ' ');
      out.push(ev(`${seq}:approval`, 'approval_requested', `Needs approval: ${clip(cmd, 60)}`, { requestId, description: clip(cmd, 200), respondable: false }));
    } else if (t === 'error') {
      out.push(ev(`${seq}:err`, 'error_encountered', `Error: ${clip(String(p.message ?? ''), 70)}`, { message: String(p.message ?? '') }));
    } else if (t === 'stream_error') {
      out.push(ev(`${seq}:blocked`, 'agent_blocked', 'Stream error — reconnecting', { reason: String(p.message ?? 'stream error') }));
    } else if (t === 'context_compacted') {
      out.push(ev(`${seq}:compact`, 'context_compacted', 'Context compacted', {}));
    }
    return out;
  }

  if (rec.type === 'response_item') {
    const t = p.type as string;
    if (t === 'reasoning') {
      const summary = Array.isArray(p.summary) ? p.summary.map((s) => (s as { text?: string })?.text ?? '').join('\n').trim() : '';
      out.push(ev(`${seq}:reason`, 'message_emitted', 'Thinking…', { kind: 'reasoning_summary', text: summary || undefined, model: th.model }));
    } else if (t === 'function_call' || t === 'custom_tool_call' || t === 'local_shell_call') {
      const callId = String(p.call_id ?? p.id ?? seq);
      const name = String(p.name ?? (t === 'local_shell_call' ? 'shell' : 'tool'));
      th.toolNames.set(callId, name);
      const args = p.arguments ?? p.input ?? p.action;
      out.push(ev(`${seq}:tool`, 'tool_started', toolSummary(name, args), { toolCallId: callId, toolName: name, inputSummary: clip(toolSummary(name, args), 100) }));
    } else if (t === 'function_call_output' || t === 'custom_tool_call_output') {
      const callId = String(p.call_id ?? seq);
      const outText = typeof p.output === 'string' ? p.output : contentText(p.output);
      const failed = /"exit_code"\s*:\s*[1-9]|Exit code: [1-9]|\berror\b/i.test(outText.slice(0, 400));
      out.push(ev(`${seq}:toolr`, 'tool_completed', undefined, { toolCallId: callId, toolName: th.toolNames.get(callId), status: failed ? 'error' : 'ok', outputSummary: clip(outText, 140) }));
    } else if (t === 'compaction' || t === 'compacted') {
      out.push(ev(`${seq}:compact`, 'context_compacted', 'Context compacted', {}));
    }
  }
  return out;
}

interface CodexFile { path: string; compressed: boolean; offset: number; partial: string; line: number; thread: CodexThread | null; done: boolean }

export class CodexAdapter implements RuntimeAdapter {
  readonly id = 'codex';
  readonly runtime = 'codex';
  readonly agentPrefix = 'codex:';
  private ctx!: AdapterContext;
  private files = new Map<string, CodexFile>();
  private timer: NodeJS.Timeout | null = null;
  private lastScan = 0;
  private status: AdapterInfo['status'] = 'starting';
  private detail = '';
  private readonly dir: string;
  private readonly lookbackMs: number;

  constructor(opts: { sessionsDir?: string; lookbackHours?: number } = {}) {
    this.dir = opts.sessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
    this.lookbackMs = (opts.lookbackHours ?? 24) * 3600_000;
  }

  info(): AdapterInfo {
    const n = [...this.files.values()].filter((f) => f.thread?.started).length;
    return {
      id: this.id, runtime: this.runtime, displayName: 'Codex CLI', status: this.status,
      statusDetail: this.detail || `${n} thread${n === 1 ? '' : 's'} in the last ${Math.round(this.lookbackMs / 3600_000)}h`,
      capabilities: {
        live: true, hierarchy: true,
        telemetry: { contextOccupancy: 'measured', contextMax: 'reported', cumulativeTokens: 'measured', cost: 'unavailable' },
        controls: [], approvals: 'observe',
      },
      notes: [`Read-only tailing of ${this.dir.replace(os.homedir(), '~')}.`, 'Cost is not exposed by Codex rollouts.', 'Approval requests are shown but must be answered in Codex.'],
    };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    if (!fs.existsSync(this.dir)) { this.status = 'disabled'; this.detail = `${this.dir} not found`; ctx.infoChanged(); return; }
    this.status = 'connected';
    this.poll();
    this.timer = setInterval(() => this.poll(), 1500);
    ctx.infoChanged();
  }

  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); }

  private poll(): void {
    const now = Date.now();
    if (now - this.lastScan > 10_000) { this.scan(now); this.lastScan = now; }
    // Parents before children so spawn events land on known agents (order is not required for correctness).
    for (const f of this.files.values()) {
      if (f.done) continue;
      try { this.read(f); } catch (err) { this.ctx.log(`read ${path.basename(f.path)}: ${(err as Error).message}`); f.done = true; }
    }
  }

  private scan(now: number): void {
    const walk = (d: string, depth: number) => {
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && /^rollout-.*\.jsonl(\.zst)?$/.test(e.name) && !this.files.has(p)) {
          const st = fs.statSync(p);
          if (now - st.mtimeMs > this.lookbackMs) continue;
          this.files.set(p, { path: p, compressed: p.endsWith('.zst'), offset: 0, partial: '', line: 0, thread: null, done: false });
        }
      }
    };
    walk(this.dir, 0);
  }

  private read(f: CodexFile): void {
    let text: string;
    if (f.compressed) {
      text = zlib.zstdDecompressSync(fs.readFileSync(f.path)).toString('utf8') + '\n';
      f.done = true;
    } else {
      const size = fs.statSync(f.path).size;
      if (size <= f.offset) return;
      const fd = fs.openSync(f.path, 'r');
      const buf = Buffer.alloc(size - f.offset);
      try { fs.readSync(fd, buf, 0, buf.length, f.offset); } finally { fs.closeSync(fd); }
      f.offset = size;
      text = buf.toString('utf8');
    }
    const lines = (f.partial + text).split('\n');
    f.partial = lines.pop() ?? '';
    const events: AgentEvent[] = [];
    for (const line of lines) {
      f.line++;
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!f.thread) {
        const p = rec.payload as { id?: string } | undefined;
        if (rec.type !== 'session_meta' || !p?.id) continue;
        f.thread = { threadId: p.id, agentId: `codex:${p.id}`, parentAgentId: null, workspaceId: null, model: null, started: false, isSubagent: false, toolNames: new Map() };
      }
      events.push(...parseCodexRecord(rec, f.thread, f.line, (cwd) => this.ctx.ensureWorkspace({ directory: cwd, source: 'codex' })?.id ?? null));
    }
    if (events.length) { this.ctx.emit(events); this.ctx.infoChanged(); }
  }
}
