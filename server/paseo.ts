/**
 * Paseo bridge: open dashboard agents in the Paseo desktop app.
 *
 * Verified against Paseo 0.15.x:
 *  - `~/.paseo/server-id` holds the local daemon's server id (e.g. srv_…).
 *  - `~/.paseo/agents/<project>/<paseoAgentId>.json` stores each agent, with the
 *    provider session in `persistence.sessionId` (Claude Code session UUID or
 *    Codex thread id) and its Paseo workspace in `workspaceId`.
 *  - Deep links: `paseo://h/<serverId>/agent/<agentId>` and
 *    `paseo://h/<serverId>/workspace/<workspaceId>` (registered URL scheme `paseo`).
 *  - `paseo import <sessionId> --provider <claude|codex> --cwd <dir>` adopts an
 *    existing provider session as a Paseo agent.
 *
 * Paseo tracks top-level sessions only, so Claude Code subagents open their
 * parent session.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

interface PaseoAgentRecord { paseoId: string; provider: string; sessionId: string; workspaceId: string | null; cwd: string | null; title: string | null; mtimeMs: number }

export interface PaseoResolution {
  available: boolean;
  reason?: string;
  /** Paseo agent that would open (null = would need import). */
  paseoAgentId: string | null;
  /** 'self' = this agent's own session; 'parent' = the root session it belongs to. */
  target: 'self' | 'parent' | null;
  importable: boolean;
  provider?: string;
  sessionId?: string;
}

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export class PaseoBridge {
  private readonly home: string;
  private records = new Map<string, PaseoAgentRecord>(); // `${provider}:${sessionId}` → record
  private byCwd = new Map<string, string>(); // canonical cwd → Paseo workspace id
  private lastScan = 0;
  private cli: string | null | undefined;

  constructor(home = path.join(os.homedir(), '.paseo')) {
    this.home = home;
  }

  serverId(): string | null {
    try {
      const id = fs.readFileSync(path.join(this.home, 'server-id'), 'utf8').trim();
      return ID_RE.test(id) ? id : null;
    } catch { return null; }
  }

  private cliPath(): string | null {
    if (this.cli !== undefined) return this.cli;
    const bundled = '/Applications/Paseo.app/Contents/Resources/bin/paseo';
    if (fs.existsSync(bundled)) return (this.cli = bundled);
    const which = spawnSync('/bin/sh', ['-lc', 'command -v paseo'], { encoding: 'utf8' });
    return (this.cli = which.status === 0 && which.stdout.trim() ? which.stdout.trim() : null);
  }

  status(): { available: boolean; serverId: string | null; reason?: string } {
    if (process.platform !== 'darwin') return { available: false, serverId: null, reason: 'Opening Paseo links is only supported on macOS' };
    const serverId = this.serverId();
    if (!serverId) return { available: false, serverId: null, reason: 'Paseo is not set up on this Mac (no ~/.paseo/server-id)' };
    return { available: true, serverId };
  }

  /** Re-read agent records (cheap; files are small). */
  private scan(force = false): void {
    if (!force && Date.now() - this.lastScan < 4000) return;
    this.lastScan = Date.now();
    const root = path.join(this.home, 'agents');
    const records = new Map<string, PaseoAgentRecord>();
    const byCwd = new Map<string, string>();
    const cwdMtime = new Map<string, number>();
    let projects: string[] = [];
    try { projects = fs.readdirSync(root); } catch { /* no agents yet */ }
    for (const proj of projects) {
      let files: string[] = [];
      try { files = fs.readdirSync(path.join(root, proj)).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const file = path.join(root, proj, f);
        try {
          const d = JSON.parse(fs.readFileSync(file, 'utf8')) as {
            id?: string; provider?: string; cwd?: string; workspaceId?: string; internal?: boolean; title?: string;
            persistence?: { provider?: string; sessionId?: string }; runtimeInfo?: { sessionId?: string };
          };
          const sessionId = d.persistence?.sessionId ?? d.runtimeInfo?.sessionId;
          const provider = d.persistence?.provider ?? d.provider;
          if (!d.id || !sessionId || !provider || d.internal) continue;
          const rec: PaseoAgentRecord = { paseoId: d.id, provider, sessionId, workspaceId: d.workspaceId ?? null, cwd: d.cwd ?? null, title: typeof d.title === 'string' ? d.title : null, mtimeMs: fs.statSync(file).mtimeMs };
          const key = `${provider}:${sessionId}`;
          const prev = records.get(key);
          if (!prev || prev.mtimeMs < rec.mtimeMs) records.set(key, rec);
          if (rec.cwd && rec.workspaceId) {
            // Several Paseo workspaces can share a directory; prefer the most recently used.
            const c = canonical(rec.cwd);
            if ((cwdMtime.get(c) ?? 0) < rec.mtimeMs) { byCwd.set(c, rec.workspaceId); cwdMtime.set(c, rec.mtimeMs); }
          }
        } catch { /* partially written or unrelated file */ }
      }
    }
    this.records = records;
    this.byCwd = byCwd;
  }

  /** Which provider session a dashboard agent id corresponds to. */
  private sessionFor(agentId: string): { provider: string; sessionId: string; sub: boolean } | null {
    let m = agentId.match(/^cc:([0-9a-f-]{36})(?::(.+))?$/i);
    if (m) return { provider: 'claude', sessionId: m[1], sub: !!m[2] };
    m = agentId.match(/^codex:([A-Za-z0-9-]{8,64})$/);
    if (m) return { provider: 'codex', sessionId: m[1], sub: false };
    return null;
  }

  resolve(agentId: string, rootAgentId?: string | null): PaseoResolution {
    const st = this.status();
    if (!st.available) return { available: false, reason: st.reason, paseoAgentId: null, target: null, importable: false };
    const own = this.sessionFor(agentId);
    if (!own) {
      return { available: true, reason: agentId.startsWith('sim:') ? 'Simulated agent: there is no real session to open' : 'This runtime is not supported by Paseo', paseoAgentId: null, target: null, importable: false };
    }
    this.scan();
    // Claude Code subagents live inside their parent session.
    if (!own.sub) {
      const hit = this.records.get(`${own.provider}:${own.sessionId}`);
      if (hit) return { available: true, paseoAgentId: hit.paseoId, target: 'self', importable: false, provider: own.provider, sessionId: own.sessionId };
    }
    const root = rootAgentId && rootAgentId !== agentId ? this.sessionFor(rootAgentId) : own.sub ? { ...own, sub: false } : null;
    if (root) {
      const hit = this.records.get(`${root.provider}:${root.sessionId}`);
      if (hit) return { available: true, paseoAgentId: hit.paseoId, target: 'parent', importable: false, provider: root.provider, sessionId: root.sessionId };
    }
    const importTarget = own.sub || (root && own.provider === 'codex') ? root ?? own : own;
    return {
      available: true, paseoAgentId: null, target: importTarget === own ? 'self' : 'parent', importable: !!this.cliPath(),
      reason: this.cliPath() ? undefined : 'Paseo CLI not found, so the session cannot be imported',
      provider: importTarget.provider, sessionId: importTarget.sessionId,
    };
  }

  /** Open (importing first if needed). Returns the deep link that was opened. */
  async open(agentId: string, rootAgentId: string | null, cwd: string | null, allowImport = true): Promise<{ ok: boolean; error?: string; url?: string; imported?: boolean; needsImport?: boolean }> {
    const r = this.resolve(agentId, rootAgentId);
    if (!r.available) return { ok: false, error: r.reason };
    let paseoId = r.paseoAgentId;
    let imported = false;
    if (!paseoId) {
      if (!allowImport) return { ok: false, needsImport: r.importable, error: r.reason ?? 'Paseo does not know this session yet' };
      if (!r.importable || !r.provider || !r.sessionId) return { ok: false, error: r.reason ?? 'Paseo does not know this session' };
      if (!cwd || !fs.existsSync(cwd)) return { ok: false, error: 'The session\'s working directory no longer exists, so Paseo cannot import it' };
      const res = await run(this.cliPath()!, ['import', r.sessionId, '--provider', r.provider, '--cwd', cwd, '--json'], 30_000);
      if (res.code !== 0) return { ok: false, error: `paseo import failed: ${(res.stderr || res.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300)}` };
      this.scan(true);
      paseoId = this.records.get(`${r.provider}:${r.sessionId}`)?.paseoId ?? idFromJson(res.stdout);
      if (!paseoId) return { ok: false, error: 'Imported, but could not find the new Paseo agent id' };
      imported = true;
    }
    if (!ID_RE.test(paseoId)) return { ok: false, error: 'Unexpected Paseo agent id' };
    const url = `paseo://h/${encodeURIComponent(this.serverId()!)}/agent/${encodeURIComponent(paseoId)}`;
    const opened = await run('/usr/bin/open', [url], 10_000);
    if (opened.code !== 0) return { ok: false, error: `Could not open Paseo: ${opened.stderr.trim() || `exit ${opened.code}`}` };
    return { ok: true, url, imported };
  }

  /**
   * The Paseo agent that *is* this dashboard agent (not a parent fallback), with
   * its current title. Used for renames: renaming a subagent must not rename the
   * session that contains it.
   */
  ownAgent(agentId: string): { paseoId: string; title: string | null } | null {
    if (!this.status().available) return null;
    const own = this.sessionFor(agentId);
    if (!own || own.sub) return null;
    this.scan(true);
    const rec = this.records.get(`${own.provider}:${own.sessionId}`);
    return rec ? { paseoId: rec.paseoId, title: rec.title } : null;
  }

  async rename(paseoId: string, name: string): Promise<{ ok: boolean; error?: string }> {
    const cli = this.cliPath();
    if (!cli) return { ok: false, error: 'Paseo CLI not found' };
    if (!ID_RE.test(paseoId)) return { ok: false, error: 'Unexpected Paseo agent id' };
    const res = await run(cli, ['agent', 'update', paseoId, '--name', name, '--json'], 15_000);
    this.lastScan = 0;
    return res.code === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300) || `exit ${res.code}` };
  }

  /** Archive in Paseo. Never forces: Paseo refuses running agents, and that refusal is passed on. */
  async archive(paseoId: string): Promise<{ ok: boolean; error?: string }> {
    const cli = this.cliPath();
    if (!cli) return { ok: false, error: 'Paseo CLI not found' };
    if (!ID_RE.test(paseoId)) return { ok: false, error: 'Unexpected Paseo agent id' };
    const res = await run(cli, ['archive', paseoId, '--json'], 15_000);
    this.lastScan = 0;
    return res.code === 0 ? { ok: true } : { ok: false, error: (res.stderr || res.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300) || `exit ${res.code}` };
  }

  workspaceFor(directory: string | null): string | null {
    if (!directory || !this.status().available) return null;
    this.scan();
    return this.byCwd.get(canonical(directory)) ?? null;
  }

  async openWorkspace(directory: string): Promise<{ ok: boolean; error?: string; url?: string }> {
    const wks = this.workspaceFor(directory);
    if (!wks || !ID_RE.test(wks)) return { ok: false, error: 'Paseo has no workspace for this directory yet' };
    const url = `paseo://h/${encodeURIComponent(this.serverId()!)}/workspace/${encodeURIComponent(wks)}`;
    const opened = await run('/usr/bin/open', [url], 10_000);
    return opened.code === 0 ? { ok: true, url } : { ok: false, error: `Could not open Paseo: ${opened.stderr.trim()}` };
  }
}

function canonical(dir: string): string {
  const abs = path.resolve(dir.replace(/^~(?=\/|$)/, os.homedir()));
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function idFromJson(out: string): string | null {
  try {
    const d = JSON.parse(out) as Record<string, unknown>;
    const cand = (d.id ?? (d.agent as Record<string, unknown> | undefined)?.id ?? d.agentId) as unknown;
    return typeof cand === 'string' ? cand : null;
  } catch { return null; }
}

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
    p.on('error', (err) => { clearTimeout(timer); resolve({ code: 1, stdout, stderr: err.message }); });
  });
}
