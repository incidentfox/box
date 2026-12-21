// What a Claude transcript `user` row is, as far as a reader of the chat cares.
//
// Claude writes many rows with role `user` that no person typed: Box's automatic
// continuation reminders, background-task notifications, skill bodies, hook context,
// image-resize notes and interrupt notices. Every place that shows "what the user said"
// (history, previews, search, My messages, export) asks this one classifier.

// Marker kinds render as a small inline note; 'hidden' rows are dropped from the chat.
// 'human' rows are real messages; `text` is what to display (paste wrapper removed).
export const AUTO_TURN_KINDS = ['continuation', 'task', 'skill', 'interrupt'];

const CONTINUATION_RE = /^This is an automated message\. Continue\. If done already, run the command `bash [^`]*stop\.sh(?: '[^'\r\n]+')?` to stop future automated continuation reminders and prevent going in a loop\.$/;
const PASTE_OPEN_RE = /^\s*<pasted_content\b[^>]*>/;
const LABEL_CHARS = 120;
const COMPACT_SUMMARY_PREFIX = 'This session is being continued from a previous conversation';

export function userRowText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

// True for the summary row Claude appends after compacting a conversation.
export function isCompactSummaryEntry(o) {
  if (!o || o.type !== 'user') return false;
  if (o.isCompactSummary === true) return true;
  return userRowText(o.message && o.message.content).trimStart().startsWith(COMPACT_SUMMARY_PREFIX);
}

export function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every((b) => b && b.type === 'tool_result');
}

const clip = (s) => {
  const one = String(s || '').replace(/\s+/g, ' ').trim();
  return one.length > LABEL_CHARS ? one.slice(0, LABEL_CHARS - 1) + '…' : one;
};
const tag = (text, name) => (text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)) || [])[1] || '';

// row: one parsed JSONL object with type 'user'.
// Returns { kind, text, label }: kind is 'human', 'compact', 'hidden' or an AUTO_TURN_KINDS entry.
export function classifyClaudeUserRow(row) {
  const content = row && row.message ? row.message.content : '';
  const text = userRowText(content).trim();
  if (isCompactSummaryEntry(row)) return { kind: 'compact', text, label: '' };
  if (isToolResultOnly(content)) return { kind: 'hidden', text: '', label: '' };
  const origin = row && row.origin && typeof row.origin === 'object' ? row.origin.kind : row && row.origin;
  if (origin === 'task-notification' || text.startsWith('<task-notification>')) {
    return { kind: 'task', text, label: clip(tag(text, 'summary') || tag(text, 'status') || 'Background task update') };
  }
  if (CONTINUATION_RE.test(text)) return { kind: 'continuation', text, label: 'Auto-continued' };
  if (/^\[Request interrupted by user[^\]]*\]$/.test(text)) return { kind: 'interrupt', text, label: 'Interrupted' };
  if (row && row.isMeta) {
    const skill = text.match(/^Base directory for this skill: (\S+)/);
    return skill
      ? { kind: 'skill', text, label: clip(skill[1].replace(/\/+$/, '').split('/').pop()) }
      : { kind: 'hidden', text, label: '' };
  }
  // Box wraps long pastes; that is still the person's own message.
  if (PASTE_OPEN_RE.test(text)) return { kind: 'human', text: text.replace(PASTE_OPEN_RE, '').replace(/<\/pasted_content>/g, '').trim(), label: '' };
  // Hook output, local-command echoes and other injected context. Rows Claude marks as
  // typed by a person stay visible even when they start with '<'.
  if (!text || (origin !== 'human' && (text.startsWith('<') || text.startsWith('Caveat:')))) return { kind: 'hidden', text, label: '' };
  return { kind: 'human', text, label: '' };
}

export function isHumanUserRow(row) {
  return classifyClaudeUserRow(row).kind === 'human';
}
