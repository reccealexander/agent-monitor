/**
 * Runtime adapter interface. An adapter turns one runtime's native telemetry
 * (hooks, logs, transcripts, streams) into canonical `AgentEvent`s and, where
 * the runtime genuinely supports it, performs control actions.
 *
 * Contract (see docs/ADAPTERS.md):
 *  - Event ids MUST be deterministic for a given source record so re-reads dedupe.
 *  - Agent ids MUST be stable and globally unique; prefix them with the adapter id
 *    (e.g. "cc:", "codex:", "sim:") so control requests can be routed back.
 *  - Hierarchy MUST come from explicit runtime data (parentAgentId / subagent_spawned).
 *  - Unknown telemetry is omitted or null — never fabricated.
 *  - `info().capabilities.controls` lists only actions `control()` actually implements.
 */
import type { AdapterInfo, AgentEvent, ControlRequest, ControlResult, Workspace } from '../../shared/types.ts';
import type { EventStore } from '../store.ts';

export interface AdapterContext {
  /** Ingest normalized events. Duplicates (by id) are dropped by the store. */
  emit(events: AgentEvent[]): void;
  /**
   * Find-or-create the workspace for a working directory (or by explicit id).
   * Returns null when the user removed that directory's workspace: adapters must
   * then drop the session's events.
   */
  ensureWorkspace(opts: { id?: string; directory?: string | null; name?: string; description?: string; source: string }): Workspace | null;
  getWorkspace(id: string): Workspace | null;
  /** Persistent small key/value state (cursors, launched-session registry). */
  store: Pick<EventStore, 'getKv' | 'setKv' | 'kvWithPrefix'>;
  /** Drop a workspace's stored events and server-side projection (demo resets only). */
  resetWorkspace(id: string): void;
  /** Notify the hub that `info()` changed (status/capabilities). */
  infoChanged(): void;
  log(msg: string): void;
}

export interface RuntimeAdapter {
  readonly id: string;
  readonly runtime: string;
  /** Agent id prefix this adapter owns, e.g. "cc:". */
  readonly agentPrefix: string;
  info(): AdapterInfo;
  start(ctx: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  control?(req: ControlRequest): Promise<ControlResult>;
}
