// Classify sessions as "automated" by their opening prompt.
//
// Some launchers (alarm triage, scheduled watchdogs, dispatchers) must run in the
// user's normal working directory, so the AUTO_DIRS project-dir test cannot see them.
// Their first user message is a fixed template, which identifies them instead.
//
// Rules come from AUTO_PROMPT_PREFIXES (env/.env) and an overlay's `autoPrompts`
// export. Each rule is `subcat=prefix`; a rule without `=` uses the 'other-auto' bucket.
import { closeSync, openSync, readSync } from 'node:fs';
import { isCompactSummaryEntry } from './rc-engine.mjs';

const OPENING_CAP = 4 * 1024 * 1024;
const CODEX_HEAD = 64 * 1024;
const PROMPT_CHARS = 400;

// Accepts `undefined`, a string (rules separated by newlines or `|`), or an array of
// strings / `{ prefix, subcat }` objects. Returns `[{ prefix, subcat }]`.
export function parseAutoPromptRules(input) {
  if (!input) return [];
  const list = Array.isArray(input) ? input : String(input).split(/\n|\|/);
  const rules = [];
  for (const item of list) {
    let prefix, subcat;
    if (item && typeof item === 'object') ({ prefix, subcat } = item);
    else {
      const s = String(item || '');
      const eq = s.indexOf('=');
      if (eq > 0 && /^[\w-]+$/.test(s.slice(0, eq).trim())) { subcat = s.slice(0, eq); prefix = s.slice(eq + 1); }
      else prefix = s;
    }
    prefix = String(prefix || '').trim();
    if (!prefix) continue;
    rules.push({ prefix, subcat: String(subcat || '').trim() || 'other-auto' });
  }
  return rules;
}

// Text of a user message, with a Box paste wrapper (`<pasted_content id="…">…`) removed so
// an enqueued prompt is compared by what it says rather than by its envelope.
export function promptText(content) {
  const raw = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n') : '';
  return raw.replace(/^\s*<pasted_content\b[^>]*>/, '').replace(/<\/pasted_content>/g, '').trim().slice(0, PROMPT_CHARS);
}

export function matchAutoPrompt(text, rules) {
  if (!text || !rules || !rules.length) return null;
  for (const r of rules) if (text.startsWith(r.prefix)) return r.subcat;
  return null;
}

// The first user message of a Claude JSONL transcript ('' when there is none yet).
export function claudeOpeningPrompt(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const CHUNK = 64 * 1024;
    const buf = Buffer.alloc(CHUNK);
    let acc = '', pos = 0;
    while (pos < OPENING_CAP) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n; acc += buf.toString('utf8', 0, n);
      let nl;
      while ((nl = acc.indexOf('\n')) >= 0) {
        const line = acc.slice(0, nl); acc = acc.slice(nl + 1);
        if (!line.includes('"user"')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        if (o.type === 'user' && o.message && !isCompactSummaryEntry(o)) return promptText(o.message.content);
      }
    }
  } catch {} finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
  return '';
}

// The first user text of a Box Codex message store (`[{"role":"user","parts":[{"t":"text","text":"…`).
// The stores can be many MB, so only the head is read and the first text literal decoded.
export function codexOpeningPrompt(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(CODEX_HEAD);
    const head = buf.toString('utf8', 0, readSync(fd, buf, 0, CODEX_HEAD, 0));
    const user = head.indexOf('"role":"user"');
    if (user < 0) return '';
    const m = /"text":"((?:[^"\\]|\\.)*)/.exec(head.slice(user));
    if (!m) return '';
    let lit = m[1];
    if (lit.endsWith('\\')) lit = lit.slice(0, -1);
    let text;
    try { text = JSON.parse(`"${lit}"`); } catch { text = lit.replace(/\\u[0-9a-fA-F]{0,3}$/, ''); try { text = JSON.parse(`"${text}"`); } catch { return ''; } }
    return promptText(text);
  } catch { return ''; } finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
}

// Memoizes opening prompts. A found prompt never changes, so it is kept for good; an
// empty result (session still starting) is retried after `retryMs`.
export function createOpeningCache({ retryMs = 60_000, now = Date.now } = {}) {
  const found = new Map();
  const missing = new Map();
  return (key, read) => {
    if (found.has(key)) return found.get(key);
    const at = missing.get(key);
    if (at !== undefined && now() - at < retryMs) return '';
    const text = read();
    if (text) { found.set(key, text); missing.delete(key); } else missing.set(key, now());
    return text;
  };
}
