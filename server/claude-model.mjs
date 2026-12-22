export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-6';
// Ids that mean "the default Claude model": shorthands plus retired defaults.
export const LEGACY_CLAUDE_MODELS = new Set(['opus', 'claude-opus-5', 'claude-opus-5[1m]', 'claude-opus-5-5']);
// Fable has one picker entry. Chats saved on an earlier Fable move to it.
export const FABLE_MODEL = 'claude-fable-5-2';
const LEGACY_FABLE_MODELS = new Set(['fable', 'claude-fable-5', 'claude-fable-5[1m]', 'claude-fable-5-1', 'claude-fable-5-1[1m]']);
// Models whose default context is 1M without a [1m] suffix.
const NATIVE_1M_MODELS = new Set(['claude-opus-5-6', FABLE_MODEL]);

export function normalizeClaudeModel(model) {
  const value = String(model || '').trim();
  if (!value || LEGACY_CLAUDE_MODELS.has(value)) return DEFAULT_CLAUDE_MODEL;
  return LEGACY_FABLE_MODELS.has(value) ? FABLE_MODEL : value;
}

export function claudeModelContextWindow(model) {
  const value = String(model || '').trim() || DEFAULT_CLAUDE_MODEL;
  return NATIVE_1M_MODELS.has(value) || /\[1m\]$/i.test(value) ? 1000000 : 200000;
}
