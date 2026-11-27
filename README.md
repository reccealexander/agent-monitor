# Agent Monitor

A local-first, game-like command center for supervising parallel AI coding agents
and the subagents they spawn. Every agent is a small character (a robot, bird or
animal) on its own horizontal lane. The x-axis is real time, the sprite stands at its latest
observable event, and speech bubbles summarize what it just did. Delegation
badges expand into time-aligned subagent lanes, recursively, to any depth.

![Agent Monitor running the built-in demo in the All agents view: eight agents drawn as birds and named after them (Bonelli's eagle, galah, American woodcock, stubble quail, black woodpecker, mute swan, little penguin, owl), with two to-do lists running as lanes beneath them](docs/screenshot.png)

*The built-in demo (`npm run demo`) with the Birds sprite style, each agent renamed after its bird, and two to-do lists
running in parallel. Every agent and number shown is simulated.*

It is an **execution debugger, not a progress bar**. Positions come from event
timestamps; nothing moves just because time passes. Every number in the inspector
is labeled **measured**, **reported**, **inferred**, **estimated** or **simulated**,
and missing telemetry is shown as missing.

## Quick start

Requires Node.js ≥ 22.13 (uses the built-in `node:sqlite`; developed on Node 24).

```bash
cd agent-monitor
npm install
npm run dev          # backend :4317 + Vite UI on http://localhost:5317
```

Other entry points:

| Command | What it does |
| --- | --- |
| `npm run dev` | Hot-reloading backend (`tsx watch`) and UI (Vite, proxies `/api` and `/ws`). |
| `npm start` | Builds the UI, then serves everything from the backend at **http://127.0.0.1:4317**. |
| `npm run demo` | Simulator only (no Claude Code / Codex tailing), separate `data/demo.db`. |
| `npm test` | Vitest: tree projection, ordering/dedupe, historical replay, parsers, simulator, WS resume. |
| `npm run typecheck` | `tsc --noEmit` over server, shared and web. |
| `npm run load-test -- 24 90` | Streams 24 roots × 5 agents (120) through `POST /api/events` for 90 s. |

Backend flags (also settable as `AGENT_MONITOR_<FLAG>` env vars):
`--port 4317`, `--db data/agent-monitor.db`, `--lookback-hours 24`,
`--approval-hold-seconds 90`, `--no-sim`, `--no-ambient`, `--no-claude`, `--no-codex`.

The server binds to `127.0.0.1` only and rejects requests whose `Origin` is not
localhost, so a web page can't drive it (for example, by launching agents).

## What you're looking at

- **Left: workspaces.** Create, rename (double-click or Edit), archive, remove and switch.
  Each shows live counts (running, approval, blocked, failed, done, idle) plus
  lifetime tokens and cost. Below that are the connected runtimes and what each can do.
- **Across workspaces:**
  - **Needs attention** (top of the sidebar) lists every pending approval, blocked
    agent and recent failure (last 6 h) from all non-archived workspaces. Click one
    to jump to it.
  - **All agents** puts every workspace's agents on one timeline. Root lanes carry
    a workspace chip, and the top bar adds workspace and runtime filters. Launching
    needs a specific workspace.
  - **Search agents** (`⌘K` or `/`) is a palette over every agent in every workspace.
    Search by name, task, model, workspace or last action; filter by status,
    workspace or runtime; sort by activity, status, name or context use. Enter jumps
    to the agent: switches workspace, expands its ancestors and scrolls its activity
    into view.
  - Search and the attention list use a compact agent index the server pushes over
    the WebSocket (also `GET /api/agents`), so they don't download full histories.
    The All-agents view does load full histories, because it draws real timelines.
- **Center: timeline.** One lane per root agent, sprites walking left→right in
  response to events. The trace stays neutral and is colored only from the latest
  status change. The dotted tail means alive, but no events since then. Orange
  bars are tool calls (red = error, orange-red = denied). Marks show messages
  (dots), approvals (◆), errors (✕), compaction (‖), checkpoints (⚑), blocked (▲),
  completion (●) and cancel (■). A **delegation badge** below the track has one
  dot per spawned child, colored by its status. Click it to expand.
- **Renaming agents:** double-click a name in its lane, or use the pencil in the
  inspector. Enter saves, Esc cancels, and an empty name resets. The nickname is
  stored by the dashboard server and shows everywhere: lanes, inspector, search,
  attention list, tooltips. The inspector keeps the original name with a **Reset
  name** link. With **Also rename in Paseo** on (the default, toggled while editing),
  renaming a session Paseo manages also renames it there (`paseo agent update --name`).
  Its previous Paseo name is remembered, and resetting restores it. Subagents rename
  on the dashboard only, since they have no Paseo agent of their own. The underlying
  Claude Code or Codex session is never modified.
- **Hiding and archiving agents:**
  - **Hide** (the eye on a lane, or **Hide** in the inspector) removes an agent and
    its subagents from the lanes in this browser only. Nothing else changes.
  - **Archive** (inspector, with a confirmation) is dashboard-wide. The agent stays
    recorded but leaves lanes, search, workspace counts and the attention list.
    Pending approvals still show there, so nothing waiting on you disappears.
  - A bar under the lane list ("Not shown: 2 hidden · 1 archived") toggles them back
    in, dimmed, and offers "Unhide all". Archived agents also have their own filter
    in ⌘K search.
  - **Unarchive** in the inspector restores an agent. Jumping to a hidden or archived
    agent from search or the attention list reveals it automatically.
  - For sessions Paseo manages, an opt-in **Also archive in Paseo** checkbox runs
    `paseo archive`. It's off by default and one-way: Paseo's CLI can't unarchive,
    and it refuses running agents.
- **Scrolling:** the mouse wheel scrolls lanes over both the timeline and the lane
  names, and a slim scrollbar appears on the right when lanes overflow.
- **Right: inspector.** Status, task, latest action, context window (occupied vs
  window vs lifetime, with provenance), controls, pending approval, subagents,
  errors, tool calls, edited files and checkpoints, the selected event's payload,
  and the event log.
- **Bottom: scrubber.** Event-density histogram of the whole workspace with the
  current viewport. Drag it to reconstruct the agent tree at any past instant;
  live execution keeps running underneath. **Go live** (or `L`) returns.

| Input | Action |
| --- | --- |
| Wheel | scroll lanes |
| Shift+wheel / trackpad swipe / drag | pan time (panning back detaches live follow) |
| Pinch / ⌘+wheel / `+` `−` | zoom (event ticks cluster when zoomed out) |
| Click ruler or scrubber | historical mode at that time |
| `↑` `↓` / `Enter` | select lane / expand-collapse subagents |
| `←` `→` / `Shift+←` `Shift+→` | pan / step to previous-next event (selected agent if any) |
| `F` · `L` · `Esc` | fit history · go live · clear selection |
| `⌘K` / `/` | search all agents in all workspaces |

**Bubbles** detail level: *Key* (failures, approvals, spawns, compaction…),
*Normal* (plus tool starts and messages), *All* (plus tool results).
Bubbles are throttled: a short dwell time, a "+N" count for bursts, and important
events win over chatter. **Lanes → Active** hides finished sessions that have been
quiet for 10 minutes. **Lanes → Attention** keeps only trees containing an approval,
block or failure. **Reduce motion** (on by default if the OS asks for it)
removes walking, bobbing and pulsing. The UI uses a light theme and the
Nunito typeface throughout.

## Real vs. simulated

| Capability | Simulator | Claude Code | Codex CLI | Custom (`POST /api/events`) |
| --- | --- | --- | --- | --- |
| Live events | ✓ synthetic | ✓ transcript tailing | ✓ rollout tailing | ✓ |
| Subagent hierarchy | ✓ | ✓ explicit (`meta.json` → `toolUseId`) | ✓ explicit (`parent_thread_id`) | ✓ via `parentAgentId` / `subagent_spawned` |
| Context occupancy | simulated | **measured** (prompt size of latest request) | **measured** (`last_token_usage`) | whatever you send |
| Context window | simulated | **inferred** from model id | **reported** (`model_context_window`) | — |
| Lifetime tokens | simulated | **measured** (per API message, deduped) | **measured** | — |
| Cost | simulated | session total **reported** (`cost-state`); per-agent **estimated** | not exposed | — |
| Reasoning | scripted text | only summaries the runtime exposes (`thinkingDisplay: summarized`) | only exposed summaries (encrypted otherwise) | — |
| Pending approvals | ✓ answerable | via hook bridge (observe or answer) | observed (answer in Codex) | — |
| Launch | ✓ | ✓ `claude -p --session-id` in the workspace directory | — | — |
| Follow-up instruction | ✓ | ✓ `claude -p --resume`, **only sessions launched here** | — | — |
| Cancel | ✓ (cascades) | ✓ SIGINT, **only sessions launched here** | — | — |
| Pause / resume | ✓ | — (no supported mechanism) | — | — |

Controls are enabled only when the owning adapter advertises them (and, for
Claude Code, only for sessions this dashboard started, since anything else might be open in
your terminal). Disabled buttons say why.

The demo creates two workspaces with 8 root agents and 16 subagents (nesting
three levels below a root). Over its run it covers every state: running, thinking,
tool use, waiting for approval, blocked by a rate limit, compaction, errors,
failures, completion. A new random agent arrives every 40–80 s. Demo history is
reset on each server start. Unanswered demo approvals auto-resolve after about a
minute so the demo keeps moving; approve or deny them yourself from the inspector.

## Claude Code integration

**Monitoring needs no setup.** The adapter tails every transcript under
`~/.claude/projects` modified in the last 24 h (`--lookback-hours`). Sessions are
grouped into a workspace per working directory (symlinks resolved), created
automatically. What it reads, verified against Claude Code 2.1.x:

- `<session>.jsonl`: prompts, assistant text, tool_use/tool_result pairs
  (permission rejections become `denied`), per-request `usage`, `compact_boundary`,
  `api_error` (shown as *blocked: retrying*), file-history snapshots (checkpoints),
  `cost-state` (session cost), and `end_turn` (status *waiting for input*).
- `<session>/subagents/agent-<id>.jsonl` + `.meta.json`: subagent activity. The parent
  is found through the `toolUseId` of the `Agent` call that spawned it, so nested
  subagents attach to the right parent. Subagent completion comes from the parent's
  `Agent` tool result (`toolUseResult.status`), or from `meta.finished` for background agents.

**Hook bridge (optional)** adds what transcripts lack: pending permission
prompts, and the ability to answer them from the dashboard. Add to
`~/.claude/settings.json`:

```json
{
  "hooks": {
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "/ABSOLUTE/PATH/agent-monitor/scripts/claude-hook.sh", "timeout": 600 }] }],
    "Notification":      [{ "matcher": "permission_prompt", "hooks": [{ "type": "command", "command": "/ABSOLUTE/PATH/agent-monitor/scripts/claude-hook.sh" }] }],
    "SessionEnd":        [{ "hooks": [{ "type": "command", "command": "/ABSOLUTE/PATH/agent-monitor/scripts/claude-hook.sh" }] }]
  }
}
```

With `PermissionRequest` registered, Claude Code waits up to
`--approval-hold-seconds` (default 90) for your decision in the dashboard. It then
falls back to its normal terminal prompt, and the dashboard marks the request as
no longer answerable there. Register only `Notification` if you want to observe
approvals without ever delaying the terminal prompt. If the dashboard isn't
running, the script exits immediately and Claude Code behaves as if no hook existed.

**Launching.** Give a workspace a working directory, click **Launch agent**, pick
Claude Code. It runs `claude -p "<prompt>" --session-id <uuid> --output-format
stream-json --verbose --permission-mode <mode> [--model m]` in that directory. The
transcript tailer is the single source of truth for what the session does. Headless
runs cannot show permission prompts, so in `default` mode tools that need approval
are denied unless the hook bridge answers them.

## Desktop app (macOS)

The same dashboard as a native app: the identical server and UI, bundled with Electron.

```bash
npm run desktop:package   # → release/Agent Monitor-darwin-arm64/Agent Monitor.app
npm run desktop           # build and run without packaging
```

- **How it works:** the app runs the same backend as `npm start` (bundled to
  `server.mjs`) in a background process, using Electron's built-in Node 24 (so
  `node:sqlite` works). It then opens the same UI in a window. Every feature behaves
  the same.
- **Data:** stored in `~/Library/Application Support/Agent Monitor/`.
  - On first launch it copies `data/agent-monitor.db` from this checkout (a snapshot
    taken with SQLite's `VACUUM INTO`). History, nicknames, sprite picks and archives
    carry over.
  - Settings saved in the browser (layout, default sprite style, hidden agents) start
    fresh, because they live in each browser.
- **Port:** it uses **4317** when it's free, so the Claude Code hook bridge keeps
  working. If the dev server already holds 4317, the app falls back to 4318–4321, and
  hook approvals keep going to whichever server owns 4317.
- **Command-line tools:** apps opened from Finder normally get a minimal PATH. The app
  reads your login shell's PATH instead, so `claude` and `codex` are found and
  launching works.
- **Closing the window** keeps the server running (so approvals are still caught).
  Click the dock icon to reopen it; quit with ⌘Q.
- **File menu:**
  - **Open in Browser** shows the same server in your browser.
  - **Show Data Folder** and **Show Server Log** help with debugging.
- **Signing:** the app is unsigned and meant for this machine. Move it to
  `/Applications` if you like. A build made on this Mac opens without a Gatekeeper
  prompt.

## Layout

All three panels can be resized: drag the edge of the left sidebar, the right
inspector, or the lane-name column. The timeline always keeps enough room.
- **Minimize** the sidebar or inspector with its panel button, by double-clicking its
  edge, by dragging it nearly closed, or with `[` (sidebar) and `]` (inspector).
- The minimized sidebar is a slim rail. It shows Launch, Search, the needs-attention
  count, All agents, and each workspace's initials with a status dot.
- The minimized inspector shows the selected agent's picture and status. Click it, or
  drag the edge back out, to expand.
- Double-clicking the lane-name edge resets its width. The edges also respond to
  ←/→ when focused with Tab.
- Sizes are remembered per browser.

## Sprites

Every agent is drawn as a small character. There are 23 kinds: seventeen birds (owl,
penguin, duck, parrot, toucan, flamingo, chick, robin, crow, blue jay, Bonelli's eagle,
galah, American woodcock, little penguin, stubble quail, mute swan, black woodpecker),
three robots, and a cat, fox and frog. All share the same poses (walking, thinking, working, raising
a hand for approval, cheering, failing, sleeping).

- **Default style** (top bar → **Sprites**): Birds, Robots, Animals, or a mix of all.
  Each agent gets a stable pick from that family; birds and animals keep their natural
  colouring. You can also make every agent the same kind, in which case colours vary
  per agent so they stay distinguishable. This setting is per browser. The same menu
  holds **Reduce motion**.
- **Per agent:** click the agent's picture at the top of the inspector to choose its
  kind and colour (**Natural**/**Auto**, or one of 16 swatches). **Use default**
  returns it to the default style. Picks are stored on the server, like nicknames, so
  every browser sees them.
- Runtimes may suggest a kind with `agent_started.payload.sprite` (any kind id, or the
  legacy `antenna`/`crest`/`ears` robot hints); a user's pick always wins.

## Opening agents in Paseo

If the [Paseo](https://paseo.sh) desktop app is set up on this Mac (`~/.paseo/server-id`
exists), the inspector shows **Open in Paseo** for Claude Code and Codex agents. The
workspace header shows a **Paseo** button when Paseo has a workspace for that directory.

- The dashboard finds the Paseo agent by matching the provider session id against
  `persistence.sessionId` in `~/.paseo/agents/*/*.json`. It then opens
  `paseo://h/<serverId>/agent/<agentId>`, Paseo's registered link format.
- Claude Code subagents open their **parent** session (Paseo tracks top-level sessions).
- **Hovering a sprite** (on the timeline or next to a lane's name) shows the agent's most recent message (its own assistant text,
  not prompts or reasoning) with how long ago it was sent. When scrubbing history it
  shows the latest message as of that moment.
- **Double-clicking the sprite next to a lane's name** opens that agent in Paseo the
  same way (no import).
- **Clicking a sprite** selects the agent and opens it in Paseo too, but only if Paseo
  already knows the session. A click never imports; unknown sessions show a hint
  pointing to the import button. Clicking elsewhere in a lane only selects.
- If Paseo doesn't know a session yet, the button reads **Import into Paseo & open**.
  It runs `paseo import <sessionId> --provider claude|codex --cwd <dir>` first, which
  adds the session to Paseo.
- Simulated agents have nothing to open, so the button is not shown for them.

## To-do lists

A to-do list is a workspace with no agents, for tasks of your own. Create one with
the **+** next to **To-do lists** in the sidebar (or pick **To-do list** in the
new-workspace dialog). Opening a list replaces the timeline and inspector with the list.

- Type a task and press Enter to add it. Click the circle to check it off; checked
  tasks move to **Completed** (newest first) and can be unchecked.
- Double-click a task (or hover → **Edit**) to change it; Enter saves, Esc cancels.
  Drag open tasks to reorder them. **Clear completed** deletes every checked task.
- Lists and tasks are stored by the dashboard server, so every browser sees the same
  list. Lists can be renamed, archived and removed like other workspaces; removing a
  list deletes its tasks.
- Lists have no working directory, so agent sessions are never grouped into them or
  launched from them.

### Lists as lanes, next to the agents

![Two to-do lists running as lanes beside the demo agents; the Release checklist lane is selected and the inspector shows its tasks, deadlines and change history](docs/todo-lists.png)

Every list also appears as a **lane** on every timeline (each workspace and **All
agents**), drawn by a notepad sprite. Lanes work the same way for lists as for agents:

- The lane shows "3 open · 2 done" and a progress bar. Each change marks the track:
  a blue dot when a task is added, a green check when one is done, and a bubble names
  it ("Done: Book flights").
- **The sprite travels with the current time.** A list isn't working in bursts like an
  agent, so its notepad strolls along the "now" line instead of parking at the last
  change. It stands still while you scrub history, and cheers when every task is
  checked.
- **Deadlines:** hover a task and click **Deadline** to set one (Enter saves, Esc
  cancels, **Clear** removes it). The task shows a chip such as "due in 5h", and its
  deadline is flagged on the lane's track. The list's sprite, trace and progress bar
  take the colour of its most pressing open task:
  - red: overdue (the sprite also gets an alert badge and hurries)
  - orange: due within a day
  - yellow: due within 3 days
  - green: due later
  - no open deadlines: the sprite's own colour

  The lane, the sidebar and the hover card name the next deadline. Urgency is
  measured against the live clock, or against the cursor while you scrub history.
- **Click** the lane to edit the list in the inspector: add, check off, edit, delete,
  drag to reorder, and clear completed. **Open list** shows it full-page.
- **History:** scrub back and the inspector shows the list as it was at that moment.
- **Rename** (double-click the name), **hide**, **archive**, **sprite picker**, **⌘K
  search** and the **hover card** (the latest change) all work for lists. Renaming a
  lane renames the list. Double-clicking its sprite opens the list instead of Paseo.
- Lists aren't counted as agents in the workspace or top-bar counts, and never appear
  in **Needs attention**.
- **Lists** in the lane-list header turns list lanes on or off for all views.

How it works: the `todos` table remains the source of truth. Each change is also
written to the event history as a `todo_updated` event on agent `todo:<list id>`
(runtime `todo`). Lists that existed before this feature get their lane, with their
current tasks, the next time the server starts.

## Reordering lanes

Drag any lane (agent or list) up or down by its name; a blue line shows where it will
land. Lanes move among their siblings: top-level lanes with each other, and subagents
within their parent. With a lane selected, **⌥↑ / ⌥↓** move it one step. The order is
saved on the server, so the browser and the desktop app share it. New agents join
below the lanes you've placed.

## Workspace housekeeping

- Workspaces are created automatically per working directory, but only once a session
  there produces events. Auto-discovered workspaces with no agents are hidden.
- **Archive** hides a workspace without deleting anything.
- **Remove** deletes the workspace and its recorded events from the dashboard. For
  auto-discovered workspaces it also stops tracking new sessions in that directory.
  Creating a workspace for the directory again re-enables tracking. Transcripts on
  disk are never touched.

## Codex CLI integration (read-only)

Tails `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (live) and reads finished
`.jsonl.zst` rollouts once (Node's built-in zstd). Each spawned thread has its own
rollout file with an explicit `parent_thread_id`, which becomes a subagent lane. It
maps messages, exposed reasoning summaries, function/custom tool calls,
`token_count` (measured context and reported window), approval requests (observed),
errors, compaction and turn completion. Codex does not expose cost.

## Architecture

```
 runtime adapters ──▶ event store ──▶ state projection ──▶ visualization
 server/adapters/*    server/store.ts  shared/projection.ts  web/src/timeline/*
 (normalize, control) (SQLite, dedupe,  (pure fold: live or    (Pixi canvas + DOM
                       seq cursor)       at any timestamp)      lanes/bubbles/inspector)
                 └──────── server/hub.ts: validation, WS fan-out, summaries ────────┘
```

- `shared/types.ts`: the canonical event schema, payload types, provenance, WS protocol.
- `shared/projection.ts`: `EventLog` (sorted, deduped, out-of-order safe) and
  `applyEvent`/`project(events, until?)`. The same code runs on the server (workspace
  summaries) and in the browser (live state, historical reconstruction).
- `server/store.ts`: append-only SQLite (`node:sqlite`, WAL). `INSERT OR IGNORE` on
  deterministic event ids makes re-reading any source idempotent. `seq` is the
  reconnection cursor.
- `server/hub.ts`: validates, persists, applies to server-side projections, batches
  broadcasts (40 ms), sends summaries (1 Hz), handles `resume` replay.
- `web/src/state/`: zustand for UI state. Heavy data lives in mutable per-workspace
  logs and projections, ingested once per animation frame. React re-renders are
  throttled to about 4 Hz; the Pixi renderer reads state directly each frame.
- `web/src/timeline/TimelineRenderer.ts`: draws only visible lanes, clusters ticks
  sub-pixel, tweens sprites in time-space, and positions pooled DOM bubbles and
  ruler labels. Hit-tests markers, ticks, sprites and lanes.
- `web/src/timeline/sprites.ts`: original vector sprites (robots, birds, animals)
  drawn with canvas paths at high resolution (body layer tinted per agent plus
  untinted detail layer, soft shadow), 11 poses, 9 colored status badges, and
  `resolveSprite` (user pick → default style → runtime hint).

**Reconnection:** the client remembers the highest `seq` it has seen. After a dropped
socket it sends `resume` and the server replays what was missed. If the server
restarted (new `bootId`) or more than 50k events were missed, it reloads.
Expanded subtrees, zoom, bubble detail and the active workspace persist in
`localStorage`.

**Performance:** 120 agents fully expanded at 60 FPS in headless Chrome (load
test). Lanes outside the viewport are never drawn and no historical event becomes
a DOM node. Event ticks merge when closer than 3 px.

## Extending

- Event schema and examples: [`docs/EVENT_SCHEMA.md`](docs/EVENT_SCHEMA.md)
- Writing a runtime adapter: [`docs/ADAPTERS.md`](docs/ADAPTERS.md)

The fastest integration needs no code in this repo. POST normalized events to
`http://127.0.0.1:4317/api/events` (JSON, one event or an array).

## Known limitations

- Claude Code context window is inferred from a model table (`shared/pricing.ts`).
  If a measured prompt exceeds it, the window is shown as unknown rather than guessed.
- Claude Code pause/resume is not offered: no supported mechanism exists.
  Codex has no control path here.
- Root Claude Code sessions are never marked *completed* from transcripts alone
  (a session can always be resumed). They show *waiting for input*, or *completed*
  when the `SessionEnd` hook fires.
- Subagent transcripts older than the lookback window aren't read. Their lanes
  still appear (named from the parent's `Agent` call) with "context n/a".
- "Open related files or diffs" is limited to listing edited file names and checkpoints.
- The event store has no retention policy yet. Delete `data/*.db` to start fresh.
