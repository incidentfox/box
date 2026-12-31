import { webkit, expect } from '@playwright/test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const origin = 'http://127.0.0.1:12345';
const keys = { auth: 'synthetic-secret', p256dh: 'synthetic-key' };
const browser = await webkit.launch();
async function exercise({ mobile = false, standalone = false, denied = false, previews = false, returning = false }) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: mobile ? { width: 375, height: 700 } : { width: 1280, height: 800 },
    ...(mobile && { isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile Safari/604.1' }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let enabled = returning;
  const actions = [];
  await page.routeWebSocket('**/*', () => {});
  await page.route('**/*', async route => {
    const req = route.request();
    const { origin: host, pathname } = new URL(req.url());
    if (host !== origin) return route.abort();
    if (pathname === '/api/reply-push') {
      assert.equal(req.method(), 'POST');
      assert.equal(req.headers().authorization, 'Bearer synthetic');
      const body = req.postDataJSON();
      actions.push(body.action);
      if (body.action !== 'status') {
        assert.deepEqual(body, { action: body.action, endpoint: 'https://web.push.apple.com/synthetic',
          ...(body.action === 'disable' ? {} : { keys }) });
        if (body.action !== 'refresh') enabled = body.action === 'enable';
      }
      return route.fulfill({ json: { enabled, previews: enabled && previews, publicKey: Buffer.alloc(65, 5).toString('base64url') } });
    }
    if (pathname === '/api/sessions') return route.fulfill({ json: {
      sessions: [], counts: { all: 0 }, defaultCwd: '/tmp', defaultAgent: 'codex',
    } });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: {} });
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!/^[a-zA-Z0-9_.-]+\.(js|html|css)$/.test(file)) return route.abort();
    await route.fulfill({ path: fileURLToPath(new URL('../public/' + file, import.meta.url)) });
  });
  await page.addInitScript(({ standalone, denied, returning, keys }) => {
    localStorage.setItem('cc_token', 'synthetic');
    Object.defineProperty(navigator, 'standalone', { value: standalone });
    Object.defineProperty(window, 'Notification', { value: { permission: denied ? 'denied' : returning ? 'granted' : 'default' } });
    Object.defineProperty(window, 'PushManager', { value: class {} });
    let sub = returning ? { endpoint: 'https://web.push.apple.com/synthetic', toJSON: () => ({ keys }) } : null;
    window.calls = [];
    const registration = {
      update: async () => {},
      pushManager: {
        getSubscription: async () => sub,
        subscribe: async options => {
          if (!options.userVisibleOnly || options.applicationServerKey.length !== 65) throw Error('bad key');
          window.calls.push('subscribe');
          return sub = { options, toJSON: () => ({ keys }), endpoint: 'https://web.push.apple.com/synthetic',
            unsubscribe: async () => { window.calls.push('unsubscribe'); sub = null; return true; } };
        },
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', { value: {
      getRegistration: async () => registration, register: async () => registration, controller: {},
      addEventListener(type, fn) { if (type === 'message') window.deliver = fn; },
    } });
  }, { standalone, denied, returning, keys });
  await page.goto(origin);
  if (returning) {
    await expect.poll(() => actions).toEqual(['refresh']);
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    await page.evaluate(() => {
      const source = navigator.serviceWorker.controller;
      const data = { type: 'box-open-reply', id: 'session-123' };
      window.deliver({ source: {}, data });
      window.deliver({ source, data: { ...data, id: '../invalid' } });
      if (location.pathname.includes('/sessions/')) throw Error('unexpected navigation');
      window.deliver({ source, data });
    });
    await expect(page).toHaveURL(origin + '/sessions/session-123/new-chat');
    assert.deepEqual(errors, []);
    await context.close();
    console.log('Box existing subscription upgrade and reply click OK');
    return;
  }
  if (!mobile) await page.evaluate(() => window.dispatchEvent(Object.assign(new Event('beforeinstallprompt'), {
    prompt: () => { window.prompted = true; }, userChoice: Promise.resolve({ outcome: 'accepted' }),
  })));
  await page.locator('#settingsBtn:visible, #sessionMenuBtn:visible').first().waitFor();
  if (await page.locator('#settingsBtn').isVisible()) await page.locator('#settingsBtn').click();
  else {
    await page.locator('#sessionMenuBtn').click();
    await page.getByText('Settings', { exact: true }).click();
  }
  await page.getByText('Install & notifications', { exact: true }).click();
  const status = page.locator('#replyStatus'), toggle = page.locator('#replyToggle');
  const hint = page.locator('#boxInstallHint');
  await expect(hint).toBeVisible();
  if (mobile && !standalone) {
    await expect(hint).toContainText('tap Share');
    await expect(status).toContainText('Home Screen');
    await expect(toggle).toBeHidden();
    assert.deepEqual(actions, []);
  } else if (denied) {
    await expect(status).toContainText('Allow notifications');
    await expect(toggle).toBeHidden();
    assert.deepEqual(actions, ['status']);
  } else {
    if (!mobile) {
      await page.locator('#boxInstall').click();
      assert.ok(await page.evaluate(() => window.prompted));
    }
    await expect(hint).toContainText('is installed');
    await expect(status).toHaveText('Off for this device.');
    assert.deepEqual(await page.evaluate(() => window.calls), []);
    assert.ok((await toggle.boundingBox()).height >= 44);
    await toggle.click();
    await expect(status).toHaveText('On for this device.');
    await expect(page.locator('#replyHint')).toContainText(previews ? 'lock screen' : 'stay hidden');
    await toggle.click();
    await expect(status).toHaveText('Off for this device.');
    assert.deepEqual(actions, ['status', 'enable', 'disable']);
    assert.deepEqual(await page.evaluate(() => window.calls), ['subscribe', 'unsubscribe']);
  }
  assert.ok(await page.locator('.deviceSettings').evaluate(el => el.scrollWidth <= el.clientWidth));
  if (standalone && !denied) {
    await toggle.click();
    await expect(status).toHaveText('On for this device.');
    await expect(page.locator('#replyHint')).toContainText(previews ? 'lock screen' : 'stay hidden');
    await page.locator('#deviceDone').click();
    await page.evaluate(() => logout());
    await expect.poll(() => actions.length).toBe(5);
    assert.deepEqual(actions.slice(3), ['enable', 'disable']);
    assert.deepEqual(await page.evaluate(() => window.calls.slice(2)), ['subscribe', 'unsubscribe']);
  } else await page.locator('#deviceDone').click();
  await page.evaluate(() => { CFG = { guest: true }; openAppSettings(); });
  await expect(page.getByText('Install & notifications', { exact: true })).toHaveCount(0);
  assert.deepEqual(errors, []);
  await context.close();
  console.log('Box device settings OK', { mobile, standalone, denied });
}
try {
  await exercise({ mobile: true, standalone: true, returning: true });
  await exercise({});
  await exercise({ previews: true });
  await exercise({ mobile: true, standalone: true, previews: true });
  await exercise({ mobile: true });
  await exercise({ mobile: true, standalone: true });
  await exercise({ mobile: true, standalone: true, denied: true });
} finally { await browser.close(); }
