#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempHome = mkdtempSync(join(tmpdir(), 'box-watchdog-all-clear-'));
const workspace = join(tempHome, 'workspace');
const id = '00000000-0000-4000-8000-000000000450';
const token = 'claude-history-test-token';
const project = join(tempHome, '.claude', 'projects', '-synthetic');
mkdirSync(project, { recursive: true });
mkdirSync(workspace, { recursive: true });
const clearId = id;
const findingId = '00000000-0000-4000-8000-000000000451';
function fixture(sessionId, label, verdict) {
  const rows = [
    { type: 'user', timestamp: '2026-12-10T00:00:00Z', message: { role: 'user', content: 'MindBill analytics watchdog — review window: events since synthetic window' } },
    { type: 'assistant', uuid: sessionId + '-result', timestamp: '2026-12-10T00:01:00Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(verdict) }] } },
    { type: 'custom-title', customTitle: label, sessionId },
  ];
  writeFileSync(join(project, `${sessionId}.jsonl`), `${rows.map(JSON.stringify).join('\n')}\n`);
}
fixture(clearId, 'Synthetic all-clear watchdog', { allClear: true, findings: [] });
fixture(findingId, 'Synthetic actionable watchdog', { allClear: false, findings: [{ title: 'Synthetic issue' }] });
const port = await new Promise((resolvePort, reject) => {
  const server = createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolvePort(port)); });
});
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env: {
  PATH: process.env.PATH, HOME: tempHome, PORT: String(port), CC_AUTH_TOKEN: token,
  CC_WORKSPACE: workspace, BOX_IGNORE_LOCAL_ENV: '1', BOX_HOST_SECRETS_FILE: '/dev/null',
  BOX_SKIP_META_PROBE: '1', BOX_TEAM: '0', LINEAR_LOCAL: 'off',
}, stdio: ['ignore', 'pipe', 'pipe'] });
let browser;
try {
  const deadline = Date.now() + 20_000;
  while (true) {
    if (child.exitCode !== null) throw Error(`server exited: ${child.exitCode}`);
    try { if ((await fetch(base)).ok) break; } catch {}
    if (Date.now() > deadline) throw Error('server startup timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
  const headers = { Authorization: `Bearer ${token}` };
  const api = async (path, body) => {
    const r = await fetch(`${base}${path}`, { headers: { ...headers, 'Content-Type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
    assert.equal(r.ok, true);
    return r.json();
  };
  const active = await api('/api/sessions');
  assert.equal(active.sessions.some(s => s.id === clearId), false);
  assert.equal(active.sessions.some(s => s.id === findingId), true);
  const archived = await api('/api/sessions?filter=archived');
  assert.equal(archived.sessions.some(s => s.id === clearId), true);
  const history = await api(`/api/sessions/${clearId}/history`);
  assert.equal(history.messages.length, 2);
  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require('@playwright/test'); } catch { playwright = require('/home/factory/development/tools/playwright/node_modules/@playwright/test'); }
  browser = await playwright.webkit.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('#tokenInput').fill(token);
  await page.locator('#loginBtn').click();
  await page.locator('#sessions:not(.hidden)').waitFor();
  await page.getByText('Synthetic actionable watchdog', { exact: true }).waitFor();
  assert.equal(await page.getByText('Synthetic all-clear watchdog', { exact: true }).count(), 0);
  await page.locator('#tabs .tab').filter({ hasText: 'Archived' }).click();
  await page.getByText('Synthetic all-clear watchdog', { exact: true }).waitFor();
  if (!process.env.CI) await page.screenshot({ path: '/tmp/box-watchdog-all-clear.png', fullPage: false });
  await api(`/api/sessions/${clearId}/archive`, { archived: false });
  assert.equal((await api('/api/sessions')).sessions.some(s => s.id === clearId), true, 'manual restore stays visible');
  console.log(JSON.stringify({ ok: true, screenshot: '/tmp/box-watchdog-all-clear.png', allClearArchived: true, actionableVisible: true, manualRestorePreserved: true }));

} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  await new Promise((r) => child.once('exit', r));
  rmSync(tempHome, { recursive: true, force: true });
}
