import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, createHmac, createDecipheriv, randomBytes, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { noteDetails, previewId, replyPreview, createReplyPush, replyDetails, shouldNotifyReply, pushDestination } from './reply-push.mjs';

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
  function request(action, target, token = options.ownerToken, keys) {
    return push.manage({ body: { action, endpoint: target, keys }, headers: { authorization: 'Bearer ' + token } }, {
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

test('service worker ignores malformed push payload and click data, focuses an existing window or opens Box', async () => {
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

function subscription() {
  const client = createECDH('prime256v1');
  const peer = client.generateKeys();
  const auth = randomBytes(16);
  const keys = { auth: auth.toString('base64url'), p256dh: peer.toString('base64url') };
  function read(body) {
    // Browser side of RFC 8291, using the one-block HMAC derivations independently.
    const mac = (key, ...parts) => parts.reduce((h, part) => h.update(part), createHmac('sha256', key)).digest();
    assert.equal(body.readUInt32BE(16), 4096);
    assert.equal(body[20], 65);
    const sender = body.subarray(21, 86);
    const prkKey = mac(auth, client.computeSecret(sender));
    const ikm = mac(prkKey, 'WebPush: info\0', peer, sender, Buffer.of(1));
    const prk = mac(body.subarray(0, 16), ikm);
    const derive = (label, n) => mac(prk, 'Content-Encoding: ' + label + '\0', Buffer.of(1)).subarray(0, n);
    const decipher = createDecipheriv('aes-128-gcm', derive('aes128gcm', 16), derive('nonce', 12));
    decipher.setAuthTag(body.subarray(-16));
    const clear = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
    let end = clear.length - 1;
    while (clear[end] === 0) end--;
    assert.equal(clear[end], 2);
    return JSON.parse(clear.subarray(0, end));
  }
  return { keys, read };
}

test('refresh only upgrades a matching opted-in device and cannot revive disabled alerts', async t => {
  const f = fixture(t, { validGoogleSession: hash => hash === createHash('sha256').update('gs_test').digest('hex') });
  const { keys } = subscription();
  const refresh = token => f.request('refresh', endpoint, token, keys);
  assert.equal(refresh().enabled, false);
  assert.equal(existsSync(f.file), false);
  assert.equal(f.request('enable', endpoint, undefined, { ...keys, p256dh: 'invalid' }), 400);
  f.request('enable', endpoint);
  assert.equal(refresh('gs_test').enabled, false);
  assert.equal(refresh('guest'), 403);
  assert.equal(f.request('refresh', endpoint), 400);
  assert.equal(refresh().enabled, true);
  f.restart();
  await f.push.notify(replyDetails('session-1', 'codex', 510, 'Hello'));
  assert.ok(f.sent[0][1].body);
  f.request('disable', endpoint);
  assert.equal(refresh().enabled, false);
  await f.push.notify();
  assert.equal(f.sent.length, 1);
});

test('encrypted metadata reaches the right device for simultaneous chats, without raw content', async t => {
  const f = fixture(t);
  const phone = subscription(), desktop = subscription();
  f.request('enable', endpoint, undefined, { ...phone.keys, excess: 'private' });
  f.request('enable', second, undefined, desktop.keys);
  assert.ok(!readFileSync(f.file, 'utf8').includes('excess'));
  const details = replyDetails('session-1', 'codex', 128000,
    'Private [title](/mnt/data/reports/20261230-private.html) [a](/mnt/data/private) [b](/mnt/data/private) [c](https://github.com/org/project/pull/7) Ready?');
  assert.deepEqual(details, { id: 'session-1', agent: 'codex', seconds: 128, report: true, pull: true, files: 1, question: true, words: 6 });
  assert.equal(replyDetails('/bad', 'codex', 1, ''), null);
  const other = replyDetails('session-2', 'unknown', 0, '/mnt/data/reports/20261230-review.html');
  assert.equal(other.report, true);
  assert.equal(other.agent, 'box');
  await Promise.all([f.push.notify(details), f.push.notify(other)]);
  assert.equal(f.sent.length, 4);
  const received = new Map([[phone, []], [desktop, []]]);
  for (const [url, { body, headers }] of f.sent) {
    assert.equal(headers['Content-Encoding'], 'aes128gcm');
    assert.equal(headers.Topic, undefined);
    assert.equal(body.length, 358);
    assert.ok(!body.includes('session-'));
    const device = url === endpoint ? phone : desktop;
    received.get(device).push(device.read(body));
    assert.throws(() => (url === endpoint ? desktop : phone).read(body));
  }
  for (const replies of received.values()) assert.deepEqual(new Set(replies), new Set([details, other]));
});

test('only the selected subscription gets bounded previews, and rotating its key revokes them', async t => {
  const phone = subscription(), desktop = subscription();
  const f = fixture(t, { previewDevice: previewId({ endpoint, keys: phone.keys }) });
  assert.equal(f.request('enable', endpoint, undefined, phone.keys).previews, true);
  assert.equal(f.request('enable', second, undefined, desktop.keys).previews, false);
  const details = replyDetails('session-1', 'claude', 3000, 'Done');
  const preview = replyPreview('Weekend hike', '🌲'.repeat(500));
  assert.equal(preview.body, '🌲'.repeat(319) + '…');
  await f.push.notify(details, () => preview);
  assert.deepEqual(phone.read(f.sent[0][1].body), { ...details, ...preview });
  assert.ok(f.sent[0][1].body.length < 4096);
  assert.deepEqual(desktop.read(f.sent[1][1].body), details);
  assert.equal(f.request('refresh', endpoint, undefined, desktop.keys).previews, false);
  let read = false;
  await f.push.notify(details, () => { read = true; return preview; });
  assert.equal(read, false);
});

test('reply alerts show previews or known labels and click through to a local session', async () => {
  const handlers = {}, windows = [], actions = [];
  let shown;
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    location: { origin: 'https://box.test' },
    registration: { showNotification: (title, options) => { shown = { title, ...options }; } },
    clients: { matchAll: async () => windows, openWindow: path => actions.push(path) },
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const fire = async (type, props) => {
    let task;
    handlers[type]({ ...props, waitUntil(p) { task = p; } });
    await task;
  };
  const data = { agent: 'codex', id: 'session-1', seconds: 128, files: 2, report: true, title: 'private', url: 'https://other.test' };
  await fire('push', { data: { json: () => data } });
  assert.equal(shown.title, 'Codex replied in 2m 8s');
  assert.equal(shown.body, 'Report ready · 2 files · Tap to open chat');
  assert.ok(!JSON.stringify(shown).includes('private'));
  await fire('push', { data: { json: () => ({ ...data, ...replyPreview('Weekend hike', 'The trail is open.') }) } });
  assert.equal(shown.title, 'Weekend hike');
  assert.equal(shown.body, 'The trail is open.');
  assert.equal(shown.tag, 'box-reply-session-1');
  const click = () => fire('notificationclick', { notification: { ...shown, close() {} } });
  await click();
  windows.push({ frameType: 'top-level', url: 'https://box.test/', postMessage: msg => actions.push({ ...msg }), focus: () => actions.push('focus') });
  await click();
  assert.deepEqual(actions, ['/sessions/session-1', { type: 'box-open-reply', id: 'session-1' }, 'focus']);
  await fire('push', { data: { json: () => ({ ...data, id: 'https://other.test' }) } });
  assert.equal(shown.tag, 'box-reply');
  assert.equal(shown.data, undefined);
});

test('a note reports delivery, waits for a sleeping phone and keeps its text to the trusted device', async t => {
  const phone = subscription(), desktop = subscription();
  let status = 201;
  const sent = [];
  const f = fixture(t, { previewDevice: previewId({ endpoint, keys: phone.keys }),
    send: async (...args) => { sent.push(args); return { status }; } });
  const details = noteDetails({ id: 'session-1', title: 'Acme', text: 'OK to resend?', question: true });
  assert.equal(await f.push.note(details), 0);
  f.request('enable', endpoint, undefined, phone.keys);
  f.request('enable', second, undefined, desktop.keys);
  assert.equal(await f.push.note(details), 2);
  assert.equal(sent[0][1].headers.TTL, '86400');
  assert.equal(phone.read(sent[0][1].body).body, 'OK to resend?');
  assert.ok(!JSON.stringify(desktop.read(sent[1][1].body)).includes('resend'));
  status = 500;
  assert.equal(await f.push.note(details), 0);
  status = 410;
  assert.equal(await f.push.note(details), 0);
  assert.equal(f.request('status', endpoint).enabled, false);
  assert.equal(noteDetails({ id: '../bad', text: 'x' }), null);
  assert.equal(noteDetails({ text: ' ' }), null);
  assert.equal(noteDetails({ text: 'x' }).title, 'Box');
});

test('notes show with or without a chat and do not share the reply tag', async () => {
  const handlers = {}; let shown, opened;
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; }, location: { origin: 'https://box.test' },
    registration: { showNotification: (title, options) => { shown = { title, ...options }; } },
    clients: { matchAll: async () => [], openWindow: path => { opened = path; } },
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), { self, URL });
  const show = async details => {
    let task; const waitUntil = p => { task = p; };
    handlers.push({ data: { json: () => details }, waitUntil }); await task;
    handlers.notificationclick({ notification: { ...shown, close() {} }, waitUntil }); await task;
  };
  await show(noteDetails({ id: 'session-1', title: 'Acme', text: 'OK to resend?' }));
  assert.deepEqual([shown.title, shown.body, shown.tag, opened], ['Acme', 'OK to resend?', 'box-note-session-1', '/sessions/session-1']);
  await show(noteDetails({ text: 'Someone emailed.' }));
  assert.deepEqual([shown.title, shown.body, shown.tag, opened], ['Box', 'Someone emailed.', undefined, '/']);
});
