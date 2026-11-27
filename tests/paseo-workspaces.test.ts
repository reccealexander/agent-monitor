import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PaseoBridge } from '../server/paseo.ts';
import { EventStore } from '../server/store.ts';
import { Hub } from '../server/hub.ts';

function fakePaseoHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-paseo-'));
  fs.writeFileSync(path.join(home, 'server-id'), 'srv_test123\n');
  const dir = path.join(home, 'agents', 'Users-me-repo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'p-1.json'), JSON.stringify({
    id: 'p-1', provider: 'claude', cwd: home, workspaceId: 'wks_a',
    persistence: { provider: 'claude', sessionId: '11111111-2222-3333-4444-555555555555' },
  }));
  fs.writeFileSync(path.join(dir, 'p-2.json'), JSON.stringify({
    id: 'p-2', provider: 'codex', cwd: home, workspaceId: 'wks_a', persistence: { provider: 'codex', sessionId: '019fb8cc-11e5-7e52-a06e-46943b3862ca' },
  }));
  return home;
}

describe.runIf(process.platform === 'darwin')('Paseo bridge', () => {
  const home = fakePaseoHome();
  const bridge = new PaseoBridge(home);

  it('maps Claude Code and Codex sessions to Paseo agents', () => {
    expect(bridge.status()).toMatchObject({ available: true, serverId: 'srv_test123' });
    expect(bridge.resolve('cc:11111111-2222-3333-4444-555555555555')).toMatchObject({ paseoAgentId: 'p-1', target: 'self' });
    expect(bridge.resolve('codex:019fb8cc-11e5-7e52-a06e-46943b3862ca')).toMatchObject({ paseoAgentId: 'p-2', target: 'self' });
  });

  it('opens a Claude subagent through its parent session', () => {
    const r = bridge.resolve('cc:11111111-2222-3333-4444-555555555555:a018eb82eb53faa43', 'cc:11111111-2222-3333-4444-555555555555');
    expect(r).toMatchObject({ paseoAgentId: 'p-1', target: 'parent' });
  });

  it('refuses simulated agents and reports unknown sessions as importable or not', () => {
    expect(bridge.resolve('sim:abc:atlas')).toMatchObject({ paseoAgentId: null, importable: false });
    const unknown = bridge.resolve('cc:99999999-2222-3333-4444-555555555555');
    expect(unknown.paseoAgentId).toBeNull();
    expect(unknown.target).toBe('self');
  });

  it('finds the Paseo workspace for a directory', () => {
    expect(bridge.workspaceFor(home)).toBe('wks_a');
    expect(bridge.workspaceFor('/nonexistent/dir')).toBeNull();
  });
});

describe('removing workspaces', () => {
  it('deletes events and stops auto-discovery from recreating the workspace', async () => {
    const hub = new Hub(new EventStore(':memory:'), () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ws-'));
    const ws = hub.ensureWorkspace({ directory: dir, source: 'claude-code' })!;
    hub.ingest([{ id: 'e1', workspaceId: ws.id, agentId: 'cc:x', type: 'agent_started', timestamp: new Date().toISOString() }]);
    expect(hub.deleteWorkspace(ws.id)).toBe(true);
    expect(hub.store.eventsForWorkspace(ws.id)).toHaveLength(0);
    expect(hub.ensureWorkspace({ directory: dir, source: 'claude-code' })).toBeNull();
    // Creating it deliberately lifts the block.
    const again = hub.createWorkspace({ name: 'back', directory: dir });
    expect(hub.ensureWorkspace({ directory: dir, source: 'claude-code' })!.id).toBe(again.id);
    await hub.shutdown();
  });

  it('does not block directories of user-created workspaces', async () => {
    const hub = new Hub(new EventStore(':memory:'), () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ws-'));
    const ws = hub.createWorkspace({ name: 'mine', directory: dir });
    hub.deleteWorkspace(ws.id);
    expect(hub.ensureWorkspace({ directory: dir, source: 'claude-code' })).not.toBeNull();
    await hub.shutdown();
  });
});
