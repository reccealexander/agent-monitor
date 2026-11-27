// Headless UI driver for screenshots and smoke tests. Uses a throwaway Chrome profile.
// Usage: node scripts/shot.mjs out.png "click:600,300 ;; wait:500 ;; key:ArrowDown ;; eval:document.title"
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const url = process.env.URL ?? 'http://localhost:5317/';
const out = process.argv[2] ?? path.join(os.tmpdir(), 'am-shot.png');
const actions = process.argv[3] ?? '';
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  userDataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'am-chrome-')),
  args: ['--window-size=1600,1000', '--no-first-run'],
  defaultViewport: { width: Number(process.env.W ?? 1600), height: Number(process.env.H ?? 1000), deviceScaleFactor: Number(process.env.DPR ?? 1) },
});
const page = await browser.newPage();
const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
await page.goto(url, { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, Number(process.env.WAIT ?? 2500)));
for (const step of actions.split(' ;; ').filter(Boolean)) {
  const i = step.indexOf(':');
  const cmd = i < 0 ? step : step.slice(0, i);
  const arg = i < 0 ? '' : step.slice(i + 1);
  if (cmd === 'click') { const [x, y] = arg.split(',').map(Number); await page.mouse.click(x, y); }
  else if (cmd === 'move') { const [x, y] = arg.split(',').map(Number); await page.mouse.move(x, y); }
  else if (cmd === 'key') await page.keyboard.press(arg);
  else if (cmd === 'type') await page.keyboard.type(arg);
  else if (cmd === 'wait') await new Promise((r) => setTimeout(r, Number(arg)));
  else if (cmd === 'button') {
    const handles = await page.$$('button');
    for (const h of handles) {
      const t = await h.evaluate((n) => n.textContent?.trim());
      if (t === arg) { await h.click(); break; }
    }
  }
  else if (cmd === 'eval') logs.push(`[eval] ${JSON.stringify(await page.evaluate(arg))}`);
  else if (cmd === 'shot') await page.screenshot({ path: arg });
}
const clip = process.env.CLIP?.split(',').map(Number);
await page.screenshot({ path: out, ...(clip ? { clip: { x: clip[0], y: clip[1], width: clip[2], height: clip[3] } } : {}) });
console.log(logs.filter((l) => !l.includes('[vite]') && !l.includes('React DevTools')).join('\n'));
await browser.close();
