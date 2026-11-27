/**
 * Claude Code adapter.
 *
 * Monitoring (read-only, zero configuration): tails transcript JSONL files in
 * ~/.claude/projects. Root sessions and subagents (subagents/agent-*.jsonl) are
 * linked through the explicit toolUseId in each subagent's meta.json.
 *
 * Hook bridge (opt-in): POST /api/hooks/claude-code receives Claude Code hook
 * payloads. Notification(permission_prompt) → approval_requested (observe only).
 * PermissionRequest → approval_requested that the dashboard can answer; the HTTP
 * response is held until the user decides or the hold timeout passes (then
 * Claude Code falls back to its own prompt).
 *
 * Orchestration: sessions launched from the dashboard run as
 * `claude -p … --session-id <uuid>`; only those can be cancelled or resumed with
 * a follow-up instruction (never a session the user has open in a terminal).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { AdapterInfo, AgentEvent, ControlAction, ControlRequest, ControlResult } from '../../shared/types.ts';
import type { AdapterContext, RuntimeAdapter } from './types.ts';
import {
  type CcAgentState, type CcSession, agentState, ccRootId, ccSubId, newSession, parseRecord, spawnEvents, toolBubble,
} from './claude-code-parser.ts';

interface TailFile {
  path: string;
  kind: 'root' | 'sub';
  sessionId: string;
  subId?: string;
  offset: number;
  partial: string;
  line: number;
  size: number;
  mtimeMs: number;
  /** Subagent file waiting for its parent tool_use to be seen. */
  deferredSince?: number;
  attributed: boolean;
  metaPath?: string;
}

interface Launched { sessionId: string; cwd: string; workspaceId?: string; model?: string; permissionMode: string; launchedAt: string }

interface HeldApproval {
  agentId: string;
  workspaceId: string;
  requestId: string;
  resolve: (body: unknown) => void;
  timer: NodeJS.Timeout;
}

export interface ClaudeCodeOptions {
  projectsDir?: string;
  /** Only tail transcripts modified within this window. */
  lookbackHours?: number;
  pollMs?: number;
  /** How long a PermissionRequest hook waits for a dashboard decision. */
  approvalHoldSeconds?: number;
  claudeBin?: string;
}

const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
/** Sentinel workspace id for sessions whose directory the user removed. */
const IGNORED = '\u0000ignored';

export class ClaudeCodeAdapter implements RuntimeAdapter {
  readonly id = 'claude-code';
  readonly runtime = 'claude-code';
  readonly agentPrefix = 'cc:';
  private ctx!: AdapterContext;
  private files = new Map<string, TailFile>();
  private sessions = new Map<string, CcSession>();
  private timer: NodeJS.Timeout | null = null;
  private lastFullScan = 0;
  private status: AdapterInfo['status'] = 'starting';
  private statusDetail = '';
  private claudePath: string | null = null;
  private procs = new Map<string, { proc: ChildProcess; cancelled: boolean; queue: string[] }>();
  private launched = new Map<string, Launched>();
  private held = new Map<string, HeldApproval>();
  private hooksSeenAt = 0;
  private readonly projectsDir: string;
  private readonly lookbackMs: number;

  constructor(private opts: ClaudeCodeOptions = {}) {
    this.projectsDir = opts.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
    this.lookbackMs = (opts.lookbackHours ?? 24) * 3600_000;
  }

