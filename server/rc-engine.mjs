// rc-engine.mjs — drive Claude Code sessions as `claude --remote-control` over
// node-pty, so the SAME session is live in Box, on desktop, and in the official
// Claude app (three-way sync). Input is injected as keystrokes into the PTY;
// rendering reads the session JSONL as the source of truth.
//
//   open(sessionId|null, name) -> { sessionId, ... }   spawn/reuse an RC process
//   send(sessionId, text)                              inject a message (paste + Enter)
//   interrupt(sessionId)                               ESC (stop current turn)
//   tail(sessionId, fromSeq, onEvent)                  stream parsed JSONL events
//
// Turn boundaries come from the JSONL, not from parsing the TUI: an assistant
// entry with message.stop_reason === 'end_turn' ends the turn ('tool_use' means
// more is coming). This avoids any brittle ANSI scraping.

import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { homedir } from 'node:os';
import { EventEmitter } from 'events';
import { randomUUID } from 'node:crypto';
import { buildChildEnv } from './child-env.mjs';
import { normalizeClaudeModel } from './claude-model.mjs';
import { startDetachedSession } from './session-scope.mjs';
import { AUTO_TURN_KINDS, classifyClaudeUserRow, isCompactSummaryEntry, userRowText } from './transcript-turns.mjs';

const require = createRequire(import.meta.url);
const pty = require('node-pty');
const { execSync, execFileSync } = require('child_process');

