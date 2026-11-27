// Render the app icon (the sidebar logo on a macOS-style rounded tile) to desktop/icon.icns.
// Uses headless Chrome for rasterising and macOS `sips`/`iconutil` for the icon set.
import puppeteer from 'puppeteer-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// 1024 canvas, 824 tile (Apple's icon grid), soft drop shadow.
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4b89ff"/><stop offset="1" stop-color="#2459d6"/></linearGradient>
    <filter id="sh" x="-10%" y="-10%" width="120%" height="125%"><feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#0b1f55" flood-opacity="0.32"/></filter>
  </defs>
  <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)" filter="url(#sh)"/>
  <rect x="236" y="262" width="552" height="372" rx="186" fill="#ffffff"/>
  <ellipse cx="410" cy="448" rx="54" ry="70" fill="#2f6fed"/>
  <ellipse cx="614" cy="448" rx="54" ry="70" fill="#2f6fed"/>
  <circle cx="430" cy="418" r="16" fill="#ffffff"/>
  <circle cx="634" cy="418" r="16" fill="#ffffff"/>
  <path d="M462 552 q50 34 100 0" stroke="#2f6fed" stroke-width="22" fill="none" stroke-linecap="round"/>
  <circle cx="512" cy="754" r="60" fill="#ffc94d"/>
</svg>`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-icon-'));
const png = path.join(tmp, 'icon-1024.png');
const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: path.join(tmp, 'profile') });
const page = await browser.newPage();
await page.setViewport({ width: 1024, height: 1024, deviceScaleFactor: 1 });
await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
await page.screenshot({ path: png, omitBackground: true, clip: { x: 0, y: 0, width: 1024, height: 1024 } });
await browser.close();

const set = path.join(tmp, 'icon.iconset');
fs.mkdirSync(set);
for (const s of [16, 32, 128, 256, 512]) {
  execFileSync('sips', ['-z', String(s), String(s), png, '--out', path.join(set, `icon_${s}x${s}.png`)], { stdio: 'ignore' });
  execFileSync('sips', ['-z', String(s * 2), String(s * 2), png, '--out', path.join(set, `icon_${s}x${s}@2x.png`)], { stdio: 'ignore' });
}
execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(here, 'icon.icns')]);
fs.copyFileSync(png, path.join(here, 'icon.png'));
console.log('  wrote desktop/icon.icns');
