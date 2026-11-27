/**
 * Agent Monitor backend: HTTP API + WebSocket stream + SQLite store + adapters.
 * Binds to 127.0.0.1 only. Mutating requests from browser origins other than
 * localhost are rejected (prevents drive-by pages from launching agents).
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { EventStore } from './store.ts';
import { Hub, cleanDueAt, validateEvent } from './hub.ts';
import { SimulatorAdapter } from './adapters/simulator.ts';
import { ClaudeCodeAdapter } from './adapters/claude-code.ts';
import { CodexAdapter } from './adapters/codex.ts';
import { PaseoBridge } from './paseo.ts';
import { isSpriteKind, type AgentEvent, type ControlRequest, type SpriteChoice } from '../shared/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, def: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : (process.env[`AGENT_MONITOR_${name.toUpperCase().replace(/-/g, '_')}`] ?? def);
};

const PORT = Number(opt('port', '4317'));
const DB = path.resolve(opt('db', path.join(root, 'data', 'agent-monitor.db')));
const LOOKBACK_H = Number(opt('lookback-hours', '24'));

const store = new EventStore(DB);
const hub = new Hub(store, (m) => console.log(m));
let claude: ClaudeCodeAdapter | null = null;
const paseo = new PaseoBridge();

// -- HTTP helpers -------------------------------------------------------------

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data);
}

async function readBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json' };
// The desktop app ships the built UI elsewhere and points at it with AGENT_MONITOR_DIST.
const DIST = process.env.AGENT_MONITOR_DIST ? path.resolve(process.env.AGENT_MONITOR_DIST) : path.join(root, 'web', 'dist');

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (!fs.existsSync(DIST)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Frontend not built. Run `npm run dev` (Vite on :5317) or `npm start`.');
    return;
  }
  const url = new URL(req.url ?? '/', 'http://x');
  let file = path.normalize(path.join(DIST, decodeURIComponent(url.pathname)));
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end(); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

// -- routes -------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const method = req.method ?? 'GET';
  const origin = req.headers.origin;
  if (origin && !LOCAL_ORIGIN.test(origin)) return json(res, 403, { error: 'cross-origin requests are not allowed' });
  if (method !== 'GET' && method !== 'HEAD' && url.pathname.startsWith('/api/') && !String(req.headers['content-type'] ?? '').includes('application/json')) {
    return json(res, 415, { error: 'content-type must be application/json' });
  }
  try {
    const p = url.pathname;
    if (p === '/api/health') return json(res, 200, { ok: true, bootId: hub.bootId, latestSeq: store.latestSeq() });
    if (p === '/api/adapters' && method === 'GET') return json(res, 200, hub.adapterInfos());
    if (p === '/api/agents' && method === 'GET') return json(res, 200, hub.agentIndex());
    if (p === '/api/workspaces' && method === 'GET') return json(res, 200, store.listWorkspaces());
    if (p === '/api/workspaces' && method === 'POST') {
      const b = (await readBody(req)) as { name?: string; description?: string; directory?: string; kind?: string };
      if (b.kind !== undefined && b.kind !== 'agents' && b.kind !== 'todo') return json(res, 400, { error: 'kind must be "agents" or "todo"' });
      const todo = b.kind === 'todo';
      if (!todo && b.directory && !fs.existsSync(b.directory)) return json(res, 400, { error: `Directory does not exist: ${b.directory}` });
      return json(res, 201, hub.createWorkspace({ name: String(b.name ?? ''), description: b.description ?? null, directory: todo ? null : b.directory || null, kind: todo ? 'todo' : 'agents' }));
    }
    if (p === '/api/todos' && method === 'GET') return json(res, 200, hub.todos());
    const wsTodos = p.match(/^\/api\/workspaces\/([^/]+)\/todos$/);
    if (wsTodos && method === 'POST') {
      const b = (await readBody(req)) as { text?: unknown; dueAt?: unknown };
      const r = hub.addTodo(decodeURIComponent(wsTodos[1]), typeof b.text === 'string' ? b.text : '', cleanDueAt(b.dueAt) ?? null);
      return 'error' in r ? json(res, r.error === 'workspace not found' ? 404 : 400, r) : json(res, 201, r);
    }
    if (wsTodos && method === 'DELETE' && url.searchParams.get('done') === '1') {
      return json(res, 200, { ok: true, removed: hub.clearDoneTodos(decodeURIComponent(wsTodos[1])) });
    }
    const todoMatch = p.match(/^\/api\/todos\/([^/]+)$/);
    if (todoMatch && method === 'PATCH') {
      const b = (await readBody(req)) as Record<string, unknown>;
      const r = hub.updateTodo(decodeURIComponent(todoMatch[1]), {
        text: typeof b.text === 'string' ? b.text : undefined,
        done: typeof b.done === 'boolean' ? b.done : undefined,
        position: typeof b.position === 'number' ? b.position : undefined,
        dueAt: cleanDueAt(b.dueAt),
      });
      if (!r) return json(res, 404, { error: 'task not found' });
      return 'error' in r ? json(res, 400, r) : json(res, 200, r);
    }
    if (todoMatch && method === 'DELETE') {
      return hub.deleteTodo(decodeURIComponent(todoMatch[1])) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'task not found' });
    }
    const wsMatch = p.match(/^\/api\/workspaces\/([^/]+)(\/events)?$/);
    if (wsMatch && method === 'PATCH' && !wsMatch[2]) {
      const b = (await readBody(req)) as Record<string, unknown>;
      if (typeof b.directory === 'string' && b.directory && !fs.existsSync(b.directory)) return json(res, 400, { error: `Directory does not exist: ${b.directory}` });
      const w = hub.updateWorkspace(decodeURIComponent(wsMatch[1]), {
        name: typeof b.name === 'string' ? b.name : undefined,
        description: typeof b.description === 'string' ? b.description : undefined,
        directory: typeof b.directory === 'string' ? b.directory : undefined,
        archived: typeof b.archived === 'boolean' ? b.archived : undefined,
      });
      return w ? json(res, 200, w) : json(res, 404, { error: 'workspace not found' });
    }
    if (wsMatch && method === 'DELETE' && !wsMatch[2]) {
      return hub.deleteWorkspace(decodeURIComponent(wsMatch[1])) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'workspace not found' });
    }
    if (wsMatch && wsMatch[2] && method === 'GET') {
      const until = url.searchParams.get('until');
      const latestSeq = store.latestSeq();
      const events = store.eventsForWorkspace(decodeURIComponent(wsMatch[1]), until ? { untilMs: Number(until) } : {});
      return json(res, 200, { latestSeq, bootId: hub.bootId, events });
    }
    if (p === '/api/events' && method === 'POST') {
      const b = await readBody(req);
      const list = Array.isArray(b) ? b : [b];
      const valid: AgentEvent[] = [];
      const errors: { index: number; error: string }[] = [];
      list.forEach((raw, index) => {
        const v = validateEvent(raw);
        if (v.ok) valid.push(v.event); else errors.push({ index, error: v.error });
      });
      const stored = hub.ingest(valid);
      return json(res, errors.length && !valid.length ? 400 : 202, { accepted: stored.length, duplicates: valid.length - stored.length, errors });
    }
    if (p === '/api/hooks/claude-code' && method === 'POST') {
      if (!claude) return json(res, 200, {});
      const b = (await readBody(req)) as Record<string, unknown>;
      return json(res, 200, await claude.handleHook(b));
    }
    const nameMatch = p.match(/^\/api\/agents\/([^/]{1,300})\/name$/);
    if (nameMatch && method === 'PUT') {
      const agentId = decodeURIComponent(nameMatch[1]);
      const b = (await readBody(req)) as { name?: string | null; syncPaseo?: boolean };
      const name = String(b.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      hub.setAlias(agentId, name || null);
      // Paseo sync: rename the Paseo agent that is this session; remember its old title so a reset restores it.
      let paseoResult: 'renamed' | 'restored' | 'not-in-paseo' | 'failed' | 'skipped' = 'skipped';
      let paseoError: string | undefined;
      if (b.syncPaseo) {
        const own = paseo.ownAgent(agentId);
        const prevKey = `paseo:prevname:${agentId}`;
        if (!own) paseoResult = 'not-in-paseo';
        else if (name) {
          if (store.getKv(prevKey) === null) store.setKv(prevKey, own.title ?? '');
          const r = await paseo.rename(own.paseoId, name);
          paseoResult = r.ok ? 'renamed' : 'failed';
          paseoError = r.error;
        } else {
          const prev = store.getKv(prevKey);
          if (prev) {
            const r = await paseo.rename(own.paseoId, prev);
            paseoResult = r.ok ? 'restored' : 'failed';
            paseoError = r.error;
          }
          if (paseoResult !== 'failed') store.deleteKv(prevKey);
        }
      }
      return json(res, 200, { ok: true, name: name || null, paseo: paseoResult, paseoError });
    }
    if (p === '/api/lane-order' && method === 'GET') return json(res, 200, { ids: hub.laneOrder() });
    if (p === '/api/lane-order' && method === 'PUT') {
      const b = (await readBody(req)) as { ids?: unknown };
      if (!Array.isArray(b?.ids)) return json(res, 400, { ok: false, error: 'ids must be an array of agent ids' });
      return json(res, 200, { ok: true, ids: hub.setLaneOrder(b.ids as string[]) });
    }
    const spriteMatch = p.match(/^\/api\/agents\/([^/]{1,300})\/sprite$/);
    if (spriteMatch && method === 'PUT') {
      const agentId = decodeURIComponent(spriteMatch[1]);
      const b = (await readBody(req)) as { kind?: unknown; color?: unknown } | null;
      const choice: SpriteChoice = {};
      if (b?.kind != null) {
        if (!isSpriteKind(b.kind)) return json(res, 400, { ok: false, error: 'unknown sprite kind' });
        choice.kind = b.kind;
      }
      if (b?.color != null) {
        if (typeof b.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(b.color)) return json(res, 400, { ok: false, error: 'color must be #rrggbb' });
        choice.color = b.color.toLowerCase();
      }
      hub.setSpriteChoice(agentId, choice);
      return json(res, 200, { ok: true, sprite: choice.kind || choice.color ? choice : null });
    }
    const archMatch = p.match(/^\/api\/agents\/([^/]{1,300})\/archived$/);
    if (archMatch && method === 'PUT') {
      const agentId = decodeURIComponent(archMatch[1]);
      const b = (await readBody(req)) as { archived?: boolean; syncPaseo?: boolean };
      const archived = b.archived !== false;
      hub.setArchived(agentId, archived);
      // Optional and one-way: Paseo's CLI can archive but not unarchive.
      let paseoResult: 'archived' | 'not-in-paseo' | 'failed' | 'skipped' = 'skipped';
      let paseoError: string | undefined;
      if (archived && b.syncPaseo) {
        const own = paseo.ownAgent(agentId);
        if (!own) paseoResult = 'not-in-paseo';
        else {
          const r = await paseo.archive(own.paseoId);
          paseoResult = r.ok ? 'archived' : 'failed';
          paseoError = r.error;
        }
      }
      return json(res, 200, { ok: true, archived, paseo: paseoResult, paseoError });
    }
    if (p === '/api/paseo/status' && method === 'GET') return json(res, 200, paseo.status());
    if (p === '/api/paseo/resolve' && method === 'GET') {
      const agentId = url.searchParams.get('agentId') ?? '';
      return json(res, 200, paseo.resolve(agentId, url.searchParams.get('rootAgentId')));
    }
    if (p === '/api/paseo/workspace' && method === 'GET') {
      return json(res, 200, { paseoWorkspaceId: paseo.workspaceFor(url.searchParams.get('directory')) });
    }
    if (p === '/api/paseo/open' && method === 'POST') {
      const b = (await readBody(req)) as { agentId?: string; rootAgentId?: string | null; cwd?: string | null; directory?: string; allowImport?: boolean };
      if (b.directory) { const r = await paseo.openWorkspace(b.directory); return json(res, r.ok ? 200 : 400, r); }
      if (!b.agentId) return json(res, 400, { ok: false, error: 'agentId required' });
      const r = await paseo.open(b.agentId, b.rootAgentId ?? null, b.cwd ?? null, b.allowImport !== false);
      return json(res, r.ok ? 200 : 400, r);
    }
    if (p === '/api/control' && method === 'POST') {
      const b = (await readBody(req)) as ControlRequest;
      if (!b || typeof b.action !== 'string' || typeof b.workspaceId !== 'string') return json(res, 400, { ok: false, error: 'action and workspaceId required' });
      const r = await hub.control(b);
      return json(res, r.ok ? 200 : 400, r);
    }
    if (p.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    serveStatic(req, res);
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const origin = req.headers.origin;
  if ((req.url ?? '').split('?')[0] !== '/ws' || (origin && !LOCAL_ORIGIN.test(origin))) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => hub.addClient(ws));
});

// -- boot ---------------------------------------------------------------------

async function main(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(PORT, '127.0.0.1', () => resolve());
  });
  console.log(`agent-monitor backend on http://127.0.0.1:${PORT}  (db: ${path.relative(process.cwd(), DB) || DB})`);
  if (!flag('no-sim')) await hub.register(new SimulatorAdapter({ ambient: !flag('no-ambient') }));
  if (!flag('no-claude')) {
    claude = new ClaudeCodeAdapter({ lookbackHours: LOOKBACK_H, approvalHoldSeconds: Number(opt('approval-hold-seconds', '90')) });
    await hub.register(claude);
  }
  if (!flag('no-codex')) await hub.register(new CodexAdapter({ lookbackHours: LOOKBACK_H }));
  for (const a of hub.adapterInfos()) console.log(`  adapter ${a.id}: ${a.status} — ${a.statusDetail ?? ''}`);
  if (fs.existsSync(DIST)) console.log(`  UI: http://127.0.0.1:${PORT}`);
}

const shutdown = async () => {
  await hub.shutdown();
  store.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
