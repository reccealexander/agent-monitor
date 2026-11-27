/**
 * Agent Monitor desktop app (Electron main process).
 *
 * Runs the exact same backend as `npm start` — bundled to server.mjs — in an
 * Electron utility process (Electron 45 ships Node 24, so node:sqlite works),
 * then shows the same web UI in a native window. Nothing in the UI or server is
 * desktop-specific; the window simply points at the embedded server.
 */
import { app, BrowserWindow, Menu, dialog, shell, utilityProcess, type MenuItemConstructorOptions, type UtilityProcess } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The dev install's database, baked in at build time; copied on first launch so history carries over. */
declare const __SOURCE_DB__: string;

const PREFERRED_PORTS = [4317, 4318, 4319, 4320, 4321];
const APP_DIR = __dirname; // contains main.cjs, server.mjs and web/
const userData = app.getPath('userData');
const logDir = path.join(userData, 'logs');
const logPath = path.join(logDir, 'server.log');

let server: UtilityProcess | null = null;
let baseUrl = '';
let win: BrowserWindow | null = null;
let quitting = false;

// -- environment ----------------------------------------------------------------

/**
 * Apps opened from Finder get a minimal PATH, so `claude` / `codex` would not be
 * found. Borrow the PATH from the user's interactive login shell, as a terminal sees it.
 */
function fixPath(): void {
  const shellBin = process.env.SHELL || '/bin/zsh';
  let fromShell = '';
  try {
    const out = execFileSync(shellBin, ['-ilc', 'printf "__AMPATH__%s__AMPATH__" "$PATH"'], {
      encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    fromShell = out.match(/__AMPATH__(.*)__AMPATH__/)?.[1] ?? '';
  } catch { /* fall back to common locations */ }
  const extras = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local')];
  const parts = [...fromShell.split(':'), ...(process.env.PATH ?? '').split(':'), ...extras].filter(Boolean);
  process.env.PATH = [...new Set(parts)].join(':');
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * Prefer 4317 (the port Claude Code hooks are configured for). Fall back to a short,
 * fixed list so the page origin — and with it the saved UI settings — stays stable.
 */
async function pickPort(): Promise<number> {
  for (const p of PREFERRED_PORTS) if (await portFree(p)) return p;
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => resolve(p)); });
  });
}

/** First launch: take a consistent snapshot of the existing dev database, if there is one. */
function prepareDatabase(): string {
  const db = path.join(userData, 'agent-monitor.db');
  if (fs.existsSync(db) || !__SOURCE_DB__ || !fs.existsSync(__SOURCE_DB__)) return db;
  const target = db.replace(/'/g, "''");
  for (const readOnly of [true, false]) {
    try {
      const src = new DatabaseSync(__SOURCE_DB__, { readOnly });
      src.exec(`VACUUM INTO '${target}'`);
      src.close();
      log(`imported history from ${__SOURCE_DB__}`);
      return db;
    } catch (err) {
      try { fs.rmSync(db, { force: true }); } catch { /* nothing to clean */ }
      log(`could not import ${__SOURCE_DB__} (readOnly=${readOnly}): ${(err as Error).message}`);
    }
  }
  return db;
}

let logStream: fs.WriteStream | null = null;
function log(line: string): void {
  if (!logStream) { fs.mkdirSync(logDir, { recursive: true }); logStream = fs.createWriteStream(logPath, { flags: 'a' }); }
  logStream.write(`[desktop ${new Date().toISOString()}] ${line}\n`);
}

// -- server -------------------------------------------------------------------------

async function startServer(): Promise<void> {
  const port = await pickPort();
  const db = prepareDatabase();
  baseUrl = `http://127.0.0.1:${port}`;
  log(`starting server on ${baseUrl} (db ${db})`);
  server = utilityProcess.fork(path.join(APP_DIR, 'server.mjs'), ['--port', String(port), '--db', db], {
    serviceName: 'Agent Monitor Server',
    stdio: 'pipe',
    env: { ...process.env, AGENT_MONITOR_DIST: path.join(APP_DIR, 'web') },
  });
  server.stdout?.on('data', (d: Buffer) => logStream?.write(d));
  server.stderr?.on('data', (d: Buffer) => logStream?.write(d));
  server.on('exit', (code) => {
    server = null;
    if (quitting) return;
    log(`server exited with code ${code}`);
    dialog.showErrorBox('Agent Monitor server stopped', `The background server exited (code ${code}).\n\nLog: ${logPath}`);
    app.quit();
  });

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!server) throw new Error(`server exited during startup; see ${logPath}`);
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server did not start within 30s; see ${logPath}`);
}

// -- window -------------------------------------------------------------------------

const boundsFile = path.join(userData, 'window.json');
function savedBounds(): Electron.Rectangle | null {
  try { return JSON.parse(fs.readFileSync(boundsFile, 'utf8')); } catch { return null; }
}

const LOADING = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;font:600 14px -apple-system,system-ui;color:#5b6275;background:#fff">Starting Agent Monitor…</body></html>`)}`;

function createWindow(): void {
  const b = savedBounds();
  win = new BrowserWindow({
    width: b?.width ?? 1500, height: b?.height ?? 940, x: b?.x, y: b?.y,
    minWidth: 980, minHeight: 600,
    title: 'Agent Monitor',
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('close', () => { if (win) fs.writeFileSync(boundsFile, JSON.stringify(win.getBounds())); });
  win.on('closed', () => { win = null; });

  // Links leave the app; only the embedded server is shown inside the window.
  win.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (baseUrl && !url.startsWith(baseUrl)) { e.preventDefault(); void shell.openExternal(url); }
  });

  if (baseUrl) void win.loadURL(baseUrl);
  else void win.loadURL(LOADING);
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'Open in Browser', accelerator: 'CmdOrCtrl+Shift+B', click: () => { if (baseUrl) void shell.openExternal(baseUrl); } },
        { type: 'separator' },
        { label: 'Show Data Folder', click: () => void shell.openPath(userData) },
        { label: 'Show Server Log', click: () => shell.showItemInFolder(logPath) },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// -- lifecycle ----------------------------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) createWindow();
    else { if (win.isMinimized()) win.restore(); win.focus(); }
  });

  app.whenReady().then(async () => {
    fixPath();
    buildMenu();
    createWindow();
    try {
      await startServer();
      void win?.loadURL(baseUrl);
    } catch (err) {
      log((err as Error).message);
      dialog.showErrorBox('Agent Monitor could not start', (err as Error).message);
      app.quit();
    }
  });

  // macOS: closing the window keeps the server (and approval hooks) running; the dock icon reopens it.
  app.on('activate', () => { if (!win) createWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => {
    quitting = true;
    if (win) fs.writeFileSync(boundsFile, JSON.stringify(win.getBounds()));
    server?.kill();
  });
}