  info(): AdapterInfo {
    const controls: ControlAction[] = [];
    if (this.claudePath) controls.push('launch');
    if (this.launched.size) controls.push('cancel', 'send_instruction');
    if (this.hooksSeenAt) controls.push('approve', 'deny');
    const sessions = [...this.sessions.values()].filter((s) => s.agents.size > 0).length;
    return {
      id: this.id, runtime: this.runtime, displayName: 'Claude Code', status: this.status,
      statusDetail: this.statusDetail || `${sessions} session${sessions === 1 ? '' : 's'} in the last ${Math.round(this.lookbackMs / 3600_000)}h`,
      capabilities: {
        live: true, hierarchy: true,
        telemetry: { contextOccupancy: 'measured', contextMax: 'inferred', cumulativeTokens: 'measured', cost: 'reported' },
        controls,
        perAgentControls: true,
        approvals: this.hooksSeenAt ? 'respond' : 'none',
      },
      notes: [
        `Read-only transcript tailing of ${this.projectsDir.replace(os.homedir(), '~')}.`,
        'Context occupancy = prompt size of the latest API request (measured). Context window is inferred from the model id.',
        'Session cost comes from Claude Code cost-state records; per-subagent cost is estimated from list prices.',
        this.hooksSeenAt ? 'Hook bridge active: permission prompts appear here and can be answered.' : 'Pending permission prompts need the optional hook bridge (see README).',
        this.claudePath ? `Launch uses ${this.claudePath} -p (headless). Cancel/follow-up only for sessions launched here.` : 'claude CLI not found on PATH — launching disabled.',
      ],
    };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    const bin = this.opts.claudeBin ?? 'claude';
    const which = spawnSync('/bin/sh', ['-lc', `command -v ${bin}`], { encoding: 'utf8' });
    this.claudePath = which.status === 0 ? which.stdout.trim() || null : null;
    for (const { value } of ctx.store.kvWithPrefix('cc:launched:')) {
      try { const l = JSON.parse(value) as Launched; this.launched.set(l.sessionId, l); } catch { /* ignore */ }
    }
    if (!fs.existsSync(this.projectsDir)) {
      this.status = 'disabled';
      this.statusDetail = `${this.projectsDir} not found`;
      ctx.infoChanged();
      return;
    }
    this.status = 'connected';
    this.poll(true);
    this.timer = setInterval(() => this.poll(false), this.opts.pollMs ?? 1000);
    ctx.infoChanged();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const h of this.held.values()) { clearTimeout(h.timer); h.resolve({}); }
    this.held.clear();
  }

  // -- discovery & tailing --------------------------------------------------

  private poll(initial: boolean): void {
    const now = Date.now();
    try {
      if (initial || now - this.lastFullScan > 5000) { this.scan(now); this.lastFullScan = now; }
      const files = [...this.files.values()];
      // Roots first so subagent parents' tool_use ids are known before attribution.
      files.sort((a, b) => (a.kind === b.kind ? a.mtimeMs - b.mtimeMs : a.kind === 'root' ? -1 : 1));
      let infoDirty = false;
      for (const f of files) {
        let st: fs.Stats;
        try { st = fs.statSync(f.path); } catch { this.files.delete(f.path); continue; }
        if (f.kind === 'sub' && !f.attributed) { if (this.attribute(f, now)) infoDirty = true; else continue; }
        if (st.size < f.offset) { f.offset = 0; f.partial = ''; f.line = 0; } // truncated/rotated
        if (st.size > f.offset) this.readNew(f, st.size);
        f.mtimeMs = st.mtimeMs;
        if (f.kind === 'sub') this.checkFinished(f, now);
      }
      if (infoDirty || initial) this.ctx.infoChanged();
    } catch (err) {
      this.ctx.log(`poll error: ${(err as Error).message}`);
    }
  }

  private scan(now: number): void {
    let projects: string[];
    try { projects = fs.readdirSync(this.projectsDir); } catch { return; }
    for (const proj of projects) {
      const dir = path.join(this.projectsDir, proj);
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          const p = path.join(dir, ent.name);
          if (this.files.has(p)) continue;
          const st = safeStat(p);
          if (!st || now - st.mtimeMs > this.lookbackMs) continue;
          const sessionId = ent.name.slice(0, -'.jsonl'.length);
          this.files.set(p, { path: p, kind: 'root', sessionId, offset: 0, partial: '', line: 0, size: 0, mtimeMs: st.mtimeMs, attributed: true });
        } else if (ent.isDirectory()) {
          const subDir = path.join(dir, ent.name, 'subagents');
          let subs: string[];
          try { subs = fs.readdirSync(subDir); } catch { continue; }
          for (const name of subs) {
            if (!name.endsWith('.jsonl')) continue;
            const p = path.join(subDir, name);
            if (this.files.has(p)) continue;
            const st = safeStat(p);
            if (!st || now - st.mtimeMs > this.lookbackMs) continue;
            const subId = name.replace(/^agent-/, '').replace(/\.jsonl$/, '');
            this.files.set(p, {
              path: p, kind: 'sub', sessionId: ent.name, subId, offset: 0, partial: '', line: 0, size: 0, mtimeMs: st.mtimeMs,
              attributed: false, metaPath: path.join(subDir, name.replace(/\.jsonl$/, '.meta.json')),
            });
          }
        }
      }
    }
  }

  private session(sessionId: string, cwd: string | null): CcSession | null {
    let s = this.sessions.get(sessionId);
    if (s) return s;
    const launched = this.launched.get(sessionId);
    if (!cwd && !launched) return null;
    // The workspace is resolved lazily (bindWorkspace) so sessions that never emit
    // an event don't create empty workspaces.
    s = newSession(sessionId, '', cwd ?? launched!.cwd);
    this.sessions.set(sessionId, s);
    return s;
  }

  /** Resolve the session's workspace on first real output. False = the user removed it; drop events. */
  private bindWorkspace(s: CcSession): boolean {
    if (s.workspaceId === IGNORED) return false;
    if (s.workspaceId) return true;
    const launched = this.launched.get(s.sessionId);
    // Sessions launched here stay in the workspace they were launched from.
    const ws = (launched?.workspaceId && this.ctx.getWorkspace(launched.workspaceId))
      || this.ctx.ensureWorkspace({ directory: s.cwd ?? launched?.cwd ?? null, source: 'claude-code' });
    s.workspaceId = ws ? ws.id : IGNORED;
    return !!ws;
  }

  private emitFor(s: CcSession, events: AgentEvent[]): void {
    if (!events.length || !this.bindWorkspace(s)) return;
    for (const e of events) if (!e.workspaceId) e.workspaceId = s.workspaceId;
    this.ctx.emit(events);
  }

  private readMeta(f: TailFile): CcAgentState['meta'] | null {
    try { return JSON.parse(fs.readFileSync(f.metaPath!, 'utf8')); } catch { return null; }
  }

  /** Resolve a subagent's parent from explicit runtime data. Returns true once attributed. */
  private attribute(f: TailFile, now: number): boolean {
    const s = this.sessions.get(f.sessionId);
    if (!s) { f.deferredSince ??= now; return false; } // root not read yet
    const meta = this.readMeta(f);
    if (!meta) { f.deferredSince ??= now; return false; }
    const childId = ccSubId(f.sessionId, f.subId!);
    let parentId: string | null = null;
    const tu = meta.toolUseId ? s.toolUses.get(meta.toolUseId) : undefined;
    if (tu) parentId = tu.agentId;
    else if ((meta.spawnDepth ?? 1) <= 1) parentId = s.rootAgentId; // depth 1 ⇒ spawned by the root session
    else {
      f.deferredSince ??= now;
      if (now - f.deferredSince < 30_000) return false;
      parentId = s.rootAgentId; // parent transcript unavailable; attach to session root, flagged below
    }
    const a = agentState(s, childId, false, parentId);
    a.parentAgentId = parentId;
    a.meta = meta;
    if (!tu && (meta.spawnDepth ?? 1) > 1) a.meta = { ...meta, description: `${meta.description ?? meta.agentType} (parent not found)` };
    f.attributed = true;
    this.emitFor(s, spawnEvents(s, a));
    return true;
  }

  private readNew(f: TailFile, size: number): void {
    const len = Math.min(size - f.offset, 64 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(f.path, 'r');
    try { fs.readSync(fd, buf, 0, len, f.offset); } finally { fs.closeSync(fd); }
    f.offset += len;
    const text = f.partial + buf.toString('utf8');
    const lines = text.split('\n');
    f.partial = lines.pop() ?? '';
    const events: AgentEvent[] = [];
    let session: CcSession | null = null;
    for (const line of lines) {
      f.line++;
      if (!line.trim()) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(line); } catch { continue; }
      const s = this.session(f.sessionId, typeof rec.cwd === 'string' ? rec.cwd : null);
      if (!s) continue; // no cwd yet (e.g. leading queue-operation) — workspace unknown
      if (s.workspaceId === IGNORED) return; // user removed this directory's workspace
      session = s;
      if (!s.cwd && typeof rec.cwd === 'string') s.cwd = rec.cwd;
      const agentId = f.kind === 'root' ? ccRootId(f.sessionId) : ccSubId(f.sessionId, f.subId!);
      const a = agentState(s, agentId, f.kind === 'root', f.kind === 'root' ? null : s.agents.get(agentId)?.parentAgentId ?? null);
      events.push(...parseRecord(rec, { session: s, agent: a, line: f.line }));
    }
    if (session) this.emitFor(session, events);
  }

  /** Background subagents have no tool_result with a status; meta.finished is the completion signal. */
  private checkFinished(f: TailFile, now: number): void {
    const s = this.sessions.get(f.sessionId);
    const a = s?.agents.get(ccSubId(f.sessionId, f.subId!));
    if (!s || !a || a.meta?.finished || now - f.mtimeMs < 3000) return;
    const meta = this.readMeta(f);
    if (!meta?.finished) return;
    a.meta = { ...a.meta, finished: true };
    if (meta.requestShape === 'foreground' || !a.lastTimestamp) return; // foreground: the parent's tool_result reports status
    this.emitFor(s, [{
      id: `${a.agentId}:end`, workspaceId: s.workspaceId, agentId: a.agentId, parentAgentId: a.parentAgentId,
      type: 'agent_completed', timestamp: a.lastTimestamp, sequence: 1e9, runtime: 'claude-code', summary: 'Finished',
    }]);
  }

  // -- hook bridge ----------------------------------------------------------

  /** Handles a Claude Code hook payload; resolves to the JSON the hook should print. */
  async handleHook(payload: Record<string, unknown>): Promise<unknown> {
    const sid = typeof payload.session_id === 'string' ? payload.session_id : null;
    const event = payload.hook_event_name;
    if (!sid || typeof event !== 'string') return {};
    if (!this.hooksSeenAt) { this.hooksSeenAt = Date.now(); this.ctx.infoChanged(); }
    this.hooksSeenAt = Date.now();
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : null;
    const s = this.session(sid, cwd);
    if (!s || !this.bindWorkspace(s)) return {};
    const agentId = typeof payload.agent_id === 'string' && payload.agent_id ? ccSubId(sid, payload.agent_id) : s.rootAgentId;
    const now = new Date().toISOString();
    const base = { workspaceId: s.workspaceId, agentId, runtime: 'claude-code', timestamp: now };

    if (event === 'Notification' && payload.notification_type === 'permission_prompt') {
      const requestId = `hook:${sid}:${Date.now()}`;
      this.ctx.emit([{ ...base, id: `${agentId}:${requestId}`, type: 'approval_requested', summary: 'Waiting for approval',
        payload: { requestId, description: String(payload.message ?? 'Claude needs your permission'), respondable: false } }]);
      return {};
    }

    if (event === 'PermissionRequest') {
      const toolName = String(payload.tool_name ?? 'tool');
      const input = (payload.tool_input ?? {}) as Record<string, unknown>;
      const requestId = `perm:${crypto.randomUUID()}`;
      const holdMs = (this.opts.approvalHoldSeconds ?? 90) * 1000;
      this.ctx.emit([{ ...base, id: `${agentId}:${requestId}`, type: 'approval_requested', summary: `Needs approval: ${toolBubble(toolName, input)}`,
        payload: { requestId, toolName, description: toolBubble(toolName, input), respondable: true, holdSeconds: holdMs / 1000 } }]);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.held.delete(requestId);
          // Hand the decision back to the terminal prompt; keep showing it as pending, but no longer answerable here.
          this.ctx.emit([{ ...base, timestamp: new Date().toISOString(), id: `${agentId}:${requestId}:fallback`, type: 'approval_requested',
            summary: 'Waiting for approval in terminal', payload: { requestId, toolName, description: toolBubble(toolName, input), respondable: false } }]);
          resolve({});
        }, holdMs);
        this.held.set(requestId, { agentId, workspaceId: s.workspaceId, requestId, resolve, timer });
      });
    }

    if (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'PermissionDenied') {
      return {}; // transcript tool_result carries the outcome; projection clears waiting state on activity
    }

    if (event === 'SessionEnd') {
      this.ctx.emit([{ ...base, agentId: s.rootAgentId, id: `${s.rootAgentId}:end:${Date.now()}`, type: 'agent_completed',
        summary: `Session ended${payload.reason ? ` (${String(payload.reason)})` : ''}` }]);
    }
    return {};
  }

  // -- orchestration --------------------------------------------------------

  async control(req: ControlRequest): Promise<ControlResult> {
    if (req.action === 'launch') return this.launch(req);
    if (req.action === 'approve' || req.action === 'deny') {
      const h = req.requestId ? this.held.get(req.requestId) : [...this.held.values()].find((x) => x.agentId === req.agentId);
      if (!h) return { ok: false, error: 'This approval is no longer waiting on the dashboard (answered in terminal or timed out).' };
      clearTimeout(h.timer);
      this.held.delete(h.requestId);
      const allow = req.action === 'approve';
      h.resolve({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied from Agent Monitor' } } });
      this.ctx.emit([{ id: `${h.agentId}:${h.requestId}:resolved`, workspaceId: h.workspaceId, agentId: h.agentId, runtime: 'claude-code',
        type: 'approval_resolved', timestamp: new Date().toISOString(), summary: allow ? 'Approved from dashboard' : 'Denied from dashboard',
        payload: { requestId: h.requestId, decision: allow ? 'approved' : 'denied', resolvedBy: 'user' } }]);
      return { ok: true, agentId: h.agentId };
    }
    const sid = req.agentId?.startsWith('cc:') ? req.agentId.slice(3) : null;
    const l = sid ? this.launched.get(sid) : undefined;
    if (!sid || !l) return { ok: false, error: 'Only sessions launched from this dashboard can be controlled (others may be open in a terminal).' };
    if (req.action === 'cancel') {
      const p = this.procs.get(sid);
      if (!p) return { ok: false, error: 'Session is not currently running a turn' };
      p.cancelled = true;
      p.queue = [];
      p.proc.kill('SIGINT');
      setTimeout(() => { if (p.proc.exitCode === null) p.proc.kill('SIGTERM'); }, 4000);
      return { ok: true, agentId: req.agentId };
    }
    if (req.action === 'send_instruction') {
      const text = (req.text ?? '').trim();
      if (!text) return { ok: false, error: 'Instruction is empty' };
      const p = this.procs.get(sid);
      if (p) { p.queue.push(text); return { ok: true, agentId: req.agentId }; }
      this.run(l, ['-p', text, '--resume', sid]);
      return { ok: true, agentId: req.agentId };
    }
    return { ok: false, error: `Unsupported action ${req.action}` };
  }

  private launch(req: ControlRequest): ControlResult {
    if (!this.claudePath) return { ok: false, error: 'claude CLI not found on PATH' };
    const ws = this.ctx.getWorkspace(req.workspaceId);
    if (!ws?.directory) return { ok: false, error: 'Set a working directory on this workspace before launching Claude Code' };
    if (!fs.existsSync(ws.directory)) return { ok: false, error: `Directory does not exist: ${ws.directory}` };
    const prompt = (req.text ?? '').trim();
    if (!prompt) return { ok: false, error: 'Prompt is empty' };
    const mode = typeof req.options?.permissionMode === 'string' && PERMISSION_MODES.includes(req.options.permissionMode) ? req.options.permissionMode : 'default';
    const model = typeof req.options?.model === 'string' && /^[\w.\-[\]]+$/.test(req.options.model) ? req.options.model : undefined;
    const sid = crypto.randomUUID();
    const l: Launched = { sessionId: sid, cwd: ws.directory, workspaceId: ws.id, model, permissionMode: mode, launchedAt: new Date().toISOString() };
    this.launched.set(sid, l);
    this.ctx.store.setKv(`cc:launched:${sid}`, JSON.stringify(l));
    // Same deterministic id the transcript parser uses, so this record wins dedupe and carries control metadata.
    const name = prompt.replace(/\s+/g, ' ').slice(0, 48);
    this.ctx.emit([{
      id: `${ccRootId(sid)}:start`, workspaceId: ws.id, agentId: ccRootId(sid), type: 'agent_started', timestamp: l.launchedAt,
      runtime: 'claude-code', summary: `Launched: ${name}`,
      payload: { name, task: prompt, cwd: ws.directory, sessionRef: sid, model: model ?? null, role: 'session',
        meta: { launchedBy: 'agent-monitor', permissionMode: mode, controls: ['cancel', 'send_instruction'] } },
    }]);
    this.run(l, ['-p', prompt, '--session-id', sid]);
    this.ctx.infoChanged();
    return { ok: true, agentId: ccRootId(sid) };
  }

  private run(l: Launched, args: string[]): void {
    const full = [...args, '--output-format', 'stream-json', '--verbose', '--permission-mode', l.permissionMode, ...(l.model ? ['--model', l.model] : [])];
    const proc = spawn(this.claudePath!, full, { cwd: l.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    const entry = { proc, cancelled: false, queue: [] as string[] };
    this.procs.set(l.sessionId, entry);
    let stderr = '';
    proc.stdout?.on('data', () => { /* transcript tailing is the single source of truth */ });
    proc.stderr?.on('data', (d) => { stderr = (stderr + String(d)).slice(-2000); });
    const ws = (l.workspaceId && this.ctx.getWorkspace(l.workspaceId)) || this.ctx.ensureWorkspace({ directory: l.cwd, source: 'claude-code' });
    const agentId = ccRootId(l.sessionId);
    if (!ws) return;
    proc.on('exit', (code, signal) => {
      this.procs.delete(l.sessionId);
      const t = new Date().toISOString();
      if (entry.cancelled) {
        this.ctx.emit([{ id: `${agentId}:cancel:${Date.now()}`, workspaceId: ws.id, agentId, type: 'agent_cancelled', timestamp: t, runtime: 'claude-code', summary: 'Cancelled from dashboard' }]);
      } else if (code !== 0) {
        const msg = stderr.trim().split('\n').slice(-3).join(' ') || `exit code ${code ?? signal}`;
        this.ctx.emit([{ id: `${agentId}:exit:${Date.now()}`, workspaceId: ws.id, agentId, type: 'agent_failed', timestamp: t, runtime: 'claude-code',
          summary: `claude exited (${code ?? signal})`, payload: { message: msg.slice(0, 400) } }]);
      }
      const next = entry.queue.shift();
      if (next) {
        this.run(l, ['-p', next, '--resume', l.sessionId]);
        const p = this.procs.get(l.sessionId);
        if (p) p.queue = entry.queue;
      }
    });
    proc.on('error', (err) => this.ctx.log(`launch failed: ${err.message}`));
  }
}

function safeStat(p: string): fs.Stats | null {
  try { return fs.statSync(p); } catch { return null; }
}
