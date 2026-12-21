#!/usr/bin/env node
// Sessions recognised by their opening prompt stay out of All, and remain usable from Automated.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempHome = mkdtempSync(join(tmpdir(), 'box-auto-prompt-'));
const workspace = join(tempHome, 'workspace');
const project = join(tempHome, '.claude', 'projects', '-synthetic');
const state = join(tempHome, '.cc-mobile');
for (const d of [workspace, project, join(state, 'codex-messages'), join(tempHome, '.config', 'box')]) mkdirSync(d, { recursive: true });
const token = 'auto-prompt-test-token';
const uuid = (n) => `00000000-0000-4000-8000-0000000005${n}`;
const triage = uuid('01'), nightly = uuid('02'), human = uuid('03'), review = uuid('04');
const now = Date.now();
const at = (s) => new Date(now - 60_000 + s * 1000).toISOString();

function claudeSession(id, title, messages) {
  const rows = messages.map(([type, text], i) => ({ type, uuid: `${id}-${i}`, timestamp: at(i), message: type === 'user'
    ? { role: 'user', content: text } : { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } }));
  rows.push({ type: 'custom-title', customTitle: title, sessionId: id });
  writeFileSync(join(project, `${id}.jsonl`), rows.map((r) => JSON.stringify(r) + '\n').join(''));
}
claudeSession(triage, 'Triage: synthetic alarm', [
  ['user', '\n\n<pasted_content id="ab12">\nSYNTHETIC TRIAGE 1\nCheck the alarm.\n</pasted_content>'], ['assistant', 'Synthetic triage finished.'],
  ['user', 'Synthetic human follow-up'], ['assistant', 'Synthetic follow-up answer.'],
]);
claudeSession(nightly, 'Synthetic nightly run', [['user', 'SYNTHETIC NIGHTLY 1'], ['assistant', 'Done.']]);
claudeSession(human, 'Synthetic human chat', [['user', 'Why did SYNTHETIC TRIAGE 1 run?'], ['assistant', 'Because.']]);
writeFileSync(join(state, 'codex-sessions.json'), JSON.stringify({ sessions: { [review]: { id: review, agent: 'codex', title: 'Synthetic review', cwd: workspace, created: now, lastUsed: now } } }));
writeFileSync(join(state, 'codex-messages', `${review}.json`), JSON.stringify([{ role: 'user', parts: [{ t: 'text', text: 'SYNTHETIC REVIEW for today' }], ts: now }]));
writeFileSync(join(tempHome, '.config', 'cc-rc-sessions.tsv'), `synthetic-rc\t${workspace}\t${triage}\n`);
writeFileSync(join(tempHome, '.config', 'box', 'box.local.mjs'),
  "export const autoPrompts = [{ prefix: 'SYNTHETIC TRIAGE ', subcat: 'triage' }, { prefix: 'SYNTHETIC REVIEW ', subcat: 'review' }];\nexport const subLabels = { triage: 'Triage' };\n");

const port = await new Promise((done, reject) => {
  const server = createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port: p } = server.address(); server.close(() => done(p)); });
});
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env: {
  PATH: process.env.PATH, HOME: tempHome, PORT: String(port), CC_AUTH_TOKEN: token,
  CC_WORKSPACE: workspace, BOX_IGNORE_LOCAL_ENV: '1', BOX_HOST_SECRETS_FILE: '/dev/null',
  BOX_SKIP_META_PROBE: '1', BOX_TEAM: '0', LINEAR_LOCAL: 'off', AUTO_PROMPT_PREFIXES: 'nightly=SYNTHETIC NIGHTLY',
}, stdio: 'ignore' });
let browser;
try {
  const deadline = Date.now() + 20_000;
  while (true) {
    if (child.exitCode !== null) throw Error(`server exited: ${child.exitCode}`);
    try { if ((await fetch(base)).ok) break; } catch {}
    if (Date.now() > deadline) throw Error('server startup timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
  const list = async (filter) => {
    const r = await fetch(`${base}/api/sessions?filter=${filter}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.ok, true);
    return r.json();
  };
  const ids = (r) => r.sessions.map((s) => s.id).sort();
  const all = await list('all');
  assert.deepEqual(ids(all), [human]);
  assert.equal(all.counts.all, 1);
  assert.equal(all.counts.auto, 3);
  const auto = await list('auto');
  assert.deepEqual(ids(auto), [triage, nightly, review].sort());
  assert.deepEqual(Object.fromEntries(auto.sessions.map((s) => [s.id, s.subcat])), { [triage]: 'triage', [nightly]: 'nightly', [review]: 'review' });
  assert.deepEqual(ids(await list('auto:triage')), [triage]);
  const live = auto.sessions.find((s) => s.id === triage);
  assert.equal(live.live, true);
  assert.equal(live.status, 'live');

  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require('@playwright/test'); } catch { playwright = require('/home/factory/development/tools/playwright/node_modules/@playwright/test'); }
  browser = await playwright.webkit.launch({ headless: true });
  const shots = process.env.BOX_E2E_SHOTS;
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const page = await (await browser.newContext({ viewport })).newPage();
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.locator('#tokenInput').fill(token);
    await page.locator('#loginBtn').click();
    await page.locator('#sessions:not(.hidden)').waitFor();
    await page.getByText('Synthetic human chat', { exact: true }).first().waitFor();
    assert.equal(await page.getByText('Triage: synthetic alarm', { exact: true }).count(), 0);
    if (shots) await page.screenshot({ path: join(shots, `${name}-all.png`) });
    await page.locator('#tabs .tab').filter({ hasText: 'Automated' }).click();
    const card = page.getByText('Triage: synthetic alarm', { exact: true }).first();
    await card.waitFor();
    if (shots) await page.screenshot({ path: join(shots, `${name}-automated.png`) });
    await card.click();
    await page.locator('#messages').getByText('Synthetic follow-up answer.').waitFor();
    assert.equal(await page.locator('#input').isEnabled(), true, 'an automated session still accepts replies');
    if (shots) await page.screenshot({ path: join(shots, `${name}-open.png`) });
  }
  console.log('auto-prompt e2e: ok');
} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  if (child.exitCode === null) await new Promise((r) => child.once('exit', r));
  rmSync(tempHome, { recursive: true, force: true });
}
