// One-time requests for a password or key, answered from the Box app instead of the chat.
//
// An agent runs `box-secret request`, which writes a small request file here: what is
// needed and where it goes. The owner answers on a card in the chat, and the server writes
// the value straight to that destination. A value is never kept in the request file,
// returned by an endpoint, logged, or placed on a command line.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PLACEHOLDER = 'paste-here';
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_VALUE = 16 * 1024;
const ID_RE = /^[0-9a-f]{24}$/;
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FILE_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const AWS_RE = /^[A-Za-z0-9/_+=.@-]{1,512}$/;
const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

export class SecretRequestError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const fail = (message, status) => { throw new SecretRequestError(message, status); };

// The host's own AWS keys, when its secrets file has them: the server's ambient identity may
// be a narrower machine role. They go to this one child process, never into process.env.
function hostAwsKeys() {
  const keys = {};
  try {
    for (const line of readFileSync(process.env.BOX_HOST_SECRETS_FILE || '/run/software-factory/secrets.env', 'utf8').split('\n')) {
      const m = /^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN)=(.*?)\s*$/.exec(line);
      if (m) keys[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  } catch {}
  return keys.AWS_ACCESS_KEY_ID && keys.AWS_SECRET_ACCESS_KEY ? { AWS_SESSION_TOKEN: undefined, ...keys } : {};
}

// The value goes in on stdin, so it never shows in the process list. Only the AWS error
// name comes back out: CLI errors can quote their input.
function runAws(args, input = '') {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...hostAwsKeys(), PATH: `${process.env.PATH || ''}:${join(homedir(), 'bin')}:${join(homedir(), '.local/bin')}`, AWS_PAGER: '' };
    // Node's pipes are sockets, which cannot be opened as /dev/stdin; `cat |` gives aws a real pipe.
    const child = spawn('sh', ['-c', 'cat | aws "$@"', 'sh', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000 });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out)
      : reject(new Error(/\((\w+)\) when calling/.exec(err)?.[1] || (code === 127 ? 'the aws command is not installed' : 'AWS request failed')))));
    child.stdin.end(input);
  });
}

export function createSecretRequests({ stateDir, secretDir = join(homedir(), '.config/box/secrets'), aws = runAws, now = Date.now }) {
  const dir = join(stateDir, 'secret-requests');
  const saving = new Set();
  const fileFor = (id) => join(dir, `${id}.json`);

  function write(record) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${record.id}.${randomBytes(4).toString('hex')}`);
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, fileFor(record.id));
  }
  function read(id) {
    if (!ID_RE.test(String(id))) return null;
    try { return JSON.parse(readFileSync(fileFor(id), 'utf8')); } catch { return null; }
  }
  const statusOf = (r) => (r.savedAt ? 'saved' : now() > r.expiresAt ? 'expired' : 'waiting');
  const view = (r) => ({
    id: r.id, label: r.label, fields: r.fields, replace: r.replace, status: statusOf(r),
    destination: r.to.kind === 'aws' ? `AWS · ${r.to.name}` : `This box · ${r.to.name}`,
  });

  const awsArgs = (to, command) => ['secretsmanager', command, '--region', to.region, '--secret-id', to.name, '--output', 'text'];
  async function assertDestination(to, replace) {
    if (to.kind === 'file') {
      if (!replace && existsSync(join(secretDir, to.name))) fail(`${to.name} already has a value`, 409);
      return;
    }
    let current;
    try { current = await aws([...awsArgs(to, 'get-secret-value'), '--query', 'SecretString']); }
    catch (e) { fail(`Could not open ${to.name}: ${e.message}`, 502); }
    if (!replace && current.trim() !== PLACEHOLDER) fail(`${to.name} already has a value`, 409);
  }
  async function store(to, value, replace) {
    if (to.kind === 'aws') {
      try { await aws([...awsArgs(to, 'put-secret-value'), '--secret-string', 'file:///dev/stdin', '--query', 'VersionId'], value); }
      catch (e) { fail(`Not saved: ${e.message}`, 502); }
      return;
    }
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    chmodSync(secretDir, 0o700);
    if (lstatSync(secretDir).isSymbolicLink()) fail('The secrets folder is a link', 500);
    const target = join(secretDir, to.name);
    const tmp = join(secretDir, `.${to.name}.${randomBytes(4).toString('hex')}`);
    writeFileSync(tmp, value, { mode: 0o600, flag: 'wx' });
    try {
      if (replace) renameSync(tmp, target);
      else linkSync(tmp, target);   // refuses to overwrite, unlike rename
    } catch (e) { fail(e.code === 'EEXIST' ? `${to.name} already has a value` : 'Not saved', e.code === 'EEXIST' ? 409 : 500); }
    finally { rmSync(tmp, { force: true }); }
  }

  return {
    async create({ label, fields, to, replace = false }) {
      label = String(label || '').trim();
      if (!label || label.length > 80) fail('Give a label of up to 80 characters');
      if (to?.kind === 'aws') {
        if (!AWS_RE.test(to.name) || to.name.startsWith('-') || !REGION_RE.test(to.region)) fail('Use an AWS secret name and region');
      } else if (to?.kind !== 'file' || !FILE_RE.test(to.name)) fail('Use a file name of lowercase letters, digits and hyphens');
      fields = fields?.length ? fields : [{ key: '', label }];
      if (fields.length > 6) fail('Ask for at most 6 values');
      for (const f of fields) {
        if ((fields.length > 1 || f.key) && !KEY_RE.test(f.key)) fail('Each field needs a KEY=Label');
        if (!f.label || f.label.length > 80) fail('Each field needs a label');
        if (f.length != null && !(Number.isInteger(f.length) && f.length > 0 && f.length <= MAX_VALUE)) fail('Length must be a whole number');
      }
      if (new Set(fields.map((f) => f.key)).size !== fields.length) fail('Field keys must differ');
      await assertDestination(to, replace);
      const record = { id: randomBytes(12).toString('hex'), label, fields, to, replace: !!replace, createdAt: now(), expiresAt: now() + TTL_MS };
      write(record);
      return view(record);
    },
    get(id) { const r = read(id); return r ? view(r) : null; },
    async save(id, values) {
      const r = read(id);
      if (!r) fail('This request no longer exists', 404);
      const status = statusOf(r);
      if (status !== 'waiting') fail(status === 'saved' ? 'Already saved' : 'This request expired', 409);
      if (!Array.isArray(values) || values.length !== r.fields.length) fail('Fill in every field');
      const clean = values.map((v, i) => {
        const f = r.fields[i];
        const value = typeof v === 'string' ? v.trim() : '';
        if (!value) fail(`${f.label} is empty`);
        if (Buffer.byteLength(value) > MAX_VALUE) fail(`${f.label} is too long`);
        if (f.length && value.length !== f.length) fail(`${f.label} should be ${f.length} characters. This is ${value.length}.`);
        return value;
      });
      if (saving.has(id)) fail('Already saving', 409);
      saving.add(id);
      try {
        await assertDestination(r.to, r.replace);
        const value = r.fields[0].key ? JSON.stringify(Object.fromEntries(r.fields.map((f, i) => [f.key, clean[i]]))) : clean[0];
        await store(r.to, value, r.replace);
        const saved = { ...r, savedAt: now() };
        write(saved);
        return view(saved);
      } finally { saving.delete(id); }
    },
  };
}
