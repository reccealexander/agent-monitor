/**
 * Demo simulator. Produces plausible, timestamped agent events through the same
 * adapter pipeline real runtimes use. Every agent it creates is clearly marked
 * runtime="simulator" and every number is tagged provenance="simulated".
 *
 * Agents run scripted step lists on a discrete-event clock. On start, the first
 * ~100 seconds are fast-forwarded ("backfilled") so the dashboard has history
 * immediately, then the clock follows real time.
 */
import type { AdapterInfo, AgentEvent, ControlRequest, ControlResult } from '../../shared/types.ts';
import type { AdapterContext, RuntimeAdapter } from './types.ts';
import { estimateCostUsd } from '../../shared/pricing.ts';

// ---------------------------------------------------------------------------
// Script DSL
// ---------------------------------------------------------------------------

interface ToolStep { k: 'tool'; name: string; input: string; dur: number; tokens: number; out?: string; status?: 'ok' | 'error' }
type Step =
  | { k: 'think'; text: string; dur: number }
  | { k: 'say'; text: string; dur: number }
  | ToolStep
  | { k: 'spawn'; children: ChildSpec[]; dur: number }
  | { k: 'wait' }
  | { k: 'approval'; desc: string; autoAfter: number; tool: ToolStep }
  | { k: 'blocked'; reason: string; dur: number }
  | { k: 'checkpoint'; label: string; dur: number }
  | { k: 'error'; text: string; dur: number }
  | { k: 'complete'; text: string }
  | { k: 'fail'; text: string };

interface ChildSpec { slug: string; name: string; task: string; model: string; role?: string; contextMax?: number; startCtx?: number; script: Step[] }

const think = (text: string, dur = 2400): Step => ({ k: 'think', text, dur });
const say = (text: string, dur = 1400): Step => ({ k: 'say', text, dur });
const tool = (name: string, input: string, dur: number, tokens: number, out?: string, status: 'ok' | 'error' = 'ok'): ToolStep =>
  ({ k: 'tool', name, input, dur, tokens, out, status });
const read = (file: string, tokens = 4000, dur = 900) => tool('Read', file, dur, tokens, `${Math.round(tokens / 11)} lines`);
const grep = (pattern: string, matches: number) => tool('Grep', `"${pattern}"`, 1300, 900 + matches * 40, `${matches} matches`);
const glob = (pattern: string, files: number) => tool('Glob', pattern, 700, 400 + files * 20, `${files} files`);
const edit = (file: string, tokens = 1200) => tool('Edit', file, 1500, tokens, 'applied');
const write = (file: string, tokens = 2200) => tool('Write', file, 1900, tokens, 'created');
const bash = (cmd: string, dur: number, out: string, status: 'ok' | 'error' = 'ok', tokens = 2600) => tool('Bash', cmd, dur, tokens, out, status);
const spawn = (...children: ChildSpec[]): Step => ({ k: 'spawn', children, dur: 1400 });
const wait = (): Step => ({ k: 'wait' });
const approval = (desc: string, t: ToolStep, autoAfter = 25_000): Step => ({ k: 'approval', desc, tool: t, autoAfter });
const blocked = (reason: string, dur: number): Step => ({ k: 'blocked', reason, dur });
const checkpoint = (label: string): Step => ({ k: 'checkpoint', label, dur: 500 });
const error = (text: string, dur = 900): Step => ({ k: 'error', text, dur });
const complete = (text: string): Step => ({ k: 'complete', text });
const fail = (text: string): Step => ({ k: 'fail', text });

// ---------------------------------------------------------------------------
// Scenario
// ---------------------------------------------------------------------------

interface RootSpec extends ChildSpec { workspace: 'main' | 'data'; offset: number }

/** Global pacing: scripted durations are multiplied by this so the demo stays lively for several minutes. */
const PACE = 2.4;

const OPUS = 'claude-opus-5-5', SONNET = 'claude-sonnet-5-5', HAIKU = 'claude-haiku-5-5';

