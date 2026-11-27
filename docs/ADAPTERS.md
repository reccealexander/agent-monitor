# Runtime adapters

An adapter turns one runtime's native telemetry (hooks, logs, transcripts,
streams) into canonical [`AgentEvent`s](EVENT_SCHEMA.md). Where the runtime
genuinely supports it, the adapter also performs control actions. The visualization
never imports an adapter. Adding a runtime touches `server/adapters/` and one line
in `server/index.ts`.

If you don't need control actions, you may not need an adapter at all: any
process can `POST /api/events`.

## Interface

```ts
// server/adapters/types.ts
interface RuntimeAdapter {
  readonly id: string;           // "claude-code"
  readonly runtime: string;      // value placed in AgentEvent.runtime
  readonly agentPrefix: string;  // "cc:"; control requests are routed by agent id prefix
  info(): AdapterInfo;           // status + capabilities, re-read whenever you call ctx.infoChanged()
  start(ctx: AdapterContext): Promise<void>;
  stop(): Promise<void>;
  control?(req: ControlRequest): Promise<ControlResult>;
}

interface AdapterContext {
  emit(events: AgentEvent[]): void;     // validated, deduped, persisted, broadcast
  ensureWorkspace(opts: { id?; directory?; name?; description?; source }): Workspace | null; // find-or-create (dir compared by realpath);
                                        // null = user removed that directory: drop the session's events
  getWorkspace(id: string): Workspace | null;
  store: { getKv; setKv; kvWithPrefix }; // small persistent state (cursors, registries)
  resetWorkspace(id: string): void;     // demo use only
  infoChanged(): void;
  log(msg: string): void;
}
```

`AdapterInfo.capabilities` is a contract with the UI:

```ts
{
  live: boolean,
  hierarchy: boolean,
  telemetry: { contextOccupancy, contextMax, cumulativeTokens, cost }, // Provenance | 'unavailable'
  controls: ControlAction[],   // ONLY actions control() implements; everything else is disabled
  approvals: 'none' | 'observe' | 'respond',
}
```

Per-agent restrictions go in `agent_started.payload.meta.controls`. Set
`capabilities.perAgentControls: true` to make agents *without* that list
uncontrollable. Claude Code does this so only sessions launched by the dashboard
can be cancelled or resumed.
An approval is answerable only while its `approval_requested.payload.respondable`
is `true`.

## Contract

1. **Deterministic ids.** Derive `id` from the source record (file + uuid + block
   index, rollout ordinal, …) so re-reading after a restart, reconnect or file
   rotation dedupes. Never use random ids for observed events.
2. **Stable, prefixed agent ids.** `"<prefix><runtime-native id>"`.
3. **Explicit hierarchy only.** Set `parentAgentId` and/or emit `subagent_spawned`
   from data the runtime provides. Don't infer parents from timing or order.
   If the parent can't be determined, attach to the nearest *known* ancestor and
   say so in the agent's name or meta.
4. **Never fabricate telemetry.** Omit unknown fields, or send `null` for "not
   exposed". Tag every number with its provenance. Never put lifetime totals in
   `contextTokens`.
5. **Summaries are short and sanitized.** Bubbles show `summary`. Put file
   basenames and command descriptions there, never full tool inputs or secrets.
6. **Reasoning:** only forward reasoning text the runtime explicitly exposes as a
   summary (`kind: "reasoning_summary"`). Otherwise emit the event with no text.
7. **Status from events, not clocks.** Emit `agent_idle` when an interactive turn
   ends, `agent_blocked` for retries and rate limits, and terminal events only when
   the runtime says so.
8. **Advertise only real controls.** If the runtime can't pause, don't list `pause`.
9. **Create workspaces lazily.** Call `ensureWorkspace` when a session first has an
   event to emit, not when you merely see its directory. Honor a `null` result.

## Minimal adapter