// Claude can paint an interactive setup or sign-in screen before its chat input exists.
// PTY output contains ANSI escapes and cursor-positioned text, so compact it before
// checking. Never paste a user's message into one of these screens.
export function claudeStartupBlockReason(output) {
  const screen = String(output || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (/oautherror|invalidcodepleasemakesure|pastecode|logintoclaude|signintoclaude/.test(screen)) return 'sign-in';
  if (/letsgetstarted|choosethetextstyle|hascompletedonboarding/.test(screen)) return 'setup';
  return null;
}

// Match a Claude session's launch flags, never a UUID mentioned in its prompt.
// Detached watchdog agents are interactive Claude processes too; remote-control
// is optional when attaching to their existing dtach terminal.
export function claudeOwnsSession(command, sessionId) {
  if (!/^[a-zA-Z0-9-]+$/.test(sessionId || '')) return false;
  if (!/^(?:\S*\/)?claude(?:\s|$)/.test(command)) return false;
  return new RegExp(`(?:^|\\s)--(?:resume|session-id)(?:=|\\s+)${sessionId}(?=\\s|$)`).test(command);
}

// ── Cross-platform process helpers ───────────────────────────────────────────
// Box runs on both Linux servers and macOS. A few of the process inspections below
// rely on tools whose flags/paths differ across platforms; these wrappers pick the
// portable path so behaviour is identical on both.
//
// `pgrep -a` (print the full command line) is GNU/procps-only — macOS pgrep prints just
// the PID — so get the PID list with portable `pgrep -f`, then read command lines via
// portable `ps`. Fetch PIDs in batches: spawning one `ps` per match made a session-list
// refresh take 3+ seconds on a busy agent box where many command lines mention "codex".
// Returns the same "PID<space>command\n…" shape the old `pgrep -af` produced.
export function pgrepFull(pattern) {
  let pids = [];
  try {
    pids = execFileSync('pgrep', ['-f', '--', String(pattern)], { encoding: 'utf8', timeout: 4000 })
      .split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {}
  const lines = [];
  for (let i = 0; i < pids.length; i += 200) {
    const batch = pids.slice(i, i + 200).map(Number).filter(Number.isInteger);
    if (!batch.length) continue;
    let out = '';
    try {
      out = execFileSync('ps', ['-ww', '-p', batch.join(','), '-o', 'pid=', '-o', 'command='], { encoding: 'utf8', timeout: 4000 });
    } catch (e) {
      // A short-lived process may disappear between pgrep and ps. ps still writes
      // surviving rows before its non-zero exit, so keep that partial stdout.
      out = e && e.stdout ? String(e.stdout) : '';
    }
    for (const line of out.split('\n')) if (line.trim()) lines.push(line.trim());
  }
  return lines.join('\n');
}
// A process's current working directory, portably: /proc on Linux, `lsof` on macOS/BSD
// (which have no /proc). Returns '' if it can't be determined.
export function pidCwd(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
  try {
    const out = execSync(`lsof -a -p ${Number(pid)} -d cwd -Fn 2>/dev/null`, { encoding: 'utf8', timeout: 2000 });
    const n = out.split('\n').find((l) => l.startsWith('n'));
    if (n) return n.slice(1);
  } catch {}
  return '';
}
// Is any process holding this socket/file open? `fuser` is Linux-only; `lsof` covers macOS/BSD.
function fileInUse(p) {
  try { execSync(`fuser ${JSON.stringify(p)} 2>/dev/null`, { timeout: 2000 }); return true; } catch {}
  try { return !!execSync(`lsof -t -- ${JSON.stringify(p)} 2>/dev/null || true`, { encoding: 'utf8', timeout: 2000 }).trim(); } catch {}
  return false;
}

const HOME = homedir();
const CWD = process.env.CC_WORKSPACE || HOME;
const PROJECTS_BASE = path.join(HOME, '.claude', 'projects');
const projectDirFor = (cwd) => path.join(PROJECTS_BASE, String(cwd || CWD).replace(/\//g, '-'));
const PROJ_DIR = projectDirFor(CWD);
// Per-process runtime state claude writes for each session: { sessionId, pid, status, waitingFor, ... }.
// status==='waiting' means the session is parked on an interactive prompt (AskUserQuestion /
// ExitPlanMode / permission) — which is NOT written to the JSONL until answered. This is the
// detection signal the box uses to surface a pending prompt that JSONL can't show.
const SESSIONS_DIR = path.join(HOME, '.claude', 'sessions');
// Detach node-pty from dtach after 30 min idle; the claude RC process keeps
// running in the background. Next message reattaches via dtach -A (idempotent).
const IDLE_MS = 30 * 60 * 1000;
const RECENT_MS = 90 * 1000;    // a session JSONL written this recently is presumed LIVE elsewhere
// The homepage checks waiting state every 1.2s for every subscribed session. Scanning every
// runtime-state file once per session turns that into N full directory walks on busy boxes.
// Keep a short shared index instead: prompt changes remain visible within one poll, while each
// poll only reads each state file once.
const SESSION_STATE_CACHE_MS = 900;
let sessionStateCacheAt = 0;
let sessionStateCache = new Map();

function cachedSessionStates() {
  const now = Date.now();
  if (now - sessionStateCacheAt < SESSION_STATE_CACHE_MS) return sessionStateCache;

  const states = new Map();
  for (const sdir of sessionsDirs()) {
    try {
      for (const f of fs.readdirSync(sdir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const state = JSON.parse(fs.readFileSync(path.join(sdir, f), 'utf8'));
          if (state.sessionId) states.set(state.sessionId, state);
        } catch {}
      }
    } catch {}
  }
  sessionStateCache = states;
  sessionStateCacheAt = now;
  return states;
}

// --- Account-aware config-dir discovery ------------------------------------
// The cc-account-broker (installed as /usr/bin/claude) routes a session to a
// pooled account by running claude with CLAUDE_CONFIG_DIR=~/.claude-<id>. That
// session's JSONL + per-process state then live under ~/.claude-<id>/{projects,
// sessions}, NOT the primary ~/.claude. So every lookup must scan ALL config
// dirs, or pooled sessions are invisible — the box renders no output and just
// looks silent. We glob ~/.claude and ~/.claude-* (primary first, stable order).
export function claudeConfigDirs() {
  const primary = path.join(HOME, '.claude');
  const out = [];
  try {
    for (const name of fs.readdirSync(HOME)) {
      if (name !== '.claude' && !name.startsWith('.claude-')) continue;
      const dir = path.join(HOME, name);
      try { if (fs.statSync(dir).isDirectory()) out.push(dir); } catch {}
    }
  } catch {}
  if (!out.includes(primary)) out.unshift(primary);
  return out.sort((a, b) => (a === primary ? -1 : b === primary ? 1 : a.localeCompare(b)));
}
export const projectsBases = () => claudeConfigDirs().map((d) => path.join(d, 'projects'));
export const sessionsDirs = () => claudeConfigDirs().map((d) => path.join(d, 'sessions'));

// Dtach socket for the RC bridge — survives server restarts and SSH disconnects.
// SSH attach: dtach -a /tmp/cc-box-<id>.dtach
const rcSockPath = (sessionId, name) => {
  const id = (sessionId || name || 'new').replace(/-/g, '');
  return `/tmp/cc-box-${id.slice(0, 8)}.dtach`;
};

// Search all project dirs for a session's JSONL (sessions live under their
// start cwd, which may differ from PROJ_DIR for cross-project sessions).
//
// A session id can have MULTIPLE JSONL copies across project dirs: cross-project
// box sessions, pooled-account config dirs (~/.claude-<id>), and — when ~/.claude is
// synced between machines — a copy under the OTHER machine's cwd (e.g. a laptop's
// "-Users-…" dir beside the box's "-home-…" dir). The first-enumerated copy is NOT
// reliably the live one: a stale synced copy would pin the chat to OLD history. So
// pick the most-recently-written copy (the machine actively appending right now),
// tie-breaking toward the box's own project dir so its live session wins over a
// foreign snapshot.
function findJsonl(sessionId) {
  let best = null;
  for (const base of projectsBases()) {
    try {
      for (const d of fs.readdirSync(base)) {
        const cand = path.join(base, d, sessionId + '.jsonl');
        let mtime;
        try { mtime = fs.statSync(cand).mtimeMs; } catch { continue; } // missing → skip
        const preferred = cand.startsWith(PROJ_DIR + path.sep);
        if (!best || mtime > best.mtime || (mtime === best.mtime && preferred && !best.preferred)) {
          best = { cand, mtime, preferred };
        }
      }
    } catch {}
  }
  return best ? best.cand : path.join(PROJ_DIR, sessionId + '.jsonl'); // fallback (primary)
}

// Force the Max subscription (OAuth credentials file) rather than the metered API, strip
// session-inheritance vars so a spawned claude is a top-level session, and keep the box's
// own login token away from the agent. All of that now lives in one shared filter.
const childEnv = (opts = {}) => buildChildEnv(process.env, opts);

// Permission mode for RC chats. `auto` (the classifier) is the default; the owner can opt
// into `bypassPermissions` (= --dangerously-skip-permissions) with CLAUDE_PERMISSION_MODE
// (index.mjs resolves it via cfg(), so .env / EXTRA_ENV_FILE work like every other key).
// Guest sessions are always held to `auto` — bypass must never extend to a guest.
const CLAUDE_PERMISSION_MODES = new Set(['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']);
export function claudePermissionMode(configured, { guest = false } = {}) {
  const want = String(configured || '').trim();
  if (guest || !CLAUDE_PERMISSION_MODES.has(want)) return 'auto';
  return want;
}

// Claude Code shows a one-time "Do you trust this folder?" dialog the first time it
// runs in a directory. It's a pre-TUI screen our boot detector can't distinguish from a
// ready input box, so the first pasted prompt gets swallowed and the chat looks dead.
// Pre-seed trust for the cwd in ~/.claude.json (the same store the dialog writes) so the
// dialog never shows. Only writes when not already trusted (so steady state never touches
// the file); atomic rename + best-effort.
function trustCwd(cwd) {
  try {
    if (!cwd) return;
    const p = path.join(homedir(), '.claude.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    j.projects = j.projects || {};
    const cur = j.projects[cwd] || {};
    if (cur.hasTrustDialogAccepted === true) return; // already trusted — no write, no race
    cur.hasTrustDialogAccepted = true;
    j.projects[cwd] = cur;
    const tmp = p + '.box.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(j, null, 2));
    fs.renameSync(tmp, p); // atomic swap; readers never see a torn file
  } catch { /* never block a spawn on trust bookkeeping */ }
}

// Wrap text in a bracketed-paste so embedded newlines / special chars land in
// the input box without submitting; a separate CR submits.
const bracketedPaste = (t) => '\x1b[200~' + t + '\x1b[201~';

function listJsonl() {
  const out = new Set();
  for (const base of projectsBases()) {
    try {
      for (const d of fs.readdirSync(base)) {
        const dir = path.join(base, d);
        try { for (const f of fs.readdirSync(dir)) if (f.endsWith('.jsonl')) out.add(path.join(dir, f)); } catch {}
      }
    } catch {}
  }
  return out;
}

export class RCEngine extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map(); // sessionId -> session record
    this.permissionMode = process.env.CLAUDE_PERMISSION_MODE; // index.mjs overrides from cfg()
  }

  get(sessionId) { return this.sessions.get(sessionId); }

  // Spawn a new RC process, or reuse the warm one for this session.
  // For a brand-new chat pass sessionId=null; the real id is detected from the
  // newly-created JSONL and the record is re-keyed. Returns the record (its
  // .sessionId may resolve asynchronously — await ready() for new chats).
  // True when `sessionId`'s JSONL has been written very recently — i.e. SOME process
  // (anywhere) is live on this session right now. On its own this can't tell apart a
  // genuine foreign owner (a laptop) from one of THIS box's own twin bridges, so it's
  // only the first signal; classifyOwner() refines it.
  jsonlRecentlyTouched(sessionId) {
    if (!sessionId) return false;
    for (const base of projectsBases()) {
      try {
        for (const d of fs.readdirSync(base)) {
          const cand = path.join(base, d, sessionId + '.jsonl');
          try {
            const st = fs.statSync(cand);
            if ((Date.now() - st.mtimeMs) < RECENT_MS) return true;
          } catch {}
        }
      } catch {}
    }
    return false;
  }

  // Find the exact session's live local Claude process and verified dtach socket.
  // Both remote-control bridges and ordinary watchdog terminals can accept input.
  // argvOnly prevents binding to a different session that merely shares a cwd.
  // The legacy cwd fallback is retained only for callers explicitly requesting it.
  localBridgeFor(sessionId, { requireRecent = true, argvOnly = false } = {}) {
    if (!sessionId) return null;

    // Helper: given a Claude PID, find its dtach parent's socket.
    const dtachSockFor = (pid) => {
      try {
        const ppid = execSync(`ps -o ppid= -p ${pid}`, { encoding: 'utf8', timeout: 2000 }).trim();
        if (!ppid) return null;
        const pcmd = execSync(`ps -o args= -p ${ppid}`, { encoding: 'utf8', timeout: 2000 }).trim();
        if (!/^dtach\b/.test(pcmd)) return null;
        const sm = pcmd.match(/(\/tmp\/cc-[A-Za-z0-9._-]+\.dtach)/);
        if (!sm) return null;
        const sock = sm[1];
        if (!fs.existsSync(sock)) return null;
        return fileInUse(sock) ? sock : null;
      } catch { return null; }
    };

    // Primary search requires an exact --resume/--session-id flag on Claude itself.
    try {
      const out = pgrepFull(sessionId);
      for (const line of out.split('\n')) {
        const m = line.match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        const [, pid, cmd] = m;
        if (!claudeOwnsSession(cmd, sessionId)) continue;
        const sock = dtachSockFor(pid);
        if (sock) return { sock, pid: Number(pid) };
      }
    } catch {}

    // Fallback: sessions spawned WITHOUT --resume (e.g. fresh sessions started in a repo dir).
    // Scan ALL local claude --remote-control processes; for each, read its CWD via /proc
    // and check if the target sessionId's JSONL is in its project dir (recently touched).
    // This is how we detect "box-local bridge with no --resume in argv" without spawning
    // a competing bridge and archive-looping. NOTE: this can mis-match sessions that
    // share a cwd (see argvOnly above) — never use it to pick a socket to inject into.
    if (argvOnly) return null;
    try {
      const all = pgrepFull('--remote-control');
      for (const line of all.split('\n')) {
        const m = line.match(/^(\d+)\s+(.*)$/);
        if (!m) continue;
        const [, pid, cmd] = m;
        if (!/\bclaude\b/.test(cmd) || /^dtach\b/.test(cmd) || /\bbash -c\b/.test(cmd)) continue;
        try {
          const cwd = pidCwd(pid);
          if (!cwd) continue;
          const proj = projectDirFor(cwd);
          const jf = path.join(proj, sessionId + '.jsonl');
          const st = fs.statSync(jf);
          if (!requireRecent || (Date.now() - st.mtimeMs) < RECENT_MS) {
            const sock = dtachSockFor(pid);
            if (sock) return { sock, pid: Number(pid) };
          }
        } catch {}
      }
    } catch {}

    return null;
  }

  // Classify who owns `sessionId` right now, so open() can pick the safe path:
  //   'none'           — nobody live; spawn our own bridge.
  //   'self'           — we already have it in this.sessions; reuse.
  //   'box-bridge'     — a BOX-LOCAL twin bridge owns it (returns { sock }); reattach to
  //                      it instead of spawning a competing one. Collision-safe.
  //   'external'       — JSONL is fresh but NO box-local bridge owns it ⇒ a real foreign
  //                      owner (your laptop / the official app). Spawning here WOULD
  //                      archive-loop ⇒ require an explicit take-over.
  classifyOwner(sessionId) {
    if (!sessionId) return { kind: 'none' };
    if (this.sessions.has(sessionId)) return { kind: 'self' };
    const bridge = this.localBridgeFor(sessionId, { argvOnly: true });
    if (bridge) return { kind: 'box-bridge', sock: bridge.sock };
    if (this.jsonlRecentlyTouched(sessionId)) return { kind: 'external' };
    return { kind: 'none' };
  }

  // Back-compat: a session has a "foreign" (non-box) owner only when it's truly
  // external — a box-local twin bridge is NOT foreign (we can reattach to it).
  foreignOwner(sessionId) {
    return this.classifyOwner(sessionId).kind === 'external';
  }

  open(sessionId, name, opts = {}) {
    if (sessionId && this.sessions.has(sessionId)) {
      this.touch(sessionId);
      return this.sessions.get(sessionId);
    }
    // For a BRAND-NEW chat, mint the session id ourselves and pass it via `--session-id`
    // instead of discovering it later by diffing the JSONL directory. The old approach
    // ("the .jsonl that appeared after spawn") RACES when two new sessions are created in
    // the same window: detectSession would grab whichever file appeared first and bind a
    // chat to the WRONG id — so a delegate's title (e.g. "INC-926: …") got written onto an
    // unrelated chat. A pre-minted id is known synchronously, is unique entropy for the
    // dtach socket, and lands in argv so localBridgeFor() can find this bridge on resume.
    const newId = sessionId ? null : randomUUID();
    const effId = sessionId || newId;
    // opts.sock: reattach to a specific live dtach socket (e.g. a box-local twin found
    // via localBridgeFor) instead of our own — `dtach -A` on it attaches, never respawns.
    let sock = (opts.sock && fs.existsSync(opts.sock)) ? opts.sock : rcSockPath(effId, name);
    let reattach = fs.existsSync(sock); // our own (or the given) bridge's socket is already alive
    // Decide how to (re)connect to an already-live session WITHOUT ever creating a
    // second `claude --remote-control` for it (that's what archive-loops; see
    // docs/rc-collision-fix.md). Only relevant when we don't already own our own socket.
    if (!reattach && sessionId) {
      const owner = this.classifyOwner(sessionId);
      if (owner.kind === 'box-bridge') {
        // A box-local twin (the cc-rc-supervisor's session, or an interactive box
        // `claude --remote-control --resume`) already owns this surface. Reattach to
        // ITS dtach socket and inject through the one existing bridge — single owner,
        // no collision. No `force`/take-over needed; this is always safe.
        sock = owner.sock;
        reattach = true;
      } else if (owner.kind === 'external' && !opts.force) {
        // Genuinely owned elsewhere (your laptop / the official app). Spawning here
        // would make two owners → archive-loop. Require an explicit take-over.
        return { blocked: true, reason: 'external-owner', sessionId, name };
      }
      // owner.kind === 'none' (or forced) → fall through and spawn our own bridge.
    }
    // `reattach` is true when `sock` is an already-live dtach master (ours OR a box
    // twin's) — `dtach -A` then attaches to it instead of running `claude` again, so
    // no second --remote-control bridge is ever created. When false we spawn fresh.
    void reattach;
    // Fallback only: with a pre-minted --session-id the JSONL appears at effId, so we no
    // longer rely on this diff. Kept defensively in case a build of claude ignores the flag.
    const before = effId ? null : listJsonl();
    const cwd = opts.cwd || CWD;
    // Wrap the RC process in dtach so it survives server restarts and SSH disconnects.
    // dtach -A creates the socket+process if absent, or reattaches if it exists (idempotent).
    const claudeArgs = ['--remote-control', name, '--permission-mode', claudePermissionMode(this.permissionMode, { guest: !!opts.guest })];
    claudeArgs.push('--model', normalizeClaudeModel(opts.settings && opts.settings.model));
    if (opts.settings && opts.settings.effort) claudeArgs.push('--effort', opts.settings.effort);
    if (sessionId) claudeArgs.push('--resume', sessionId);
    else claudeArgs.push('--session-id', newId);   // deterministic id for a fresh chat
    trustCwd(cwd); // pre-accept the folder-trust dialog so the first prompt isn't eaten
    // Start the session in its own systemd scope so a Box server restart (whose unit
    // kills its whole cgroup) cannot take it down; `dtach -A` below then attaches.
    // Without systemd, `dtach -A` creates the master itself as before.
    if (!reattach) startDetachedSession({ sock, command: ['claude', ...claudeArgs], cwd, env: childEnv({ guest: !!opts.guest }) });
    const term = pty.spawn('dtach', ['-A', sock, '-r', 'winch', '-z', 'claude', ...claudeArgs], {
      // A guest-started session's process is restricted for its whole life — the env is
      // fixed at spawn, so this is decided once here rather than per turn.
      name: 'xterm-256color', cols: 100, rows: 40, cwd, env: childEnv({ guest: !!opts.guest }),
    });
    const s = {
      pty: term, name, sock,
      sessionId: effId || null,                    // known up front now, even for new chats
      jsonl: sessionId ? findJsonl(sessionId) : path.join(projectDirFor(cwd), newId + '.jsonl'),
      booted: false, idleTimer: null,
      outBuf: '',   // rolling tail of raw PTY output, for scraping a pending interactive prompt
    };
    // booted: TUI is ready to accept keystrokes. session_p resolves once the real id is
    // known — immediate now that we mint it ourselves (was deferred until the JSONL appeared).
    s.booted_p = new Promise((res) => { s._bootRes = res; });
    s.session_p = new Promise((res) => { s._sessRes = res; });
    if (effId) { this.sessions.set(effId, s); s._sessRes(s); }

    // Boot is "done" when the TUI has actually painted and then stopped repainting.
    // We require a floor of 3s (the input box isn't interactive instantly), then fire
    // once output has been quiet for ~1.2s. CRITICAL: the quiet countdown only starts
    // AFTER the first real output (see term.onData) — never on a pre-output tick.
    // The cc-account-broker wrapper (/usr/bin/claude) is SILENT for a beat while it
    // picks an account before exec'ing claude; the old code armed the timer at spawn
    // and marked "booted" at 3s during that silence, so sendRecord pasted the first
    // prompt into a not-yet-live TUI and the keystrokes were dropped (→ no response).
    // The 20s hard cap is a backstop for a session that never paints (e.g. a reattach
    // with no repaint, or a very slow account pick).
    const spawnedAt = Date.now();
    const markBooted = () => { if (!s.booted) { s.booted = true; clearTimeout(s._quietT); clearTimeout(s._capT); s._bootRes(s); this.emit('booted', s.sessionId); } };
    s._capT = setTimeout(markBooted, 20000);
    const scheduleQuiet = () => {
      clearTimeout(s._quietT);
      const wait = Math.max(1200, 3000 - (Date.now() - spawnedAt));
      s._quietT = setTimeout(markBooted, wait);
    };
    let boot = '';
    const detectSession = () => {
      // For a new chat, find the JSONL that appeared after spawn (post first send).
      if (!s.sessionId) {
        const now = listJsonl();
        for (const f of now) if (!before.has(f)) {
          s.sessionId = path.basename(f).replace(/\.jsonl$/, '');
          s.jsonl = f;
          this.sessions.set(s.sessionId, s);
          if (s._detectI) { clearInterval(s._detectI); s._detectI = null; }
          s._sessRes(s);
          this.emit('session', s.sessionId);
          break;
        }
      }
    };
    // Only needed if we somehow have NO id (flag ignored). Normally effId is set, so the
    // interval never starts and detectSession() is inert (it self-guards on !s.sessionId).
    if (!effId) s._detectI = setInterval(detectSession, 500);
    term.onData((d) => {
      if (!s.booted) { boot += d; scheduleQuiet(); }
      if (!s.sessionId) detectSession();
      // keep a rolling tail of the TUI so we can reconstruct the screen when parked on a prompt
      s.outBuf += d;
      if (s.outBuf.length > 96000) s.outBuf = s.outBuf.slice(-64000);
    });
    // dtach client exits when we detach or when the session ends; either way
    // clean up our local record (dtach sock may still exist if claude is alive).
    term.onExit(() => {
      s.exited = true;
      clearTimeout(s._quietT);
      clearTimeout(s._capT);
      clearTimeout(s.idleTimer);
      // Unblock sendRecord even if the terminal died before its first repaint.
      s._bootRes(s);
      if (s._detectI) clearInterval(s._detectI);
      if (s.sessionId) this.sessions.delete(s.sessionId);
      this.emit('exit', s.sessionId, s);
    });

    if (sessionId) this.sessions.set(sessionId, s);
    this.touch(s);
    return s;
  }

  touch(idOrRec) {
    const s = typeof idOrRec === 'string' ? this.sessions.get(idOrRec) : idOrRec;
    if (!s) return;
    if (s.idleTimer) clearTimeout(s.idleTimer);
    // After idle: detach node-pty but leave the claude RC process alive in dtach.
    s.idleTimer = setTimeout(() => this.detach(s.sessionId), IDLE_MS);
  }

  // Inject a message into an existing/known session by id.
  async send(sessionId, text, name, opts = {}) {
    let s = this.sessions.get(sessionId);
    if (!s) { s = this.open(sessionId, name || ('box-' + sessionId.slice(0, 8)), opts); }
    if (s && s.blocked) return s; // caller handles the take-over prompt
    await this.sendRecord(s, text);
    return s;
  }

  // Inject text into a session ONLY if it is already LIVE — either we hold it
  // (self) or a box-local twin bridge owns it (e.g. the cc-rc-supervisor, or a
  // bridge this server spawned before a restart). Reattaches to the existing dtach
  // socket; NEVER spawns a new bridge (so a dormant session is left asleep) and
  // never fights a truly external owner (laptop / official app). Returns true if it
  // injected. Used to push `/rename` to the running process so the official Claude
  // app reflects a Box rename in real time (a disk-only title write never would).
  injectIfLive(sessionId, text, opts = {}) {
    if (!sessionId) return false;
    let rec = this.sessions.get(sessionId);          // already ours
    if (!rec) {
      // Find this session's OWN live bridge by the full sessionId UUID in argv
      // (argvOnly — NEVER the cwd-fallback, which mis-matches sessions sharing a cwd and
      // would cross-wire one chat's rename/messages onto another's bridge). fuser-verified
      // live socket. No match ⇒ dormant, or live without the UUID in argv (a box-NEW
      // bridge across a restart) ⇒ skip injection; the disk-written custom-title still
      // covers Box/pickup/picker and the official app picks it up on resume.
      const b = this.localBridgeFor(sessionId, { argvOnly: true });
      if (!b) return false;
      rec = this.open(sessionId, opts.name || ('box-' + String(sessionId).slice(0, 8)), { ...opts, sock: b.sock });
    }
    if (!rec || rec.blocked) return false;
    this.sendRecord(rec, text).catch(() => {});
    return true;
  }

  // Inject into a session record directly (works before sessionId is known, e.g.
  // the very first message of a brand-new chat that has no JSONL yet).
  async sendRecord(s, text) {
    this.touch(s);
    await s.booted_p;
    const assertLive = () => {
      if (!s.exited) return;
      const error = new Error('Claude exited before accepting your message. Your message was kept in the Box queue.');
      error.code = 'CLAUDE_STARTUP_BLOCKED';
      throw error;
    };
    assertLive();
    // outBuf also contains old chat and prior screens. Inspect only a fresh TUI
    // repaint so a previous sign-in error (or a user's discussion of one) cannot
    // block a later, healthy turn.
    const currentScreen = await this.captureScreen(s.sessionId, { fresh: true });
    const blocked = claudeStartupBlockReason(currentScreen);
    if (blocked) {
      const error = new Error(`Claude is waiting for ${blocked}. Your message was kept in the Box queue. Complete Claude ${blocked} on the box, then restart Box to retry.`);
      error.code = 'CLAUDE_STARTUP_BLOCKED';
      throw error;
    }
    assertLive();
    s.pty.write(bracketedPaste(text));
    await new Promise((r) => setTimeout(r, 120)); // let the paste settle before submit
    assertLive();
    s.pty.write('\r');
  }

  interrupt(sessionId) {
    const s = this.sessions.get(sessionId);
    if (s) s.pty.write('\x1b'); // ESC interrupts the current turn in the TUI
  }

  // Read claude's per-process runtime state for a session (status/waitingFor/pid), by matching
  // sessionId across ~/.claude/sessions/<pid>.json. Cheap; safe to poll. Returns null if absent.
  sessionState(sessionId) {
    if (!sessionId) return null;
    return cachedSessionStates().get(sessionId) || null;
  }

  isWaiting(sessionId) { const st = this.sessionState(sessionId); return !!(st && st.status === 'waiting'); }

  // Force a fresh full repaint of the TUI (so outBuf holds the current screen even if we attached
  // after the prompt appeared) and return the rolling buffer. Requires a live local pty.
  async captureScreen(sessionId, { fresh = false } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s || !s.pty) return null;
    await s.booted_p;
    if (fresh) s.outBuf = '';
    // nudge the size to provoke a redraw, then restore — net no size change, just a repaint.
    try { s.pty.resize(99, 40); await new Promise((r) => setTimeout(r, 70)); s.pty.resize(100, 40); } catch {}
    await new Promise((r) => setTimeout(r, 260));
    return s.outBuf;
  }

  // Answer a pending selection prompt by injecting keystrokes.
  //   { index: n }            -> select the n-th option (cursor starts at 1): Down×(n-1) then Enter.
  //   { text, freeTextIndex } -> select the free-text option, then TYPE the text (plain chars —
  //                              NOT bracketed paste, whose leading ESC the menu reads as cancel)
  //                              and Enter.
  // Assumes the menu cursor is at option 1 (a freshly-shown prompt), which holds because the box
  // injects the whole sequence atomically and doesn't otherwise move the cursor.
  async answerWaiting(sessionId, sel) {
    const s = this.sessions.get(sessionId);
    if (!s || !s.pty || !sel) return false;
    await s.booted_p;
    const keys = { up: '\x1b[A', down: '\x1b[B', left: '\x1b[D', right: '\x1b[C', enter: '\r', escape: '\x1b' };
    if (sel.key != null) {
      if (!Object.hasOwn(keys, sel.key)) return false;
      s.pty.write(keys[sel.key]);
      return true;
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const down = async (k) => { for (let i = 1; i < k; i++) { s.pty.write('\x1b[B'); await sleep(110); } };
    if (sel.text != null && Number.isInteger(sel.freeTextIndex) && sel.freeTextIndex >= 1) {
      // The free-text option ("Type something" / "Tell Claude what to change") DECLINES the
      // structured question and drops to the normal composer; then we send the reply as a normal
      // message (bracketed paste so newlines/specials survive — safe now that the menu is gone).
      await down(sel.freeTextIndex);
      s.pty.write('\r'); await sleep(500);
      s.pty.write(bracketedPaste(String(sel.text))); await sleep(150);
      s.pty.write('\r');
      return true;
    }
    if (sel.text != null && sel.dismiss) {
      // A menu with NO free-text row (multi-question AskUserQuestion, its "Submit answers" review
      // screen, plan menus): Escape declines the menu and returns to the normal composer, then the
      // typed reply goes in as an ordinary message so Claude reads it as the answer. Never blocks.
      s.pty.write('\x1b'); await sleep(700);
      s.pty.write(bracketedPaste(String(sel.text))); await sleep(150);
      s.pty.write('\r');
      return true;
    }
    if (Number.isInteger(sel.index) && sel.index >= 1) {
      await down(sel.index);
      s.pty.write('\r');
      return true;
    }
    // Plain free reply: no menu to navigate — a generic "waiting for input" state, or a
    // permission/other prompt the box couldn't parse into options. Type PLAIN chars (NOT
    // bracketed paste, whose leading ESC a still-open menu would read as cancel) then Enter,
    // exactly like a desktop user would. Lets the phone answer permission/free-text prompts.
    if (sel.text != null) {
      s.pty.write(String(sel.text)); await sleep(150);
      s.pty.write('\r');
      return true;
    }
    return false;
  }

  // Soft close: detach node-pty from dtach, leaving the claude RC process alive.
  // The dtach socket persists; next open() call reattaches seamlessly.
  detach(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.idleTimer) clearTimeout(s.idleTimer);
    try { s.pty.kill(); } catch {} // kills the dtach CLIENT, not the claude RC process
    this.sessions.delete(sessionId);
  }

  // Hard close: kill the actual claude RC process (and its dtach socket).
  // Use only when you truly want to end the session, not just disconnect.
  destroy(sessionId) {
    const s = this.sessions.get(sessionId);
    const sock = s ? s.sock : rcSockPath(sessionId, '');
    this.detach(sessionId);
    try {
      const { execSync } = require('child_process');
      execSync(`pkill -TERM -f "${path.basename(sock)}"`, { stdio: 'ignore' });
    } catch {}
  }

  close(sessionId) { this.detach(sessionId); } // backward-compat alias

  closeAll() { for (const id of [...this.sessions.keys()]) this.detach(id); }

  // Return the dtach socket path so callers can surface an SSH attach hint.
  sockPath(sessionId, name) { return rcSockPath(sessionId, name); }
}

// ---- JSONL tailing -------------------------------------------------------
export { isCompactSummaryEntry };

export function compactSummaryText(o) {
  return userRowText(o && o.message && o.message.content);
}

// Parse a JSONL file into render events. Stateless w.r.t. processes so it can
// follow a session edited from ANY device (Box / desktop / official app).

export function parseEntry(o) {
  // Returns an array of normalized events for one JSONL line, or [].
  const out = [];
  if (o.type === 'user' && isCompactSummaryEntry(o)) {
    // Claude writes its compaction summary as a user-role row (including the idle
    // compaction it runs before the prompt cache expires). It is not a new request and
    // no reply follows, so it must never start a turn in the UI.
    out.push({ kind: 'compacted', text: compactSummaryText(o), uuid: o.uuid, ts: o.timestamp });
  } else if (o.type === 'user') {
    const c = o.message && o.message.content;
    const turn = classifyClaudeUserRow(o);
    const auto = AUTO_TURN_KINDS.includes(turn.kind) ? { kind: turn.kind, label: turn.label } : null;
    const textBlocks = Array.isArray(c) ? c.filter((b) => b && b.type === 'text').length : 1;
    // One event per text block, as before; a lone block carries the classifier's display text.
    if (auto) out.push({ kind: 'user', text: turn.text, auto, uuid: o.uuid, ts: o.timestamp });
    else if (turn.kind === 'human' && textBlocks === 1) out.push({ kind: 'user', text: turn.text, uuid: o.uuid, ts: o.timestamp });
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text') { if (turn.kind === 'human' && textBlocks > 1) out.push({ kind: 'user', text: b.text, uuid: o.uuid, ts: o.timestamp }); }
        else if (b.type === 'tool_result') out.push({ kind: 'tool_result', id: b.tool_use_id, content: b.content, uuid: o.uuid, ts: o.timestamp });
      }
    }
  } else if (o.type === 'assistant') {
    const c = o.message && o.message.content;
    const stop = o.message && o.message.stop_reason;
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b.type === 'text') out.push({ kind: 'text', text: b.text, uuid: o.uuid, ts: o.timestamp, ...(o.isApiErrorMessage ? { apiError: o.error || true } : {}) });
        else if (b.type === 'thinking') out.push({ kind: 'thinking', text: b.thinking || '', uuid: o.uuid, ts: o.timestamp });
        else if (b.type === 'tool_use') out.push({ kind: 'tool', id: b.id, name: b.name, input: b.input, uuid: o.uuid, ts: o.timestamp });
      }
    }
    // ONE assistant message is written as SEVERAL rows — one per content block — and every
    // row repeats the message's stop_reason. A final answer that thought first therefore
    // lands as a `thinking` row saying `end_turn`, then the `text` row holding the answer.
    // Ending the turn on the thinking row emits `done` BEFORE the answer: the client
    // finalises the turn while its live text buffer is still empty (reset by the preceding
    // tool chip), so the answer's block renders blank and the late text opens an orphan
    // bubble. A thinking-only row is never the last row of its message, so it never ends a
    // turn. Rows with no content keep the old behaviour — there is no answer still coming.
    const thinkingOnly = out.length > 0 && out.every((e) => e.kind === 'thinking');
    if ((stop === 'end_turn' || stop === 'stop_sequence') && !thinkingOnly) out.push({ kind: 'turn_end', uuid: o.uuid, ts: o.timestamp });
  } else if (o.type === 'attachment') {
    out.push({ kind: 'attachment', uuid: o.uuid, ts: o.timestamp });
  } else if (o.type === 'system' && o.subtype === 'api_error') {
    // upstream hiccup (e.g. 529 overloaded) — claude retries automatically; surface
    // it as a transient notice so the user isn't staring at silence.
    let m = (o.error && o.error.message) || '';
    if (/overloaded/i.test(m)) m = 'Anthropic overloaded — retrying…';
    else m = ('API error: ' + m).slice(0, 160);
    out.push({ kind: 'notice', text: m, uuid: o.uuid, ts: o.timestamp, apiError: o.error || true });
  } else if (o.type === 'system' && o.subtype === 'bridge_status' && o.url) {
    out.push({ kind: 'bridge', url: o.url, text: o.content || '', uuid: o.uuid, ts: o.timestamp });
  }
  return out;
}