function scenario(): RootSpec[] {
  return [
    {
      workspace: 'main', offset: -96_000, slug: 'fennel', name: 'Fennel', model: SONNET, role: 'design-systems',
      task: 'Add dark-mode design tokens', startCtx: 9_000,
      script: [
        think('Checking how tokens are generated today'), read('design/tokens.json', 5200),
        say('Two independent chores — handing them to helpers'),
        spawn(
          { slug: 'contrast', name: 'Contrast audit', model: HAIKU, task: 'Audit WCAG contrast of the new palette', startCtx: 4000,
            script: [read('design/palette.dark.json', 2400), think('Computing contrast ratios for 38 pairs', 1800), say('3 pairs below 4.5:1 — suggesting fixes'), complete('Contrast audit done: 3 fixes proposed')] },
          { slug: 'tokendocs', name: 'Token docs', model: HAIKU, task: 'Generate token reference docs', startCtx: 3500,
            script: [glob('design/**/*.json', 6), write('docs/tokens.md', 2600), complete('Wrote docs/tokens.md')] },
        ),
        wait(), edit('design/tokens.json'), edit('src/theme/ThemeProvider.tsx'),
        bash('npm test -- theme', 4200, '41 passed'), checkpoint('Dark-mode tokens committed'),
        complete('Dark-mode tokens added (2 files, 41 tests passing)'),
      ],
    },
    {
      workspace: 'main', offset: -90_000, slug: 'atlas', name: 'Atlas', model: OPUS, role: 'lead',
      task: 'Migrate session auth to OAuth 2.1', startCtx: 18_000,
      script: [
        think('Planning the OAuth 2.1 migration across the auth service'), grep('session.token', 37),
        read('src/auth/session.ts', 6400), read('src/auth/tokens.ts', 4100),
        say('Splitting the audit across 3 research agents'),
        spawn(
          { slug: 'storage', name: 'Token storage audit', model: HAIKU, role: 'research', task: 'Audit where tokens are persisted', startCtx: 5000,
            script: [grep('redis.set(', 14), read('src/cache/redis.ts', 3800), read('src/auth/store.ts', 2900),
              say('Refresh tokens cached in plaintext in Redis'), complete('Storage audit: 2 findings')] },
          { slug: 'callsites', name: 'Session call-site map', model: SONNET, role: 'research', task: 'Map every getSession() call site', startCtx: 6000,
            script: [grep('getSession(', 112), say('112 call sites — splitting by package'),
              spawn(
                { slug: 'api', name: 'Scan api/ handlers', model: HAIKU, task: 'Classify call sites under api/', startCtx: 3000,
                  script: [glob('api/**/*.ts', 64), read('api/routes/login.ts', 3000), read('api/routes/billing.ts', 3400),
                    say('Legacy cookie path found — delegating trace'),
                    spawn({ slug: 'cookie', name: 'Trace legacy cookie path', model: HAIKU, task: 'Trace the legacy cookie issuance path', startCtx: 2500,
                      script: [grep('setLegacyCookie', 4), read('api/legacy/cookie.ts', 2200), think('Following the call chain into middleware', 1600),
                        say('Only /v1/login still issues the legacy cookie'), complete('Legacy path isolated to /v1/login')] }),
                    wait(), read('api/middleware/auth.ts', 2600), complete('api/: 71 call sites classified')] },
                { slug: 'web', name: 'Scan web/ handlers', model: HAIKU, task: 'Classify call sites under web/', startCtx: 3000,
                  script: [glob('web/**/*.tsx', 88), read('web/session/useSession.ts', 2100),
                    error('Read failed: web/legacy/bundle.js exceeds 2 MB, skipped'), read('web/pages/account.tsx', 2600),
                    complete('web/: 41 call sites classified (1 file skipped)')] },
              ),
              wait(), say('Merged call-site map: 112 sites, 9 need manual review'), complete('Call-site map ready')] },
          { slug: 'plan', name: 'Migration plan draft', model: SONNET, role: 'writer', task: 'Draft the migration plan', startCtx: 7000,
            script: [think('Outlining phased rollout with dual-issue tokens', 3000), read('docs/auth.md', 3500),
              write('docs/oauth-2.1-plan.md', 3800), complete('Plan drafted: 4 phases')] },
        ),
        wait(), think('Synthesizing research into a patch plan', 3200), read('docs/oauth-2.1-plan.md', 3800),
        approval('Edit src/auth/session.ts — replace legacy cookie issuance', edit('src/auth/session.ts', 2200), 24_000),
        edit('src/auth/refresh.ts', 1600),
        bash('npm test -- auth', 6200, '2 tests failed: refresh-token rotation', 'error', 4200),
        say('2 tests failed in refresh-token rotation'), think('Rotation must invalidate the previous token atomically'),
        edit('src/auth/refresh.ts', 1400), bash('npm test -- auth', 5800, '148 passed', 'ok', 3600),
        checkpoint('Migration patch ready for review'), say('Writing the PR description'),
        write('PR_DESCRIPTION.md', 2000), complete('OAuth 2.1 migration complete — 6 files changed, 148 tests passing'),
      ],
    },
    {
      workspace: 'main', offset: -36_000, slug: 'bramble', name: 'Bramble', model: SONNET, role: 'debugger',
      task: 'Fix flaky checkout e2e test', startCtx: 12_000,
      script: [
        read('e2e/checkout.spec.ts', 3900), bash('npx playwright test checkout --repeat-each 20', 7400, '3/20 failed', 'error', 3800),
        think('Failures cluster around the payment iframe'),
        blocked('Rate limited by model API — retrying in 15s', 15_000),
        say('Two hypotheses — investigating both in parallel'),
        spawn(
          { slug: 'bisect', name: 'Bisect recent commits', model: HAIKU, task: 'git bisect the flake', startCtx: 4000,
            script: [bash('git log --oneline -30', 900, '30 commits'), bash('git bisect run ./scripts/flake.sh', 14_000, 'first bad commit: 4f2c1e', 'ok', 3200),
              say('First bad commit: 4f2c1e (iframe preload)'), complete('Bisect done: 4f2c1e')] },
          { slug: 'throttle', name: 'Reproduce under CPU throttling', model: HAIKU, task: 'Reproduce with 4x CPU throttling', startCtx: 4000,
            script: [bash('npx playwright test checkout --cpu-throttle 4', 6200, 'Chromium crashed (SIGSEGV)', 'error'),
              error('Browser process crashed (SIGSEGV)'), bash('npx playwright test checkout --cpu-throttle 4', 6000, 'Chromium crashed (SIGSEGV)', 'error'),
              fail('Could not reproduce: browser crashed twice')] },
        ),
        wait(), think('Bisect points at the iframe preload added in 4f2c1e', 2800),
        edit('src/checkout/PaymentFrame.tsx'), bash('npx playwright test checkout --repeat-each 20', 8200, '20/20 passed', 'ok', 3600),
        say('Flake fixed: wait for iframe load event before submit'),
        think('Checking for the same pattern elsewhere', 3000), grep('iframe.preload', 3), edit('src/checkout/WalletFrame.tsx'),
        bash('npx playwright test --project=checkout', 12_000, '64 passed'), complete('Flaky checkout test fixed (2 files)'),
      ],
    },
    {
      workspace: 'main', offset: -61_000, slug: 'ember', name: 'Ember', model: OPUS, role: 'investigator',
      task: 'Investigate memory leak in the job worker', startCtx: 15_000,
      script: [
        bash('node --inspect worker.js & sleep 60', 6000, 'RSS 412 MB → 1.1 GB in 60s'), read('src/worker/queue.ts', 4800),
        say('Delegating heap snapshot diffing'),
        spawn({ slug: 'heap', name: 'Heap snapshot diff', model: SONNET, task: 'Diff two heap snapshots', startCtx: 5000,
          script: [bash('node scripts/heap-snapshot.js --count 2', 9000, '2 snapshots written'), read('tmp/heap-diff.txt', 7600),
            say('Retained size grows 14 MB/min in ws.Server'), complete('Heap diff: ws.Server retains sockets')] }),
        wait(), think('The leak is not in retained event listeners', 3000), read('src/worker/socket.ts', 4100),
        bash('node scripts/heap-snapshot.js --count 3', 16_000, 'snapshot timed out after 15s', 'error'),
        error('Heap snapshot timed out'), think('Retrying with a smaller heap limit', 2600),
        bash('node --max-old-space-size=512 scripts/heap-snapshot.js', 15_000, 'snapshot timed out after 15s', 'error'),
        fail('Gave up after 3 snapshot attempts — leak source not confirmed'),
      ],
    },
    {
      workspace: 'main', offset: -46_000, slug: 'cinder', name: 'Cinder', model: OPUS, role: 'migrator',
      task: 'Upgrade React 18 → 19', startCtx: 118_000,
      script: [
        read('package.json', 2400), bash('npm ls react react-dom', 1800, 'react@18.3.1'), read('src/App.tsx', 9800),
        read('src/components/index.ts', 11_000), read('src/hooks/useForm.ts', 12_500), read('src/charts/LineChart.tsx', 12_000),
        say('Running codemods in parallel'),
        spawn(
          { slug: 'codemod', name: 'Codemod components', model: SONNET, task: 'Apply React 19 codemods', startCtx: 9000,
            script: [bash('npx codemod react/19/replace-reactdom-render', 5200, '212 files scanned'), say('Splitting by directory'),
              spawn(
                { slug: 'forms', name: 'Codemod forms/', model: HAIKU, task: 'Migrate forms/ to useActionState', startCtx: 4000,
                  script: [bash('npx codemod react/19/use-form-state', 4200, '18 files changed'), edit('src/forms/Checkout.tsx'), edit('src/forms/Signup.tsx'), complete('forms/ migrated')] },
                { slug: 'charts', name: 'Codemod charts/', model: HAIKU, task: 'Remove legacy chart wrappers', startCtx: 4000,
                  script: [bash('npx codemod react/19/remove-forward-ref', 3800, '9 files changed'),
                    approval('Bash: rm -rf src/charts/legacy', bash('rm -rf src/charts/legacy', 700, 'removed 14 files'), 40_000),
                    edit('src/charts/index.ts'), complete('charts/ migrated, legacy wrappers removed')] },
              ),
              wait(), complete('Codemods applied: 41 files')] },
          { slug: 'types', name: 'Fix type errors', model: SONNET, task: 'Resolve @types/react 19 errors', startCtx: 7000,
            script: [bash('npx tsc --noEmit', 7200, '23 errors', 'error'), read('src/hooks/useRef.ts', 2600), edit('src/hooks/useRef.ts'),
              edit('src/components/Modal.tsx'), edit('src/components/Table.tsx'), bash('npx tsc --noEmit', 6800, '6 errors', 'error'),
              think('Remaining errors are implicit children props'), edit('src/components/Layout.tsx'), edit('src/components/Card.tsx'),
              bash('npx tsc --noEmit', 6400, '0 errors'), complete('Type errors resolved')] },
        ),
        wait(), bash('npm run build', 14_000, 'built in 41s'), read('build/report.txt', 5200),
        think('Bundle grew 3%; checking for duplicate react copies', 3000), bash('npm ls react', 1600, 'deduped'),
        bash('npm test', 16_000, '1,204 passed'), checkpoint('React 19 upgrade green'),
        complete('React 19 upgrade complete — build and 1,204 tests green'),
      ],
    },
    {
      workspace: 'main', offset: -22_000, slug: 'dorian', name: 'Dorian', model: SONNET, role: 'docs',
      task: 'Write API docs for billing endpoints', startCtx: 8000,
      script: [
        glob('api/routes/billing/*.ts', 12), read('api/routes/billing/invoices.ts', 4200), read('api/routes/billing/refunds.ts', 3600),
        write('docs/api/billing.md', 4800), say('Docs drafted for 12 endpoints'),
        approval('Bash: npm run docs:publish (pushes to docs site)', bash('npm run docs:publish', 6000, 'published v2.14'), 70_000),
        complete('Billing docs published'),
      ],
    },
    {
      workspace: 'data', offset: -84_000, slug: 'orders', name: 'Ledger', model: SONNET, role: 'data-eng',
      task: 'Backfill orders_v2 from the event log', startCtx: 14_000,
      script: [
        read('pipelines/orders_v2.sql', 3800), bash('dbt run -s orders_v2 --vars "{start: 2025-01}"', 22_000, '1.2M rows'),
        bash('dbt run -s orders_v2 --vars "{start: 2025-07}"', 24_000, '1.4M rows'), checkpoint('2025 backfilled'),
        bash('dbt run -s orders_v2 --vars "{start: 2026-01}"', 26_000, '1.9M rows'), bash('dbt test -s orders_v2', 9000, '14 passed'),
        complete('orders_v2 backfilled: 4.5M rows'),
      ],
    },
    {
      workspace: 'data', offset: -34_000, slug: 'dbt', name: 'Quill', model: HAIKU, role: 'data-eng',
      task: 'Tighten dbt tests on revenue models', startCtx: 6000,
      script: [
        glob('models/revenue/*.sql', 9), say('Delegating schema review'),
        spawn({ slug: 'schema', name: 'Schema review', model: HAIKU, task: 'Review schema.yml coverage', startCtx: 3000,
          script: [read('models/revenue/schema.yml', 3000), say('4 columns lack not_null tests'), complete('Schema review: 4 gaps')] }),
        wait(), edit('models/revenue/schema.yml'), bash('dbt test -s revenue', 11_000, '1 failed: unique_invoice_id', 'error'),
        think('Duplicate invoice ids come from refunds'), edit('models/revenue/invoices.sql'), bash('dbt test -s revenue', 10_000, '31 passed'),
        complete('Revenue tests tightened (31 passing)'),
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// Random scripts for launched / ambient agents
// ---------------------------------------------------------------------------

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FILES = ['src/server/router.ts', 'src/db/pool.ts', 'src/ui/Table.tsx', 'src/lib/retry.ts', 'src/api/client.ts', 'src/jobs/scheduler.ts', 'tests/integration/api.test.ts', 'src/config/env.ts'];
const NAMES = ['Gale', 'Harrow', 'Iris', 'Juniper', 'Kestrel', 'Lumen', 'Moss', 'Nettle', 'Onyx', 'Pike', 'Quarry', 'Rook', 'Sable', 'Thistle', 'Umber', 'Vale', 'Wren', 'Yarrow'];
const TASKS = ['Triage issue #4821: timeouts on /search', 'Add retry with jitter to API client', 'Remove dead feature flags', 'Speed up CI test shards', 'Fix N+1 query on orders page', 'Add pagination to audit log', 'Investigate 502s from the edge', 'Harden env config parsing'];
const SUBTASKS = ['Read related tests', 'Search for similar code paths', 'Benchmark the hot path', 'Check recent commits', 'Draft a fix', 'Review error logs'];

function randomScript(rng: () => number, depth: number, task: string): Step[] {
  const pick = <T,>(xs: T[]) => xs[Math.floor(rng() * xs.length)];
  const s: Step[] = [think(`Planning: ${task}`, 1800 + rng() * 2000), grep(pick(['TODO', 'retry', 'timeout', 'flag(', 'query(']), 3 + Math.floor(rng() * 40))];
  for (let i = 0; i < 1 + Math.floor(rng() * 3); i++) s.push(read(pick(FILES), 1500 + Math.floor(rng() * 7000)));
  if (depth < 2 && rng() < 0.6) {
    const n = 1 + Math.floor(rng() * (depth === 0 ? 3 : 2));
    s.push(say(`Spawning ${n} helper${n > 1 ? 's' : ''}`));
    const kids: ChildSpec[] = [];
    for (let i = 0; i < n; i++) {
      const t = pick(SUBTASKS);
      kids.push({ slug: `h${i}`, name: t, task: t, model: HAIKU, startCtx: 3000, script: randomScript(rng, depth + 1, t) });
    }
    s.push(spawn(...kids), wait());
  }
  if (rng() < 0.2) s.push(approval(`Edit ${pick(FILES)}`, edit(pick(FILES)), 20_000 + rng() * 20_000));
  if (rng() < 0.12) s.push(blocked('Waiting for lock on .git/index', 6000 + rng() * 8000));
  s.push(edit(pick(FILES)));
  if (rng() < 0.3) {
    s.push(bash('npm test', 4000 + rng() * 5000, `${1 + Math.floor(rng() * 3)} tests failed`, 'error'), say('Tests failed — fixing'), edit(pick(FILES)));
  }
  s.push(bash('npm test', 4000 + rng() * 5000, `${20 + Math.floor(rng() * 200)} passed`));
  s.push(rng() < 0.85 ? complete(`Done: ${task}`) : fail(`Could not finish: ${task}`));
  return s;
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

type Phase = 'starting' | 'ready' | 'tool_running' | 'awaiting_approval' | 'waiting_children' | 'blocked' | 'paused' | 'done';

interface SimAgent {
  id: string; workspaceId: string; parentId: string | null; name: string; task: string; model: string; role?: string;
  contextMax: number; ctx: number; cum: { in: number; out: number; cr: number; cw: number };
  script: Step[]; ip: number; phase: Phase; nextAt: number; n: number; children: string[];
  paused?: { phase: Phase; remaining: number };
  pendingTool?: { step: ToolStep; callId: string; startedAt: number };
  approval?: { requestId: string; tool: ToolStep };
  failed?: boolean;
}

export const DEMO_WORKSPACES = {
  main: { id: 'ws_demo', name: 'Demo · Payments monorepo', description: 'Simulated agents (demo mode)' },
  data: { id: 'ws_demo_data', name: 'Demo · Data pipeline', description: 'Simulated agents (demo mode)' },
} as const;

export class SimulatorAdapter implements RuntimeAdapter {
  readonly id = 'simulator';
  readonly runtime = 'simulator';
  readonly agentPrefix = 'sim:';
  private ctx!: AdapterContext;
  private agents = new Map<string, SimAgent>();
  private timer: NodeJS.Timeout | null = null;
  private ambientTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private runId = Date.now().toString(36);
  private rng = mulberry32(Date.now() & 0xffffffff);
  private out: AgentEvent[] = [];
  private launchCount = 0;

  constructor(private opts: { ambient?: boolean; backfillMs?: number; now?: () => number } = {}) {}

  private now(): number { return this.opts.now ? this.opts.now() : Date.now(); }

  info(): AdapterInfo {
    return {
      id: this.id, runtime: this.runtime, displayName: 'Simulator', status: this.timer ? 'connected' : 'starting',
      statusDetail: `${[...this.agents.values()].filter((a) => a.phase !== 'done').length} simulated agents active`,
      capabilities: {
        live: true, hierarchy: true,
        telemetry: { contextOccupancy: 'simulated', contextMax: 'simulated', cumulativeTokens: 'simulated', cost: 'simulated' },
        controls: ['launch', 'pause', 'resume', 'cancel', 'send_instruction', 'approve', 'deny'],
        approvals: 'respond',
      },
      notes: ['Synthetic agents for demo mode. Nothing here touches a real runtime.', 'Unanswered approvals auto-resolve after about a minute so the demo keeps moving.'],
    };
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    for (const w of Object.values(DEMO_WORKSPACES)) {
      ctx.ensureWorkspace({ id: w.id, name: w.name, description: w.description, source: 'simulator' });
      ctx.resetWorkspace(w.id); // demo history is per-boot
    }
    const t0 = this.now();
    for (const r of scenario()) this.spawnRoot(r, r.workspace === 'main' ? DEMO_WORKSPACES.main.id : DEMO_WORKSPACES.data.id, t0 + r.offset * ((this.opts.backfillMs ?? 100_000) / 100_000));
    this.advance(t0);
    this.flush();
    this.timer = setInterval(() => { this.advance(this.now()); this.flush(); }, 100);
    if (this.opts.ambient !== false) this.scheduleAmbient();
    ctx.infoChanged();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.ambientTimer) clearTimeout(this.ambientTimer);
    this.timer = null;
  }

  private scheduleAmbient(): void {
    this.ambientTimer = setTimeout(() => {
      const activeRoots = [...this.agents.values()].filter((a) => !a.parentId && a.phase !== 'done' && a.workspaceId === DEMO_WORKSPACES.main.id).length;
      if (activeRoots < 7) this.launch(DEMO_WORKSPACES.main.id, TASKS[Math.floor(this.rng() * TASKS.length)]);
      this.flush();
      this.scheduleAmbient();
    }, 40_000 + this.rng() * 40_000);
  }

  /** Run all steps due up to time `to` in timestamp order (works for backfill and live). */
  advance(to: number): void {
    for (let guard = 0; guard < 100_000; guard++) {
      let next: SimAgent | null = null;
      for (const a of this.agents.values()) if (a.nextAt <= to && (!next || a.nextAt < next.nextAt)) next = a;
      if (!next) return;
      this.exec(next, next.nextAt);
    }
  }

  flush(): void {
    if (!this.out.length) return;
    const batch = this.out;
    this.out = [];
    this.ctx.emit(batch);
  }

  // -- agent lifecycle ------------------------------------------------------

  private spawnRoot(spec: ChildSpec, workspaceId: string, at: number): SimAgent {
    return this.create(spec, workspaceId, null, at);
  }

  private create(spec: ChildSpec, workspaceId: string, parent: SimAgent | null, at: number): SimAgent {
    const id = parent ? `${parent.id}/${spec.slug}` : `sim:${this.runId}:${spec.slug}`;
    const a: SimAgent = {
      id, workspaceId, parentId: parent?.id ?? null, name: spec.name, task: spec.task, model: spec.model, role: spec.role,
      contextMax: spec.contextMax ?? 200_000, ctx: spec.startCtx ?? 6000, cum: { in: 0, out: 0, cr: 0, cw: 0 },
      script: spec.script, ip: 0, phase: 'starting', nextAt: at, n: 0, children: [],
    };
    this.agents.set(id, a);
    parent?.children.push(id);
    return a;
  }

  private ev(a: SimAgent, t: number, type: AgentEvent['type'], summary?: string, payload?: Record<string, unknown>): void {
    this.out.push({
      id: `${a.id}#${a.n++}`, workspaceId: a.workspaceId, agentId: a.id, parentAgentId: a.parentId,
      type, timestamp: new Date(t).toISOString(), sequence: ++this.seq, runtime: 'simulator', summary, payload,
    });
  }

  /** A model turn: context grows, cumulative counters advance, maybe auto-compact. */
  private turn(a: SimAgent, t: number, addTokens: number): void {
    const output = 150 + Math.floor(this.rng() * 900);
    const prompt = a.ctx;
    const cacheRead = Math.floor(prompt * 0.86);
    const cacheWrite = Math.floor(prompt * 0.1);
    const input = prompt - cacheRead - cacheWrite;
    a.cum.in += input; a.cum.cr += cacheRead; a.cum.cw += cacheWrite; a.cum.out += output;
    a.ctx += addTokens + output;
    const cost = estimateCostUsd(a.model, { input: a.cum.in, output: a.cum.out, cacheRead: a.cum.cr, cacheWrite: a.cum.cw });
    this.ev(a, t, 'context_updated', undefined, {
      contextTokens: a.ctx, contextMax: a.contextMax, contextSource: 'simulated', contextMaxSource: 'simulated',
      lastInputTokens: input, lastOutputTokens: output, lastCacheReadTokens: cacheRead, lastCacheWriteTokens: cacheWrite,
      cumulativeInputTokens: a.cum.in, cumulativeOutputTokens: a.cum.out, cumulativeCacheReadTokens: a.cum.cr,
      cumulativeCacheWriteTokens: a.cum.cw, cumulativeSource: 'simulated', costUsd: cost, costSource: 'simulated',
    });
    if (a.ctx > a.contextMax * 0.85) {
      const pre = a.ctx;
      a.ctx = Math.floor(a.contextMax * 0.2);
      this.ev(a, t + 2, 'context_compacted', `Context compacted (${Math.round(pre / 1000)}k → ${Math.round(a.ctx / 1000)}k)`,
        { preTokens: pre, postTokens: a.ctx, trigger: 'auto' });
      this.ev(a, t + 3, 'context_updated', undefined, { contextTokens: a.ctx, contextSource: 'simulated' });
    }
  }

  private gap(): number { return (350 + this.rng() * 700) * PACE; }

  private exec(a: SimAgent, t: number): void {
    switch (a.phase) {
      case 'starting':
        this.ev(a, t, 'agent_started', a.parentId ? `Started: ${a.task}` : `Starting: ${a.task}`, {
          name: a.name, role: a.role, model: a.model, task: a.task, sessionRef: a.id, meta: { simulated: true },
        });
        this.turn(a, t + 50, 300);
        a.phase = 'ready';
        a.nextAt = t + this.gap();
        return;
      case 'tool_running': {
        const p = a.pendingTool!;
        this.ev(a, t, 'tool_completed', p.step.status === 'error' ? `${p.step.name} failed: ${p.step.out ?? ''}` : p.step.out ? `${p.step.name}: ${p.step.out}` : undefined, {
          toolCallId: p.callId, toolName: p.step.name, status: p.step.status ?? 'ok', outputSummary: p.step.out, durationMs: t - p.startedAt,
        });
        this.turn(a, t + 60, p.step.tokens);
        a.pendingTool = undefined;
        a.phase = 'ready';
        a.nextAt = t + this.gap();
        return;
      }
      case 'awaiting_approval': // auto-policy timeout
        this.resolveApproval(a, t, 'approved', 'simulator-auto-policy');
        return;
      case 'blocked':
        this.ev(a, t, 'agent_unblocked', 'Unblocked — continuing');
        a.phase = 'ready';
        a.nextAt = t + this.gap();
        return;
      case 'waiting_children': {
        const kids = a.children.map((id) => this.agents.get(id)!);
        const failed = kids.filter((k) => k.phase === 'done' && k.failed).length;
        this.ev(a, t, 'message_emitted', `Subagents reported back (${kids.length - failed} ok${failed ? `, ${failed} failed` : ''})`, { kind: 'assistant' });
        this.turn(a, t + 50, 800 * kids.length);
        a.phase = 'ready';
        a.nextAt = t + this.gap();
        return;
      }
      case 'ready':
        this.step(a, t);
        return;
      default:
        a.nextAt = Infinity;
    }
  }

  private step(a: SimAgent, t: number): void {
    const s = a.script[a.ip++];
    if (!s) { this.end(a, t, 'agent_completed', 'Task complete'); return; }
    switch (s.k) {
      case 'think':
        this.ev(a, t, 'message_emitted', 'Thinking…', { kind: 'reasoning_summary', text: s.text });
        this.turn(a, t + 1, 200);
        a.nextAt = t + s.dur * PACE;
        return;
      case 'say':
        this.ev(a, t, 'message_emitted', s.text, { kind: 'assistant', text: s.text });
        a.nextAt = t + s.dur * PACE;
        return;
      case 'tool':
        this.startTool(a, t, s);
        return;
      case 'spawn': {
        const group = `${a.id}@${a.ip}`;
        s.children.forEach((spec, i) => {
          const child = this.create(spec, a.workspaceId, a, t + 250 + i * 180);
          this.ev(a, t + i * 30, 'subagent_spawned', `Spawned ${spec.name}`, { childAgentId: child.id, childName: spec.name, groupId: group });
        });
        a.nextAt = t + s.dur * PACE;
        return;
      }
      case 'wait': {
        const pending = a.children.filter((id) => this.agents.get(id)!.phase !== 'done').length;
        if (pending === 0) { a.nextAt = t + 200; return; }
        this.ev(a, t, 'message_emitted', `Waiting on ${pending} subagent${pending > 1 ? 's' : ''}…`, { kind: 'assistant' });
        a.phase = 'waiting_children';
        a.nextAt = Infinity;
        return;
      }
      case 'approval': {
        const requestId = `${a.id}:approval:${a.ip}`;
        a.approval = { requestId, tool: s.tool };
        this.ev(a, t, 'approval_requested', `Needs approval: ${s.desc}`, { requestId, toolName: s.tool.name, description: s.desc, respondable: true });
        a.phase = 'awaiting_approval';
        a.nextAt = t + s.autoAfter * PACE;
        return;
      }
      case 'blocked':
        this.ev(a, t, 'agent_blocked', s.reason, { reason: s.reason });
        a.phase = 'blocked';
        a.nextAt = t + s.dur * PACE;
        return;
      case 'checkpoint':
        this.ev(a, t, 'checkpoint_created', s.label, { label: s.label });
        a.nextAt = t + s.dur * PACE;
        return;
      case 'error':
        this.ev(a, t, 'error_encountered', s.text, { message: s.text });
        a.nextAt = t + s.dur * PACE;
        return;
      case 'complete':
        this.end(a, t, 'agent_completed', s.text);
        return;
      case 'fail':
        this.end(a, t, 'agent_failed', s.text, { message: s.text });
        return;
    }
  }

  private startTool(a: SimAgent, t: number, s: ToolStep): void {
    const callId = `${a.id}:call:${a.n}`;
    this.ev(a, t, 'tool_started', toolSummary(s), { toolCallId: callId, toolName: s.name, inputSummary: s.input });
    a.pendingTool = { step: s, callId, startedAt: t };
    a.phase = 'tool_running';
    a.nextAt = t + s.dur * PACE * (0.8 + this.rng() * 0.4);
  }

  private end(a: SimAgent, t: number, type: 'agent_completed' | 'agent_failed' | 'agent_cancelled', summary: string, payload?: Record<string, unknown>): void {
    this.ev(a, t, type, summary, payload);
    a.phase = 'done';
    a.nextAt = Infinity;
    if (type !== 'agent_completed') a.failed = true;
    const parent = a.parentId ? this.agents.get(a.parentId) : null;
    if (parent && parent.phase === 'waiting_children' && parent.children.every((id) => this.agents.get(id)!.phase === 'done')) {
      parent.nextAt = t + 700;
    }
    if (parent && parent.phase === 'paused' && parent.paused?.phase === 'waiting_children' && parent.children.every((id) => this.agents.get(id)!.phase === 'done')) {
      parent.paused.remaining = 700;
    }
  }

  private resolveApproval(a: SimAgent, t: number, decision: 'approved' | 'denied', by: string): void {
    const ap = a.approval!;
    a.approval = undefined;
    this.ev(a, t, 'approval_resolved', decision === 'approved' ? `Approved (${by === 'user' ? 'by you' : 'auto-policy'})` : 'Denied by you',
      { requestId: ap.requestId, decision, resolvedBy: by });
    if (decision === 'approved') {
      this.startTool(a, t + 200, ap.tool);
    } else {
      this.ev(a, t + 300, 'message_emitted', `Skipping ${ap.tool.name} — taking another approach`, { kind: 'assistant' });
      a.phase = 'ready';
      a.nextAt = t + 1200;
    }
  }

  // -- controls -------------------------------------------------------------

  launch(workspaceId: string, task: string, name?: string): SimAgent {
    const rngName = NAMES[(this.launchCount++ + Math.floor(this.rng() * NAMES.length)) % NAMES.length];
    const slug = `${rngName.toLowerCase()}-${(this.launchCount).toString(36)}${Math.floor(this.rng() * 1e4).toString(36)}`;
    const spec: ChildSpec = { slug, name: name || rngName, task, model: this.rng() < 0.5 ? OPUS : SONNET, startCtx: 8000 + Math.floor(this.rng() * 20_000), script: randomScript(this.rng, 0, task) };
    return this.spawnRoot(spec, workspaceId, this.now());
  }

  async control(req: ControlRequest): Promise<ControlResult> {
    const t = this.now();
    if (req.action === 'launch') {
      const ws = this.ctx.getWorkspace(req.workspaceId);
      if (!ws) return { ok: false, error: 'Unknown workspace' };
      const task = (req.text ?? '').trim() || TASKS[Math.floor(this.rng() * TASKS.length)];
      const a = this.launch(ws.id, task.slice(0, 120), typeof req.options?.name === 'string' ? req.options.name : undefined);
      this.advance(t); this.flush();
      return { ok: true, agentId: a.id };
    }
    const a = req.agentId ? this.agents.get(req.agentId) : undefined;
    if (!a) return { ok: false, error: 'This simulated agent is no longer running (simulator restarted?)' };
    if (a.phase === 'done') return { ok: false, error: 'Agent already finished' };
    switch (req.action) {
      case 'pause':
        if (a.phase === 'paused') return { ok: false, error: 'Already paused' };
        a.paused = { phase: a.phase, remaining: a.nextAt === Infinity ? Infinity : Math.max(0, a.nextAt - t) };
        a.phase = 'paused'; a.nextAt = Infinity;
        this.ev(a, t, 'agent_paused', 'Paused by you');
        break;
      case 'resume':
        if (a.phase !== 'paused' || !a.paused) return { ok: false, error: 'Not paused' };
        a.phase = a.paused.phase;
        a.nextAt = a.paused.remaining === Infinity ? Infinity : t + a.paused.remaining;
        a.paused = undefined;
        this.ev(a, t, 'agent_resumed', 'Resumed');
        break;
      case 'cancel':
        this.cancelTree(a, t, 'Cancelled by you');
        break;
      case 'send_instruction': {
        const text = (req.text ?? '').trim();
        if (!text) return { ok: false, error: 'Instruction is empty' };
        this.ev(a, t, 'message_emitted', `Instruction: ${text.slice(0, 80)}`, { kind: 'instruction', text });
        a.script.splice(a.ip, 0, think(`Incorporating instruction: ${text}`, 2200), say('Acknowledged — adjusting plan'));
        if (a.phase === 'ready') a.nextAt = Math.min(a.nextAt, t + 600);
        break;
      }
      case 'approve':
      case 'deny':
        if (a.phase !== 'awaiting_approval' || !a.approval) return { ok: false, error: 'No pending approval' };
        if (req.requestId && req.requestId !== a.approval.requestId) return { ok: false, error: 'Approval request is stale' };
        this.resolveApproval(a, t, req.action === 'approve' ? 'approved' : 'denied', 'user');
        break;
      default:
        return { ok: false, error: `Unsupported action ${req.action}` };
    }
    this.advance(t); this.flush();
    return { ok: true, agentId: a.id };
  }

  private cancelTree(a: SimAgent, t: number, reason: string): void {
    for (const cid of a.children) {
      const c = this.agents.get(cid)!;
      if (c.phase !== 'done') this.cancelTree(c, t, 'Cancelled: parent was cancelled');
    }
    this.end(a, t, 'agent_cancelled', reason);
  }
}

function toolSummary(s: ToolStep): string {
  switch (s.name) {
    case 'Read': return `Reading ${s.input.split('/').pop()}`;
    case 'Grep': return `Searching ${s.input}`;
    case 'Glob': return `Listing ${s.input}`;
    case 'Edit': return `Editing ${s.input.split('/').pop()}`;
    case 'Write': return `Writing ${s.input.split('/').pop()}`;
    case 'Bash': return /test|tsc|playwright/.test(s.input) ? `Running ${s.input.slice(0, 48)}` : `$ ${s.input.slice(0, 48)}`;
    default: return `${s.name} ${s.input}`;
  }
}
