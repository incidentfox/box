import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretRequests } from './secret-requests.mjs';

const home = mkdtempSync(join(tmpdir(), 'box-secret-'));
const stateDir = join(home, 'state'), secretDir = join(home, 'secrets'), bin = join(home, 'bin');
const oldPath = process.env.PATH;
process.env.BOX_HOST_SECRETS_FILE = join(home, 'host.env');
try {
  // A stand-in for the AWS command: stores what it reads and records its arguments.
  mkdirSync(bin);
  writeFileSync(join(home, 'vault'), 'paste-here');
  writeFileSync(join(home, 'host.env'), 'OTHER=1\nAWS_ACCESS_KEY_ID=host-id\nAWS_SECRET_ACCESS_KEY="host-key"\n');
  writeFileSync(join(bin, 'aws'), `#!/bin/sh
echo "$@" >> ${home}/args
[ "$AWS_ACCESS_KEY_ID/$AWS_SECRET_ACCESS_KEY" = "host-id/host-key" ] || exit 9
case "$2" in
  get-secret-value) case "$*" in *missing*) echo "An error occurred (ResourceNotFoundException) when calling x: SECRET-ECHO" >&2; exit 254;; esac; cat ${home}/vault; echo;;
  put-secret-value) cat /dev/stdin > ${home}/vault; echo v2;;
esac
`);
  chmodSync(join(bin, 'aws'), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
  let clock = 1000;
  const store = createSecretRequests({ stateDir, secretDir, now: () => clock });
  const aws = { kind: 'aws', name: 'app/example', region: 'us-west-2' };

  // AWS: length check, surrounding whitespace removed, written over stdin, single use.
  const token = 'a1'.repeat(16);
  const r = await store.create({ label: 'Example token', fields: [{ key: '', label: 'Example token', length: 32 }], to: aws });
  assert.equal(r.status, 'waiting');
  assert.equal(r.destination, 'AWS · app/example');
  await assert.rejects(store.save(r.id, ['short']), /should be 32 characters. This is 5./);
  await assert.rejects(store.save(r.id, ['  ']), /is empty/);
  assert.equal((await store.save(r.id, [` ${token}\n`])).status, 'saved');
  assert.equal(readFileSync(join(home, 'vault'), 'utf8'), token);
  await assert.rejects(store.save(r.id, [token]), /Already saved/);
  assert.ok(!readFileSync(join(home, 'args'), 'utf8').includes(token), 'value never reaches a command line');
  for (const f of readdirSync(join(stateDir, 'secret-requests'))) assert.ok(!readFileSync(join(stateDir, 'secret-requests', f), 'utf8').includes(token));

  assert.notEqual(process.env.AWS_ACCESS_KEY_ID, 'host-id', 'host keys stay out of this process');

  // A destination that holds a real value is refused unless the request says so.
  await assert.rejects(store.create({ label: 'Again', to: aws }), /already has a value/);
  const again = await store.create({ label: 'Again', to: aws, replace: true });
  assert.equal(again.replace, true);
  await store.save(again.id, ['second']);
  assert.equal(readFileSync(join(home, 'vault'), 'utf8'), 'second');
  // AWS errors surface only their name.
  await assert.rejects(store.create({ label: 'Gone', to: { ...aws, name: 'missing' } }), (e) => /ResourceNotFoundException/.test(e.message) && !/SECRET-ECHO/.test(e.message));

  // File: two values become one private JSON file.
  const pair = await store.create({ label: 'Keys', fields: [{ key: 'ID', label: 'Client ID' }, { key: 'SECRET', label: 'Client secret' }], to: { kind: 'file', name: 'keys' } });
  const rival = await store.create({ label: 'Keys', to: { kind: 'file', name: 'keys' } });
  await assert.rejects(store.save(pair.id, ['only one']), /every field/);
  await store.save(pair.id, ['id"1', 'sec\\2']);
  assert.deepEqual(JSON.parse(readFileSync(join(secretDir, 'keys'), 'utf8')), { ID: 'id"1', SECRET: 'sec\\2' });
  assert.equal(statSync(join(secretDir, 'keys')).mode & 0o777, 0o600);
  assert.equal(statSync(secretDir).mode & 0o777, 0o700);
  await assert.rejects(store.save(rival.id, ['x']), /already has a value/);
  assert.deepEqual(readdirSync(secretDir), ['keys'], 'no temporary copies left behind');

  // Expiry, unknown ids and unsafe names.
  const old = await store.create({ label: 'Old', to: { kind: 'file', name: 'old' } });
  clock += 25 * 60 * 60 * 1000;
  assert.equal(store.get(old.id).status, 'expired');
  await assert.rejects(store.save(old.id, ['x']), /expired/);
  assert.equal(store.get('../../etc/passwd'), null);
  await assert.rejects(store.save('0'.repeat(24), ['x']), /no longer exists/);
  for (const to of [{ kind: 'file', name: '../x' }, { kind: 'aws', name: '--profile', region: 'us-west-2' }, { kind: 'aws', name: 'x', region: 'nope' }, { kind: 'env', name: 'x' }]) {
    await assert.rejects(store.create({ label: 'Bad', to }), /^SecretRequestError|Use a/);
  }
  console.log('secret-requests: ok');
} finally { process.env.PATH = oldPath; rmSync(home, { recursive: true, force: true }); }
