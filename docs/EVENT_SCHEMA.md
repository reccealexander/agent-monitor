# Event schema

The canonical types live in [`shared/types.ts`](../shared/types.ts). Every adapter
emits these events; nothing downstream knows which runtime produced one except
through `runtime` and opaque `payload` metadata.

## `AgentEvent`

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| `id` | string | ✓ | Globally unique **and deterministic** for its source record (e.g. `cc:<session>:<uuid>:b2`). Re-ingesting the same record is a no-op. |
| `workspaceId` | string | ✓ | Owning workspace. Unknown ids are auto-created. |
| `agentId` | string | ✓ | Stable agent id, prefixed by adapter (`sim:`, `cc:`, `codex:`, …). |
| `parentAgentId` | string \| null | | Explicit parent. The only source of hierarchy (plus `subagent_spawned`). |
| `type` | `AgentEventType` | ✓ | See below. |
| `timestamp` | ISO-8601 string | ✓ | When it happened at the source. The timeline's only clock. |
| `sequence` | number | | Tie-breaker for equal timestamps (per-source monotonic). |
| `summary` | string (≤ 500) | | One line for a speech bubble. Events without one never get a bubble. |
| `runtime` | string | | `claude-code`, `codex`, `simulator`, … |
| `traceId`, `spanId` | string | | Optional correlation with external tracing. |
| `payload` | object (≤ 64 KB) | | Type-specific data (below). Unknown keys are preserved. |
| `seq` | number | (server) | Assigned on ingest. Monotonic cursor for reconnection. |

**Ordering:** `timestamp`, then `sequence`, then `id`. Events may arrive in any
order. The client and server insert by binary search, then re-project when an
event lands before the tail. **Deduplication:** by `id`, in SQLite (`UNIQUE`) and in
every in-memory log.

## Event types

| Type | Effect on projected state | Payload |
| --- | --- | --- |
| `agent_started` | creates/fills the agent, status → running | `AgentStartedPayload`: `name`, `role`, `model`, `task`, `cwd`, `sessionRef`, `sprite`, `meta` (`meta.controls` restricts per-agent controls) |
| `message_emitted` | activity → thinking (user/instruction/reasoning) or none (assistant) | `MessagePayload`: `kind` (`assistant` \| `user` \| `reasoning_summary` \| `system` \| `instruction`), `text` |
| `tool_started` | adds a running `ToolInvocation`, activity → tool | `toolCallId`, `toolName`, `inputSummary` |
| `tool_completed` | closes the invocation | `toolCallId`, `toolName`, `status` (`ok` \| `error` \| `denied` \| `cancelled`), `outputSummary`, `durationMs` |
| `subagent_spawned` | links child under this agent; adds a delegation marker | `childAgentId`, `childName`, `groupId` (spawns sharing it form one marker; otherwise spawns ≤ 2 s apart merge), `toolCallId` |
| `context_updated` | merges token telemetry (does **not** move the sprite) | `ContextUpdatedPayload` (below) |
| `context_compacted` | compactions++, context → `postTokens` | `preTokens`, `postTokens`, `trigger` |
| `approval_requested` | status → waiting_approval | `requestId`, `toolName`, `description`, `respondable` |
| `approval_resolved` | clears pending approval | `requestId`, `decision` (`approved` \| `denied` \| `unknown`), `resolvedBy` |
| `checkpoint_created` | adds a checkpoint | `label` |
| `agent_paused` / `agent_resumed` | status → paused / running | |
| `agent_blocked` / `agent_unblocked` | status → blocked (reason = `summary`) / running | `reason` |
| `agent_idle` | status → idle ("waiting for input": an interactive session finished its turn) | |
| `todo_updated` | to-do list lanes (runtime `todo`, agent `todo:<list id>`): applies one task change; status → idle while tasks are open, completed when all are checked | `TodoUpdatedPayload`: `op` (`add`/`done`/`reopen`/`edit`/`due`/`move`/`remove`/`clear`), `task` (`TodoSnapshot`, including `dueAt`), `removedIds` |
| `error_encountered` | adds a non-fatal error | `message`, `code`, `retryable` |
| `agent_failed` | terminal: failed, running tools → cancelled | `message` |
| `agent_completed` / `agent_cancelled` | terminal | |

`error_encountered`, `agent_blocked`, `agent_unblocked`, `agent_idle` and `todo_updated` extend the
originally suggested schema. Real runtimes have these states, and folding them
into others would misreport what is happening.

**Status rules** (from `shared/projection.ts`): any observable activity (message,
tool, spawn, compaction) moves a non-terminal agent back to `running`. That clears a
stale approval or block, because a runtime that is acting is not waiting. Terminal
states stay terminal, except a new user prompt or `agent_started` (session resumed).
Wall-clock time never changes state.

## Token telemetry (`context_updated`)

Every field is optional. **Absent** means "not updated by this event". **`null`** means
"the runtime does not expose this". The UI shows "not exposed" rather than 0.

