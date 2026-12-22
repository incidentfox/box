import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Pull the effort table + its two helpers straight out of app.js (same trick the other
// public/ tests use — app.js is a browser script, not a module).
const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const start = app.indexOf('// Ordered cheapest → deepest;');
const end = app.indexOf('const CLAUDE_MODELS = [', start);
assert.ok(start >= 0 && end > start, 'locate the Codex effort table');

const ctx = {};
vm.runInNewContext(`${app.slice(start, end)}\nefforts = codexEffortsForModel; clamp = clampCodexEffort;`, ctx);
// Array.from re-homes the vm's array into this realm, so deepEqual compares values
// instead of failing the cross-realm prototype check.
const ids = (model) => Array.from(ctx.efforts(model), (e) => e.id);

// Bundled offline snapshot; live discovery overrides it without a frontend release.
test('effort list matches what each model actually supports', () => {
  assert.deepEqual(ids('gpt-6-astra'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(ids('gpt-6.1-sol'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(ids('gpt-6-sol'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(ids('gpt-5.6-sol'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(ids('gpt-5.6-terra'), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.deepEqual(ids('gpt-5.6-luna'), ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const m of ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.2']) {
    assert.deepEqual(ids(m), ['low', 'medium', 'high', 'xhigh'], m);
  }
});

test('Max stays selectable on GPT-6 and 5.6 — the regression that hid it', () => {
  for (const m of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
    assert.ok(ids(m).includes('max'), `${m} must offer Max`);
  }
  assert.ok(!ids('gpt-5.5').includes('max'), '5.5 must not offer Max');
});

test('an unknown or empty model falls back to the universally-safe list', () => {
  assert.deepEqual(ids(''), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(ids(undefined), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(ids('some-future-model'), ['low', 'medium', 'high', 'xhigh']);
});

test('switching models clamps a stranded effort to the deepest supported', () => {
  assert.equal(ctx.clamp('gpt-6-astra', 'ultra'), 'ultra');
  assert.equal(ctx.clamp('gpt-6.1-sol', 'ultra'), 'ultra');
  assert.equal(ctx.clamp('gpt-6.3-astra', 'ultra'), 'ultra');
  assert.equal(ctx.clamp('gpt-6-sol', 'ultra'), 'ultra');
  assert.equal(ctx.clamp('gpt-5.5', 'ultra'), 'xhigh');
  assert.equal(ctx.clamp('gpt-5.5', 'max'), 'xhigh');
  assert.equal(ctx.clamp('gpt-5.6-luna', 'ultra'), 'max');
  // Supported efforts are left exactly as the user set them.
  assert.equal(ctx.clamp('gpt-5.6-sol', 'ultra'), 'ultra');
  assert.equal(ctx.clamp('gpt-5.6-luna', 'max'), 'max');
  assert.equal(ctx.clamp('gpt-5.5', 'high'), 'high');
});

test('GPT-6.3 Astra at medium is the default Codex setting', () => {
  assert.match(app, /codex: \{ model: 'gpt-6\.3-astra', reasoningEffort: 'medium'/);
  assert.match(app, /claude: \{ model: 'claude-opus-5-6', effort: 'medium'/);
  assert.match(app, /mac: \{ model: 'gpt-6-astra', reasoningEffort: 'medium'/);
  assert.ok(app.includes("{ id: 'gpt-6.1-sol'"));
  assert.ok(app.includes("{ id: 'gpt-6-sol'"));
  assert.ok(app.includes("{ id: 'claude-opus-5-6'"));
});

test('live capabilities support future models and unsupported effort is cleared', () => {
  ctx.activeCatalog = () => [{ id: 'future', efforts: [{ id: 'adaptive', label: 'Adaptive' }] }, { id: 'simple', efforts: [] }];
  assert.deepEqual(ids('future'), ['adaptive']);
  assert.equal(ctx.clamp('future', 'ultra'), 'adaptive');
  assert.deepEqual(ids('simple'), []);
  assert.equal(ctx.clamp('simple', 'high'), '');
  delete ctx.activeCatalog;
});

test('offline Claude list offers Fable 5.2 only', () => {
  const from = app.indexOf('const CLAUDE_MODELS = [');
  const list = vm.runInNewContext(app.slice(from + 'const CLAUDE_MODELS = '.length, app.indexOf('];', from) + 1));
  const fable = Array.from(list).filter((m) => /fable/i.test(m.id));
  assert.deepEqual(fable.map((m) => [m.id, m.label]), [['claude-fable-5-2', 'Claude Fable 5.2']]);
});
