#!/usr/bin/env node
// Automated turns render as one-line markers, tool steps hide behind a per-turn toggle,
// and "what the user said" surfaces (My messages, previews) only carry real messages.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEntry } from '../server/rc-engine.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ID = '00000000-0000-4000-8000-0000000000d1';
const TITLE = 'Synthetic review session';
const TOKEN = 'transcript-declutter-token';
const CONTINUE = "This is an automated message. Continue. If done already, run the command `bash ~/.cc-mobile/autocontinue-bin/stop.sh '" + ID + "'` to stop future automated continuation reminders and prevent going in a loop.";
let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 21, 9, 0, n++ * 20)).toISOString();
const user = (content, extra = {}) => ({ type: 'user', timestamp: at(), uuid: `u${n}`, message: { role: 'user', content }, ...extra });
const said = (text) => ({ type: 'assistant', timestamp: at(), uuid: `a${n}`, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tool = (id, name, input) => ({ type: 'assistant', timestamp: at(), uuid: `t${n}`, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id) => user([{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
const taskRow = user('<task-notification>\n<status>completed</status>\n<summary>Background command "Browser check" completed (exit code 0)</summary>\n</task-notification>', { origin: { kind: 'task-notification' } });
const rows = [
  user('Add a dark mode toggle and verify it.', { origin: { kind: 'human' } }),
  user([{ type: 'text', text: 'Base directory for this skill: /synthetic/skills/impeccable\n\n# body' }], { isMeta: true }),
  said('Finding the settings page.'),
  tool('t1', 'Grep', { pattern: 'Settings' }), result('t1'),
  tool('t2', 'Bash', { command: 'npm test', description: 'Run unit tests' }), result('t2'),
  said('Tests pass. Browser check started.'),
  user('<system-reminder>hook context</system-reminder>'),
  taskRow,
  said('Browser check passed.'),
  user(CONTINUE, { origin: { kind: 'human' } }),
  tool('t3', 'Bash', { command: 'git push', description: 'Push the branch' }), result('t3'),
  said('Pushed.'),
  user('<pasted_content id="p1">Pasted follow-up from a person.</pasted_content>', { origin: { kind: 'human' } }),
  said('Final answer.'),
  user(CONTINUE, { origin: { kind: 'human' } }),
  { type: 'custom-title', customTitle: TITLE, sessionId: ID },
];

// Live tail: the same rows reach the UI as markers or not at all.
assert.deepEqual(parseEntry(taskRow).map((e) => e.auto && e.auto.kind), ['task']);
assert.deepEqual(parseEntry(user('<system-reminder>x</system-reminder>')), []);
assert.deepEqual(parseEntry(rows[rows.length - 4]).map((e) => e.text), ['Pasted follow-up from a person.']);

const home = mkdtempSync(join(tmpdir(), 'box-declutter-e2e-'));
mkdirSync(join(home, '.claude', 'projects', '-synthetic'), { recursive: true });
mkdirSync(join(home, 'workspace'));
writeFileSync(join(home, '.claude', 'projects', '-synthetic', `${ID}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
const port = await new Promise((ok, no) => { const s = createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env: {
  PATH: process.env.PATH, HOME: home, PORT: String(port), CC_AUTH_TOKEN: TOKEN, CC_WORKSPACE: join(home, 'workspace'),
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
  const headers = { Authorization: `Bearer ${TOKEN}` };
  const mine = await (await fetch(`${base}/api/sessions/${ID}/user-messages`, { headers })).json();
  assert.deepEqual(mine.messages.map((m) => m.text), ['Add a dark mode toggle and verify it.', 'Pasted follow-up from a person.']);
  const list = await (await fetch(`${base}/api/sessions`, { headers })).json();
  const row = (list.sessions || list).find((s) => s.id === ID);
  assert.equal(row && row.preview, 'Final answer.', 'a trailing continuation reminder never becomes the preview');

  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require('@playwright/test'); } catch { playwright = require(join(process.env.HOME, 'development/tools/playwright/node_modules/@playwright/test')); }
  browser = await playwright.webkit.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  await page.goto(base, { waitUntil: 'networkidle' });
  await page.locator('#tokenInput').fill(TOKEN);
  await page.locator('#loginBtn').click();
  await page.locator('#sessions:not(.hidden)').waitFor();
  await page.getByText(TITLE, { exact: true }).first().click();
  await page.locator('#messages').getByText('Final answer.').waitFor();
  await page.waitForTimeout(300);
  const markers = await page.locator('.msg.autoTurn').allTextContents();
  assert.deepEqual(markers.map((t) => t.replace(/\d{1,2}:\d{2}.*$/, '').trim()),
    ['Skill loaded · impeccable', 'Background command "Browser check" completed (exit code 0)', 'Auto-continued', 'Auto-continued']);
  const bubbles = await page.locator('.msg.user:not(.autoTurn) .body').allTextContents();
  assert.deepEqual(bubbles.map((t) => t.trim()), ['Add a dark mode toggle and verify it.', 'Pasted follow-up from a person.']);
  assert.deepEqual(await page.locator('.stepsToggle').allTextContents(), ['›2 steps', '›1 step']);
  assert.equal(await page.locator('.toolchip:visible').count(), 0, 'tool steps start hidden');
  await page.locator('.stepsToggle').first().click();
  assert.equal(await page.locator('.toolchip:visible').count(), 2, 'one toggle opens only its own turn');
  await page.locator('.stepsToggle').first().click();
  await page.evaluate(() => toggleToolStepsPref());
  assert.equal(await page.locator('.toolchip:visible').count(), 3, 'the Settings switch shows every step');
  assert.equal(await page.locator('.stepsToggle:visible').count(), 0);
  console.log(JSON.stringify({ ok: true }));
} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  rmSync(home, { recursive: true, force: true });
}
