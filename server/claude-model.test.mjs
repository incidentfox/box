import assert from 'node:assert/strict';
import { claudeModelContextWindow, DEFAULT_CLAUDE_MODEL, normalizeClaudeModel } from './claude-model.mjs';

assert.equal(DEFAULT_CLAUDE_MODEL, 'claude-opus-5-6');
assert.equal(normalizeClaudeModel(), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('opus'), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('claude-opus-5'), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('claude-opus-5[1m]'), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('claude-opus-5-5'), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('claude-opus-5-6'), DEFAULT_CLAUDE_MODEL);
assert.equal(normalizeClaudeModel('claude-sonnet-5-6'), 'claude-sonnet-5-6');
assert.equal(normalizeClaudeModel('sonnet'), 'sonnet');
for (const old of ['fable', 'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-1[1m]']) {
  assert.equal(normalizeClaudeModel(old), 'claude-fable-5-2', old);
}
assert.equal(normalizeClaudeModel('claude-fable-5-2'), 'claude-fable-5-2');

assert.equal(claudeModelContextWindow(), 1000000);
assert.equal(claudeModelContextWindow('claude-opus-5-6'), 1000000);
assert.equal(claudeModelContextWindow('claude-opus-5-5'), 200000);
assert.equal(claudeModelContextWindow('claude-opus-5[1m]'), 1000000);
assert.equal(claudeModelContextWindow('claude-opus-5'), 200000);
assert.equal(claudeModelContextWindow('opus'), 200000);
assert.equal(claudeModelContextWindow('sonnet'), 200000);
assert.equal(claudeModelContextWindow('claude-fable-5-2'), 1000000);

console.log('claude model ok');
