export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-6';
// Ids that mean "the default Claude model": shorthands plus retired defaults.
export const LEGACY_CLAUDE_MODELS = new Set(['opus', 'claude-opus-5', 'claude-opus-5[1m]', 'claude-opus-5-5']);

export function normalizeClaudeModel(model) {
  const value = String(model || '').trim();
  return !value || LEGACY_CLAUDE_MODELS.has(value) ? DEFAULT_CLAUDE_MODEL : value;
}

export function claudeModelContextWindow(model) {
  const value = String(model || '').trim() || DEFAULT_CLAUDE_MODEL;
  return value === DEFAULT_CLAUDE_MODEL || /\[1m\]$/i.test(value) ? 1000000 : 200000;
}
