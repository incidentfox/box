import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completedAllClearWatchdog } from './watchdog-all-clear.mjs';

const dir = mkdtempSync(join(tmpdir(), 'box-watchdog-all-clear-'));
const file = join(dir, 'session.jsonl');
const user = (content) => ({ type: 'user', message: { role: 'user', content } });
const opening = user('MindBill analytics watchdog — review window: events since synthetic watermark');
const answer = (value = { allClear: true, findings: [] }, extra = {}) => ({
  type: 'assistant', uuid: 'synthetic-answer', timestamp: '2026-12-01T00:00:00Z',
  message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(value) }], stop_reason: 'end_turn', ...extra },
});
const check = (rows) => {
  writeFileSync(file, `${rows.map((row) => typeof row === 'string' ? row : JSON.stringify(row)).join('\n')}\n`);
  return completedAllClearWatchdog(file);
};

try {
  const fingerprint = check([opening, answer()]);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(check([opening, answer(), { type: 'custom-title', customTitle: 'Renamed' }]), fingerprint);
  assert.notEqual(check([opening, answer({ allClear: true, findings: [], noiseNotes: 'New result' })]), fingerprint);
  assert.ok(check([opening, answer({}, { content: [{ type: 'text', text: '```json\n{"allClear":true,"findings":[]}\n```' }] })]));
  for (const verdict of [null, {}, { allClear: 'true', findings: [] }, { allClear: false, findings: [] },
    { allClear: true }, { allClear: true, findings: {} }, { allClear: true, findings: [{ title: 'Action' }] }]) {
    assert.equal(check([opening, answer(verdict)]), null);
  }
  assert.equal(check([user('Unrelated conversation'), answer()]), null);
  assert.equal(check([user('Unrelated conversation'), opening, answer()]), null);
  assert.equal(check([opening, answer(), user('Please investigate further')]), null);
  assert.equal(check([opening, answer(), user([{ type: 'tool_result', content: 'tool result' }])]), null);
  assert.equal(check([opening, answer(), answer({}, { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] })]), null);
  assert.equal(check([opening, answer({}, { stop_reason: null })]), null);
  assert.equal(check([opening, { ...answer(), isApiErrorMessage: true }]), null);
  assert.equal(check([opening, answer(), { type: 'system', subtype: 'error' }]), null);
  assert.equal(check([opening, answer(), '{incomplete']), null);
  assert.equal(check([opening, answer({}, { content: [{ type: 'text', text: 'prefix {"allClear":true,"findings":[]}' }] })]), null);
  assert.ok(check([opening, answer(), { ...user('Compaction summary'), isCompactSummary: true }]));
  assert.ok(check([opening, { type: 'progress', padding: 'x'.repeat(2 * 1024 * 1024) }, answer()]));
  assert.equal(check([user('x'.repeat(2 * 1024 * 1024)), answer()]), null);
  assert.equal(completedAllClearWatchdog(join(dir, 'missing')), null);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('✅ watchdog-all-clear.test.mjs passed');
