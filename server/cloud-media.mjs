// Review media that lives in private S3 instead of on the box disk.
//
// `box-proof` uploads a file, verifies it by SHA-256 readback, and writes a sidecar at
// <root>/.box-media/<relative path>.json. The sidecar's existence is the routing rule:
// /api/raw answers with a short-lived presigned GET, so a chat link such as
// sandbox:/mnt/data/<name>.mp4 keeps playing after the local copy is gone.
//
// The signing key belongs to a read-only IAM user (s3:GetObject on box-media/* only). It
// is read from its own file at signing time and never enters process.env, so agent
// sessions the server starts do not inherit it.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

export const MEDIA_PREFIX = 'box-media/';
export const PRESIGN_SECONDS = 900;
const SIDECAR_DIR = '.box-media';
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
// RFC 3986 encoding as SigV4 requires: everything but unreserved characters.
const enc = (value) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function presignGetUrl({ bucket, key, region, accessKeyId, secretAccessKey, expires = PRESIGN_SECONDS, now = new Date(), host, query = {} }) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  host = host || `${bucket}.s3.${region}.amazonaws.com`;
  const path = '/' + key.split('/').map(enc).join('/');
  const params = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const canonical = ['GET', path, canonicalQuery, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let signingKey = hmac('AWS4' + secretAccessKey, day);
  for (const part of [region, 's3', 'aws4_request']) signingKey = hmac(signingKey, part);
  const signature = createHmac('sha256', signingKey).update(toSign).digest('hex');
  return `https://${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function readEnvFile(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

export function createCloudMedia({ root = '/mnt/data', readerFile, now = () => new Date() } = {}) {
  root = resolve(root);
  const sidecarRoot = join(root, SIDECAR_DIR);

  function sidecarPath(absPath) {
    const rel = relative(root, resolve(String(absPath || '')));
    if (!rel || rel.startsWith('..') || rel.split(sep).some((part) => part.startsWith('.'))) return '';
    return join(sidecarRoot, rel + '.json');
  }

  // The parsed sidecar, or null when the path is not cloud-backed.
  function lookup(absPath) {
    const file = sidecarPath(absPath);
    if (!file) return null;
    let entry;
    try { entry = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
    if (!entry || typeof entry !== 'object') return null;
    const { bucket, key, region, size } = entry;
    if (!BUCKET_RE.test(bucket || '') || !REGION_RE.test(region || '')) return null;
    if (typeof key !== 'string' || !key.startsWith(MEDIA_PREFIX) || key.includes('..') || key.length > 900) return null;
    if (!Number.isSafeInteger(size) || size <= 0) return null;
    let mtime = 0;
    try { mtime = statSync(file).mtimeMs; } catch {}
    return { ...entry, mtime };
  }

  function credentials() {
    if (!readerFile) return null;
    let env;
    try { env = readEnvFile(readerFile); } catch { return null; }
    const accessKeyId = env.BOX_MEDIA_AWS_ACCESS_KEY_ID, secretAccessKey = env.BOX_MEDIA_AWS_SECRET_ACCESS_KEY;
    return accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : null;
  }

  // Presigned GET for a cloud-backed path, or '' when there is no sidecar or no key.
  function signedUrl(absPath, { download = false, filename = '' } = {}) {
    const entry = lookup(absPath);
    const creds = entry && credentials();
    if (!creds) return '';
    const name = (filename || entry.key.split('/').pop()).replace(/["\\\r\n]/g, '_');
    const query = { 'response-content-disposition': `${download ? 'attachment' : 'inline'}; filename="${name}"` };
    if (typeof entry.content_type === 'string' && /^[a-z]+\/[a-z0-9.+-]+$/i.test(entry.content_type)) query['response-content-type'] = entry.content_type;
    return presignGetUrl({ bucket: entry.bucket, key: entry.key, region: entry.region, ...creds, now: now(), query });
  }

  return { root, sidecarPath, lookup, signedUrl, hasCredentials: () => !!credentials() };
}
