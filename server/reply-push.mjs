import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { encryptReply, validKeys } from './web-push.mjs';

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

function excerpt(value, limit) {
  const chars = Array.from(String(value || '').slice(0, 4096).replace(/[\s\x00-\x1f]+/g, ' ').trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
}

// Bind previews to the specific subscription and encryption key, even after a refresh.
export const previewId = device => digest(device.endpoint + '\n' + device.keys.p256dh);

export function replyPreview(title, text) {
  return { title: excerpt(title, 80) || 'Box', body: excerpt(text, 320) };
}

export function createReplyPush({ file, ownerToken, validGoogleSession, send = fetch, previewDevice = '',
  contact = 'https://github.com/incidentfox/box' }) {
  const owner = digest(ownerToken);
  const previews = device => !!device?.keys && !!previewDevice && previewId(device) === previewDevice;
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
    if (!['status', 'enable', 'disable', 'refresh'].includes(action) ||
        ((action !== 'status' || endpoint != null) && !pushDestination(endpoint))) return res.sendStatus(400);
    try {
      let keys;
      if (action === 'refresh' || (action === 'enable' && req.body.keys != null)) {
        if (!validKeys(req.body.keys)) return res.sendStatus(400);
        const { p256dh, auth } = req.body.keys;
        keys = { p256dh, auth };
      }
      load(action !== 'refresh');
      if (action === 'refresh') {
        // A stale tab or delayed refresh must never opt a device back in.
        const device = state?.devices.find(d => d.endpoint === endpoint && d.session === session);
        if (!device) return res.json({ enabled: false });
        if (device.keys?.p256dh !== keys.p256dh || device.keys?.auth !== keys.auth) {
          save({ ...state, devices: state.devices.map(d => d === device ? { ...d, keys } : d) });
        }
      } else if (action !== 'status') {
        const devices = state.devices.filter(d => live(d) && d.endpoint !== endpoint);
        if (action === 'enable') {
          if (devices.length >= 32) return res.sendStatus(409);
          devices.push({ endpoint, session, keys });
        }
        save({ ...state, devices });
      }
      const device = state.devices.find(d => d.endpoint === endpoint && d.session === session);
      return res.json({ publicKey: state.publicKey, enabled: !!device, previews: previews(device) });
    } catch { return res.sendStatus(503); }
  }
  async function notify(details, getPreview) {
    load(false);
    if (!state?.devices.length) return;
    const devices = state.devices.filter(live);
    if (devices.length !== state.devices.length) save({ ...state, devices });
    await Promise.allSettled(devices.map(async device => {
      const { endpoint } = device;
      const rich = device.keys && details;
      const key = rich ? JSON.stringify([endpoint, details.id]) : endpoint;
      if (inFlight.has(key)) return;
      inFlight.add(key);
      try {
        const headers = { Authorization: authorization(state, endpoint, contact), TTL: '120' };
        let body;
        if (rich) {
          let preview;
          if (previews(device) && getPreview) {
            try { preview = getPreview(); } catch { /* deliver metadata if title lookup fails */ }
          }
          body = encryptReply(device.keys, preview?.body ? { ...details, ...preview } : details);
          headers['Content-Encoding'] = 'aes128gcm';
          headers['Content-Type'] = 'application/octet-stream';
        } else if (new URL(endpoint).hostname !== 'web.push.apple.com') {
          // Apple rejects our optional collapse topic with BadWebPushTopic.
          headers.Topic = 'box-reply';
        }
        const response = await send(endpoint, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers, body,
        });
        // Compare by identity so an old response cannot remove a re-enabled device.
        if ([404, 410].includes(response.status)) save({ ...state, devices: state.devices.filter(d => d !== device) });
        await response.body?.cancel();
      } finally {
        inFlight.delete(key);
      }
    }));
  }
  return { manage, notify };
}

export function shouldNotifyReply(s, msg, text, personal) {
  return !!(personal && s.sessionId && text && !s.lastTurnError && !s.canceled && !s.usageBlocked &&
    !s.queue.length && !msg.voiceOnly && msg.mode !== 'bash' && !msg.taskFinisherContinuation);
}

// Default payload contains only metadata.
export function replyDetails(id, agent, ms, text) {
  if (typeof id !== 'string' || !/^[\w-]{6,96}$/.test(id)) return null;
  text = text.slice(-64000);
  const files = new Set();
  const report = /(?:^|[\s(])(?:sandbox:)?\/mnt\/data\/reports\/\d{8}-[\w-]+\.html(?=$|[\s).,])/.test(text);
  let pull = false;
  for (const [, url] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:sandbox:)?\/mnt\/data\/reports\/\d{8}-[\w-]+\.html$/.test(url)) continue;
    else if (/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(url)) pull = true;
    else if (/^(?:sandbox:)?\/mnt\/data\//.test(url)) files.add(url);
  }
  return {
    id, agent: ['claude', 'codex', 'gemini', 'agy', 'deepseek', 'mac', 'experiential'].includes(agent) ? agent : 'box',
    seconds: Math.max(1, Math.round(ms / 1000)), report, pull, files: files.size,
    question: /\?\s*$/.test(text), words: text.match(/\S+/g)?.length || 0,
  };
}
