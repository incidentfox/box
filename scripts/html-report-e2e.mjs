#!/usr/bin/env node
// A report path in an agent reply renders as a sandboxed inline preview; the route only
// serves convention-named files from the report dir, always with the sandbox CSP.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ID = '00000000-0000-4000-8000-0000000000e1';
const TITLE = 'Synthetic report hand-off';
const TOKEN = 'html-report-token';
const home = mkdtempSync(join(tmpdir(), 'box-report-e2e-'));
const reports = join(home, 'reports');
const report = join(reports, '20261221-synthetic-review.html');
mkdirSync(reports);
mkdirSync(join(home, 'workspace'));
writeFileSync(report, `<!doctype html><html><head><meta charset="utf-8"><title>Synthetic review</title>
<style>body{font:16px/1.5 system-ui;margin:24px;color:#1d1d1f}h1{font-size:22px}.ok{color:#1b7f3b}</style></head>
<body><h1>Synthetic review report</h1><p class="ok">All 12 synthetic checks passed.</p>
<script>document.body.insertAdjacentHTML('beforeend','<p>SCRIPT RAN</p>')</script></body></html>`);
writeFileSync(join(home, 'outside.html'), '<p>outside</p>');
symlinkSync(join(home, 'outside.html'), join(reports, '20261221-linked.html'));
writeFileSync(join(reports, 'Not-A-Report.html'), '<p>bad name</p>');
const project = join(home, '.claude', 'projects', '-synthetic');
mkdirSync(project, { recursive: true });
const ts = '2026-12-21T09:00:00.000Z';
writeFileSync(join(project, `${ID}.jsonl`), [
  { type: 'user', timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: 'Summarize the review.' } },
  { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: `The review is done. Report: ${report}` }] } },
  { type: 'custom-title', customTitle: TITLE, sessionId: ID },
].map((r) => JSON.stringify(r)).join('\n') + '\n');

const port = await new Promise((ok, no) => { const s = createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env: {
  PATH: process.env.PATH, HOME: home, PORT: String(port), CC_AUTH_TOKEN: TOKEN, CC_WORKSPACE: join(home, 'workspace'), BOX_REPORT_DIR: reports,
  BOX_IGNORE_LOCAL_ENV: '1', BOX_HOST_SECRETS_FILE: '/dev/null', BOX_SKIP_META_PROBE: '1', BOX_TEAM: '0', LINEAR_LOCAL: 'off',
}, stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
try {
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw Error(`server exited: ${child.exitCode}`);
    try { if ((await fetch(base)).ok) break; } catch {}
    if (i > 200) throw Error('server startup timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
  const get = (p) => fetch(`${base}/api/report?path=${encodeURIComponent(p)}&token=${TOKEN}`);
  const ok = await get(report);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-security-policy'), /^sandbox; default-src 'none'/);
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.match(ok.headers.get('content-type'), /^text\/html/);
  for (const bad of [join(reports, '20261221-linked.html'), join(reports, 'Not-A-Report.html'), join(reports, '..', 'outside.html'), join(reports, 'sub', '..', '..', 'outside.html')]) {
    assert.equal((await get(bad)).status, 404, bad);
  }
  assert.equal((await fetch(`${base}/api/report?path=${encodeURIComponent(report)}`)).status, 401);

  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require('@playwright/test'); } catch { playwright = require(join(process.env.HOME, 'development/tools/playwright/node_modules/@playwright/test')); }
  browser = await playwright.webkit.launch({ headless: true });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(10000);
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#tokenInput').fill(TOKEN);
    await page.locator('#loginBtn').click();
    await page.locator('#sessions:not(.hidden)').waitFor();
    await page.getByText(TITLE, { exact: true }).first().click();
    const card = page.locator('.mdReport');
    await card.waitFor();
    assert.equal(await card.locator('iframe').getAttribute('sandbox'), '');
    assert.equal(await card.locator('.mdReportName').innerText(), '20261221-synthetic-review.html');
    assert.match(await card.locator('.mdReportOpen').getAttribute('href'), /\/api\/report\?path=/);
    const frame = page.frameLocator('.mdReportFrame');
    await frame.getByText('All 12 synthetic checks passed.').waitFor();
    assert.equal(await frame.getByText('SCRIPT RAN').count(), 0, 'report scripts never run');
    const box = await card.boundingBox();
    assert.ok(box.width <= viewport.width, 'card fits the viewport');
    await page.close();
  }
  console.log(JSON.stringify({ ok: true }));
} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  rmSync(home, { recursive: true, force: true });
}
