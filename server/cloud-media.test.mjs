import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCloudMedia, presignGetUrl } from './cloud-media.mjs';

// AWS's published SigV4 query-string example (S3 docs, "presigned URL" walkthrough).
assert.equal(presignGetUrl({
  bucket: 'examplebucket', key: 'test.txt', region: 'us-east-1', host: 'examplebucket.s3.amazonaws.com',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  expires: 86400, now: new Date('2013-05-24T00:00:00Z'),
}).split('X-Amz-Signature=')[1], 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');

const tmp = mkdtempSync(join(tmpdir(), 'box-cloud-media-'));
const root = join(tmp, 'data');
const secret = 'synthetic-secret-key-for-tests';
const readerFile = join(tmp, 'reader.env');
writeFileSync(readerFile, `BOX_MEDIA_AWS_ACCESS_KEY_ID=AKIASYNTHETIC\nBOX_MEDIA_AWS_SECRET_ACCESS_KEY=${secret}\n`, { mode: 0o600 });
const sidecar = (rel, entry) => {
  const file = join(root, '.box-media', rel + '.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(entry));
};
const good = { bucket: 'synthetic-bucket', region: 'us-west-2', key: 'box-media/demo-abc-tour.mp4', size: 1234, sha256: 'a'.repeat(64), content_type: 'video/mp4' };
sidecar('demo-abc-tour.mp4', good);
sidecar('nested/clip.mp4', { ...good, key: 'box-media/nested/clip.mp4' });
sidecar('bad-key.mp4', { ...good, key: 'other/secret.mp4' });
sidecar('bad-traversal.mp4', { ...good, key: 'box-media/../x.mp4' });
mkdirSync(join(root, 'local'), { recursive: true });
writeFileSync(join(root, 'local', 'disk.txt'), 'served from disk');

const media = createCloudMedia({ root, readerFile, now: () => new Date('2026-12-22T00:00:00Z') });
assert.equal(media.lookup(join(root, 'demo-abc-tour.mp4')).size, 1234);
assert.equal(media.lookup(join(root, 'nested/clip.mp4')).key, 'box-media/nested/clip.mp4');
assert.equal(media.lookup(join(root, 'bad-key.mp4')), null, 'keys outside box-media/ are refused');
assert.equal(media.lookup(join(root, 'bad-traversal.mp4')), null);
assert.equal(media.lookup(join(root, '.box-media', 'demo-abc-tour.mp4.json')), null, 'hidden paths never route');
assert.equal(media.lookup(join(root, '..', 'demo-abc-tour.mp4')), null, 'paths outside the root never route');
assert.equal(media.lookup(join(root, 'local', 'disk.txt')), null);

const url = new URL(media.signedUrl(join(root, 'demo-abc-tour.mp4')));
assert.equal(url.host, 'synthetic-bucket.s3.us-west-2.amazonaws.com');
assert.equal(url.pathname, '/box-media/demo-abc-tour.mp4');
assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKIASYNTHETIC/20261222/us-west-2/s3/aws4_request');
assert.equal(url.searchParams.get('response-content-disposition'), 'inline; filename="demo-abc-tour.mp4"');
assert.equal(url.searchParams.get('response-content-type'), 'video/mp4');
assert.ok(!url.href.includes(secret), 'the URL carries a signature, never the secret');
assert.match(new URL(media.signedUrl(join(root, 'demo-abc-tour.mp4'), { download: true })).searchParams.get('response-content-disposition'), /^attachment;/);
assert.equal(createCloudMedia({ root, readerFile: join(tmp, 'missing.env') }).signedUrl(join(root, 'demo-abc-tour.mp4')), '');

// The real server: sidecar paths redirect, other files keep coming from disk.
const port = await new Promise((done, fail) => {
  const s = createServer(); s.once('error', fail);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});
const token = 'cloud-media-test-token';
const home = join(tmp, 'home');
mkdirSync(join(home, 'workspace'), { recursive: true });
const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, ['server/index.mjs'], {
  cwd: serverRoot,
  env: {
    PATH: process.env.PATH, HOME: home, PORT: String(port), CC_AUTH_TOKEN: token, CC_WORKSPACE: join(home, 'workspace'),
    BOX_IGNORE_LOCAL_ENV: '1', BOX_HOST_SECRETS_FILE: '/dev/null', BOX_SKIP_META_PROBE: '1', BOX_TEAM: '0', LINEAR_LOCAL: 'off',
    BOX_MEDIA_ROOT: root, BOX_MEDIA_READER_FILE: readerFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', (d) => { logs += d; });
child.stderr.on('data', (d) => { logs += d; });
const base = `http://127.0.0.1:${port}`;
const auth = { Authorization: `Bearer ${token}` };
const raw = (path, extra = '') => `${base}/api/raw?path=${encodeURIComponent(path)}${extra}`;
try {
  const deadline = Date.now() + 30000;
  for (;;) {
    try { if ((await fetch(`${base}/api/config`, { headers: auth })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error('server did not start: ' + logs.slice(-500));
    await new Promise((r) => setTimeout(r, 200));
  }
  const redirect = await fetch(raw(join(root, 'demo-abc-tour.mp4')), { headers: auth, redirect: 'manual' });
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.get('location'));
  assert.equal(location.host, 'synthetic-bucket.s3.us-west-2.amazonaws.com');
  assert.equal(location.searchParams.get('X-Amz-Expires'), '900');
  assert.equal(redirect.headers.get('cache-control'), 'private, no-store');
  const download = await fetch(raw(join(root, 'demo-abc-tour.mp4'), '&dl=1'), { headers: auth, redirect: 'manual' });
  assert.match(new URL(download.headers.get('location')).searchParams.get('response-content-disposition'), /^attachment;/);
  const head = await fetch(raw(join(root, 'demo-abc-tour.mp4')), { method: 'HEAD', headers: auth, redirect: 'manual' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1234');
  assert.equal((await fetch(raw(join(root, 'demo-abc-tour.mp4')), { redirect: 'manual' })).status, 401, 'auth still required');
  const disk = await fetch(raw(join(root, 'local', 'disk.txt')), { headers: auth, redirect: 'manual' });
  assert.equal(disk.status, 200);
  assert.equal(await disk.text(), 'served from disk');
  assert.equal((await fetch(raw(join(root, 'bad-key.mp4')), { headers: auth, redirect: 'manual' })).status, 404);
  const resolved = await (await fetch(`${base}/api/resolve-paths`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: [join(root, 'demo-abc-tour.mp4'), join(root, 'gone.mp4')] }),
  })).json();
  assert.equal(resolved.results[join(root, 'demo-abc-tour.mp4')].found, true, 'chat links to cloud media still resolve');
  assert.equal(resolved.results[join(root, 'gone.mp4')].found, false);
  assert.ok(!logs.includes(secret), 'server logs never contain the signing secret');
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => { if (child.exitCode != null) r(); child.once('close', r); setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000).unref(); });
  rmSync(tmp, { recursive: true, force: true });
}
console.log('cloud media tests passed');