```ts
import type { RuntimeAdapter, AdapterContext } from './types.ts';

export class MyAdapter implements RuntimeAdapter {
  readonly id = 'my-runtime';
  readonly runtime = 'my-runtime';
  readonly agentPrefix = 'my:';
  private ctx!: AdapterContext;

  info() {
    return {
      id: this.id, runtime: this.runtime, displayName: 'My Runtime', status: 'connected' as const,
      capabilities: {
        live: true, hierarchy: true,
        telemetry: { contextOccupancy: 'measured', contextMax: 'reported', cumulativeTokens: 'unavailable', cost: 'unavailable' },
        controls: [], approvals: 'none',
      },
    };
  }

  async start(ctx: AdapterContext) {
    this.ctx = ctx;
    myRuntime.on('event', (raw) => {
      const ws = ctx.ensureWorkspace({ directory: raw.cwd, source: this.id });
      ctx.emit([{
        id: `my:${raw.session}:${raw.seq}`, workspaceId: ws.id, agentId: `my:${raw.session}`,
        parentAgentId: raw.parent ? `my:${raw.parent}` : null,
        type: 'tool_started', timestamp: raw.time, sequence: raw.seq,
        summary: `Running ${raw.tool}`, payload: { toolCallId: raw.callId, toolName: raw.tool },
      }]);
    });
  }
  async stop() {}
}
```

Register it in `server/index.ts`: `await hub.register(new MyAdapter());`

## Reference adapters

### Simulator (`server/adapters/simulator.ts`)
Discrete-event engine over scripted step lists (think, say, tool, spawn, wait,
approval, blocked, checkpoint, error, complete, fail). The first ~100 s are backfilled
on start. It implements every control action, so it's useful for exercising the
UI. All telemetry is tagged `simulated`.

### Claude Code (`server/adapters/claude-code.ts`, `claude-code-parser.ts`)

| Source record | Events |
| --- | --- |
| first user/assistant line | `agent_started` (`cc:<session>:start`) |
| user prompt (not `isMeta`, not harness `<…>` text) | `message_emitted{kind:user}` |
| `[Request interrupted…]` | `message_emitted{kind:system}` + `agent_idle` |
| assistant `text` / `thinking` / `tool_use` blocks | `message_emitted` / `message_emitted{reasoning_summary}` / `tool_started` |
| assistant `usage` (once per `message.id`) | `context_updated` (occupancy measured, window inferred, cost estimated) |
| assistant `stop_reason: end_turn` (root) | `agent_idle` |
| `tool_result` (+ `permissionDecision`) | `tool_completed` (`denied` when rejected) |
| `Agent` tool result with `toolUseResult.agentId` | `subagent_spawned` (if not seen) + child `agent_completed`/`agent_failed` |
| subagent `meta.json` (`toolUseId`) | `subagent_spawned` on the agent whose `tool_use` has that id |
| `system/compact_boundary` | `context_compacted` |
| `system/api_error` | `agent_blocked` (cleared by the next activity) |
| `file-history-snapshot` (root, initial) | `checkpoint_created` |
| `cost-state` | `context_updated{sessionCostUsd}` (reported) |
| hook `Notification(permission_prompt)` | `approval_requested{respondable:false}` |
| hook `PermissionRequest` | `approval_requested{respondable:true}`, answered via `hookSpecificOutput.decision.behavior` |
| hook `SessionEnd` | `agent_completed` |

### Codex CLI (`server/adapters/codex.ts`)

| Rollout record | Events |
| --- | --- |
| `session_meta` | `agent_started`; with `parent_thread_id` also the parent's `subagent_spawned` |
| `event_msg/user_message`, `item_completed{UserMessage}` | `message_emitted{user}` |
| `event_msg/agent_message`, `item_completed{AgentMessage}` | `message_emitted{assistant}` |
| `response_item/reasoning` | `message_emitted{reasoning_summary}` (text only if `summary` exposed) |
| `response_item/function_call`, `custom_tool_call`, `local_shell_call` (+ `*_output`) | `tool_started` / `tool_completed` |
| `event_msg/token_count` | `context_updated` (measured occupancy, reported window, no cost) |
| `event_msg/*approval_request*` | `approval_requested{respondable:false}` |
| `event_msg/task_complete`, `turn_aborted` | `agent_idle` |
| `event_msg/error`, `stream_error` | `error_encountered`, `agent_blocked` |
| compaction records | `context_compacted` |
