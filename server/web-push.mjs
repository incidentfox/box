import { createCipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';

// RFC 8291 §3.4 and RFC 8188. One small, fixed-size final record per device.
// Only the subscription's browser can decrypt the routing metadata.
function decode(keys) {
  if (typeof keys?.p256dh !== 'string' || !/^[\w-]{87}$/.test(keys.p256dh) ||
      typeof keys.auth !== 'string' || !/^[\w-]{22}$/.test(keys.auth)) throw Error('Invalid push keys');
  const peer = Buffer.from(keys.p256dh, 'base64url');
  if (peer[0] !== 4) throw Error('Expected an uncompressed key');
  const ephemeral = createECDH('prime256v1');
  const local = ephemeral.generateKeys();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), peer, local]);
  const ikm = hkdfSync('sha256', ephemeral.computeSecret(peer), Buffer.from(keys.auth, 'base64url'), info, 32);
  return { local, ikm };
}

export function validKeys(keys) {
  try { decode(keys); return true; } catch { return false; }
}

export function encryptReply(keys, details) {
  const { local, ikm } = decode(keys);
  const salt = randomBytes(16);
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const record = Buffer.alloc(details.body ? 3072 : 256);
  const message = Buffer.from(JSON.stringify(details));
  if (message.length >= record.length) throw Error('Push details exceed record');
  message.copy(record);
  record[message.length] = 2;
  const header = Buffer.alloc(5);
  header.writeUInt32BE(4096);
  header[4] = local.length;
  return Buffer.concat([salt, header, local, cipher.update(record), cipher.final(), cipher.getAuthTag()]);
}
