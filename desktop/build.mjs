// Build the desktop app.
//   node desktop/build.mjs            → stage into desktop/.stage (run with `electron desktop/.stage`)
//   node desktop/build.mjs --package  → also produce release/Agent Monitor-darwin-<arch>/Agent Monitor.app
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = path.join(root, 'desktop', '.stage');
const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronVersion = require('electron/package.json').version;

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

console.log('• building web UI');
run('npx', ['vite', 'build']);

console.log('• staging');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.cpSync(path.join(root, 'web', 'dist'), path.join(stage, 'web'), { recursive: true });

console.log('• bundling server');
await build({
  entryPoints: [path.join(root, 'server', 'index.ts')],
  outfile: path.join(stage, 'server.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node24',
  // ws uses require() for Node built-ins; give the ESM bundle a real require.
  banner: { js: "import { createRequire as __amCreateRequire } from 'node:module'; const require = __amCreateRequire(import.meta.url);" },
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'warning',
});

console.log('• bundling main process');
await build({
  entryPoints: [path.join(root, 'desktop', 'main.ts')],
  outfile: path.join(stage, 'main.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node24',
  external: ['electron'],
  define: { __SOURCE_DB__: JSON.stringify(path.join(root, 'data', 'agent-monitor.db')) },
  logLevel: 'warning',
});

fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
  name: 'agent-monitor', productName: 'Agent Monitor', version: pkg.version, description: pkg.description, main: 'main.cjs',
}, null, 2));
console.log(`  staged at ${path.relative(root, stage)}`);

if (process.argv.includes('--package')) {
  const icon = path.join(root, 'desktop', 'icon.icns');
  if (!fs.existsSync(icon)) run('node', [path.join('desktop', 'make-icon.mjs')]);
  console.log(`• packaging with Electron ${electronVersion}`);
  const { packager } = await import('@electron/packager');
  const out = await packager({
    dir: stage,
    out: path.join(root, 'release'),
    name: 'Agent Monitor',
    executableName: 'Agent Monitor',
    appBundleId: 'local.agent-monitor',
    appCategoryType: 'public.app-category.developer-tools',
    platform: 'darwin',
    arch: process.arch,
    electronVersion,
    icon,
    asar: false,
    overwrite: true,
    prune: false,
  });
  console.log(`  built ${out.map((p) => path.join(path.relative(root, p), 'Agent Monitor.app')).join(', ')}`);
}
