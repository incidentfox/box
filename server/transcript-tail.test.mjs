import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tail } from './rc-engine.mjs';

const dir = fs.mkdtempSync(join(tmpdir(), 'box-tail-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const row = (id, text = id) => JSON.stringify({ type: 'system', subtype: 'bridge_status', url: `u:${id}`, content: text }) + '\n';
let n = 0;
// Start a tail on a fresh file; seen holds "id" or "id=text" for each event.
function follow(initial, fromLine) {
  const file = join(dir, `${n++}.jsonl`);
  if (initial != null) fs.writeFileSync(file, initial);
  const seen = [];
  const stop = tail(file, fromLine, (ev) => { const id = ev.url.slice(2); seen.push(ev.text === id ? id : `${id}=${ev.text}`); });
  return { file, seen, stop };
}
async function until(t, want) {
  for (let i = 0; i < 60 && t.seen.length < want.length; i++) await wait(50);
  await wait(50);
  assert.deepEqual(t.seen, want);
}

const cases = {
  async 'null starts at the end and follows appends'() {
    const t = follow(row('a') + row('b'), null);
    assert.deepEqual(t.seen, []);
    fs.appendFileSync(t.file, row('c') + row('d'));
    await until(t, ['c', 'd']);
    return t;
  },
  async 'a line offset skips that many non-empty lines'() {
    const t = follow(row('a') + '\n' + row('b') + row('c'), 2);
    assert.deepEqual(t.seen, ['c']);
    return t;
  },
  async 'zero backfills, including lines larger than a read chunk'() {
    const big = 'é'.repeat(1_500_000);
    const t = follow(row('a') + row('big', big) + row('z'), 0);
    assert.deepEqual(t.seen, ['a', `big=${big}`, 'z']);
    return t;
  },
  async 'a line split inside a UTF-8 character is emitted once, intact'() {
    const t = follow('', null);
    const bytes = Buffer.from(row('x', 'naïve 🦊'));
    const cut = bytes.indexOf(Buffer.from('🦊')) + 2;
    fs.appendFileSync(t.file, bytes.subarray(0, cut));
    await wait(200);
    assert.deepEqual(t.seen, []);
    fs.appendFileSync(t.file, bytes.subarray(cut));
    await until(t, ['x=naïve 🦊']);
    return t;
  },
  async 'starting at the end mid-line still emits that line when it completes'() {
    const line = row('late');
    const t = follow(row('a') + line.slice(0, 20), null);
    fs.appendFileSync(t.file, line.slice(20));
    await until(t, ['late']);
    return t;
  },
  async 'truncation re-syncs from the start'() {
    const t = follow(row('a') + row('b') + row('c'), null);
    fs.writeFileSync(t.file, row('new'));
    await until(t, ['new']);
    return t;
  },
  async 'a malformed line does not stop the ones after it'() {
    const t = follow('{oops\n' + row('ok'), 0);
    assert.deepEqual(t.seen, ['ok']);
    return t;
  },
  async 'a file created later is emitted from its start'() {
    const t = follow(null, null);
    fs.writeFileSync(t.file, row('first'));
    await until(t, ['first']);
    return t;
  },
  async 'an unchanged file is not read again, and an append reads only new bytes'() {
    const t = follow(row('a', 'x'.repeat(5_000_000)), null);
    const real = fs.readSync;
    let bytes = 0;
    fs.readSync = (...a) => { const r = real(...a); bytes += r; return r; };
    try {
      await wait(2200);
      assert.equal(bytes, 0);
      const add = row('b');
      fs.appendFileSync(t.file, add);
      await until(t, ['b']);
      assert.equal(bytes, Buffer.byteLength(add));
    } finally { fs.readSync = real; }
    return t;
  },
};
try {
  await Promise.all(Object.entries(cases).slice(0, -1).map(async ([name, run]) => { (await run()).stop(); console.log('ok -', name); }));
  const [name, run] = Object.entries(cases).at(-1); // patches fs, so it runs alone
  (await run()).stop(); console.log('ok -', name);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
process.exit(0);
