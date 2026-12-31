import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const endpoints = new Map([
  ['web.push.apple.com', '/'],
  ['fcm.googleapis.com', '/fcm/send/'],
  ['updates.push.services.mozilla.com', '/wpush/'],
]);
const digest = value => createHash('sha256').update(value).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export function pushDestination(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try {
    const url = new URL(endpoint);
    const prefix = endpoints.get(url.hostname);
    return !!prefix && url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      !url.hash && !url.search && url.href === endpoint &&
      url.pathname.startsWith(prefix) && url.pathname.length > prefix.length;
  } catch { return false; }
}

function newState() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url'),
    devices: [],
  };
}

function authorization(state, endpoint, contact) {
  const body = {
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: contact,
  };
  const token = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode(body);
  const signature = sign('sha256', Buffer.from(token), { key: state.privateKey, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + state.publicKey;
}

// Owner preferences are local to this Box. Never store the bearer or send chat
// identifiers/content to a push service. A zero-byte push wakes the worker.
export function createReplyPush({ file, ownerToken, validGoogleSession, send = fetch,
  contact = 'https://github.com/incidentfox/box' }) {
  const owner = digest(ownerToken);
  let state;
  const inFlight = new Set();
  const live = d => pushDestination(d.endpoint) && (d.session === owner || validGoogleSession(d.session));
  function save(next) {
    const tmp = file + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
    state = next;
  }
  function load(create) {
    if (state !== undefined) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(data.devices) || !data.publicKey || !data.privateKey) throw new Error('Invalid push state');
      state = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (create) save(newState());
    }
  }
  function manage(req, res) {
    res.set('Cache-Control', 'no-store');
    const { action, endpoint } = req.body || {};
    const bearer = req.headers.authorization;
    if (!bearer?.startsWith('Bearer ') || !bearer.slice(7)) return res.sendStatus(401);
    const session = digest(bearer.slice(7));
    if (session !== owner && !validGoogleSession(session)) return res.sendStatus(403);
    if (!['status', 'enable', 'disable'].includes(action) ||
        ((action !== 'status' || endpoint != null) && !pushDestination(endpoint))) return res.sendStatus(400);
    try {
      load(true);
      if (action !== 'status') {
        const devices = state.devices.filter(d => live(d) && d.endpoint !== endpoint);
        if (action === 'enable') {
          if (devices.length >= 32) return res.sendStatus(409);
          devices.push({ endpoint, session });
        }
        save({ ...state, devices });
      }
      return res.json({ publicKey: state.publicKey, enabled: state.devices.some(d => d.endpoint === endpoint && d.session === session) });
    } catch { return res.sendStatus(503); }
  }
  async function notify() {
    load(false);
    if (!state?.devices.length) return;
    const devices = state.devices.filter(live);
    if (devices.length !== state.devices.length) save({ ...state, devices });
    await Promise.allSettled(devices.map(async device => {
      const { endpoint } = device;
      // A burst of simultaneous replies needs just one generic alert per device.
      if (inFlight.has(endpoint)) return;
      inFlight.add(endpoint);
      try {
        const headers = { Authorization: authorization(state, endpoint, contact), TTL: '120' };
        // Apple rejects our optional collapse topic with BadWebPushTopic.
        if (new URL(endpoint).hostname !== 'web.push.apple.com') headers.Topic = 'box-reply';
        const response = await send(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers,
        });
        // Compare by identity so an old response cannot remove a re-enabled device.
        if ([404, 410].includes(response.status)) save({ ...state, devices: state.devices.filter(d => d !== device) });
        await response.body?.cancel();
      } finally {
        inFlight.delete(endpoint);
      }
    }));
  }
  return { manage, notify };
}

export function shouldNotifyReply(s, msg, text, personal) {
  return !!(personal && s.sessionId && text && !s.lastTurnError && !s.canceled && !s.usageBlocked &&
    !s.queue.length && !msg.voiceOnly && msg.mode !== 'bash' && !msg.taskFinisherContinuation);
}
