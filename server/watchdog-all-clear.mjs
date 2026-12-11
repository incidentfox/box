import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isCompactSummaryEntry } from './rc-engine.mjs';

const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 256 * 1024;
const WATCHDOG_PREFIX = 'MindBill analytics watchdog — review window:';

function textOf(row) {
  const content = row?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text').map((part) => part.text || '').join('\n');
}

function readRows(fd, start, length, { head = false } = {}) {
  const buffer = Buffer.alloc(length);
  const bytes = readSync(fd, buffer, 0, length, start);
  const lines = buffer.subarray(0, bytes).toString('utf8').split('\n');
  if (start > 0) lines.shift();
  if (head) lines.pop();
  return lines.filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
}

export function completedAllClearWatchdog(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    const head = readRows(fd, 0, Math.min(size, HEAD_BYTES), { head: size > HEAD_BYTES });
    const opening = head.find((row) => row?.type === 'user' && row.message && !isCompactSummaryEntry(row));
    if (!textOf(opening).trimStart().startsWith(WATCHDOG_PREFIX)) return null;
    const tail = size <= HEAD_BYTES ? head : readRows(fd, Math.max(0, size - TAIL_BYTES), Math.min(size, TAIL_BYTES));
    let last = null;
    for (const row of tail) {
      if (!row || row.type === 'error' || (row.type === 'system' && row.subtype === 'error')) last = null;
      else if ((row.type === 'user' || row.type === 'assistant') && !isCompactSummaryEntry(row)) last = row;
    }
    if (last?.type !== 'assistant' || last.message?.stop_reason !== 'end_turn' || last.isApiErrorMessage) return null;
    const content = last.message.content;
    if (Array.isArray(content) && content.some((part) => part?.type !== 'text')) return null;
    const text = textOf(last).trim();
    const fenced = text.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
    const verdict = JSON.parse(fenced ? fenced[1] : text);
    if (verdict?.allClear !== true || !Array.isArray(verdict.findings) || verdict.findings.length !== 0) return null;
    return createHash('sha256').update(JSON.stringify(last)).digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
