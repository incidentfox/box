#!/usr/bin/env node
// A box-secret link in a reply becomes a card; the value goes to its destination and never
// into the page, the transcript, the server's state or its output.
// SHOTS=dir also saves screenshots of each state.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ID = '00000000-0000-4000-8000-0000000000e7';
const TITLE = 'Synthetic key hand-off';
const TOKEN = 'secret-request-token';
const VALUE = 'synthetic0value0synthetic0value0';
const home = mkdtempSync(join(tmpdir(), 'box-secret-e2e-'));
mkdirSync(join(home, 'workspace'));
mkdirSync(join(home, '.cc-mobile'));
const cli = (...args) => execFileSync(process.execPath, [join(ROOT, 'bin/box-secret'), ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' }).trim();
const port = await new Promise((ok, no) => { const s = createServer(); s.once('error', no); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const base = `http://127.0.0.1:${port}`;
writeFileSync(join(home, '.cc-mobile', 'url.txt'), `${base}\n`);
const links = [
  cli('request', 'Example API token', '--file', 'token-desktop', '--length', '32'),
  cli('request', 'Example app keys', '--file', 'keys', '--text', 'CLIENT_ID=Client ID', '--field', 'CLIENT_SECRET=Client secret'),
  cli('request', 'Example phone token', '--file', 'token-phone', '--length', '32'),
];
const ids = links.map((l) => /\/secret\/([0-9a-f]{24})\)$/.exec(l)[1]);
const project = join(home, '.claude', 'projects', '-synthetic');
mkdirSync(project, { recursive: true });
const ts = '2026-12-24T09:00:00.000Z';
const transcript = join(project, `${ID}.jsonl`);
writeFileSync(transcript, [
  { type: 'user', timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: 'Set up the example service.' } },
  { type: 'assistant', timestamp: ts, message: { role: 'assistant', content: [{ type: 'text', text: `Ready for these:\n\n${links.join('\n\n')}\n\n[Unknown](/secret/${'0'.repeat(24)})` }] } },
  { type: 'custom-title', customTitle: TITLE, sessionId: ID },
].map((r) => JSON.stringify(r)).join('\n') + '\n');

const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env: {
  PATH: process.env.PATH, HOME: home, PORT: String(port), CC_AUTH_TOKEN: TOKEN, CC_WORKSPACE: join(home, 'workspace'),
  BOX_IGNORE_LOCAL_ENV: '1', BOX_HOST_SECRETS_FILE: '/dev/null', BOX_SKIP_META_PROBE: '1', BOX_TEAM: '0', LINEAR_LOCAL: 'off',
}, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
child.stdout.on('data', (d) => { output += d; });
child.stderr.on('data', (d) => { output += d; });
let browser;
try {
  for (let i = 0; ; i++) {
    if (child.exitCode !== null) throw Error(`server exited: ${child.exitCode}\n${output}`);
    try { if ((await fetch(base)).ok) break; } catch {}
    if (i > 200) throw Error('server startup timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await fetch(`${base}/api/secret-requests/${ids[0]}`)).status, 401);
  assert.equal((await fetch(`${base}/api/secret-requests/${ids[0]}`, { method: 'POST' })).status, 401);

  const require = createRequire(import.meta.url);
  let playwright;
  try { playwright = require('@playwright/test'); } catch { playwright = require(join(process.env.HOME, 'development/tools/playwright/node_modules/@playwright/test')); }
  browser = await playwright.webkit.launch({ headless: true });
  const login = async (page) => { await page.locator('#tokenInput').fill(TOKEN); await page.locator('#loginBtn').click(); };
  for (const [name, viewport, n, colorScheme] of [['desktop', { width: 1440, height: 900 }, 0, 'light'], ['phone', { width: 390, height: 844 }, 2, 'dark']]) {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2, colorScheme });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => console.error('page error:', e.message));
    const shot = (state) => process.env.SHOTS && page.screenshot({ path: join(process.env.SHOTS, `${name}-${state}.png`) });
    await page.goto(base, { waitUntil: 'networkidle' });
    await login(page);
    await page.locator('#sessions:not(.hidden)').waitFor();
    await page.getByText(TITLE, { exact: true }).first().click();
    const card = page.locator(`.secretCard[data-secret="${ids[n]}"]`);
    await card.getByRole('button').waitFor();
    await page.locator('.secretCard').last().getByText('Unavailable').waitFor();
    const box = await card.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'card fits the viewport');
    await shot('card');

    await card.getByRole('button').click();
    const input = page.locator('.secretInput');
    // Hidden without being a password box, so a phone's password manager stays out of it.
    const masking = () => input.evaluate((el) => getComputedStyle(el).webkitTextSecurity);
    assert.equal(await page.locator('#sheetInner input[type=password]').count(), 0);
    assert.equal(await masking(), 'disc');
    await input.fill('too-short');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('alert').getByText('should be 32 characters. This is 9.').waitFor();
    await shot('wrong-length');
    // A stray tap beside the sheet keeps what was typed. Dismissing it drops it.
    await page.locator('#sheet').click({ position: { x: 5, y: 5 } });
    assert.equal(await input.inputValue(), 'too-short');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.querySelector('.secretInput').value), '');

    await card.getByRole('button').click();
    await input.fill(VALUE);
    await shot('filled');
    if (name === 'phone') {
      // With the keyboard up the sheet is short. A tap on Save closes the keyboard, and the
      // sheet must not move away under the finger: that tap used to close it and lose the value.
      await page.evaluate(() => document.documentElement.style.setProperty('--app-h', '480px'));
      const at = await page.getByRole('button', { name: 'Save', exact: true }).boundingBox();
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      await page.mouse.down();
      await page.evaluate(() => document.activeElement.blur());
      await page.waitForTimeout(80);
      await page.mouse.up();
      await card.getByText('Saved', { exact: true }).waitFor();
      assert.equal(readFileSync(join(home, '.config/box/secrets', `token-${name}`), 'utf8'), VALUE);
      await page.close();
      continue;
    }
    await page.getByText('Show', { exact: true }).click();
    assert.equal(await masking(), 'none');
    await input.press('Enter');
    await card.getByText('Saved', { exact: true }).waitFor();
    await page.waitForTimeout(400);
    await shot('saved');
    assert.ok(!(await page.evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input')].map((i) => i.value))).includes(VALUE));
    assert.equal(readFileSync(join(home, '.config/box/secrets', `token-${name}`), 'utf8'), VALUE);
    assert.equal(cli('wait', ids[n]), 'saved');
    await page.close();
  }

  // The same link opened on its own, after signing in, with two values.
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(10000);
  await page.goto(`${base}/secret/${ids[1]}`);
  await login(page);
  await page.getByLabel('Client ID').fill('id-1');
  assert.deepEqual(await page.locator('.secretInput').evaluateAll((all) => all.map((el) => getComputedStyle(el).webkitTextSecurity)), ['none', 'disc']);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Client secret is empty').waitFor();
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'phone-two-values.png') });
  await page.getByLabel('Client secret').fill(VALUE);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.locator('#toast').getByText('Saved').waitFor();
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.config/box/secrets/keys'), 'utf8')), { CLIENT_ID: 'id-1', CLIENT_SECRET: VALUE });

  assert.ok(!output.includes(VALUE), 'server output holds no value');
  const leaks = execFileSync('sh', ['-c', `grep -rl ${VALUE} "$1" || true`, 'sh', home], { encoding: 'utf8' }).trim().split('\n').filter((f) => !f.includes('/.config/box/secrets/'));
  assert.deepEqual(leaks, [], 'the value exists only at its destination');
  assert.ok(existsSync(transcript));
  console.log(JSON.stringify({ ok: true }));
} finally {
  await browser?.close().catch(() => {});
  child.kill('SIGTERM');
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
