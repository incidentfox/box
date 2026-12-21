import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeOpeningPrompt, codexOpeningPrompt, createOpeningCache, matchAutoPrompt, parseAutoPromptRules } from './auto-prompt.mjs';

const rules = parseAutoPromptRules([{ prefix: 'NIGHTLY JOB ', subcat: 'nightly' }, 'dispatch=You are an agent, dispatched by']);
assert.deepEqual(parseAutoPromptRules('nightly=NIGHTLY JOB|Bare prefix, a=b'), [
  { prefix: 'NIGHTLY JOB', subcat: 'nightly' }, { prefix: 'Bare prefix, a=b', subcat: 'other-auto' },
]);
assert.deepEqual(parseAutoPromptRules(' | \n'), [], 'blank rules never match everything');
assert.deepEqual(parseAutoPromptRules(undefined), []);
assert.equal(matchAutoPrompt('You are an agent, dispatched by cron', rules), 'dispatch');
assert.equal(matchAutoPrompt('Why did NIGHTLY JOB 7 fail?', rules), null, 'mentioning a prefix is not enough');
assert.equal(matchAutoPrompt('', rules), null);

const dir = mkdtempSync(join(tmpdir(), 'box-auto-prompt-'));
try {
  const file = join(dir, 's.jsonl');
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  const opening = (...rows) => { writeFileSync(file, rows.map((r) => JSON.stringify(r) + '\n').join('')); return matchAutoPrompt(claudeOpeningPrompt(file), rules); };
  assert.equal(opening({ type: 'mode' }, user('NIGHTLY JOB 1')), 'nightly');
  assert.equal(opening(user('\n\n<pasted_content id="ab12">\nNIGHTLY JOB 1\nbody\n</pasted_content>')), 'nightly');
  assert.equal(opening(user([{ type: 'text', text: 'NIGHTLY JOB 1' }]), user('a human reply')), 'nightly', 'a reply does not reclassify');
  assert.equal(opening(user('hello'), user('NIGHTLY JOB 1')), null, 'only the opening prompt counts');
  assert.equal(opening({ type: 'attachment', data: 'é'.repeat(200_000) }, user('NIGHTLY JOB 1')), 'nightly');
  assert.equal(claudeOpeningPrompt(join(dir, 'missing')), '');

  const store = join(dir, 'codex.json');
  const codex = (text) => { writeFileSync(store, JSON.stringify([{ role: 'user', parts: [{ t: 'text', text }] }, { role: 'assistant', parts: [] }])); return codexOpeningPrompt(store); };
  assert.equal(codex('NIGHTLY JOB "7"\nbody'), 'NIGHTLY JOB "7"\nbody');
  assert.equal(matchAutoPrompt(codex('NIGHTLY JOB ' + 'x"\n'.repeat(100_000)), rules), 'nightly');
  writeFileSync(store, '[]');
  assert.equal(codexOpeningPrompt(store), '');
} finally { rmSync(dir, { recursive: true, force: true }); }

let time = 0, reads = 0, value = '';
const cached = createOpeningCache({ retryMs: 10, now: () => time });
const read = () => { reads++; return value; };
cached('a', read); cached('a', read);
assert.equal(reads, 1, 'an empty result is not re-read immediately');
value = 'NIGHTLY JOB'; time = 10;
assert.equal(cached('a', read), 'NIGHTLY JOB');
time = 1000; cached('a', read);
assert.equal(reads, 2, 'a found prompt is never re-read');
console.log('auto-prompt: ok');