const TAIL_CHUNK = 1024 * 1024;

// Byte offset just past the last newline, i.e. where the next complete line starts.
function lastLineEnd(fd, size) {
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - buf.length);
    const n = fs.readSync(fd, buf, 0, end - start, start);
    const nl = buf.subarray(0, n).lastIndexOf(10);
    if (nl >= 0) return start + nl + 1;
    end = start;
  }
  return 0;
}

// Follow a JSONL, emitting events as new lines append. fromLine skips that many
// non-empty lines; null starts at the current end of the file. Returns a stop() function.
// Only appended bytes are read: transcripts reach hundreds of MB and this runs on the
// server's event loop every second (INC-2710). A line is emitted once its newline lands.
export function tail(jsonl, fromLine, onEvent) {
  let skip = fromLine || 0;
  let atEnd = fromLine == null;
  let pos = 0;          // bytes read so far
  let ino = null;
  let partial = [];     // chunks of the line still waiting for its newline
  let reading = false;

  const onLine = (buf) => {
    const line = buf.toString('utf8');
    if (!line) return;
    if (skip > 0) { skip--; return; }
    try { for (const ev of parseEntry(JSON.parse(line))) onEvent(ev); } catch {}
  };
  const pump = () => {
    if (reading) return; reading = true;
    let fd = null;
    try {
      const st = fs.statSync(jsonl);
      if (st.size === pos && st.ino === ino) return;
      fd = fs.openSync(jsonl, 'r');
      const { size, ino: openIno } = fs.fstatSync(fd);
      if (atEnd) { pos = lastLineEnd(fd, size); atEnd = false; }
      else if (size < pos) { pos = 0; skip = 0; partial = []; } // truncated/replaced -> re-sync
      ino = openIno;
      const buf = Buffer.allocUnsafe(Math.min(TAIL_CHUNK, Math.max(1, size - pos)));
      for (let n; (n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0;) {
        pos += n;
        let from = 0;
        for (let nl; (nl = buf.subarray(0, n).indexOf(10, from)) >= 0; from = nl + 1) {
          const piece = buf.subarray(from, nl);
          onLine(partial.length ? Buffer.concat([...partial, piece]) : piece);
          partial = [];
        }
        if (from < n) partial.push(Buffer.from(buf.subarray(from, n)));
      }
    } catch (e) {
      if (e && e.code === 'ENOENT') atEnd = false; // created later: everything in it is new
    }
    finally {
      if (fd != null) { try { fs.closeSync(fd); } catch {} }
      reading = false;
    }
  };
  pump();
  let watcher = null;
  try { watcher = fs.watch(jsonl, { persistent: false }, pump); } catch {}
  const poll = setInterval(pump, 1000); // belt-and-suspenders for fs.watch misses
  return () => { try { watcher && watcher.close(); } catch {}; clearInterval(poll); };
}

export const PROJECT_DIR = PROJ_DIR;
export { findJsonl, rcSockPath };