| Field | Meaning |
| --- | --- |
| `contextTokens` | **Currently occupied context**: prompt size of the latest model request. |
| `contextMax` | Context window. |
| `lastInputTokens`, `lastCacheReadTokens`, `lastCacheWriteTokens`, `lastOutputTokens` | Breakdown of the latest request. |
| `cumulative{Input,Output,CacheRead,CacheWrite}Tokens` | **Lifetime totals** across all requests. Never substituted for occupancy. |
| `costUsd` | This agent's cost. |
| `sessionCostUsd` | Runtime-reported total for this agent's whole subtree (roots only). Workspace totals use it instead of summing children. |
| `contextSource`, `contextMaxSource`, `cumulativeSource`, `costSource` | `Provenance`: `measured` · `reported` · `inferred` · `estimated` · `simulated`. |

## Examples

Start a root agent, spawn a child, report telemetry:

```bash
curl -s -X POST http://127.0.0.1:4317/api/events -H 'content-type: application/json' -d '[
  {"id":"my:run1:start","workspaceId":"ws_mine","agentId":"my:run1","type":"agent_started",
   "timestamp":"2026-11-27T12:00:00Z","runtime":"my-runtime","summary":"Starting: fix the build",
   "payload":{"name":"Builder","model":"my-model","task":"Fix the build"}},
  {"id":"my:run1:spawn:a","workspaceId":"ws_mine","agentId":"my:run1","type":"subagent_spawned",
   "timestamp":"2026-11-27T12:00:05Z","summary":"Spawned Lint fixer",
   "payload":{"childAgentId":"my:run1/a","childName":"Lint fixer"}},
  {"id":"my:run1/a:start","workspaceId":"ws_mine","agentId":"my:run1/a","parentAgentId":"my:run1",
   "type":"agent_started","timestamp":"2026-11-27T12:00:06Z","payload":{"name":"Lint fixer"}},
  {"id":"my:run1:ctx:1","workspaceId":"ws_mine","agentId":"my:run1","type":"context_updated",
   "timestamp":"2026-11-27T12:00:07Z",
   "payload":{"contextTokens":83000,"contextMax":200000,"contextSource":"measured","contextMaxSource":"reported",
              "cumulativeInputTokens":412000,"cumulativeSource":"measured","costUsd":null}}
]'
# → {"accepted":4,"duplicates":0,"errors":[]}
```

Re-sending the same body returns `"accepted":0,"duplicates":4`. Invalid events are
reported per index and the rest of the batch is still stored.

## HTTP / WebSocket API

| Endpoint | |
| --- | --- |
| `GET /api/health` | `{ ok, bootId, latestSeq }` |
| `GET /api/workspaces` · `POST /api/workspaces` · `PATCH /api/workspaces/:id` · `DELETE /api/workspaces/:id` | list / create `{name, description?, directory?, kind?}` (`kind: "todo"` makes an agent-less to-do list) / rename, set directory, archive / remove (auto-discovered directories stop being tracked) |
| `GET /api/workspaces/:id/events[?until=ms]` | full (or truncated) history, sorted, plus `latestSeq` |
| `POST /api/events` | ingest one event or an array |
| `GET /api/adapters` | adapter info and capabilities |
| `GET /api/agents` | compact index of every agent in every workspace (`AgentIndexEntry[]`, newest activity first) |
| `GET /api/lane-order` · `PUT /api/lane-order` | user-chosen lane order `{ids}` (agent and list ids, top to bottom; siblings follow it). Broadcast as a `lane_order` message |
| `GET /api/todos` · `POST /api/workspaces/:id/todos` · `PATCH /api/todos/:id` · `DELETE /api/todos/:id` · `DELETE /api/workspaces/:id/todos?done=1` | to-do tasks: list all / add `{text, dueAt?}` (to-do workspaces only) / update `{text?, done?, position?, dueAt?}` (`dueAt`: epoch ms or `null` to clear) / delete / clear completed. Broadcast to clients as a `todos` message |
| `PUT /api/agents/:id/sprite` | `{kind?, color?}`: per-agent sprite pick (`kind` from `SPRITE_KINDS` in `shared/types.ts`, `color` as `#rrggbb`); `{}` clears it. Broadcast to clients as a `sprites` message |
| `PUT /api/agents/:id/archived` | `{archived, syncPaseo?}`: archive/unarchive an agent on the dashboard; `syncPaseo` also runs `paseo archive` (one-way) |
| `PUT /api/agents/:id/name` | `{name, syncPaseo?}`: set a display nickname (empty/null resets); optionally renames the matching Paseo agent and restores its old name on reset |
| `POST /api/control` | `{action, workspaceId, agentId?, runtime?, text?, requestId?, options?}` → `{ok, error?, agentId?}` |
| `POST /api/hooks/claude-code` | Claude Code hook payloads (see README) |
| `GET /api/paseo/status` · `GET /api/paseo/resolve?agentId=&rootAgentId=` · `GET /api/paseo/workspace?directory=` · `POST /api/paseo/open` | Paseo integration (see README) |
| `WS /ws` | server → `hello` (bootId, workspaces, adapters, latestSeq), `events`, `summaries`, `agent_index`, `aliases`, `archived_agents`, `sprites`, `lane_order`, `todos`, `workspaces`, `adapters`, `resync_required`; client → `{type:"resume", sinceSeq}` |

All mutating requests must be `application/json`. Requests carrying a non-localhost
`Origin` are rejected.
