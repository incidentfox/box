import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createReplyPush, shouldNotifyReply, pushDestination } from './reply-push.mjs';

const endpoint = 'https://web.push.apple.com/opaque';
const second = 'https://fcm.googleapis.com/fcm/send/opaque';
function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'test-replies-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, 'push.json');
  const sent = [];
  const options = {
    file, ownerToken: 'owner-token', validGoogleSession: () => false,
    send: async (...args) => { sent.push(args); return { status: 201 }; },
    ...overrides,
  };
  let push = createReplyPush(options);
  function request(action, target, token = options.ownerToken) {
    return push.manage({ body: { action, endpoint: target }, headers: { authorization: 'Bearer ' + token } }, {
      set: (name, value) => assert.deepEqual([name, value], ['Cache-Control', 'no-store']),
      json: data => data, sendStatus: status => status,
    });
  }
  return {
    request, sent, file, get push() { return push; },
    restart: extra => { push = createReplyPush({ ...options, ...extra }); },
  };
}

test('owner bearer required, endpoints strictly limited, preferences off by default', async t => {
  const f = fixture(t);
  assert.equal(f.request('enable', endpoint, 'guest'), 403);
  assert.equal(f.request('status', null, ''), 401);
  for (const bad of ['http://web.push.apple.com/a', 'https://127.0.0.1/a', 'https://web.push.apple.com.bad/a',
    'https://web.push.apple.com@localhost/a', 'https://a@web.push.apple.com/a',
    'https://web.push.apple.com:444/a', 'https://fcm.googleapis.com/other', endpoint + '?extra',
    endpoint + '#fragment', endpoint + 'x'.repeat(2048), null]) assert.equal(f.request('enable', bad), 400);
  assert.ok(pushDestination('https://updates.push.services.mozilla.com/wpush/v2/token'));
  await f.push.notify();
  assert.equal(f.sent.length, 0);
  assert.equal(existsSync(f.file), false);
  assert.equal(f.request('status').enabled, false);
});

test('signed empty push survives restart, duplicate enable is idempotent, disable stops delivery', async t => {
  const f = fixture(t);
  const { publicKey } = f.request('status');
  assert.equal(f.request('enable', endpoint).enabled, true);
  f.request('enable', endpoint);
  f.restart();
  assert.equal(f.request('status', endpoint).publicKey, publicKey);
  const raw = readFileSync(f.file, 'utf8');
  assert.ok(!raw.includes('owner-token'));
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  await f.push.notify();
  assert.equal(f.sent.length, 1);
  const [[url, options]] = f.sent;
  assert.equal(url, endpoint);
  assert.equal(options.redirect, 'error');
  assert.equal(options.method, 'POST');
  assert.equal(options.body, undefined);
  assert.equal(options.headers.TTL, '120');
  assert.ok(options.signal instanceof AbortSignal);
  const [, jwt, key] = /^vapid t=(.+), k=(.+)$/.exec(options.headers.Authorization);
  assert.equal(key, publicKey);
  const [header, payload, signature] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.aud, 'https://web.push.apple.com');
  assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'sub']);
  assert.ok(claims.exp * 1000 > Date.now());
  const vapid = createPublicKey(JSON.parse(raw).privateKey);
  const { x, y } = vapid.export({ format: 'jwk' });
  assert.deepEqual(Buffer.from(key, 'base64url'), Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]));
  assert.ok(verify('sha256', Buffer.from(header + '.' + payload), { key: vapid, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
  assert.equal(f.request('disable', endpoint).enabled, false);
  await f.push.notify();
  assert.equal(f.sent.length, 1);
});

test('omit the optional topic for Apple and keep collapsing queued FCM alerts', async t => {
  const f = fixture(t);
  f.request('enable', endpoint);
  f.request('enable', second);
  await f.push.notify();
  const headers = new Map(f.sent.map(([url, options]) => [url, new Headers(options.headers)]));
  assert.equal(headers.get(endpoint).has('topic'), false);
  assert.equal(headers.get(second).get('topic'), 'box-reply');
});

test('expired Google sessions and rotated owner credentials stop receiving alerts', async t => {
  let valid = true;
  const f = fixture(t, { validGoogleSession: hash => valid && hash === createHash('sha256').update('gs_mock').digest('hex') });
  f.request('enable', endpoint);
  assert.ok(f.request('enable', second, 'gs_mock').enabled);
  valid = false;
  f.restart({ ownerToken: 'rotated' });
  await f.push.notify();
  assert.equal(f.sent.length, 0);
  assert.equal(JSON.parse(readFileSync(f.file)).devices.length, 0);
});

test('provider errors isolated, expired devices pruned without racing re-registration', async t => {
  let finish, attempts = 0;
  const f = fixture(t, { send: async url => {
    if (url === second) throw new Error('connection failed');
    attempts++;
    return new Promise(resolve => { finish = () => resolve({ status: 410 }); });
  } });
  f.request('enable', endpoint);
  f.request('enable', second);
  const first = f.push.notify();
  await f.push.notify();
  assert.equal(attempts, 1);
  f.request('enable', endpoint);
  finish();
  await first;
  assert.equal(f.request('status', endpoint).enabled, true);
  const next = f.push.notify();
  finish();
  await next;
  assert.equal(f.request('status', endpoint).enabled, false);
  assert.equal(f.request('status', second).enabled, true);
});

test('only successful final personal text turns trigger alerts', () => {
  const check = (s, msg, text = 'done', personal = true) =>
    shouldNotifyReply({ sessionId: 'synthetic', queue: [], ...s }, msg, text, personal);
  assert.ok(check({}, {}));
  for (const session of [{ sessionId: null }, { lastTurnError: 'failed' }, { canceled: true }, { queue: [{}] }, { usageBlocked: true }])
    assert.equal(check(session, {}), false);
  for (const msg of [{ voiceOnly: true }, { mode: 'bash' }, { taskFinisherContinuation: true }])
    assert.equal(check({}, msg), false);
  assert.equal(check({}, {}, ''), false);
  assert.equal(check({}, {}, 'done', false), false);
});

test('service worker ignores push payload and click data, focuses an existing window or opens Box', async () => {
  const handlers = {}, windows = [], calls = [];
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    location: { origin: 'https://box.test' },
    registration: { showNotification: (title, options) => calls.push([title, options.body]) },
    clients: { matchAll: async () => windows, openWindow: path => calls.push(path) },
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const event = { data: 'ignore', notification: { data: 'ignore', close() {} }, waitUntil(p) { this.task = p; } };
  handlers.push(event); await event.task;
  handlers.notificationclick(event); await event.task;
  windows.push({ frameType: 'top-level', url: 'https://box.test/', focus: () => calls.push('focus') });
  handlers.notificationclick(event); await event.task;
  assert.deepEqual(calls, [['Box', 'A reply is ready. Open Box to read it.'], '/', 'focus']);
});
