'use strict';
const $ = (id) => document.getElementById(id);
const LS = localStorage;
let TOKEN = LS.getItem('cc_token') || '';
let ws = null;

/* ---------- endpoints: this box, and (optionally) a teammate's box ----------
   Every request used to be implicitly "this origin". A teammate who joined someone
   else's box has TWO servers in play: their own local Box (owner token) and the host
   they joined (guest token). The tempting fix — one global mutable endpoint — is wrong:
   background pollers (session feed, board, config, needs-attention) keep running while a
   shared chat is open on desktop, and they would silently start hitting the wrong server.
   So the remote endpoint is passed EXPLICITLY (`api(path, { ep })`), and an open chat
   remembers its own in `cur.ep`. Anything that doesn't ask for one stays local. */
const LOCAL_EP = { base: '', remote: false, get token() { return TOKEN; } };
let TEAM = null;   // a joined remote box: { host, token, member, ownerName, workspaceRoot, joinedAt }
try { TEAM = JSON.parse(LS.getItem('box_team') || 'null'); } catch { TEAM = null; }
const epBase = (host) => String(host || '').trim().replace(/\/+$/, '');
function teamEp() {
  return TEAM && TEAM.host && TEAM.token ? { base: epBase(TEAM.host), remote: true, token: TEAM.token } : null;
}
function saveTeam(t) {
  TEAM = t || null;
  if (TEAM) LS.setItem('box_team', JSON.stringify(TEAM)); else LS.removeItem('box_team');
}
// Where the Team screen talks: a joined remote box, or THIS one when the token we logged
// in with is itself a guest token (a teammate who has no server of their own and just
// opens the host's URL).
const teamApiEp = () => teamEp() || LOCAL_EP;
const teamWorkspaceRoot = () => (TEAM && TEAM.workspaceRoot) || (CFG && CFG.team && CFG.team.workspaceRoot) || (CFG && CFG.workspaceRoot) || '';
// True when this browser is signed in as a guest of the box it's talking to — the whole
// app then runs in the reduced, workspace-scoped shape the server enforces anyway.
const isGuestHere = () => !!(CFG && CFG.guest);
// "Team surfaces are relevant here" — true for a guest, for anyone who joined a remote
// box, AND for the owner of a team-enabled box. That last case was missing: the owner
// hosts the team but has no `teamEp` (they never joined anyone), so "Share with team"
// never rendered in their own chat sheet — the host couldn't share a chat, which is the
// entire point. Same chicken-and-egg as the Team button; don't gate on member count.
const hasTeam = () => !!(teamEp() || isGuestHere() || (CFG && CFG.team && CFG.team.enabled));
const chatEp = () => (cur && cur.ep) || LOCAL_EP;
const epUrl = (ep, path) => ((ep && ep.base) || '') + path;
function epWsUrl(ep, path, params) {
  const base = (ep && ep.base) || location.origin;
  const u = new URL(base + path, location.origin);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
  return u.toString();
}
// The host revoked us (or the invite expired). Drop the dead token rather than let every
// Team request fail silently, and get out of any remote chat we're sitting in.
function onTeamAccessLost() {
  if (!teamEp()) return;
  saveTeam(null);
  toast('Your access to that team was revoked');
  if (cur && cur.ep && cur.ep.remote) { try { if (ws) ws.close(); } catch {} openSessions(); }
  else if (typeof renderTeam === 'function' && document.body.dataset.view === 'team') renderTeam();
}
// Keep in lock-step with the server's DEFAULT_SETTINGS (server/index.mjs) so the model
// chip shows what a chat ACTUALLY runs with, not a stale guess.
const DEFAULT_SETTINGS = {
  codex: { model: 'gpt-6.3-astra', reasoningEffort: 'medium', sandbox: 'off', serviceTier: '', personality: '' },
  gemini: { model: 'gemini-3.5-flash' },
  experiential: { model: 'gpt-6-astra', reasoningEffort: 'high' },
  deepseek: { model: 'deepseek-v4-flash', reasoningEffort: 'high' },
  agy: { model: '' },
  mac: { model: 'gpt-6-astra', reasoningEffort: 'medium' },
  claude: { model: 'claude-opus-5-6', effort: 'medium' },
};
const AGENT_META = {
  claude: { label: 'Claude', icon: '⌘' },
  codex: { label: 'Codex', icon: '◆' },
  gemini: { label: 'Gemini', icon: '✦' },
  experiential: { label: 'Experiential', icon: '◈' },
  deepseek: { label: 'DeepSeek', icon: '🐋' },
  agy: { label: 'Antigravity', icon: '△' },
  mac: { label: 'Computer Use', icon: '🖥️' },
};
const AGENT_LABEL = Object.fromEntries(Object.entries(AGENT_META).map(([k, v]) => [k, v.label]));
// Shorthands and retired defaults; settings holding one of these move to the current default.
const LEGACY_CLAUDE_MODELS = new Set(['opus', 'claude-opus-5', 'claude-opus-5[1m]', 'claude-opus-5-5']);
// Fable has one picker entry (server/claude-model.mjs keeps the same list).
const FABLE_MODEL = 'claude-fable-5-2';
const LEGACY_FABLE_MODELS = new Set(['fable', 'claude-fable-5', 'claude-fable-5[1m]', 'claude-fable-5-1', 'claude-fable-5-1[1m]']);
const DEFAULT_CONTEXT_WINDOW = { codex: 258400, claude: 1000000, gemini: 1000000, experiential: 1050000, deepseek: 65536, agy: 1000000, mac: 258400 };
function defaultContextWindow(agent) {
  const model = String(((cur.settings || {})[agent] || {}).model || '').toLowerCase();
  if ((agent === 'codex' || agent === 'experiential' || agent === 'mac') && (!model || model === 'gpt-6-astra' || /^gpt-6\.[123]-(?:sol|astra|terra)$/.test(model) || model === 'gpt-6-sol' || model.startsWith('gpt-5.6'))) return 1050000;
  if (agent === 'claude') return (model === DEFAULT_SETTINGS.claude.model || model === FABLE_MODEL || /\[1m\]$/.test(model)) ? 1000000 : 200000;
  return DEFAULT_CONTEXT_WINDOW[agent];
}
const agentLabel = (agent) => (AGENT_META[agent] && AGENT_META[agent].label) || 'Claude';
const agentIcon = (agent) => (AGENT_META[agent] && AGENT_META[agent].icon) || '⌘';
const agentType = (agent) => (agent === 'codex' || agent === 'gemini' || agent === 'agy' || agent === 'mac' || agent === 'deepseek' || agent === 'experiential') ? agent : 'claude';
const agentBranch = (agent) => (agent === 'codex' ? 'codex' : agent === 'gemini' ? 'gemini' : agent === 'agy' ? 'agy' : agent === 'mac' ? 'mac' : agent === 'experiential' ? 'experiential' : agent === 'deepseek' ? 'deepseek' : 'claude');
const agentModelLabel = (agent, rawModel) => {
  const raw = String(rawModel || '');
  if (!raw) return '';
  const found = ((agent === 'codex' || agent === 'experiential' || agent === 'mac') ? CODEX_MODELS : agent === 'gemini' ? GEMINI_MODELS : agent === 'deepseek' ? DEEPSEEK_MODELS : agent === 'agy' ? AGY_MODELS : CLAUDE_MODELS).find((m) => m.id === raw);
  if (found) return found.label;
  if (agent === 'agy') return raw ? raw.replace(/-/g, ' ') : 'Antigravity default';
  if (agent === 'deepseek') return raw.replace(/^deepseek-/, 'DeepSeek ').replace(/-/g, ' ');
  if (agent === 'gemini') return raw.replace(/^gemini-/, 'Gemini ').replace(/-/g, ' ');
  if (agent === 'codex' || agent === 'experiential' || agent === 'mac') return raw.replace(/^gpt-/, 'GPT-').replace(/-/g, ' ');
  return raw.replace(/^claude-/, '').replace(/^(opus|sonnet|haiku|fable).*/, (m, p) => p.charAt(0).toUpperCase() + p.slice(1));
};
let cur = { id: null, cwd: '', title: '', mode: 'normal', agent: agentType(LS.getItem('box_agent') || 'claude'), archived: false, favorite: false, parentId: null, parentTitle: '', settings: { codex: { ...DEFAULT_SETTINGS.codex }, gemini: { ...DEFAULT_SETTINGS.gemini }, experiential: { ...DEFAULT_SETTINGS.experiential }, deepseek: { ...DEFAULT_SETTINGS.deepseek }, agy: { ...DEFAULT_SETTINGS.agy }, mac: { ...DEFAULT_SETTINGS.mac }, claude: { ...DEFAULT_SETTINGS.claude } }, context: null };
let images = [];            // composer attachment buffer: [{path, url, name, isImage}]
let waitingState = null;    // pending interactive prompt (AskUserQuestion / plan / permission) or null
let commandsCache = {};
let pipeView = 'list';   // 'list' | 'detail' — for the Pipelines swipe-back target

/* ---------- viewport / keyboard (keeps composer above keyboard) ---------- */
const vv = window.visualViewport;
function applyVV() {
  // iOS can retain the keyboard-sized visual viewport after dismissal.
  // Let CSS track 100dvh unless an editor actually needs keyboard clearance.
  const el = document.activeElement;
  const style = document.documentElement.style;
  const editing = el?.matches('input:read-write, textarea:read-write') || el?.isContentEditable;
  if (vv && editing && !el.closest('.hidden')) {
    style.setProperty('--app-h', vv.height + 'px');
  } else {
    style.removeProperty('--app-h');
  }
  if (vv && vv.offsetTop) window.scrollTo(0, 0);
}
if (vv) { vv.addEventListener('resize', applyVV); vv.addEventListener('scroll', applyVV); }
document.addEventListener('focusin', applyVV);
// Later, not at once: the tap that closed the keyboard is still on its way to a button, and a
// page that grows under the finger sends it somewhere else.
document.addEventListener('focusout', () => setTimeout(applyVV, 350));
window.addEventListener('pageshow', applyVV);
applyVV();

/* ---------- native feel: kill whole-app pinch-zoom ----------
   iOS Safari ignores `user-scalable=no` in the viewport tag, so the shell can still be
   pinch-zoomed into a half-scrolled mess. These cancel the pinch gesture itself (double-tap
   zoom + tap delay are handled by `touch-action: manipulation` in CSS). The image lightbox
   does its own JS pan/zoom, so nothing user-facing loses zoom. */
['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) =>
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false }));

/* ---------- helpers ---------- */
const TOP_SCREENS = ['login', 'sessions', 'chat', 'pipelines', 'board', 'issue', 'issueNew', 'voice', 'team'];
const desktopMq = window.matchMedia ? window.matchMedia('(min-width: 900px)') : null;
const isDesktopShell = () => !!(desktopMq && desktopMq.matches);
function show(id) {
  document.body.dataset.view = id;
  TOP_SCREENS.forEach((s) => $(s).classList.toggle('hidden', s !== id));
  applyVV();
}

/* ---------- history-synced navigation (browser Back / Forward) ---------- */
// The app is one page that toggles top-level <section> "screens" (plus the chat's
// attention overlay). Without this, the browser Back button left the app entirely
// instead of stepping back a screen. We mirror every FORWARD navigation into the
// History API and re-render the previous screen on `popstate`, so the browser
// Back/Forward buttons, the in-app back arrows, and swipe-back all walk one stack.
let navSuppress = false;   // true while restoring a popped route, so the render itself doesn't re-push
const routeKey = (s) => (s ? [s.view, s.id || '', s.filter || '', s.workspace || '', s.team ? 'team' : ''].join('|') : '');
const safeRoutePart = (value) => encodeURIComponent(String(value || '').trim());
function routeSlug(value, fallback = '') {
  const slug = String(value || '').toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  return slug || fallback;
}
function routeUrl(state) {
  const s = state || { view: 'sessions', filter: 'all' };
  // A shared chat that lives on someone else's box is routed under /team, so a reload or
  // a Back/Forward step re-opens it against that box instead of looking for it here.
  const teamPrefix = s.remote ? '/team' : '';
  switch (s.view) {
    case 'team': return '/team';
    case 'board': return '/board';
    case 'issue': return `/issues/${safeRoutePart(s.id)}${routeSlug(s.title) ? `/${routeSlug(s.title)}` : ''}`;
    case 'issueNew': return '/issues/new';
    case 'pipelines': return '/pipelines';
    case 'voice': return '/voice';
    case 'chat': {
      const workspace = !s.remote && s.workspace === 'team' ? 'workspace=team' : '';
      const suffix = workspace ? `?${workspace}` : '';
      return s.id
        ? `${teamPrefix}/sessions/${safeRoutePart(s.id)}${routeSlug(s.title, 'chat') ? `/${routeSlug(s.title, 'chat')}` : ''}${suffix}`
        : `${teamPrefix}/sessions/new${s.team ? `?team=1${workspace ? '&' + workspace : ''}` : suffix}`;
    }
    case 'sessions': {
      const filter = s.filter || 'all';
      const q = new URLSearchParams();
      if (s.workspace === 'team') q.set('workspace', 'team');
      if (filter !== 'all') q.set('filter', filter);
      return q.toString() ? `/sessions?${q}` : '/sessions';
    }
    case 'login':
    default: return '/';
  }
}
function routeFromLocation() {
  const raw = location.pathname.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const remote = raw[0] === 'team';
  const parts = remote ? raw.slice(1) : raw;
  const params = new URLSearchParams(location.search);
  const filter = params.get('filter') || 'all';
  const team = params.get('team') === '1';
  const workspace = params.get('workspace') === 'team' ? 'team' : 'personal';
  if (remote && !parts.length) return { view: 'team' };
  if (remote && parts[0] === 'sessions' && parts[1] === 'new') return { view: 'chat', new: true, remote: true, team: true };
  if (remote && parts[0] === 'sessions' && parts[1]) return { view: 'chat', id: parts[1], remote: true };
  if (remote) return { view: 'team' };
  if (parts[0] === 'board' && parts.length === 1) return { view: 'board' };
  if (parts[0] === 'issues' && parts[1] === 'new') return { view: 'issueNew' };
  if (parts[0] === 'issues' && parts[1]) return { view: 'issue', id: parts[1] };
  if (parts[0] === 'pipelines') return { view: 'pipelines' };
  if (parts[0] === 'voice') return { view: 'voice' };
  if (parts[0] === 'sessions' && parts[1] === 'new') return { view: 'chat', new: true, team, workspace };
  if (parts[0] === 'sessions' && parts[1]) return { view: 'chat', id: parts[1], workspace };
  if (parts[0] === 'sessions') return { view: 'sessions', filter, workspace };
  return { view: 'sessions', filter: 'all', workspace };
}
let navigationSeq = 0;
function navTo(state, { replace = false } = {}) {
  navigationSeq++;
  if (navSuppress) return;                       // we're rendering a popped route — don't push
  const prev = history.state;
  // Closing a sheet by tapping its backdrop/row queues the sheet entry for removal.
  // If that tap immediately navigates, replace the sheet entry with the destination
  // instead of leaving a dead entry that makes the next Back appear to do nothing.
  if (pendingSheetHistory) { pendingSheetHistory = null; replace = true; }
  // Replace (don't grow the stack) for: first entry, an explicit replace, the same
  // screen re-rendering (e.g. re-filtering the list / refresh), or stepping off the
  // login screen — so Back from the list leaves the app instead of flashing login.
  if (!prev || replace || routeKey(prev) === routeKey(state) || prev.view === 'login') {
    try { history.replaceState(state, '', routeUrl(state)); } catch {}
    return;
  }
  try { history.pushState(state, '', routeUrl(state)); } catch {}
}
function renderRoute(s) {
  navigationSeq++;
  navSuppress = true;
  try {
    if (!TOKEN) { show('login'); return; }
    // On a cold load of a deep-linked desktop route, CSS keeps the sessions screen
    // visible as the left sidebar even though the active route is chat/board/etc.
    // Hydrate that sidebar independently; otherwise it stays blank until another
    // navigation happens to fetch the session feed.
    if (isDesktopShell() && s && s.view !== 'login' && s.view !== 'sessions' && !isGuestHere()) {
      fetchSessions(curFilter || 'all', s.workspace || activeWorkspace()).catch(() => {});
    }
    // leaving the chat → drop the live socket (matches the old goBackFromChat)
    if (s && s.view !== 'chat' && s.view !== 'chatAttn' && ws) { try { ws.close(); } catch {} }
    const chatVisible = () => !$('chat').classList.contains('hidden');
    switch (s && s.view) {
      case 'login':     show('login'); break;
      case 'pipelines': openPipelines(); break;
      case 'board':     openBoard(); break;
      case 'voice':     if (typeof openVoice === 'function') openVoice(); else openSessions(); break;
      case 'issue':     openIssue(s.id); break;
      case 'issueNew':  openIssueNew(); break;
      case 'team':      if (typeof openTeam === 'function') openTeam(); else openSessions(); break;
      case 'chat':
        if (s.id && cur.id === s.id && chatVisible()) { if (attnMode) closeAttention(); break; } // just closing the overlay
        if (attnMode) closeAttention();
        // `remote` chats live on the box we joined — re-resolve the endpoint here so a
        // reload or Back/Forward lands on the same server the chat was opened against.
        if (s.remote && !teamEp() && !isGuestHere()) { openSessions(); break; }
        if (s.id) openChat({ id: s.id, title: s.title, agent: s.agent, ep: s.remote ? teamApiEp() : null, workspace: s.workspace, shared: !!s.remote || s.workspace === 'team', team: !!s.remote || s.workspace === 'team' });
        else if (s.new) {
          const teamNew = !!s.team || !!s.remote || s.workspace === 'team';
          openChat({ id: null, title: 'New chat', cwd: teamNew ? (teamWorkspaceRoot() || defaultCwd) : defaultCwd, agent: teamNew ? (s.agent === 'claude' ? 'claude' : 'codex') : configuredDefaultAgent(), ep: s.remote ? teamApiEp() : null, workspace: teamNew ? 'team' : 'personal', shared: teamNew, team: teamNew });
        }
        else if (s.key && cur.key === s.key) { show('chat'); if (!ws || ws.readyState > 1) connectWS(); }
        else openSessions();
        break;
      case 'chatAttn':
        if (s.id && cur.id === s.id && chatVisible()) { if (!attnMode) showAttention(); }
        else if (s.id) { openChat({ id: s.id, title: s.title, agent: s.agent, workspace: s.workspace, shared: s.workspace === 'team', team: s.workspace === 'team' }).then(() => showAttention()); }
        else if (s.key && cur.key === s.key) { show('chat'); if (!ws || ws.readyState > 1) connectWS(); if (!attnMode) showAttention(); }
        else openSessions();
        break;
      case 'sessions':
      default:          openSessions((s && s.filter) || 'all', s && s.workspace); break;
    }
  } finally { navSuppress = false; }
}
window.addEventListener('popstate', (e) => {
  // Full-screen thread voice: Back minimizes it to the bar instead of leaving the chat.
  if (window.ThreadVoice && ThreadVoice.onPopState && ThreadVoice.onPopState()) return;
  // A bottom sheet is open: the Back gesture / browser Back should dismiss the sheet
  // (it pushed its own history entry in showSheet) and leave the screen underneath
  // untouched — not navigate away and strand the drawer on top of the next screen.
  if (!$('sheet').classList.contains('hidden')) { closeSheet({ fromHistory: true }); return; }
  renderRoute(e.state);
});
function toast(m, ms = 2200, action) {
  const t = $('toast'); t.innerHTML = '';
  const label = document.createElement('span'); label.textContent = m; t.appendChild(label);
  if (action && action.label && action.fn) {
    const b = document.createElement('button'); b.className = 'toastAct'; b.type = 'button'; b.textContent = action.label;
    b.onclick = (e) => { e.stopPropagation(); clearTimeout(t._t); t.classList.add('hidden'); action.fn(); };
    t.appendChild(b);
  }
  t.classList.remove('hidden'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.add('hidden'), ms);
}
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const isPlaceholderChatTitle = (s) => /^New (Claude |Codex )?chat$/i.test(String(s || '').trim());
async function api(path, opts = {}) {
  const { ep = LOCAL_EP, ...init } = opts;
  const r = await fetch(epUrl(ep, path), { ...init, headers: { Authorization: 'Bearer ' + ep.token, ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(init.headers || {}) } });
  if (r.status === 401) {
    // A revoked guest token is dead forever — keeping it around just makes every
    // Team request fail silently. The owner's own token is never dropped on a 401
    // (it's long and annoying to re-enter, and a 401 there means a transient fault).
    if (ep.remote) onTeamAccessLost();
    throw new Error('unauthorized');
  }
  return r;
}
function setChatTitle(title) {
  const t = $('chatTitle'); if (!t) return;
  t.textContent = title || 'New chat';
  t.title = title || 'New chat';
}
function cleanCopyText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00a0/g, ' ')
    .trim();
}
// One tap copies a fenced code block; delegated so re-rendered and streaming messages keep working.
function handleCodeCopyClick(e) {
  const btn = e.target.closest && e.target.closest('.codeCopy');
  if (!btn) return false;
  e.preventDefault(); e.stopPropagation();
  const code = btn.parentElement.querySelector('pre code');
  // Indentation and blank lines are part of the code, so copy the block verbatim.
  if (code) writeClipboardText(code.textContent, 'Copied', { exact: true });
  return true;
}
document.addEventListener('click', handleCodeCopyClick);
async function writeClipboardText(text, label = 'Copied', { exact = false } = {}) {
  const clean = exact ? String(text || '') : cleanCopyText(text);
  if (!clean) { toast('Nothing to copy'); return false; }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(clean);
    else throw new Error('clipboard unavailable');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = clean; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {}
    ta.remove();
  }
  toast(label);
  return true;
}
function teamChatShareUrl(chat = cur) {
  if (!chat || !chat.id || !chat.shared || chat.workspace !== 'team') return '';
  const path = routeUrl({
    view: 'chat',
    id: chat.id,
    title: chat.title,
    remote: !!(chat.ep && chat.ep.remote),
    workspace: 'team',
  });
  return new URL(path, location.origin).href;
}
async function copyTeamChatLink(chat = cur) {
  const url = teamChatShareUrl(chat);
  if (!url) {
    toast(chat && chat.id ? 'Share this chat with your team first' : 'Send a message before copying a link');
    return false;
  }
  return writeClipboardText(url, 'Team chat link copied');
}
// Client bootstrap (filled from /api/config): $HOME for path-shortening + which optional
// integrations are wired, so we can hide the Board / Linear UI when they aren't set up.
let CFG = { home: '', ownerName: 'you', defaultCwd: '', appSettings: { defaultCwd: '', envDefaultCwd: '', defaultAgent: 'claude', codexSandbox: 'off' }, features: { linear: false, brain: false, voice: false, codex: false, gemini: false, agy: false }, promptTemplates: [], hooks: [] };
async function loadConfig() {
  try { CFG = await (await api('/api/config')).json(); } catch {}
  try { CFG.promptTemplates = (await (await api('/api/prompt-templates')).json()).templates || []; } catch { CFG.promptTemplates = []; }
  try { CFG.hooks = (await (await api('/api/hooks')).json()).hooks || []; } catch { CFG.hooks = []; }
  applyConfig();
}
function applyConfig() {
  const f = (CFG && CFG.features) || {};
  const setVis = (id, on) => { const el = $(id); if (el) el.style.display = on ? '' : 'none'; };
  setVis('boardBtn', !!f.linear);       // header Linear-board button
  setVis('attnTabLinear', !!f.linear);  // Linear tab in the needs-attention panel
  applyTeamChrome();
  if (CFG.defaultCwd) defaultCwd = CFG.defaultCwd;
  if (CFG.appSettings && CFG.appSettings.codexSandbox) DEFAULT_SETTINGS.codex.sandbox = CFG.appSettings.codexSandbox;
  if (!LS.getItem('box_agent') && cur && !cur.id) { cur.agent = configuredDefaultAgent(); refreshAgentChip(); }
}
/* ---------- what this browser is allowed to do ----------
   Two reduced modes exist, and both are enforced server-side — this only hides controls
   that would 403 rather than letting them fail in the user's face.
   • guest mode: we're signed in to THIS box with a guest token (a teammate with no server
     of their own). The whole owner surface — settings, accounts, board, session feed — is
     gone; the Team screen is the app.
   • foreign chat: an owner of their own box, viewing a chat that runs on a teammate's. */
const chatIsForeign = () => !!(cur && cur.ep && cur.ep.remote) || isGuestHere();
function applyTeamChrome() {
  const guest = isGuestHere();
  document.body.classList.toggle('guestMode', guest);
  const setVis = (id, on) => { const el = $(id); if (el) el.style.display = on ? '' : 'none'; };
  if (guest) {
    for (const id of ['settingsBtn', 'boardBtn', 'voiceBtn', 'sessSearchBtn', 'sessionMenuBtn', 'bulkBtn']) setVis(id, false);
  }
}
function applyChatCapabilities() {
  const foreign = chatIsForeign();
  const setVis = (id, on) => { const el = $(id); if (el) el.style.display = on ? '' : 'none'; };
  setVis('archiveBtn', !foreign);   // archive/favorite/fork/schedule are the owner's calls
  setVis('threadVoiceBtn', !foreign); // voice runs on this box's OpenAI key + this box's agents
  setVis('attnBtn', !foreign);      // the needs-attention inbox is the box owner's queue
}
function scrollBottom(smooth) { const m = $('messages'); m.scrollTo({ top: m.scrollHeight, behavior: smooth ? 'smooth' : 'auto' }); updateToBottom(); }
function atBottom() { const m = $('messages'); return m.scrollHeight - m.scrollTop - m.clientHeight < 90; }
// Streaming replies continually change the height of the last message. Capture the
// user's intent before mutating the DOM so updates follow the bottom only when the
// user was already there; someone reading older messages keeps the same viewport.
function preservedChatScrollTop(viewport, nextHeight, prepend = false) {
  if (!viewport || viewport.follow) return nextHeight;
  return viewport.top + (prepend ? Math.max(0, nextHeight - viewport.height) : 0);
}
function captureChatViewport() {
  const m = $('messages');
  return { top: m.scrollTop, height: m.scrollHeight, follow: atBottom() };
}
function restoreChatViewport(viewport, prepend = false) {
  if (!viewport) return;
  const m = $('messages');
  m.scrollTop = Math.max(0, preservedChatScrollTop(viewport, m.scrollHeight, prepend));
  updateToBottom();
}
function maybeScroll() { if (atBottom()) scrollBottom(); else updateToBottom(); }
function updateToBottom() { const b = $('toBottom'); if (b) b.classList.toggle('hidden', atBottom()); }
$('messages').addEventListener('scroll', updateToBottom);
$('toBottom').onclick = () => scrollBottom(true);

// Swipe right to go back from the chat — iOS-native: only from the LEFT EDGE
// (a ~36px band, like the system interactive-pop gesture), not the left third.
// Engages only on a clearly RIGHTWARD, horizontal-dominant drag, and never on code
// blocks / inputs (so their scroll/typing still works) or vertical scrolls. Mirrors
// the top-left back button: closes the bell panel if open, else returns to the list.
(function swipeBack() {
  const el = $('chat'); let sx = 0, sy = 0, tracking = false, decided = false, horiz = false;
  const EDGE = 36;   // left-edge band (CSS px) ≈ iOS edge-pan; not a third of the screen
  const reset = () => { el.style.transition = 'transform .18s ease'; el.style.transform = ''; setTimeout(() => { el.style.transition = ''; }, 200); };
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { tracking = false; return; }
    const t = e.touches[0];
    tracking = t.clientX < EDGE && !(e.target.closest && e.target.closest('pre, code, textarea, input, select, .hljs'));
    sx = t.clientX; sy = t.clientY; decided = false; horiz = false;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const t = e.touches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
    if (!decided) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      decided = true; horiz = dx > 0 && Math.abs(dx) > Math.abs(dy) * 1.2;
      if (!horiz) { tracking = false; el.style.transform = ''; return; }   // vertical → let it scroll
      el.style.transition = '';
    }
    e.preventDefault();                                   // own the gesture (no scroll/selection)
    el.style.transform = `translateX(${Math.min(Math.max(dx, 0), 140)}px)`;
  }, { passive: false });
  const end = (e) => {
    if (!tracking) return; tracking = false;
    const dx = ((e.changedTouches[0] || {}).clientX || sx) - sx;
    reset();
    if (horiz && dx > 70) goBackFromChat();   // handles the attention overlay + history itself
  };
  el.addEventListener('touchend', end, { passive: true });
  el.addEventListener('touchcancel', end, { passive: true });
})();

// swipe from the left edge inside Pipelines: detail → list → sessions
(function pipesSwipeBack() {
  const el = $('pipelines'); if (!el) return;
  let sx = 0, sy = 0, tracking = false;
  el.addEventListener('touchstart', (e) => { const t = e.touches[0]; tracking = t.clientX < 30; sx = t.clientX; sy = t.clientY; }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (!tracking) return; const t = e.touches[0]; const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dy) > Math.abs(dx) + 8) { tracking = false; el.style.transform = ''; return; }
    if (dx > 0) el.style.transform = `translateX(${Math.min(dx, 130)}px)`;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!tracking) return; tracking = false;
    const dx = e.changedTouches[0].clientX - sx;
    el.style.transition = 'transform .18s ease'; el.style.transform = '';
    setTimeout(() => { el.style.transition = ''; }, 200);
    if (dx > 75) { if (pipeView === 'detail') openPipelines(); else history.back(); }
  }, { passive: true });
})();

/* ---------- SVG icons (native-style) ---------- */
const SVG = (p, o = {}) => `<svg viewBox="0 0 24 24" fill="${o.fill || 'none'}" stroke="${o.fill ? 'none' : 'currentColor'}" stroke-width="${o.w || 2}" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
const ICONS = {
  key: SVG('<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M15.5 7.5L18 10"/>'),
  plus: SVG('<path d="M12 5v14M5 12h14"/>'),
  back: SVG('<path d="M15 5l-7 7 7 7"/>', { w: 2.3 }),
  power: SVG('<path d="M12 4v8M7.5 7a8 8 0 1 0 9 0"/>'),
  folder: SVG('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  key: SVG('<circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15.5 12v2.5"/>', { w: 1.9 }),
  pencil: SVG('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  paperclip: SVG('<path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>'),
  mic: SVG('<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 19v3"/>'),
  'chevron-down': SVG('<path d="M6 9l6 6 6-6"/>', { w: 2.3 }),
  'chevron-up': SVG('<path d="M6 15l6-6 6 6"/>', { w: 2.3 }),
  waveform: SVG('<path d="M4 10v4M8 6v12M12 3v18M16 7v10M20 10v4"/>', { w: 2.1 }),
  send: SVG('<path d="M12 19V5M5 12l7-7 7 7"/>', { w: 2.4 }),
  stop: SVG('<rect x="6" y="6" width="12" height="12" rx="3"/>', { fill: 'currentColor' }),
  close: SVG('<path d="M6 6l12 12M18 6L6 18"/>', { w: 2.2 }),
  check: SVG('<path d="M5 13l4 4L19 7"/>', { w: 2.4 }),
  code: SVG('<path d="M8 9l-3 3 3 3M16 9l3 3-3 3"/>', { w: 2.1 }),
  at: SVG('<circle cx="12" cy="12" r="4"/><path d="M16 12v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1"/>', { w: 1.8 }),
  file: SVG('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>'),
  fold: SVG('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  'arrow-up-dir': SVG('<path d="M12 19V6M6 12l6-6 6 6"/>', { w: 2.1 }),
  laptop: SVG('<rect x="4" y="5" width="16" height="11" rx="1.6"/><path d="M2 20h20"/>', { w: 1.8 }),
  chat: SVG('<path d="M20 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/>', { w: 1.9 }),
  'arrow-down': SVG('<path d="M12 5v14M5 12l7 7 7-7"/>', { w: 2.2 }),
  pulse: SVG('<path d="M3 12h4l3 8 4-16 3 8h4"/>', { w: 2 }),
  moon: SVG('<path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.7 6.7 0 0 0 9.8 9.8z"/>', { w: 2 }),
  sun: SVG('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>', { w: 2 }),
  clipboard: SVG('<rect x="9" y="2" width="6" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>', { w: 2 }),
  copy: SVG('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>', { w: 2 }),
  branch: SVG('<path d="M6 3v7a4 4 0 0 0 4 4h8"/><path d="M18 9l4 5-4 5"/><circle cx="6" cy="3" r="2"/><circle cx="6" cy="21" r="2"/><path d="M6 10v9"/>', { w: 1.9 }),
  trash: SVG('<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h2a2 2 0 0 1 2 2v2"/>', { w: 1.9 }),
  archive: SVG('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>', { w: 1.9 }),
  unarchive: SVG('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M12 17v-6M8.5 14.5L12 11l3.5 3.5"/>', { w: 1.9 }),
  star: SVG('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>', { w: 1.8 }),
  'star-filled': SVG('<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>', { fill: 'currentColor' }),
  bell: SVG('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>', { w: 2 }),
  list: SVG('<path d="M8 6h13M8 12h13M8 18h11"/><circle cx="3.5" cy="6" r="1" fill="currentColor"/><circle cx="3.5" cy="12" r="1" fill="currentColor"/><circle cx="3.5" cy="18" r="1" fill="currentColor"/>', { w: 2 }),
  'list-check': SVG('<path d="M10 6h11M10 12h11M10 18h9"/><path d="M3 6.5l1.5 1.5L8 4.5M3 12.5l1.5 1.5L8 10.5M3 18.5l1.5 1.5L8 16.5"/>', { w: 2 }),
  board: SVG('<rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="11" rx="1"/><rect x="17" y="4" width="4" height="14" rx="1"/>', { w: 1.9 }),
  'sidebar-collapse': SVG('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M16 9l-3 3 3 3"/>', { w: 1.9 }),
  'sidebar-expand': SVG('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M13 9l3 3-3 3"/>', { w: 1.9 }),
  search: SVG('<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>', { w: 2 }),
  more: SVG('<circle cx="5" cy="12" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/><circle cx="19" cy="12" r="1" fill="currentColor"/>'),
  team: SVG('<circle cx="9" cy="8" r="3.2"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16.5 5.4a3.2 3.2 0 0 1 0 5.2M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>', { w: 1.9 }),
  share: SVG('<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/>', { w: 1.9 }),
  settings: SVG('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1A2 2 0 1 1 4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1A2 2 0 1 1 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3h.1A1.7 1.7 0 0 0 10 3V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1A2 2 0 1 1 19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1A1.7 1.7 0 0 0 21 10h0a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>', { w: 1.8 }),
};
function paintIcons(root = document) { root.querySelectorAll('[data-icon]').forEach((el) => { if (!el._painted) { el.innerHTML = ICONS[el.dataset.icon] || ''; el._painted = 1; } }); }

const THEME_KEY = 'box_theme';
const SIDEBAR_COLLAPSED_KEY = 'box_sidebar_collapsed';
const themeMq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
function resolveTheme(theme) { return theme === 'dark' || (theme !== 'light' && themeMq && themeMq.matches) ? 'dark' : 'light'; }
function applyTheme(theme = LS.getItem(THEME_KEY) || 'auto') {
  const resolved = resolveTheme(theme);
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#101214' : '#faf9f7');
  const btn = $('themeBtn');
  if (btn) { btn.dataset.icon = resolved === 'dark' ? 'sun' : 'moon'; btn._painted = 0; btn.innerHTML = ''; paintIcons(btn.parentElement || document); }
}
function setTheme(theme) { LS.setItem(THEME_KEY, theme); applyTheme(theme); toast(`Theme: ${theme}`); }
// One tap flips straight between light and dark off whatever's currently showing — no sheet, no Auto.
function toggleTheme() { setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); }
if (themeMq) {
  const syncTheme = () => { if ((LS.getItem(THEME_KEY) || 'auto') === 'auto') applyTheme('auto'); };
  if (themeMq.addEventListener) themeMq.addEventListener('change', syncTheme);
  else if (themeMq.addListener) themeMq.addListener(syncTheme);
}
applyTheme();

function updateSidebarButtons() {
  const collapsed = document.body.classList.contains('sidebarCollapsed');
  const collapseBtn = $('sidebarCollapseBtn');
  if (collapseBtn) {
    collapseBtn.dataset.icon = collapsed ? 'sidebar-expand' : 'sidebar-collapse';
    collapseBtn.title = collapsed ? 'expand sidebar' : 'collapse sidebar';
    collapseBtn.setAttribute('aria-label', collapseBtn.title);
    collapseBtn._painted = 0; collapseBtn.innerHTML = '';
  }
  const restoreBtn = $('sidebarRestoreBtn');
  if (restoreBtn) {
    restoreBtn.title = 'expand sidebar';
    restoreBtn.setAttribute('aria-label', restoreBtn.title);
    restoreBtn._painted = 0; restoreBtn.innerHTML = '';
  }
  paintIcons(document);
}
function applySidebarCollapsed() {
  const collapsed = isDesktopShell() && LS.getItem(SIDEBAR_COLLAPSED_KEY) === '1';
  document.body.classList.toggle('sidebarCollapsed', collapsed);
  updateSidebarButtons();
}
function setSidebarCollapsed(collapsed) {
  if (collapsed) LS.setItem(SIDEBAR_COLLAPSED_KEY, '1');
  else LS.removeItem(SIDEBAR_COLLAPSED_KEY);
  applySidebarCollapsed();
}
function toggleSidebarCollapsed() {
  if (!isDesktopShell()) return;
  setSidebarCollapsed(!document.body.classList.contains('sidebarCollapsed'));
}
if (desktopMq) {
  const syncSidebarCollapse = () => applySidebarCollapsed();
  if (desktopMq.addEventListener) desktopMq.addEventListener('change', syncSidebarCollapse);
  else if (desktopMq.addListener) desktopMq.addListener(syncSidebarCollapse);
}

/* ---------- markdown (compact, for chat bubbles) ---------- */
const ABS_PATH_RE = /(^|[\s([])((?:sandbox:\/mnt\/data\/|~|\/(?:tmp|home|opt|var|run|mnt|Volumes|Users))[^\s<>"'`)]{2,})/g;
const PREVIEW_IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|heic|heif|avif|tiff?)(?:[?#].*)?$/i;
const PREVIEW_VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v)$/i;
const mdAttr = value => esc(value).replace(/"/g, '&quot;');
const PDF_EXT_RE = /\.pdf(?:[?#].*)?$/i;
const LOCAL_PATH_RE = /^(~|\/(?:tmp|home|opt|var|run|mnt|Volumes|Users))(?:\/|$)/;
// Extensions worth auto-linking when an agent mentions a *relative* path in chat. Deliberately
// excludes code exts (js/ts/py/…) — those are noisy in technical prose and already shown via
// Edit/Write tool chips. Focused on deliverables: docs, data, media.
const REL_FILE_EXTS = 'png|jpe?g|gif|webp|svg|bmp|heic|heif|avif|tiff?|pdf|csv|tsv|xls|xlsx|xlsm|xlsb|ods|docx?|pptx?|txt|log|md|markdown|json|ya?ml|html?|xml|zip|tar|gz|tgz|mp4|mov|webm|m4v|mkv|mp3|wav|m4a|aac|ogg|flac';
// A relative file token preceded by a word-boundary char. The (^|[\s([]) prefix keeps it from
// matching inside generated HTML attributes or URLs (those are preceded by " or /, not a boundary).
const REL_FILE_RE = new RegExp('(^|[\\s([])((?:\\.\\/)?(?:[\\w.-]+\\/)*[\\w.-]+\\.(?:' + REL_FILE_EXTS + '))\\b', 'gi');
const REL_FILE_LONE_RE = new RegExp('^(?:\\.\\/)?(?:[\\w.-]+\\/)*[\\w.-]+\\.(?:' + REL_FILE_EXTS + ')$', 'i');
// Resolve a relative path against the active session's working dir → absolute box path.
function resolveRelPath(rel) {
  const base = String((cur && cur.cwd) || (CFG && CFG.defaultCwd) || (CFG && CFG.home) || '').replace(/\/$/, '');
  if (!base) return '';
  return base + '/' + String(rel || '').replace(/^\.\//, '');
}
function cleanPreviewPath(raw) {
  let path = String(raw || '');
  let suffix = '';
  while (/[.,;:!?]$/.test(path)) { suffix = path.slice(-1) + suffix; path = path.slice(0, -1); }
  return { path, suffix };
}
function expandBoxPath(path) {
  path = String(path || '').trim();
  const home = (CFG && CFG.home) || '/home/factory';
  if (path === '~') return home;
  if (path.startsWith('~/')) return home + path.slice(1);
  return path;
}
function decodePathMaybe(path) {
  let value = String(path || '').trim();
  const unwrapMarkdownDestination = () => {
    if (value.startsWith('&lt;') && value.endsWith('&gt;')) value = value.slice(4, -4).trim();
    else if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  };
  unwrapMarkdownDestination();
  try { value = decodeURIComponent(value); } catch {}
  unwrapMarkdownDestination();
  return value.replace(/^sandbox:(?=\/mnt\/data\/)/i, '');
}
function displayPath(path) {
  const home = (CFG && CFG.home) || '/home/factory';
  const s = String(path || '');
  return s === home ? '~' : s.startsWith(home + '/') ? '~' + s.slice(home.length) : s;
}
const pathResolveCache = new Map();
let pathResolveQueue = new Map();
let pathResolveTimer = null;
const pathResolveKey = (path, cwd = (cur && cur.cwd) || '') => String(cwd || '') + '\n' + cleanPreviewPath(path).path;
function cacheResolvedPath(raw, result, cwd = (cur && cur.cwd) || '') {
  const token = cleanPreviewPath(raw).path;
  if (!token) return;
  // The resolver can return a same-named file from a different directory.
  // Never substitute unrelated proof when the author supplied an absolute path.
  const explicit = expandBoxPath(token);
  const exact = !LOCAL_PATH_RE.test(explicit) || result?.path === explicit;
  const value = exact && result && result.found && result.path ? { found: true, path: result.path } : { found: false };
  pathResolveCache.set(pathResolveKey(token, cwd), value);
  if (value.found) pathResolveCache.set(pathResolveKey(value.path, cwd), value);
}
function verifiedPath(raw) {
  const token = cleanPreviewPath(raw).path;
  if (!token) return null;
  const cached = pathResolveCache.get(pathResolveKey(token));
  if (cached) return cached.found ? cached.path : null;
  queuePathResolve(token);
  return null;
}
function queuePathResolve(raw) {
  const token = cleanPreviewPath(raw).path;
  if (!token || pathResolveCache.has(pathResolveKey(token))) return;
  pathResolveQueue.set(pathResolveKey(token), token);
  clearTimeout(pathResolveTimer);
  pathResolveTimer = setTimeout(() => {
    const cwd = (cur && cur.cwd) || '';
    const refs = [...pathResolveQueue.values()];
    pathResolveQueue = new Map();
    resolvePathRefs(refs, cwd).then((changed) => { if (changed) rerenderResolvedMarkdown(Array.isArray(changed) ? changed : null); }).catch(() => {});
  }, 80);
}
async function resolvePathRefs(refs, cwd = (cur && cur.cwd) || '') {
  const paths = [...new Set((refs || []).map((r) => cleanPreviewPath(r).path).filter(Boolean))].slice(0, 80);
  const missing = paths.filter((p) => !pathResolveCache.has(pathResolveKey(p, cwd)));
  if (!missing.length) return false;
  let data;
  try {
    data = await (await api('/api/resolve-paths', { method: 'POST', body: JSON.stringify({ cwd, paths: missing }) })).json();
  } catch {
    return false;
  }
  const results = data && data.results || {};
  for (const p of missing) cacheResolvedPath(p, results[p], cwd);
  return missing;   // truthy (non-empty) — callers pass it to rerenderResolvedMarkdown to scope the re-render
}
function collectLocalPathRefs(text) {
  const refs = [];
  const add = (p) => { const token = cleanPreviewPath(p).path; if (token) refs.push(token); };
  const s = String(text || '');
  // Exclude link destinations from the bare-path scan. Spaces can otherwise
  // enqueue a partial path and a second, unrelated basename lookup.
  const plain = s.replace(/`([^`]+)`|!?\[[^\]\n]*\]\((<[^>\n]+>|[^)\n]+)\)/g, (_, code, dest) => {
    const path = expandBoxPath(decodePathMaybe(code ?? dest));
    if (LOCAL_PATH_RE.test(path) || (code && REL_FILE_LONE_RE.test(path))) add(path);
    return ' ';
  });
  for (const m of plain.matchAll(ABS_PATH_RE)) add(expandBoxPath(decodePathMaybe(m[2])));
  if (cur && cur.cwd) {
    for (const m of plain.matchAll(REL_FILE_RE)) add(m[2]);
  }
  return refs;
}
function messagePathRefs(m) {
  if (!m || m.role === 'user') return [];
  return (m.parts || []).filter((p) => p && p.t === 'text').flatMap((p) => collectLocalPathRefs(p.text || ''));
}
// Re-render only the blocks that actually mention a newly-resolved path. Re-rendering
// every .mdBlock nuked and rebuilt the whole chat's DOM (aborting in-flight <img> loads,
// then re-downloading them) each time one path resolved.
function rerenderResolvedMarkdown(paths) {
  const viewport = captureChatViewport();
  const names = (paths || []).map((p) => String(p).split('/').filter(Boolean).pop() || String(p));
  const touches = (txt) => !paths || paths.some((p, i) => txt.includes(p) || (names[i] && txt.includes(names[i]))) ||
    collectLocalPathRefs(txt).some(p => paths.includes(p));
  for (const el of document.querySelectorAll('.mdBlock')) {
    if (el._rawMdText != null && el._rawMdText && touches(el._rawMdText)) setMarkdown(el, md(el._rawMdText));
  }
  if (live && live.textEl && live.raw && touches(live.raw)) {
    liveMdCache = { cut: -1, html: '' };   // cached prefix may now render differently
    renderLiveText(true);
  }
  restoreChatViewport(viewport);
}
// A streaming edit or another file resolving must not restart a playing video.
// Patch only the branches containing a player, leaving identical nodes in place.
function setMarkdown(el, html) {
  if (!el.querySelector?.('video, iframe')) { el.innerHTML = html; return; }
  const next = document.createElement('template');
  next.innerHTML = html;
  function update(parent, target) {
    const children = [...target.childNodes];
    children.forEach((node, i) => {
      const old = parent.childNodes[i];
      if (!old) parent.append(node);
      else if (old.isEqualNode(node)) return;
      else if (old.nodeName === node.nodeName && old.querySelector?.('video, iframe') && old.cloneNode().isEqualNode(node.cloneNode())) update(old, node);
      else old.replaceWith(node);
    });
    while (parent.childNodes.length > children.length) parent.lastChild.remove();
  }
  update(el, next.content);
}
function mediaPreview(url, label, video, downloadUrl) {
  const fail = "this.closest('.mdMedia').classList.add('mdMediaFailed')";
  const media = video
    ? `<video controls playsinline preload="metadata" aria-label="${mdAttr(label)}" src="${mdAttr(url)}" onerror="${fail}"></video>`
    : `<button type="button" class="mdZoom" aria-label="Enlarge ${mdAttr(label)}"><img class="mdImg" src="${mdAttr(url)}" alt="${mdAttr(label)}" loading="lazy" decoding="async" onerror="${fail}"></button>`;
  const action = downloadUrl
    ? `<a download href="${mdAttr(downloadUrl)}" aria-label="Download ${mdAttr(label)}">Download</a>`
    : `<a href="${mdAttr(url)}" target="_blank" rel="noopener">Open image</a>`;
  return `<span class="mdMedia">${media}<span class="mdMediaError" role="status">Preview unavailable</span>` +
    `<span class="mdMediaCaption"><span>${esc(label)}</span>${action}</span></span>`;
}
// <reportDir>/<YYYYMMDD>-<slug>.html: a self-contained hand-off report (server/html-report.mjs).
function isReportPath(path) {
  const dir = String((CFG && CFG.reportDir) || '/mnt/data/reports').replace(/\/+$/, '');
  return path.startsWith(dir + '/') && /^\d{8}-[a-z0-9][a-z0-9-]{0,79}\.html$/.test(path.slice(dir.length + 1));
}
const reportUrl = (p) => epUrl(chatEp(), '/api/report?path=' + encodeURIComponent(p)) + '&token=' + encodeURIComponent(chatEp().token);
// Inline preview in an iframe with every sandbox flag off: no scripts, opaque origin.
// The server repeats the sandbox in the response CSP, which also covers Open fullscreen.
function reportPreview(path, label) {
  const url = reportUrl(path);
  return `<span class="mdReport">` +
    `<span class="mdReportHead"><span class="fileCardIcon html">HTML</span><span class="mdReportName" title="${mdAttr(path)}">${esc(label)}</span>` +
    `<a class="mdReportOpen" href="${mdAttr(url)}" target="_blank" rel="noopener noreferrer">Open fullscreen</a></span>` +
    `<iframe class="mdReportFrame" sandbox="" referrerpolicy="no-referrer" loading="lazy" title="Report: ${mdAttr(label)}" src="${mdAttr(url)}"></iframe>` +
    `</span>`;
}
// A box-secret link in a reply → a card that takes the value outside the chat. What it
// asks for and where it goes come from the server, never from the message text.
const SECRET_LINK_RE = /^(?:https?:\/\/[^/]+)?\/secret\/([0-9a-f]{24})$/;
function filePreviewChip(absPath, label) {
  const expanded = expandBoxPath(absPath);
  const shown = label != null ? String(label) : displayPath(expanded);
  if (isReportPath(expanded)) return reportPreview(expanded, String(expanded).split('/').pop());
  const video = PREVIEW_VIDEO_EXT_RE.test(expanded);
  if (video || PREVIEW_IMG_EXT_RE.test(expanded)) {
    return mediaPreview(rawFileUrl(expanded), shown, video, rawFileUrl(expanded, true));
  }
  if (PDF_EXT_RE.test(expanded)) {
    return `<span class="pathPreview pathPreviewPdf" data-path="${mdAttr(expanded)}" title="${mdAttr(expanded)}">` +
      `<span class="pdfBadge">PDF</span><span class="pathPreviewText">${esc(shown)}</span></span>`;
  }
  return `<span class="pathPreview" data-path="${mdAttr(expanded)}" title="${mdAttr(expanded)}">` +
    `<span class="pathPreviewIcon">${ICONS.file}</span><span class="pathPreviewText">${esc(shown)}</span></span>`;
}
function pathPreviewHtml(rawPath) {
  const { path, suffix } = cleanPreviewPath(rawPath);
  if (!path || path.length < 3) return esc(rawPath || '');
  const normalized = expandBoxPath(decodePathMaybe(path.replace(/&amp;/g, '&')));
  const hit = verifiedPath(normalized);
  return (hit ? filePreviewChip(hit, displayPath(normalized)) : path) + suffix;
}
function localPathLinkHtml(label, href) {
  const path = expandBoxPath(decodePathMaybe(href));
  if (!LOCAL_PATH_RE.test(path)) return null;
  const lbl = String(label || '').trim();
  const hit = verifiedPath(path);
  if (hit) return filePreviewChip(hit, lbl || path.split('/').pop() || path);
  const unavailable = pathResolveCache.get(pathResolveKey(path))?.found === false;
  return esc(lbl || displayPath(path)) + (unavailable ? ' (file unavailable)' : '');
}
// A lone backticked token that is just a file path → clickable chip instead of plain <code>.
// Agents very often write paths in backticks (`output/report.pdf`); this makes those tappable.
function lonePathChip(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length < 3) return null;
  const exp = expandBoxPath(decodePathMaybe(s));
  if (LOCAL_PATH_RE.test(exp)) { const hit = verifiedPath(exp); return hit ? filePreviewChip(hit, displayPath(exp)) : null; }
  if (cur && cur.cwd && REL_FILE_LONE_RE.test(s)) { const hit = verifiedPath(s); return hit ? filePreviewChip(hit, s) : null; }
  return null;
}
// Memory references belong in the transcript, not the rendered answer. Work on
// the accumulated text so the opening tag can arrive across websocket frames.
function assistantDisplayText(text, streaming = false) {
  const open = '<oai-mem-citation>';
  if (!text.includes(open) && !(streaming && text.includes('<'))) return text;
  const lines = text.split('\n');
  const visible = [];
  let fence = '', citation = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!citation) {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && line.trim() === marker[1]) fence = '';
        visible.push(line);
        continue;
      }
      if (marker) fence = marker[1];
      if (streaming && i === lines.length - 1 && line && open.startsWith(line)) break;
      if (!line.startsWith(open)) { visible.push(line); continue; }
      citation = true;
    }
    const close = '</oai-mem-citation>';
    const end = line.indexOf(close);
    if (end < 0) continue;
    citation = false;
    line = line.slice(end + close.length);
    if (line.trim()) visible.push(line);
  }
  return visible.join('\n');
}

function cleanConversationCopy(markdown) {
  // The export includes **You** sections too. Only filter Codex's replies.
  return markdown.replace(/^(\*\*Codex\*\*\n\n)([\s\S]*?)(?=\n\n---\n\n\*\*(?:You|Codex)\*\*\n\n|(?![\s\S]))/gm,
    (_, role, body) => role + assistantDisplayText(body));
}

function renderLiveText(streaming = false, incremental = false) {
  const text = assistantDisplayText(live.raw, streaming);
  live.textEl._rawMdText = text;
  setMarkdown(live.textEl, incremental ? liveMdHtml(text) : md(text));
}

function md(src) {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  let html = '', i = 0, list = null, nextOrderedListStart = 1;
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  const resetOrderedList = () => { nextOrderedListStart = 1; };
  // Like esc() but won't double-encode existing HTML entities (&amp; &lt; &#123; etc.)
  const safeEsc = (t) => t.replace(/&(?![#a-zA-Z]\w*;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (t) => {
    // Stash generated markup so path detection and emphasis never rewrite attributes.
    const fragments = [];
    const stash = html => `${fragments.push(html) - 1}`;
    t = t.replace(/[]/g, '').replace(/`([^`]+)`|(!?)\[([^\]\n]*)\]\((<[^>\n]+>|[^)\n]+)\)/g, (_, code, image, label, dest) => {
      if (code != null) return stash(lonePathChip(code) ?? `<code>${safeEsc(code)}</code>`);
      const local = localPathLinkHtml(label, dest);
      if (local != null) return stash(local);
      const href = dest.trim().replace(/^<(.+)>$/, '$1');
      const http = /^https?:\/\//i.test(href);
      const secret = SECRET_LINK_RE.exec(href);
      if (secret && !chatEp().remote && !isGuestHere()) return stash(secretCard(secret[1]));
      if (image && http && PREVIEW_IMG_EXT_RE.test(href)) return stash(mediaPreview(href, label || 'Image', false));
      if (!http && (image || /^(?!mailto:|tel:)[^/?#]*:/i.test(href))) return stash(esc(label));
      return stash(`<a href="${mdAttr(href)}" target="_blank" rel="noopener">${esc(label || href)}</a>`);
    });
    t = safeEsc(t);
    t = t.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    t = t.replace(/(^|[\s(])(https?:\/\/[^\s<)"]+)/g, (_, pre, url) => pre + stash(`<a href="${url}" target="_blank" rel="noopener">${url}</a>`));
    t = t.replace(ABS_PATH_RE, (_, pre, path) => pre + stash(pathPreviewHtml(path)));
    if (cur && cur.cwd) t = t.replace(REL_FILE_RE, (m, pre, rel) => {
      const hit = verifiedPath(rel);
      return hit ? pre + stash(filePreviewChip(hit, rel)) : pre + rel;
    });
    return t.replace(/(\d+)/g, (_, n) => fragments[+n] ?? '');
  };
  const isTableRow = (ln) => /^\|.+\|$/.test(ln.trim());
  const isSepRow  = (ln) => /^\|[-|: ]+\|$/.test(ln.trim());
  while (i < lines.length) {
    const ln = lines[i];
    // fenced code block
    if (/^```/.test(ln)) { closeList(); const lang = ln.slice(3).trim(); const buf = []; i++; while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]); i++; html += `<div class="codeWrap"><button type="button" class="codeCopy" aria-label="Copy code">${ICONS.copy}<span>Copy</span></button><pre><code${lang ? ` class="language-${mdAttr(lang)}"` : ''}>${esc(buf.join('\n'))}</code></pre></div>`; continue; }
    // horizontal rule
    if (/^[ ]{0,3}([-*_][ ]{0,2}){3,}$/.test(ln.trim()) && ln.trim().length >= 3) { closeList(); resetOrderedList(); html += '<hr>'; i++; continue; }
    // headings
    const h = ln.match(/^(#{1,3})\s+(.*)/); if (h) { closeList(); resetOrderedList(); const l = h[1].length; html += `<h${l}>${inline(h[2])}</h${l}>`; i++; continue; }
    // tables — header + separator row
    if (isTableRow(ln) && i + 1 < lines.length && isSepRow(lines[i + 1])) {
      closeList();
      const parseCells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseCells(ln); i += 2;
      html += '<div class="mdtbl"><table><thead><tr>' + headers.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>';
      while (i < lines.length && isTableRow(lines[i])) { html += '<tr>' + parseCells(lines[i]).map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>'; i++; }
      html += '</tbody></table></div>'; continue;
    }
    // Continue top-level ordered steps across explanatory prose or bullet details. Agents
    // often restart each major step at "1.", but users should see 1, 2, 3; headings/dividers
    // intentionally begin a new sequence.
    const li = ln.match(/^[ \t]*([-*]|\d+\.)\s+(.*)/);
    if (li) {
      const t = /\d/.test(li[1]) ? 'ol' : 'ul';
      if (list !== t) {
        closeList();
        if (t === 'ol') {
          const suppliedStart = Number.parseInt(li[1], 10);
          const start = suppliedStart === 1 ? nextOrderedListStart : suppliedStart;
          html += `<ol${start > 1 ? ` start="${start}"` : ''}>`;
          nextOrderedListStart = start;
        } else html += '<ul>';
        list = t;
      }
      html += `<li>${inline(li[2])}</li>`;
      if (t === 'ol') nextOrderedListStart++;
      i++; continue;
    }
    if (/^\s*$/.test(ln)) {
      if (list) {
        let j = i + 1; while (j < lines.length && /^\s*$/.test(lines[j])) j++;
        const peek = j < lines.length && lines[j].match(/^[ \t]*([-*]|\d+\.)\s/);
        const pt = peek && (/\d/.test(peek[1]) ? 'ol' : 'ul');
        if (!peek || pt !== list) closeList();
      }
      i++; continue;
    }
    closeList(); const buf = [ln]; i++;
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^(#{1,3}\s|```|[ \t]*([-*]|\d+\.)\s|\|)/.test(lines[i])) buf.push(lines[i++]);
    html += `<p>${inline(buf.join('\n')).replace(/\n/g, '<br>')}</p>`;
  }
  closeList(); return html;
}

/* ---------- login ---------- */
$('loginBtn').onclick = login;
$('tokenInput').onkeydown = (e) => { if (e.key === 'Enter') login(); };
async function login() {
  const token = $('tokenInput').value.trim(); if (!token) return;
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  if (!r.ok) { $('loginErr').textContent = 'Wrong token'; return; }
  let role = 'owner';
  try { role = (await r.json()).role || 'owner'; } catch {}
  enterWithToken(token, role);
}
function enterWithToken(token, role = 'owner') {
  TOKEN = token; LS.setItem('cc_token', token);
  const initialRoute = role === 'guest'
    ? { view: 'sessions', filter: 'all', workspace: LS.getItem('box_workspace') === 'personal' ? 'personal' : 'team' }
    : ((history.state && history.state.returnTo) || routeFromLocation());
  navTo(initialRoute, { replace: true });
  loadConfig(); renderRoute(initialRoute); openLinkedSecret();
}
/* Google sign-in: the server runs the OAuth flow; Google opens in a separate window (a
   popup on desktop, Safari's overlay in an installed PWA), and this page polls once a
   second to claim the session token. The flow id is kept in localStorage so a same-tab
   redirect (popup blocked) can still finish when the callback sends us back to "/". */
const GFLOW_KEY = 'box_google_flow';
let googlePollTimer = null;
fetch('/api/auth/google/config').then((r) => r.json()).then((j) => {
  if (!j || !j.enabled) return;
  $('googleLoginBtn').classList.remove('hidden'); $('loginOr').classList.remove('hidden'); $('loginTokenHint').classList.add('hidden');
  let pending = null; try { pending = JSON.parse(LS.getItem(GFLOW_KEY) || 'null'); } catch {}
  if (pending && pending.id && Date.now() - pending.at < 10 * 60_000 && !TOKEN) pollGoogle(pending.id);
}).catch(() => {});
$('googleLoginBtn').onclick = async () => {
  $('loginErr').textContent = '';
  // Open the window synchronously (inside the tap) so it isn't popup-blocked; point it at Google once we have the URL.
  const win = window.open('', 'box-google-signin', 'width=480,height=640');
  let j = {};
  try { j = await (await fetch('/api/auth/google/start', { method: 'POST' })).json(); } catch {}
  if (!j.url) { try { win && win.close(); } catch {} $('loginErr').textContent = j.error || 'Google sign-in unavailable'; return; }
  try { LS.setItem(GFLOW_KEY, JSON.stringify({ id: j.flowId, at: Date.now() })); } catch {}
  if (win && !win.closed) { win.location.href = j.url; pollGoogle(j.flowId); }
  else location.href = j.url;
};
function pollGoogle(flowId) {
  clearInterval(googlePollTimer);
  const btn = $('googleLoginBtn'); btn.disabled = true;
  const stop = (err) => { clearInterval(googlePollTimer); btn.disabled = false; try { LS.removeItem(GFLOW_KEY); } catch {} if (err) $('loginErr').textContent = err; };
  const startedAt = Date.now();
  googlePollTimer = setInterval(async () => {
    if (Date.now() - startedAt > 10 * 60_000) return stop('Sign-in timed out');
    let j; try { j = await (await fetch(`/api/auth/google/poll?flow=${encodeURIComponent(flowId)}`)).json(); } catch { return; }
    if (j.status === 'pending') return;
    if (j.status === 'ok' && j.token) { stop(); enterWithToken(j.token, 'owner'); return; }
    stop(j.status === 'expired' ? 'Sign-in expired — try again' : (j.error || 'Sign-in failed'));
  }, 1000);
}
function logout() {
  if (TOKEN && !isGuestHere()) forgetReplyDevice(TOKEN).catch(() => {});
  if (TOKEN.startsWith('gs_')) fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } }).catch(() => {});
  LS.removeItem('cc_token'); TOKEN = ''; if (ws) ws.close(); navTo({ view: 'login' }, { replace: true }); show('login'); }

/* ---------- sessions ---------- */
let defaultCwd = '';  // filled from /api/sessions (server's CC_WORKSPACE / $HOME)
let allSessions = [], sessionCounts = { all: 0 }, curFilter = 'all';
let currentWorkspace = LS.getItem('box_workspace') === 'team' ? 'team' : 'personal';
let chatRenderSeq = 0;
let sessionRefreshTimer = null;
let lastSessionFetchAt = 0;
const SESSION_LIST_REFRESH_MS = 10_000;
let bulkMode = false;
const bulkSelected = new Set();
const PERSONAL_STATUS_TABS = [['all', 'All'], ['favorites', 'Favorites'], ['needs_input', 'Needs input'], ['working', 'Working'], ['live', 'Live'], ['auto', 'Automated'], ['archived', 'Archived']];
const TEAM_STATUS_TABS = [['all', 'Active'], ['favorites', 'Favorites'], ['needs_input', 'Needs input'], ['working', 'Working'], ['live', 'Live'], ['archived', 'Archived']];
// subcategories shown as a second chip row when the Automated tab is active
const AUTO_SUBS = [['healer', 'Healer'], ['scheduled', 'Scheduled'], ['other-auto', 'Other']];
const STATUS_LABEL = { working: 'Working', needs_input: 'Needs input', live: 'Connected', archived: 'Archived' };  // idle has no label

const activeWorkspace = () => currentWorkspace;
function renderWorkspaceButton() {
  const btn = $('workspaceBtn'); if (!btn) return;
  const team = activeWorkspace() === 'team';
  btn.textContent = team ? 'Team' : 'Personal';
  btn.title = `Switch workspace (currently ${team ? 'Team' : 'Personal'})`;
}
function rememberWorkspace(workspace) {
  currentWorkspace = workspace === 'team' ? 'team' : 'personal';
  LS.setItem('box_workspace', currentWorkspace);
  renderWorkspaceButton();
  return currentWorkspace;
}
function setWorkspace(workspace) {
  rememberWorkspace(workspace);
  return openSessions('all', currentWorkspace);
}
async function openSessions(filter = 'all', workspace = activeWorkspace()) {
  if (filter === 'shared' || filter === 'team') { workspace = 'team'; filter = 'all'; }
  workspace = workspace === 'team' ? 'team' : 'personal';
  currentWorkspace = workspace;
  LS.setItem('box_workspace', workspace);
  navTo({ view: 'sessions', filter, workspace }); show('sessions'); await fetchSessions(filter, workspace);
}
let lastSessionRenderSig = '';
async function fetchSessions(filter, workspace = activeWorkspace()) {
  if (filter === 'shared' || filter === 'team') { workspace = 'team'; filter = 'all'; }
  workspace = workspace === 'team' ? 'team' : 'personal';
  currentWorkspace = workspace;
  curFilter = filter || 'all';
  const d = await (await api('/api/sessions?filter=' + encodeURIComponent(curFilter) + '&workspace=' + workspace)).json();
  lastSessionFetchAt = Date.now();
  defaultCwd = d.defaultCwd; cur.cwd = cur.cwd || d.defaultCwd;
  allSessions = d.sessions || [];
  for (const id of [...bulkSelected]) if (!allSessions.some((s) => s.id === id)) bulkSelected.delete(id);
  sessionCounts = d.counts || { all: allSessions.length };
  // The feed re-fetches on every turn_start/idle of the open chat plus a heartbeat; most
  // of those return byte-identical data. Skip the full DOM rebuild (cards + listeners +
  // layout) when nothing changed — just keep the relative times fresh.
  const sig = workspace + '\x1f' + curFilter + '\x1f' + JSON.stringify(d.sessions) + '\x1f' + JSON.stringify(d.counts);
  if (sig === lastSessionRenderSig && $('sessionList').childElementCount) { refreshSessionListTimes(); return; }
  lastSessionRenderSig = sig;
  renderWorkspaceButton(); renderTabs(); renderBulkBar(); renderSessionList(); refreshSessionListTimes(); paintIcons($('sessions'));
}
function refreshSessionsSoon(delay = 350) {
  if (!TOKEN) return;
  clearTimeout(sessionRefreshTimer);
  sessionRefreshTimer = setTimeout(() => {
    sessionRefreshTimer = null;
    fetchSessions(curFilter || 'all').catch(() => {});
  }, delay);
}
function sessionListIsVisible() {
  return document.body.dataset.view === 'sessions' || (isDesktopShell() && document.body.dataset.view !== 'login');
}
function renderTabs() {
  const c = sessionCounts; const wrap = $('tabs'); wrap.innerHTML = '';
  const base = curFilter.split(':')[0];
  const tabs = activeWorkspace() === 'team' ? TEAM_STATUS_TABS : PERSONAL_STATUS_TABS;
  for (const [k, label] of tabs) {
    if (k !== 'all' && !c[k] && base !== k) continue;
    const t = document.createElement('button'); t.className = 'tab' + (base === k ? ' on' : '');
    t.innerHTML = `${label}<span class="tcount">${c[k] || 0}</span>`;
    // A filter is a destination, not merely a refresh. Keep it in history so a
    // chat's swipe-back returns to the same tab (not silently to All).
    t.onclick = () => openSessions(k);
    wrap.appendChild(t);
  }
  // when Automated is active, show a second row breaking it into subcategories
  const srow = $('subtabs'); if (!srow) return;   // tolerate a stale cached index.html
  srow.innerHTML = ''; srow.classList.toggle('hidden', base !== 'auto' || activeWorkspace() === 'team');
  if (base === 'auto' && activeWorkspace() !== 'team') {
    const sub = c.autoSub || {};
    const mk = (key, label, count) => {
      const want = key ? 'auto:' + key : 'auto';
      const b = document.createElement('button'); b.className = 'tab' + (curFilter === want ? ' on' : '');
      b.innerHTML = `${label}<span class="tcount">${count}</span>`;
      b.onclick = () => openSessions(want);
      srow.appendChild(b);
    };
    mk('', 'All', c.auto || 0);
    // Label buckets via overlay subLabels first, then built-in defaults, then a humanized key.
    const labelMap = Object.assign({}, Object.fromEntries(AUTO_SUBS), (CFG && CFG.subLabels) || {});
    const humanize = (k) => k.replace(/(^|[-_])(\w)/g, (m, s, ch) => (s ? ' ' : '') + ch.toUpperCase());
    const order = [...AUTO_SUBS.map(([k]) => k), ...Object.keys((CFG && CFG.subLabels) || {}), ...Object.keys(sub)];
    const seen = new Set();
    for (const k of order) {
      if (seen.has(k) || !sub[k]) continue;
      seen.add(k);
      mk(k, labelMap[k] || humanize(k), sub[k]);
    }
  }
}
function isActiveSession(s) {
  return !!(s && (s.live || s.status === 'working' || s.status === 'needs_input' || s.status === 'live'));
}
function keepActiveFavoriteCount() {
  const active = Number(sessionCounts.live || 0) + Number(sessionCounts.working || 0) + Number(sessionCounts.needs_input || 0);
  const fav = Number(sessionCounts.favorites || 0);
  const overlap = allSessions.filter((s) => isActiveSession(s) && s.favorite && !s.archived).length;
  return Math.max(0, active + fav - overlap);
}
function selectedSessions() {
  return allSessions.filter((s) => bulkSelected.has(s.id));
}
function syncBulkButton() {
  const btn = $('bulkBtn'); if (!btn) return;
  btn.title = bulkMode ? 'done selecting' : 'select chats';
  btn.setAttribute('aria-label', btn.title);
  btn.classList.toggle('on', bulkMode);
  btn.dataset.icon = bulkMode ? 'check' : 'list-check';
  btn._painted = 0; btn.innerHTML = '';
  paintIcons(btn.parentElement || document);
}
function setBulkMode(on) {
  bulkMode = !!on;
  if (!bulkMode) bulkSelected.clear();
  document.body.classList.toggle('bulkMode', bulkMode);
  syncBulkButton();
  renderBulkBar();
  renderSessionList();
  paintIcons($('sessions'));
}
function toggleBulkSelection(id, on) {
  if (!id) return;
  if (on) bulkSelected.add(id); else bulkSelected.delete(id);
  renderBulkBar();
  const card = $('sessionList') && [...$('sessionList').querySelectorAll('.sCard')].find((c) => c.dataset.sid === id);
  if (card) {
    card.classList.toggle('selected', bulkSelected.has(id));
    const cb = card.querySelector('.sSelect input');
    if (cb) cb.checked = bulkSelected.has(id);
  }
}
function selectVisibleSessions() {
  const target = curFilter === 'archived'
    ? allSessions
    : allSessions.filter((s) => !s.archived && !isActiveSession(s) && !s.favorite);
  for (const s of target) if (s.id) bulkSelected.add(s.id);
  renderBulkBar(); renderSessionList(); paintIcons($('sessions'));
}
function clearBulkSelection() {
  bulkSelected.clear();
  renderBulkBar(); renderSessionList(); paintIcons($('sessions'));
}
function renderBulkBar() {
  const bar = $('bulkBar'); if (!bar) return;
  const count = bulkSelected.size;
  const canBulkStale = curFilter !== 'archived' && curFilter !== 'favorites' && curFilter !== 'auto' && !curFilter.startsWith('auto:');
  const keepCount = keepActiveFavoriteCount();
  const allCount = Number(sessionCounts.all || 0);
  const staleEstimate = Math.max(0, allCount - keepCount);
  bar.classList.toggle('hidden', !bulkMode);
  if (!bulkMode) { bar.innerHTML = ''; return; }
  bar.innerHTML = `
    <div class="bulkMeta">${count ? `${count} selected` : 'Select chats to archive'}</div>
    <button id="bulkSelectVisible" class="bulkChip" type="button">${curFilter === 'archived' ? 'Select visible' : 'Select stale visible'}</button>
    <button id="bulkClear" class="bulkChip" type="button" ${count ? '' : 'disabled'}>Clear</button>
    <button id="bulkArchiveSelected" class="bulkChip danger" type="button" ${count ? '' : 'disabled'}>${curFilter === 'archived' ? 'Unarchive selected' : 'Archive selected'}</button>
    ${canBulkStale ? `<button id="bulkArchiveStale" class="bulkChip primary" type="button" ${staleEstimate ? '' : 'disabled'}>Archive stale (${staleEstimate})</button>` : ''}
  `;
  $('bulkSelectVisible').onclick = selectVisibleSessions;
  $('bulkClear').onclick = clearBulkSelection;
  $('bulkArchiveSelected').onclick = () => bulkArchiveSelected(curFilter === 'archived' ? false : true);
  if ($('bulkArchiveStale')) $('bulkArchiveStale').onclick = bulkArchiveStale;
}
function timeGroup(ms) {
  const now = new Date(), d = new Date(ms);
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  if (sameDay(now, d)) return 'Today';
  const y = new Date(now); y.setDate(now.getDate() - 1); if (sameDay(y, d)) return 'Yesterday';
  if (now - ms < 7 * 864e5) return 'This week';
  return 'Earlier';
}
function relTime(ms) {
  if (!ms) return '';   // live bridge with no recorded activity yet (no jsonl) — avoid a bogus "Dec 31"
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'now'; if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h'; if (s < 7 * 86400) return Math.floor(s / 86400) + 'd';
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function refreshSessionListTimes() {
  const list = $('sessionList'); if (!list) return;
  for (const el of list.querySelectorAll('[data-rel-time]')) {
    const ms = Number(el.dataset.relTime || 0);
    el.textContent = relTime(ms);
  }
}
// In the Archived view, sort/group/label by WHEN it was archived (so a chat you just
// archived shows up at the very top under "Today"), falling back to last-activity for
// legacy archives. Everywhere else, last-activity time.
const cardTime = (s) => (curFilter === 'archived' && s.archivedAt ? s.archivedAt : s.mtime);
function renderSessionList() {
  const list = $('sessionList'); list.innerHTML = '';
  const items = allSessions;   // server already filtered by curFilter
  if (!items.length) { list.innerHTML = '<p class="empty">No chats here.</p>'; return; }
  let group = null;
  for (const s of items) {
    // Favorites and live sessions are sorted to the top by the server. Group them
    // before time buckets so "Today" does not repeat between pinned and regular cards.
    const g = s.favorite && !s.archived ? 'Favorites' : s.pinned ? 'Live' : timeGroup(cardTime(s));
    if (g !== group) { group = g; const h = document.createElement('div'); h.className = 'grouphd'; h.textContent = g; list.appendChild(h); }
    list.appendChild(sessionCard(s));
  }
}
// Keep the sidebar's "currently-viewing" highlight on the open chat. sessionCard()
// only sets .current at render time, but on desktop the sidebar persists while you
// switch chats — so without this the highlight stays stuck on the chat you left.
// Re-target it from the live cur.id whenever the open chat changes.
function syncCurrentCard() {
  const list = $('sessionList'); if (!list) return;
  for (const c of list.querySelectorAll('.sCard')) {
    c.classList.toggle('current', !!(cur && cur.id) && c.dataset.sid === cur.id);
  }
}
function sessionCard(s) {
  const el = document.createElement('div'); el.className = 'sCard';
  el.dataset.sid = s.id || '';   // lets syncCurrentCard() re-target the .current highlight without a re-render
  if (cur && cur.id && s.id === cur.id) el.classList.add('current');
  if (bulkSelected.has(s.id)) el.classList.add('selected');
  const agent = s.agent || 'claude';
  const sub = s.parentId ? `Fork of ${s.parentTitle || s.parentId.slice(0, 8)}` : (s.note ? s.note : shortCwd(s.cwd));
  const label = STATUS_LABEL[s.status];
  const arch = s.archived;
  const when = cardTime(s) || 0;
  el.innerHTML =
    `<div class="sActions">
       <button class="sAct edit" type="button"><span class="sActIc">✎</span>Edit</button>
       <button class="sAct ${arch ? 'unarch' : 'arch'} archBtn" type="button"><span class="sActIc">${arch ? '⤴' : '🗄'}</span>${arch ? 'Unarchive' : 'Archive'}</button>
     </div>
     <div class="sCardFront">
       <div class="srow">
         <label class="sSelect" title="Select chat"><input type="checkbox" ${bulkSelected.has(s.id) ? 'checked' : ''}><span></span></label>
         <div class="savatar ${s.status}">${s.status === 'idle' ? '' : '<span class="sdot"></span>'}</div>
         <div class="hd">
	         <div class="nmrow"><span class="nm"></span>${s.parentId ? '<span class="agentTag fork">Fork</span>' : ''}${agent !== 'claude' ? `<span class="agentTag ${agent}">${agentLabel(agent)}</span>` : ''}${s.hasAttention ? '<span class="attnDot" title="Needs your input"></span>' : ''}<span class="time" data-rel-time="${when}">${relTime(when)}</span><button class="sFav ${s.favorite ? 'on' : ''}" type="button" title="${s.favorite ? 'Unpin conversation' : 'Pin conversation'}" aria-label="${s.favorite ? 'Unpin conversation' : 'Pin conversation'}" data-icon="${s.favorite ? 'star-filled' : 'star'}"></button><button class="sMore" type="button" title="More actions (rename / pin / archive)" aria-label="More actions">⋯</button></div>
           <div class="sl"></div>
         </div>
       </div>
       ${s.preview ? '<div class="preview"></div>' : ''}
     </div>`;
  const front = el.querySelector('.sCardFront');
  front.querySelector('.nm').textContent = s.title;
  const sl = front.querySelector('.sl');
  if (label) {
    const c = document.createElement('span'); c.className = 'conn ' + s.status;
    if (s.status === 'live') c.innerHTML = ICONS.laptop;
    const lb = document.createElement('span'); lb.textContent = label; c.appendChild(lb);
    sl.appendChild(c); sl.appendChild(document.createTextNode(' · '));
  }
  const cw = document.createElement('span'); cw.className = 'cwd'; cw.textContent = sub; sl.appendChild(cw);
  if (s.preview) front.querySelector('.preview').textContent = stripMd(s.preview);
  const swipe = attachSwipeActions(el, front, s);
  el.querySelector('.sSelect input').addEventListener('change', (e) => { e.stopPropagation(); toggleBulkSelection(s.id, e.target.checked); });
  el.querySelector('.sSelect').addEventListener('click', (e) => e.stopPropagation());
  // swipe-left action buttons (revealed behind the front)
  el.querySelector('.sAct.edit').addEventListener('click', (e) => { e.stopPropagation(); swipe.close(); renameChat(s, () => fetchSessions(curFilter)); });
  el.querySelector('.archBtn').addEventListener('click', (e) => { e.stopPropagation(); swipe.close(); doArchive(s, !s.archived); });
  el.querySelector('.sFav').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); swipe.close(); doFavorite(s, !s.favorite); });
  // web/desktop has no swipe and no touch long-press: a visible ⋯ button (shown on
  // hover-capable devices, see .sMore in CSS) opens the same Rename/Archive sheet on a
  // plain click. Right-click anywhere on the row opens it too, as a power-user shortcut.
  el.querySelector('.sMore').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); swipe.close(); openArchiveSheet(s); });
  front.addEventListener('contextmenu', (e) => { e.preventDefault(); openArchiveSheet(s); });
  return el;
}
// iOS-style swipe-left to reveal Edit/Archive. Front slides under the finger; snaps
// open past ~45% of the reveal width, else closed. A plain tap (no horizontal drag)
// opens the chat. Only one row stays open at a time.
let closeOpenSwipe = null;
function attachSwipeActions(card, front, s) {
  const MAX = 132;            // reveal width = two 66px buttons
  let sx = 0, sy = 0, dx = 0, dragging = false, horiz = false, decided = false, open = false, moved = false;
  const setX = (x) => { front.style.transform = `translateX(${x}px)`; };
  const close = () => { open = false; front.classList.remove('dragging'); card.classList.remove('swiping'); setX(0); if (closeOpenSwipe === close) closeOpenSwipe = null; };
  const openIt = () => { if (closeOpenSwipe && closeOpenSwipe !== close) closeOpenSwipe(); open = true; front.classList.remove('dragging'); card.classList.add('swiping'); setX(-MAX); closeOpenSwipe = close; };
  front.addEventListener('touchstart', (e) => {
    if (bulkMode) return;
    if (e.touches.length !== 1) return;
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; dx = 0; dragging = true; decided = false; horiz = false; moved = false;
    front.classList.add('dragging');
  }, { passive: true });
  front.addEventListener('touchmove', (e) => {
    if (!dragging) return;
    const t = e.touches[0]; dx = t.clientX - sx; const dy = t.clientY - sy;
    if (!decided) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      decided = true; horiz = Math.abs(dx) > Math.abs(dy) * 1.2;
      if (!horiz) front.classList.remove('dragging'); // vertical → let the list scroll
      else card.classList.add('swiping');             // horizontal → reveal the action buttons
    }
    if (!horiz) return;
    moved = true; e.preventDefault();             // own the horizontal gesture
    setX(Math.max(-MAX - 24, Math.min(0, (open ? -MAX : 0) + dx)));
  }, { passive: false });
  const end = () => {
    if (!dragging) return; dragging = false;
    if (!horiz) { front.classList.remove('dragging'); return; }
    ((open ? -MAX : 0) + dx) < -MAX * 0.45 ? openIt() : close();
  };
  front.addEventListener('touchend', end);
  front.addEventListener('touchcancel', end);
  front.addEventListener('click', (e) => {
    if (bulkMode) { e.preventDefault(); e.stopPropagation(); toggleBulkSelection(s.id, !bulkSelected.has(s.id)); return; }
    if (open) { e.preventDefault(); e.stopPropagation(); close(); return; }   // tap front to dismiss
    if (moved && horiz) { e.preventDefault(); return; }                       // was a swipe, not a tap
    openChat({ ...s, workspace: s.workspace || activeWorkspace(), team: (s.workspace || activeWorkspace()) === 'team', shared: (s.workspace || activeWorkspace()) === 'team' });
  });
  return { close, isOpen: () => open };
}
function confirmArchive(s) {
  if (s.archived) return doArchive(s, false);
  openArchiveConfirm(s);
}
function openArchiveSheet(s) {
  const rows = [
    s.favorite
      ? { ic: '★', label: 'Unpin', desc: 'Remove from Favorites', fn: () => doFavorite(s, false) }
      : { ic: '☆', label: 'Pin', desc: 'Keep at the top of the chat list', fn: () => doFavorite(s, true) },
    { ic: '✎', label: 'Rename', desc: 'Edit this chat’s name', fn: () => renameChat(s, () => fetchSessions(curFilter)) },
    s.archived
      ? { ic: '📤', label: 'Unarchive', fn: () => doArchive(s, false) }
      : { ic: '🗄', label: 'Archive', desc: 'Hide from your list', fn: () => doArchive(s, true) },
  ];
  // Sharing from the list, not just from inside the chat: the question "who else can see
  // this?" is one you ask while scanning the list, and it should be answerable there too.
  if (hasTeam() && typeof setSessionShared === 'function') {
    rows.splice(1, 0, s.shared
      ? { ic: ICONS.share, label: 'Stop sharing', desc: 'Teammates lose access immediately', fn: () => doShare(s, false) }
      : { ic: ICONS.share, label: 'Share with team', desc: shareDesc(s), fn: () => doShare(s, true) });
  }
  openSheet(s.title, rows);
}
// Sharing creates an isolated copy; a private chat never grants the team its original cwd.
function shareDesc() {
  return 'Copies this chat and its attached files into an isolated team folder';
}
async function doShare(s, on) {
  const d = await setSessionShared(s.id, on);
  if (!d) return;
  s.shared = !!d.shared;
  if (cur && cur.id === s.id) { cur.shared = s.shared; renderPresence(); }
  const copied = Number(d.artifacts && d.artifacts.copied) || 0;
  toast(on ? (copied ? `Shared — copied ${copied} attached ${copied === 1 ? 'file' : 'files'} to team space` : 'Shared with your team') : 'No longer shared');
  fetchSessions(curFilter);
}
async function doArchive(s, on) {
  let j = null;
  try {
    const r = await api(`/api/sessions/${s.id}/archive`, { method: 'POST', body: JSON.stringify({ archived: on }) });
    j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j && j.error) || 'archive failed');
  } catch {
    toast(on ? 'Archive failed' : 'Unarchive failed', 2600);
    return null;
  }
  s.archived = !!j.archived;
  if (cur && cur.id === s.id) { cur.archived = s.archived; updateArchiveButton(); }
  if (s.archived) toast('🗄 Archived', 6000, { label: 'Undo', fn: () => doArchive(s, false) });
  else toast(j.restored && j.restored.started ? '📤 Unarchived and reconnected' : '📤 Unarchived');
  fetchSessions(curFilter);
  return j;
}
async function bulkArchiveSelected(on = true) {
  const ids = [...bulkSelected];
  if (!ids.length) return;
  const action = on ? 'Archive' : 'Unarchive';
  if (!confirm(`${action} ${ids.length} selected chat${ids.length === 1 ? '' : 's'}?`)) return;
  await bulkArchive({
    ids,
    archived: on,
    success: (j) => `${on ? 'Archived' : 'Unarchived'} ${j.changed || ids.length} chat${(j.changed || ids.length) === 1 ? '' : 's'}`,
  });
}
async function bulkArchiveStale() {
  const keep = selectedSessions().map((s) => s.title || s.id).slice(0, 8);
  const keepMsg = keep.length ? `\n\nAlso keep selected:\n${keep.map((s) => `- ${s}`).join('\n')}` : '';
  const keepCount = keepActiveFavoriteCount() + bulkSelected.size;
  if (!confirm(`Archive every inactive, non-favorite chat in ${curFilter === 'all' ? 'All' : curFilter}? This keeps Working, Needs input, Live, Favorites, and your selected chats (${keepCount} kept).${keepMsg}`)) return;
  await bulkArchive({
    filter: curFilter || 'all',
    archived: true,
    preserveActive: true,
    preserveFavorites: true,
    preserveIds: [...bulkSelected],
    success: (j) => `Archived ${j.changed || 0} stale chat${(j.changed || 0) === 1 ? '' : 's'}`,
  });
}
async function bulkArchive(payload) {
  let j = null;
  try {
    const r = await api('/api/sessions/bulk-archive', { method: 'POST', body: JSON.stringify({ ...payload, workspace: activeWorkspace() }) });
    j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j && j.error) || 'bulk archive failed');
  } catch {
    toast('Bulk archive failed', 3200);
    return null;
  }
  bulkSelected.clear();
  toast(payload.success ? payload.success(j) : 'Updated chats');
  await fetchSessions(curFilter === 'archived' && payload.archived ? 'all' : curFilter);
  if (j && j.changed === 0) renderBulkBar();
  return j;
}
async function doFavorite(s, on) {
  if (!s || !s.id) return null;
  let j = null;
  try {
    const r = await api(`/api/sessions/${s.id}/favorite`, { method: 'POST', body: JSON.stringify({ favorite: on }) });
    j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j && j.error) || 'favorite failed');
  } catch {
    toast(on ? 'Pin failed' : 'Unpin failed', 2600);
    return null;
  }
  s.favorite = !!j.favorite;
  if (cur && cur.id === s.id) { cur.favorite = s.favorite; updateFavoriteButton(); }
  toast(s.favorite ? 'Pinned to Favorites' : 'Removed from Favorites');
  fetchSessions(curFilter);
  return j;
}
const stripMd = (t) => (t || '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_`>#]/g, '').replace(/^\s*[-•]\s*/gm, '').replace(/\s+/g, ' ').trim();
const shortCwd = (c) => { let s = c || ''; const h = CFG && CFG.home; if (h && (s === h || s.startsWith(h + '/'))) s = '~' + s.slice(h.length); return s; };
const agentEnabled = (agent) => agent === 'claude' || agent === 'codex' || !!((CFG.features || {})[agent]);
function configuredDefaultAgent() {
  const raw = (CFG && CFG.appSettings && CFG.appSettings.defaultAgent) || 'claude';
  const agent = agentType(raw);
  return agentEnabled(agent) ? agent : 'claude';
}
const CODEX_SANDBOXES = [
  { id: 'off', label: 'Box YOLO', desc: 'Full access, no approval prompts' },
  { id: 'workspace-write', label: 'Workspace write', desc: 'Constrain Codex to the workspace' },
  { id: 'read-only', label: 'Read only', desc: 'Inspect without editing files' },
];
function sandboxLabel(id) {
  const hit = CODEX_SANDBOXES.find((s) => s.id === id);
  return hit ? hit.label : (id || 'Box YOLO');
}
function templateById(id) {
  return ((CFG && CFG.promptTemplates) || []).find((t) => t.id === id);
}
function renderPromptTemplate(id, fallback, vars = {}) {
  const tpl = templateById(id);
  const raw = (tpl && tpl.value) || fallback || '';
  return raw.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) => String(vars[key] ?? ''));
}
async function refreshPromptConfig() {
  try { CFG.promptTemplates = (await (await api('/api/prompt-templates')).json()).templates || []; } catch {}
  try { CFG.hooks = (await (await api('/api/hooks')).json()).hooks || []; } catch {}
}
async function saveAppSettings(patch) {
  const r = await api('/api/app-settings', { method: 'POST', body: JSON.stringify(patch) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'settings save failed');
  CFG.appSettings = j; CFG.defaultCwd = j.defaultCwd;
  defaultCwd = j.defaultCwd || defaultCwd;
  DEFAULT_SETTINGS.codex.sandbox = j.codexSandbox || 'off';
  return j;
}
function openTextEditor({ title, text, meta, save, reset, resetLabel = 'Reset to default' }) {
  const inner = $('sheetInner'); inner.innerHTML = `<h3>${esc(title)}</h3>`;
  if (meta) { const p = document.createElement('p'); p.className = 'sheetText'; p.textContent = meta; inner.appendChild(p); }
  const ta = document.createElement('textarea'); ta.className = 'sheetTextarea'; ta.value = text || ''; ta.spellcheck = false; ta.autocomplete = 'off'; inner.appendChild(ta);
  const err = document.createElement('p'); err.className = 'err sheetErr'; inner.appendChild(err);
  const row = document.createElement('div'); row.className = 'sheetRow sel'; row.innerHTML = '<span class="ic">✓</span><div>Save</div>';
  let saving = false;
  row.onclick = async () => {
    if (saving) return;
    saving = true;
    err.textContent = '';
    ta.disabled = true;
    row.classList.add('disabled');
    row.querySelector('div').textContent = 'Saving…';
    try { await save(ta.value); closeSheet(); }
    catch (e) {
      err.textContent = String(e.message || e);
      toast(`Save failed: ${String(e.message || e)}`);
      saving = false;
      ta.disabled = false;
      row.classList.remove('disabled');
      row.querySelector('div').textContent = 'Save';
    }
  };
  inner.appendChild(row);
  if (reset) {
    const rr = document.createElement('div'); rr.className = 'sheetRow'; rr.innerHTML = `<span class="ic"></span><div>${esc(resetLabel)}</div>`;
    rr.onclick = async () => {
      err.textContent = '';
      try { await reset(); closeSheet(); }
      catch (e) { err.textContent = String(e.message || e); }
    };
    inner.appendChild(rr);
  }
  showSheet();
  setTimeout(() => ta.focus(), 0);
}
function promptVarDesc(t) {
  return (t.vars && t.vars.length) ? `Variables: ${t.vars.map((v) => `{{${v}}}`).join(', ')}` : 'No variables.';
}
async function openPromptTemplateEditor(t) {
  openTextEditor({
    title: t.title,
    text: t.value || t.default || '',
    meta: `${t.desc || ''} ${promptVarDesc(t)}`.trim(),
    save: async (value) => {
      const r = await api(`/api/prompt-templates/${encodeURIComponent(t.id)}`, { method: 'POST', body: JSON.stringify({ value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'prompt save failed');
      await refreshPromptConfig();
      toast('Prompt saved');
    },
    reset: t.overridden ? async () => {
      const r = await api(`/api/prompt-templates/${encodeURIComponent(t.id)}/reset`, { method: 'POST', body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'prompt reset failed');
      await refreshPromptConfig();
      toast('Prompt reset');
    } : null,
  });
}
async function openPromptTemplateList() {
  await refreshPromptConfig();
  const rows = (CFG.promptTemplates || []).map((t) => ({
    ic: t.overridden ? '✓' : '',
    label: t.title,
    desc: `${t.overridden ? 'Edited' : 'Default'} · ${t.desc || ''}`,
    fn: () => openPromptTemplateEditor(t),
  }));
  openSheet('Prompt templates', rows);
}
function openHookEditor(h) {
  openTextEditor({
    title: h.title,
    text: h.content || '',
    meta: `${h.event} · ${h.path}`,
    save: async (content) => {
      const r = await api(`/api/hooks/${encodeURIComponent(h.id)}`, { method: 'POST', body: JSON.stringify({ content }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'hook save failed');
      await refreshPromptConfig();
      toast('Hook saved');
    },
    reset: h.overridden ? async () => {
      const r = await api(`/api/hooks/${encodeURIComponent(h.id)}/reset`, { method: 'POST', body: '{}' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'hook reset failed');
      await refreshPromptConfig();
      toast('Hook reset');
    } : null,
  });
}
async function openHookList() {
  await refreshPromptConfig();
  const rows = (CFG.hooks || []).map((h) => ({
    ic: h.overridden ? '✓' : '',
    label: h.title,
    desc: `${h.overridden ? 'Edited' : h.source} · ${h.file}`,
    fn: () => openHookEditor(h),
  }));
  openSheet('Hooks', rows);
}
function openPromptHub() {
  openSheet('Prompts & hooks', [
    { ic: '', label: 'Prompt templates', desc: 'Linear dispatch, fork/switch, review, status brief', fn: openPromptTemplateList },
    { ic: '', label: 'Hooks', desc: 'Known Claude hook scripts installed by Box', fn: openHookList },
  ]);
}
function openPathSheet(title, value, placeholder, onSave, opts = {}) {
  const inner = $('sheetInner'); inner.innerHTML = `<h3>${esc(title)}</h3>`;
  if (opts.text) { const p = document.createElement('p'); p.className = 'sheetText'; p.textContent = opts.text; inner.appendChild(p); }
  const inp = document.createElement('input'); inp.className = 'sheetInput'; inp.value = value || ''; inp.placeholder = placeholder || '~/development'; inp.autocomplete = 'off'; inp.spellcheck = false;
  inner.appendChild(inp);
  const err = document.createElement('p'); err.className = 'err sheetErr'; inner.appendChild(err);
  const save = document.createElement('div'); save.className = 'sheetRow sel'; save.innerHTML = '<span class="ic">✓</span><div>Save</div>';
  save.onclick = async () => {
    err.textContent = '';
    try { await onSave(inp.value.trim()); closeSheet(); }
    catch (e) { err.textContent = String(e.message || e); }
  };
  inner.appendChild(save);
  if (opts.resetLabel && opts.onReset) {
    const reset = document.createElement('div'); reset.className = 'sheetRow'; reset.innerHTML = `<span class="ic"></span><div><div>${esc(opts.resetLabel)}</div>${opts.resetDesc ? `<div class="muted" style="font-size:12.5px">${esc(opts.resetDesc)}</div>` : ''}</div>`;
    reset.onclick = async () => { err.textContent = ''; try { await opts.onReset(); closeSheet(); } catch (e) { err.textContent = String(e.message || e); } };
    inner.appendChild(reset);
  }
  showSheet();
  setTimeout(() => { inp.focus(); inp.select(); }, 0);
}
function openDefaultWorkspaceSheet() {
  const s = (CFG && CFG.appSettings) || {};
  openPathSheet('Default workspace', s.defaultCwd || defaultCwd, '~/development', async (path) => {
    const next = await saveAppSettings({ defaultCwd: path });
    if (!cur.cwd) cur.cwd = next.defaultCwd;
    toast(`Default workspace: ${shortCwd(next.defaultCwd)}`);
    fetchSessions(curFilter);
  }, {
    text: 'New chats start here. Existing chats keep their own workspace.',
    resetLabel: s.envDefaultCwd && s.defaultCwd !== s.envDefaultCwd ? 'Use install default' : '',
    resetDesc: s.envDefaultCwd ? shortCwd(s.envDefaultCwd) : '',
    onReset: async () => { const next = await saveAppSettings({ defaultCwd: '' }); toast(`Default workspace: ${shortCwd(next.defaultCwd)}`); fetchSessions(curFilter); },
  });
}
function openDefaultAgentSheet() {
  const curDefault = configuredDefaultAgent();
  const rows = ['claude', 'codex', 'gemini', 'experiential', 'deepseek', 'agy', 'mac'].filter(agentEnabled).map((agent) => ({
    ic: agentIcon(agent),
    label: agentLabel(agent),
    desc: agent === curDefault ? 'Current default for new chats' : 'Use for new chats',
    sel: agent === curDefault,
    fn: () => saveAppSettings({ defaultAgent: agent }).then(() => {
      LS.setItem('box_agent', agent);
      setAgent(agent);
      toast(`Default agent: ${agentLabel(agent)}`);
    }).catch((e) => toast(String(e.message || e))),
  }));
  openSheet('Default agent', rows);
}
function openDefaultCodexSandboxSheet() {
  const active = ((CFG && CFG.appSettings && CFG.appSettings.codexSandbox) || DEFAULT_SETTINGS.codex.sandbox || 'off');
  openSheet('Default Codex permissions', CODEX_SANDBOXES.map((s) => ({
    ic: s.id === active ? '✓' : '',
    label: s.label,
    desc: s.desc,
    sel: s.id === active,
    fn: () => saveAppSettings({ codexSandbox: s.id }).then(() => {
      toast(`Codex default: ${s.label}`);
    }).catch((e) => toast(String(e.message || e))),
  })));
}
let boxInstallPrompt;
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  boxInstallPrompt = event;
  renderBoxInstall();
});
window.addEventListener('appinstalled', () => {
  boxInstallPrompt = null;
  renderBoxInstall(true);
});

const iosBrowser = () => !isStandalonePWA() && (/iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

function renderBoxInstall(installed = isStandalonePWA()) {
  const hint = $('boxInstallHint'), install = $('boxInstall');
  if (!hint) return;
  install.hidden = installed || !boxInstallPrompt;
  hint.textContent = installed ? 'Box is installed on this device.'
    : !install.hidden ? 'Open Box directly from your Home Screen.'
    : iosBrowser() ? 'In Safari, tap Share, then Add to Home Screen. Open Box from the new icon.'
    : 'In the browser menu, choose Install Box or Add to Home Screen if available.';
  install.onclick = async () => {
    const prompt = boxInstallPrompt;
    boxInstallPrompt = null;
    install.hidden = true;
    try {
      await prompt.prompt();
      if ((await prompt.userChoice).outcome === 'accepted') return renderBoxInstall(true);
    } catch {}
    renderBoxInstall();
  };
}

async function replyDevice(action, sub, token) {
  const response = await fetch('/api/reply-push', {
    method: 'POST', keepalive: action === 'disable', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, endpoint: sub?.endpoint,
      keys: action === 'enable' || action === 'refresh' ? sub?.toJSON?.().keys : undefined }),
  });
  if (!response.ok) throw new Error('Could not update notifications');
  return response.json();
}

async function forgetReplyDevice(token) {
  const registration = await navigator.serviceWorker?.getRegistration();
  const sub = await registration?.pushManager?.getSubscription();
  if (sub) await Promise.all([replyDevice('disable', sub, token), sub.unsubscribe()]);
}

async function openDeviceSettings() {
  if (!TOKEN || isGuestHere()) return;
  const token = TOKEN;
  $('sheetInner').innerHTML = `<h3>Install &amp; notifications</h3>
    <div class="deviceSettings">
      <section><h4>Home Screen</h4><p id="boxInstallHint" role="status"></p>
        <button id="boxInstall" hidden>Install Box</button></section>
      <section><h4>Personal replies</h4>
        <p id="replyHint">Tap a notification to open the chat.</p>
        <p id="replyStatus" role="status">Checking this device…</p>
        <button id="replyToggle" hidden></button></section>
      <button id="deviceDone">Done</button>
    </div>`;
  showSheet();
  renderBoxInstall();
  $('deviceDone').onclick = () => closeSheet();
  const status = $('replyStatus'), toggle = $('replyToggle');
  if (iosBrowser()) {
    status.textContent = 'Open Box from your Home Screen to turn on notifications.';
    return;
  }
  if (!navigator.serviceWorker || !window.PushManager || !window.Notification || !window.isSecureContext) {
    status.textContent = 'Notifications need a supported browser and a secure connection.';
    return;
  }
  const blocked = 'Allow notifications for Box in your device or browser settings, then reopen this screen.';
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const manager = registration.pushManager;
    let sub = await manager.getSubscription();
    let { publicKey, enabled, previews } = await replyDevice('status', sub, token);
    const bytes = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
    const applicationServerKey = Uint8Array.from(bytes, c => c.charCodeAt(0));
    function render() {
      $('replyHint').textContent = enabled && previews
        ? 'Your lock screen may show the chat title and reply text. Tap to open the chat.'
        : 'See who replied and how long it took. Chat titles and messages stay hidden.';
      const denied = Notification.permission === 'denied';
      status.textContent = denied ? blocked : enabled ? 'On for this device.' : 'Off for this device.';
      toggle.textContent = enabled ? 'Turn off notifications' : 'Turn on notifications';
      toggle.hidden = denied && !enabled;
      toggle.disabled = false;
    }
    render();
    toggle.onclick = async () => {
      if (token !== TOKEN) return;
      toggle.disabled = true;
      status.textContent = 'Updating…';
      try {
        if (enabled) {
          await replyDevice('disable', sub, token);
          enabled = false;
          await sub.unsubscribe();
          sub = null;
        } else {
          // Subscribe directly in the tap handler so Safari sees a user gesture.
          const oldKey = sub?.options?.applicationServerKey;
          if (oldKey && String(new Uint8Array(oldKey)) !== String(applicationServerKey)) {
            await sub.unsubscribe();
            sub = null;
            render();
            status.textContent = 'Box changed its notification key. Tap again to reconnect.';
            return;
          }
          sub ||= await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
          if (token !== TOKEN) return void await sub.unsubscribe();
          ({ enabled, previews } = await replyDevice('enable', sub, token));
          if (token !== TOKEN) return void await forgetReplyDevice(token);
        }
        render();
      } catch {
        render();
        if (Notification.permission !== 'denied') status.textContent = 'Couldn’t update notifications. Check your connection or try a different browser.';
      }
    };
  } catch {
    status.textContent = 'Couldn’t check notifications. Reload Box and try again.';
  }
}

function openAppSettings() {
  const s = (CFG && CFG.appSettings) || {};
  openSheet('Settings', [
    ...(isGuestHere() ? [] : [{ button: true, ic: ICONS.chat, label: 'Install & notifications', desc: 'Home Screen and personal replies', fn: openDeviceSettings }]),
    { ic: '⌂', label: 'Default workspace', desc: shortCwd(s.defaultCwd || defaultCwd), fn: openDefaultWorkspaceSheet },
    { ic: agentIcon(configuredDefaultAgent()), label: 'Default agent', desc: agentLabel(configuredDefaultAgent()), fn: openDefaultAgentSheet },
    { ic: '◆', label: 'Codex permissions', desc: sandboxLabel(s.codexSandbox || DEFAULT_SETTINGS.codex.sandbox || 'off'), fn: openDefaultCodexSandboxSheet },
    { ic: ICONS.team, label: 'Team', desc: 'Members, shared workspace, and team sessions', fn: () => typeof openTeam === 'function' ? openTeam() : toast('Team is unavailable') },
    { ic: '', label: 'Prompts & hooks', desc: 'View and edit built-in prompt text and hook scripts', fn: openPromptHub },
    { ic: document.documentElement.dataset.theme === 'dark' ? '☀' : '☾', label: 'Theme', desc: document.documentElement.dataset.theme === 'dark' ? 'Dark' : 'Light', fn: toggleTheme },
    { ic: '', label: 'Tool steps', desc: showToolSteps() ? 'Shown in every turn' : 'Hidden · expand a turn with its “N steps” toggle', fn: () => { toggleToolStepsPref(); openAppSettings(); } },
  ]);
}
function fmtTokens(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  if (n >= 1000000) return (n / 1000000).toFixed(n < 10000000 ? 1 : 0).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}
function currentContext() {
  const agent = agentType(cur.agent);
  const cx = cur.context || {};
  const win = Number(cx.windowTokens) || defaultContextWindow(agent);
  const used = Math.max(0, Math.round(Number(cx.usedTokens) || 0));
  return {
    usedTokens: used,
    windowTokens: win,
    percent: win ? Math.min(999, Math.round((used / win) * 100)) : 0,
    source: cx.source || 'estimated',
    historyCompaction: cur.historyCompaction || null,
  };
}
function formatHistoryCompaction(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'History compacted';
  return `History compacted ${date.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
}
function renderContextMeter() {
  const el = $('contextMeter'); if (!el) return;
  const cx = currentContext();
  el.classList.toggle('warn', cx.percent >= 70 && cx.percent < 90);
  el.classList.toggle('hi', cx.percent >= 90);
  const estimated = cx.source !== 'reported';
  const compactedAt = cx.historyCompaction && cx.historyCompaction.lastCompactedAt;
  const compacted = compactedAt ? formatHistoryCompaction(compactedAt) : '';
  el.title = `${cx.usedTokens.toLocaleString()} / ${cx.windowTokens.toLocaleString()} tokens${estimated ? ' (estimated)' : ''}${compacted ? ` · ${compacted}` : ''}`;
  el.innerHTML = `<div class="contextFill" style="width:${Math.min(100, cx.percent)}%"></div><div class="contextText"><span>${compacted ? `${compacted} · ` : ''}Context ${cx.percent}% before compact</span><span>${fmtTokens(cx.usedTokens)} / ${fmtTokens(cx.windowTokens)}${estimated ? ' <span class="contextEst">est</span>' : ''}</span></div>`;
}
function openSessionMenu() {
  const voiceAvailable = $('voiceBtn') && !$('voiceBtn').classList.contains('hidden');
  const rows = [
    { ic: ICONS.settings, label: 'Settings', desc: 'Workspace, agent, and permissions', fn: openAppSettings },
    { ic: ICONS.folder, label: 'Uploads', desc: 'Files uploaded to this box', fn: () => openBoxExplorer('~/.cc-mobile/uploads') },
    { ic: document.documentElement.dataset.theme === 'dark' ? ICONS.sun : ICONS.moon, label: 'Theme', desc: document.documentElement.dataset.theme === 'dark' ? 'Switch to light' : 'Switch to dark', fn: toggleTheme },
    { ic: ICONS.pulse, label: 'Pipelines', desc: 'Automation and inbox health', fn: openPipelines },
  ];
  if (CFG.features && CFG.features.linear) rows.splice(2, 0, { ic: ICONS.board, label: 'Linear board', desc: 'Open your work queue', fn: openBoard });
  if (voiceAvailable && typeof openVoice === 'function') rows.push({ ic: ICONS.mic, label: 'Voice assistant', desc: 'Talk to your box hands-free', fn: openVoice });
  openSheet('Workspace', rows);
}
$('newBtn').onclick = () => {
  const labels = {
    codex: ['Run Codex on the box', 'New Codex chat'],
    claude: ['Remote-control Claude Code', 'New Claude chat'],
    gemini: ['Run Gemini on the box', 'New Gemini chat'],
    experiential: ['GPT-6 Astra through Experiential Labs', 'New Experiential chat'],
    deepseek: ['Run DeepSeek on the box', 'New DeepSeek chat'],
    agy: ['Use the local agy CLI / AI Pro route', 'New Antigravity chat'],
    mac: ['Drive your Mac (Computer Use)', 'New Computer Use chat'],
  };
  const teamNew = activeWorkspace() === 'team';
  const def = teamNew ? 'codex' : configuredDefaultAgent();
  const order = (teamNew ? ['codex', 'claude'] : [def, 'codex', 'claude', 'gemini', 'experiential', 'deepseek', 'agy', 'mac']).filter((a, i, arr) => arr.indexOf(a) === i && agentEnabled(a));
  const rows = order.map((agent) => ({
    ic: agentIcon(agent),
    label: agentLabel(agent),
    desc: teamNew ? 'Shared with your team' : (agent === def ? `Default · ${labels[agent][0]}` : labels[agent][0]),
    fn: () => { setAgent(agent); openChat({ id: null, title: labels[agent][1], cwd: teamNew ? (teamWorkspaceRoot() || defaultCwd) : defaultCwd, agent, workspace: teamNew ? 'team' : 'personal', shared: teamNew, team: teamNew }); },
  }));
  openSheet('New chat', rows);
};
if ($('homeLink')) $('homeLink').onclick = (e) => {
  e.preventDefault();
  openSessions('all');
};
if ($('workspaceBtn')) $('workspaceBtn').onclick = () => {
  const now = activeWorkspace();
  openSheet('Choose workspace', [
    { ic: '⌂', label: 'Personal', desc: 'Your private sessions, archive, and favorites', fn: () => now === 'personal' ? closeSheet() : setWorkspace('personal') },
    { ic: ICONS.team, label: 'Team', desc: 'Shared sessions, archive, and your Team favorites', fn: () => now === 'team' ? closeSheet() : setWorkspace('team') },
  ]);
};
if ($('settingsBtn')) $('settingsBtn').onclick = openAppSettings;
if ($('sessionMenuBtn')) $('sessionMenuBtn').onclick = openSessionMenu;
if ($('bulkBtn')) $('bulkBtn').onclick = () => setBulkMode(!bulkMode);
$('themeBtn').onclick = toggleTheme;
if ($('sidebarCollapseBtn')) $('sidebarCollapseBtn').onclick = toggleSidebarCollapsed;
if ($('sidebarRestoreBtn')) $('sidebarRestoreBtn').onclick = () => setSidebarCollapsed(false);
if ($('contextMeter')) $('contextMeter').onclick = openStatusSheet;

/* ---------- session search — full-text across ALL chats (title/summary/cwd/transcript)
   via the sessiongrep CLI on the server. Only surfaces chats this box can actually open. */
let sessQuery = '', sessSearchDeb = null, sessSearchSeq = 0;
$('sessSearchBtn').onclick = sessSearchToggle;
$('sessSearchClear').onclick = () => { $('sessSearchInput').value = ''; setSessQuery(''); $('sessSearchInput').focus(); };
$('sessSearchInput').addEventListener('input', (e) => {
  clearTimeout(sessSearchDeb); const v = e.target.value;
  sessSearchDeb = setTimeout(() => setSessQuery(v), 220);
});
$('sessSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') sessSearchClose(); });
function sessSearchToggle() {
  const bar = $('sessSearch');
  if (bar.classList.contains('hidden')) { bar.classList.remove('hidden'); paintIcons(bar); $('sessSearchInput').focus(); }
  else sessSearchClose();
}
function sessSearchClose() {
  $('sessSearchInput').blur();
  $('sessSearch').classList.add('hidden');
  $('sessSearchInput').value = '';
  if (sessQuery) setSessQuery('');
}
function setSessQuery(q) {
  q = (q || '').trim(); sessQuery = q;
  const results = $('sessResults'), list = $('sessionList');
  if (!q) {
    results.classList.add('hidden'); results.innerHTML = '';
    list.classList.remove('hidden'); renderTabs(); renderBulkBar();   // restores #tabs/#subtabs/bulk bar for the current filter
    return;
  }
  $('tabs').classList.add('hidden'); $('subtabs').classList.add('hidden'); list.classList.add('hidden');
  results.classList.remove('hidden');
  runSessSearch();
}
async function runSessSearch() {
  const q = sessQuery; if (!q) return;
  const seq = ++sessSearchSeq;
  const box = $('sessResults'); box.innerHTML = '<p class="empty">Searching…</p>';
  let results = [];
  const params = new URLSearchParams({ q });
  if (cur.id) params.set('exclude', cur.id);
  try { results = (await (await api('/api/session-search?' + params.toString())).json()).results || []; } catch {}
  if (seq !== sessSearchSeq || sessQuery !== q) return;   // a newer query already fired
  box.innerHTML = '';
  if (!results.length) { box.innerHTML = `<p class="empty">No chats match “${esc(q)}”.</p>`; return; }
  for (const s of results) box.appendChild(sessResultRow(s));
}
function sessResultRow(s) {
  const row = document.createElement('div'); row.className = 'sres';
  const agent = s.agent || 'claude';
  row.innerHTML =
    `<div class="sresTop"><span class="sresTitle"></span>`
    + `${agent === 'codex' ? '<span class="agentTag codex">Codex</span>' : ''}`
    + `${agent === 'deepseek' ? '<span class="agentTag deepseek">DeepSeek</span>' : ''}`
    + `${agent === 'experiential' ? '<span class="agentTag experiential">Experiential</span>' : ''}`
    + `${s.archived ? '<span class="agentTag arch">Archived</span>' : ''}`
    + `<span class="sresAge"></span></div>`
    + `<div class="sresMeta"></div>`
    + (s.preview ? `<div class="sresSnip"></div>` : '');
  row.querySelector('.sresTitle').textContent = s.title || 'session';
  row.querySelector('.sresAge').textContent = s.age || '';
  row.querySelector('.sresMeta').textContent = [shortCwd(s.cwd), searchMatchLabel(s)].filter(Boolean).join(' · ');
  if (s.preview) row.querySelector('.sresSnip').textContent = stripMd(s.preview);
  row.onclick = () => { sessSearchClose(); openChat({ id: s.id, title: s.title, agent, cwd: s.cwd, workspace: s.workspace, shared: s.workspace === 'team', team: s.workspace === 'team' }); };
  return row;
}
function searchMatchLabel(s) {
  if (!s || !s.matchedQuery || s.matchKind === 'exact') return '';
  return `matched ${s.matchKind}: ${s.matchedQuery}`;
}

/* ---------- pipelines health panel ---------- */
if ($('pipesBtn')) $('pipesBtn').onclick = openPipelines;
$('pipesBack').onclick = () => history.back();
$('pipesRefresh').onclick = openPipelines;
async function openPipelines() {
  navTo({ view: 'pipelines' });
  show('pipelines'); paintIcons($('pipelines')); pipeView = 'list';
  const body = $('pipesBody'); body.innerHTML = '<p class="empty">Loading…</p>';
  let d;
  try { d = await (await api('/api/pipelines')).json(); }
  catch { body.innerHTML = '<p class="empty">Could not load pipelines.</p>'; return; }
  body.innerHTML = '';
  if (d.health && d.health.checks) body.appendChild(healthCard(d.health));
  if (d.activity) body.appendChild(activityCard(d.activity));
  body.appendChild(pipeCard('📋 Meetings', d.meetings, (it) => ({
    title: it.title || '(untitled meeting)',
    sub: [it.date, it.transcript_source && ('via ' + it.transcript_source), it.recording_status].filter(Boolean).join(' · '),
    flag: it.recording_status === 'needs-recording' ? 'no recording' : '',
  })));
  body.appendChild(pipeCard('✉️ Emails → brain', d.emails, (it) => ({
    title: it.subject || '(no subject)',
    sub: [it.from, it.date && it.date.slice(0, 10)].filter(Boolean).join(' · '),
    flag: it.priority || it.action || '',
  })));
  if (!d.brainDir) { const w = document.createElement('p'); w.className = 'empty'; w.textContent = 'No notes/brain folder found (set BRAIN_DIR).'; body.appendChild(w); }
}
/* ---------- Linear board (kanban of all INC tickets by status) ---------- */
// A GLOBAL view of every open ticket grouped by workflow state — unlike the
// per-cwd ATTENTION.md, it's the same regardless of which dir the session runs in.
// Loads stale-while-revalidate (instant repaint from cache, then refetch), supports
// drag-to-reorder / drag-to-restatus, and live search.
$('boardBtn').onclick = openBoard;
$('boardBack').onclick = () => history.back();
$('boardRefresh').onclick = () => refreshBoard(true);
const PRIO = { 1: ['urgent', '#e0533a'], 2: ['high', '#e08a1e'], 3: ['med', '#3b82c4'], 4: ['low', '#9aa0a6'] };

let boardCache = null;        // last payload — stale-while-revalidate → instant repaint on reopen
let boardFetchSeq = 0;        // race guard for overlapping board fetches
let boardQuery = '';          // active search text ('' = normal column view)

async function openBoard() {
  navTo({ view: 'board' });
  show('board'); paintIcons($('board'));
  // paint the cached board instantly, then revalidate in the background — feels instant on reopen
  if (boardCache && !boardQuery) renderBoard(boardCache);
  else if (!boardCache) { $('boardBody').innerHTML = '<p class="empty">Loading board…</p>'; $('boardMeta').textContent = ''; }
  await refreshBoard(boardDirty);   // force-fresh if a mutation happened while we were away
  boardDirty = false;
}
async function refreshBoard(fresh) {
  const seq = ++boardFetchSeq;
  let d;
  try { d = await (await api('/api/linear-board' + (fresh ? '?fresh=1' : ''))).json(); }
  catch { if (!boardCache) $('boardBody').innerHTML = '<p class="empty">Could not load the board.</p>'; return; }
  if (seq !== boardFetchSeq) return;            // a newer fetch superseded us
  if (drag) return;                             // never repaint out from under an in-flight drag
  if (d.error) { if (!boardCache) $('boardBody').innerHTML = `<p class="empty">${esc(d.error)}</p>`; return; }
  boardCache = d;
  if (boardQuery) runBoardSearch(); else renderBoard(d);
}
function renderBoard(d) {
  const body = $('boardBody'); body.innerHTML = '';
  $('boardMeta').textContent = `${d.total} open`;
  for (const col of (d.columns || [])) {
    const c = document.createElement('div'); c.className = 'boardCol';
    c.dataset.stateId = col.stateId || '';
    c.dataset.stateName = col.name || '';
    c.dataset.type = col.type || '';
    const hd = document.createElement('div'); hd.className = 'boardColHd';
    hd.innerHTML = `<span class="boardColName"></span><span class="boardColRight">${col.recent ? '<span class="boardColTag">recent</span>' : ''}<span class="boardColCount">${col.count}</span></span>`;
    hd.querySelector('.boardColName').textContent = col.name;
    c.appendChild(hd);
    const list = document.createElement('div'); list.className = 'boardColList';
    for (const t of col.issues) list.appendChild(ticketCard(t));
    syncColEmpty(list);
    c.appendChild(list); body.appendChild(c);
  }
  if (!(d.columns || []).length) body.innerHTML = '<p class="empty">No tickets.</p>';
}
// keep a column's "—" empty marker in sync with its card count (also after drag moves)
function syncColEmpty(list) {
  const has = list.querySelector('.tkt');
  let mk = list.querySelector('.boardEmpty');
  if (!has && !mk) { mk = document.createElement('p'); mk.className = 'boardEmpty'; mk.textContent = '—'; list.appendChild(mk); }
  else if (has && mk) mk.remove();
}
function recountCol(colEl) {
  if (!colEl) return;
  const list = colEl.querySelector('.boardColList');
  const cnt = colEl.querySelector('.boardColCount');
  if (cnt) cnt.textContent = list.querySelectorAll('.tkt').length;
  syncColEmpty(list);
}
function ticketCard(t) {
  const card = document.createElement('div'); card.className = 'tkt';
  card.dataset.id = t.id;
  card.dataset.sort = (t.sortOrder == null ? 0 : t.sortOrder);
  card._t = t;
  const [plabel, pcolor] = PRIO[t.priority] || [];
  const top = document.createElement('div'); top.className = 'tktTop';
  top.innerHTML = `${pcolor ? `<span class="tktPrio" style="background:${pcolor}" title="${plabel}"></span>` : ''}<span class="tktId"></span><span class="tktTime"></span>`;
  top.querySelector('.tktId').textContent = t.id;
  top.querySelector('.tktTime').textContent = t.updatedAt ? relTime(Date.parse(t.updatedAt)) : '';
  card.appendChild(top);
  const title = document.createElement('div'); title.className = 'tktTitle'; title.textContent = t.title || '(untitled)';
  card.appendChild(title);
  // hide internal harness/staging labels — they're noise for an at-a-glance board
  const labels = (t.labels || []).filter((l) => l && !/^agent[:-]/.test(l) && l !== 'auto-captured').slice(0, 3);
  if (labels.length || t.assignee) {
    const meta = document.createElement('div'); meta.className = 'tktMeta';
    for (const l of labels) { const s = document.createElement('span'); s.className = 'tktChip'; s.textContent = l; meta.appendChild(s); }
    if (t.assignee) { const a = document.createElement('span'); a.className = 'tktWho'; a.textContent = t.assignee; meta.appendChild(a); }
    card.appendChild(meta);
  }
  // delegation badge — at-a-glance "this is claimed by an agent" (+ tap to jump into it)
  if (t.delegation) {
    const dg = t.delegation;
    const el = document.createElement('div'); el.className = 'tktDeleg';
    const who = dg.sessionTitle || `${agentLabel(dg.agent)} agent`;
    el.innerHTML = `<span class="tktDelegIc">🤖</span><span class="tktDelegTxt"></span><span class="tktDelegGo">→</span>`;
    el.querySelector('.tktDelegTxt').textContent = `delegated · ${who}`;
    el.classList.add('clk');
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.title = 'Open delegated chat';
    el.onclick = (e) => openDelegatedChat(dg, e, { issueId: t.id });
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') openDelegatedChat(dg, e, { issueId: t.id }); };
    card.appendChild(el);
  }
  card.onclick = () => { if (card._justDragged) return; issueOrigin = { kind: 'board' }; openIssue(t.id); };
  attachCardDrag(card);
  return card;
}

/* ---------- board drag-and-drop ----------
   Long-press a card to lift it, then drop it: in another column → changes its workflow
   state; within a column → reorders it. Both persist via POST /api/linear/:id/move
   (stateId + a midpoint sortOrder). Pointer Events → works with touch and mouse. The DOM
   moves optimistically; a background refresh reconciles, and a failed move snaps back. */
const DRAG_HOLD = 200, DRAG_SLOP = 9, DRAG_EDGE = 46;
let drag = null;
let boardDndInit = false;
function initBoardDnd() {
  if (boardDndInit) return; boardDndInit = true;
  window.addEventListener('pointermove', onDragMove, { passive: false });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  // iOS won't honor preventDefault on pointermove for scroll, but it does on touchmove —
  // this is what actually stops the page/column scrolling under an active drag.
  window.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false });
}
function attachCardDrag(card) {
  card.addEventListener('pointerdown', (e) => {
    if (boardQuery || drag) return;                          // no DnD while searching / already dragging
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.tktDeleg.clk')) return;           // delegation badge owns its own tap
    const sx = e.clientX, sy = e.clientY, pid = e.pointerId;
    const hold = setTimeout(() => { beginDrag(card, e, pid); teardown(); }, DRAG_HOLD);
    const move = (ev) => {
      if (ev.pointerId !== pid) return;
      if (Math.abs(ev.clientX - sx) > DRAG_SLOP || Math.abs(ev.clientY - sy) > DRAG_SLOP) { clearTimeout(hold); teardown(); }
    };
    const up = () => { clearTimeout(hold); teardown(); };
    const teardown = () => {
      card.removeEventListener('pointermove', move);
      card.removeEventListener('pointerup', up);
      card.removeEventListener('pointercancel', up);
    };
    card.addEventListener('pointermove', move);
    card.addEventListener('pointerup', up);
    card.addEventListener('pointercancel', up);
  });
}
function beginDrag(card, e, pid) {
  const list = card.parentElement, col = card.closest('.boardCol');
  const origPrev = prevTkt(card), origNext = nextTkt(card);
  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);
  ghost.classList.add('tktGhost');
  ghost.style.width = rect.width + 'px';
  document.body.appendChild(ghost);
  const ph = document.createElement('div'); ph.className = 'tktPlaceholder'; ph.style.height = rect.height + 'px';
  list.insertBefore(ph, card.nextSibling);
  card.classList.add('tktDragSrc');                          // hidden but kept (re-homed on drop)
  document.body.classList.add('boardDragging');
  const board = $('boardBody'); board.style.touchAction = 'none';
  try { board.setPointerCapture(pid); } catch {}
  drag = {
    card, ghost, ph, pid, fromList: list, fromCol: col, targetCol: col,
    offX: e.clientX - rect.left, offY: e.clientY - rect.top, x: e.clientX, y: e.clientY,
    origPrevId: origPrev ? origPrev.dataset.id : null, origNextId: origNext ? origNext.dataset.id : null,
    raf: 0,
  };
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch {} }
  positionGhost();
  drag.raf = requestAnimationFrame(autoScrollTick);
}
function positionGhost() { if (drag) drag.ghost.style.transform = `translate(${drag.x - drag.offX}px, ${drag.y - drag.offY}px) scale(1.03)`; }
function onDragMove(e) {
  if (!drag || e.pointerId !== drag.pid) return;
  e.preventDefault();
  drag.x = e.clientX; drag.y = e.clientY;
  positionGhost();
  updatePlaceholder();
}
function updatePlaceholder() {
  const cols = [...$('boardBody').querySelectorAll('.boardCol')];
  if (!cols.length) return;
  let target = null;
  for (const c of cols) { const r = c.getBoundingClientRect(); if (drag.x >= r.left && drag.x <= r.right) { target = c; break; } }
  if (!target) { let best = Infinity; for (const c of cols) { const r = c.getBoundingClientRect(); const d = Math.abs((r.left + r.right) / 2 - drag.x); if (d < best) { best = d; target = c; } } }
  drag.targetCol = target;
  const list = target.querySelector('.boardColList');
  const cards = [...list.querySelectorAll('.tkt')].filter((c) => c !== drag.card);
  let before = null;
  for (const c of cards) { const r = c.getBoundingClientRect(); if (drag.y < r.top + r.height / 2) { before = c; break; } }
  const mk = list.querySelector('.boardEmpty'); if (mk) mk.remove();
  if (before) list.insertBefore(drag.ph, before); else list.appendChild(drag.ph);
}
function autoScrollTick() {
  if (!drag) return;
  const board = $('boardBody'), br = board.getBoundingClientRect();
  if (drag.x < br.left + DRAG_EDGE) board.scrollLeft -= 14;
  else if (drag.x > br.right - DRAG_EDGE) board.scrollLeft += 14;
  if (drag.targetCol) {
    const list = drag.targetCol.querySelector('.boardColList'), lr = list.getBoundingClientRect();
    if (drag.y < lr.top + DRAG_EDGE) list.scrollTop -= 12;
    else if (drag.y > lr.bottom - DRAG_EDGE) list.scrollTop += 12;
  }
  updatePlaceholder();
  drag.raf = requestAnimationFrame(autoScrollTick);
}
async function endDrag(e) {
  if (!drag) return;
  if (e && e.pointerId != null && e.pointerId !== drag.pid) return;
  const d = drag; drag = null;
  if (d.raf) cancelAnimationFrame(d.raf);
  const board = $('boardBody');
  try { board.releasePointerCapture(d.pid); } catch {}
  board.style.touchAction = '';
  document.body.classList.remove('boardDragging');
  d.ghost.remove();
  // re-home the real card where the placeholder landed
  const targetList = d.ph.parentElement, targetCol = d.ph.closest('.boardCol');
  d.card.classList.remove('tktDragSrc');
  targetList.insertBefore(d.card, d.ph);
  d.ph.remove();
  d.card._justDragged = true; setTimeout(() => { d.card._justDragged = false; }, 60);   // swallow the post-drag click
  recountCol(d.fromCol); recountCol(targetCol);
  // did anything actually change?
  const movedCols = targetCol !== d.fromCol;
  const prev = prevTkt(d.card), next = nextTkt(d.card);
  const fpId = prev ? prev.dataset.id : null, fnId = next ? next.dataset.id : null;
  if (!movedCols && fpId === d.origPrevId && fnId === d.origNextId) return;   // dropped back in place
  const newStateId = targetCol.dataset.stateId || '';
  if (movedCols && !newStateId) { toast('couldn’t move'); refreshBoard(true); return; }
  // midpoint sortOrder between the new neighbours (ascending = top)
  const ps = prev ? parseFloat(prev.dataset.sort) : null;
  const ns = next ? parseFloat(next.dataset.sort) : null;
  let newSort;
  if (ps == null && ns == null) newSort = 0;
  else if (ps == null) newSort = ns - 1;
  else if (ns == null) newSort = ps + 1;
  else newSort = (ps + ns) / 2;
  d.card.dataset.sort = newSort;
  if (d.card._t) { d.card._t.sortOrder = newSort; if (movedCols) d.card._t.stateId = newStateId; }
  const payload = { sortOrder: newSort };
  if (movedCols && newStateId) payload.stateId = newStateId;
  const id = d.card.dataset.id;
  try {
    const r = await (await api(`/api/linear/${id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })).json();
    if (!r.ok) { toast(r.error || 'move failed'); refreshBoard(true); return; }
    if (movedCols) toast(`${id} → ${r.state || targetCol.dataset.stateName}`);
    refreshBoard(true);   // reconcile sortOrder/labels in the background (DOM is already correct)
  } catch { toast('move failed'); refreshBoard(true); }
}
function prevTkt(el) { let n = el.previousElementSibling; while (n && !n.classList.contains('tkt')) n = n.previousElementSibling; return n; }
function nextTkt(el) { let n = el.nextElementSibling; while (n && !n.classList.contains('tkt')) n = n.nextElementSibling; return n; }
initBoardDnd();

/* ---------- board search (instant local filter + server search of all Linear) ---------- */
let boardSearchDeb = null, boardSearchSeq = 0;
$('boardSearchBtn').onclick = boardSearchToggle;
$('boardSearchClear').onclick = () => { $('boardSearchInput').value = ''; setBoardQuery(''); $('boardSearchInput').focus(); };
$('boardSearchInput').addEventListener('input', (e) => {
  clearTimeout(boardSearchDeb); const v = e.target.value;
  boardSearchDeb = setTimeout(() => setBoardQuery(v), 130);
});
$('boardSearchInput').addEventListener('keydown', (e) => { if (e.key === 'Escape') boardSearchClose(); });
function boardSearchToggle() {
  const bar = $('boardSearch');
  if (bar.classList.contains('hidden')) { bar.classList.remove('hidden'); paintIcons(bar); $('boardSearchInput').focus(); }
  else boardSearchClose();
}
function boardSearchClose() {
  $('boardSearch').classList.add('hidden');
  $('boardSearchInput').value = '';
  if (boardQuery) setBoardQuery('');
}
function setBoardQuery(q) {
  q = (q || '').trim(); boardQuery = q;
  if (!q) {
    $('boardResults').classList.add('hidden'); $('boardBody').classList.remove('hidden');
    if (boardCache) $('boardMeta').textContent = `${boardCache.total} open`;
    return;
  }
  $('boardBody').classList.add('hidden'); $('boardResults').classList.remove('hidden');
  runBoardSearch();
}
async function runBoardSearch() {
  const q = boardQuery; if (!q) return;
  const seq = ++boardSearchSeq;
  const local = localBoardMatches(q);
  renderBoardResults(local, q, false);              // instant local hits
  let extra = [];
  try { extra = (await (await api('/api/linear-search?q=' + encodeURIComponent(q))).json()).issues || []; } catch {}
  if (seq !== boardSearchSeq || boardQuery !== q) return;
  const seen = new Set(local.map((x) => x.id));
  renderBoardResults(local.concat(extra.filter((x) => !seen.has(x.id))), q, true);
}
function localBoardMatches(q) {
  const ql = q.toLowerCase(); const out = [];
  for (const col of ((boardCache && boardCache.columns) || [])) {
    for (const t of (col.issues || [])) {
      const hay = `${t.id} ${t.title} ${(t.labels || []).join(' ')} ${t.assignee || ''}`.toLowerCase();
      if (hay.includes(ql)) out.push({ ...t, state: col.name });
    }
  }
  return out;
}
function renderBoardResults(list, q, done) {
  const box = $('boardResults');
  $('boardMeta').textContent = `${list.length} match${list.length === 1 ? '' : 'es'}`;
  if (!list.length) { box.innerHTML = `<p class="empty">${done ? 'No tickets match “' + esc(q) + '”.' : 'Searching…'}</p>`; return; }
  box.innerHTML = '';
  for (const t of list) box.appendChild(resultRow(t));
}
function resultRow(t) {
  const row = document.createElement('div'); row.className = 'bres';
  const [, pcolor] = PRIO[t.priority] || [];
  row.innerHTML = `<span class="tktPrio${pcolor ? '' : ' bresNoPrio'}" ${pcolor ? `style="background:${pcolor}"` : ''}></span>`
    + `<div class="bresMain"><div class="bresTop"><span class="tktId"></span><span class="bresState"></span></div><div class="bresTitle"></div></div>`;
  row.querySelector('.tktId').textContent = t.id;
  row.querySelector('.bresState').textContent = t.state || '';
  row.querySelector('.bresTitle').textContent = t.title || '(untitled)';
  row.onclick = () => { issueOrigin = { kind: 'board' }; openIssue(t.id); };
  return row;
}

/* ---------- Linear issue workspace (view · comment · status · dismiss · delegate · create) ---------- */
let linearMeta = null;          // { states:[{id,name,type}], labels:[{id,name,color}] }
let curIssue = null;            // the open issue detail object
let curIssueSessions = [];      // sessions whose transcript references the open issue
let boardDirty = false;         // a mutation happened → refetch the board on back
let issueOrigin = null;         // where openIssue was entered from: {kind:'board'} or {kind:'chat', chat}
async function loadLinearMeta() {
  if (linearMeta) return linearMeta;
  try { linearMeta = await (await api('/api/linear-meta')).json(); } catch { linearMeta = { states: [], labels: [] }; }
  return linearMeta;
}
// Step the history stack back — it naturally returns to wherever the issue was
// opened from (the board, or the chat's bell Linear tab), since that screen is the
// previous history entry. Returning to the board re-renders it (always fresh).
$('issueBack').onclick = () => history.back();
$('issueLinear').onclick = () => { if (curIssue && curIssue.url) window.open(curIssue.url, '_blank'); };
$('issueCommentSend').onclick = sendIssueComment;
$('issueComment').onkeydown = (e) => { if (e.key === 'Enter') sendIssueComment(); };

async function openIssue(id) {
  navTo({ view: 'issue', id });
  show('issue'); paintIcons($('issue'));
  $('issueId').textContent = id; $('issueScroll').innerHTML = '<p class="empty">Loading…</p>';
  $('issueBar').innerHTML = ''; $('issueComment').value = '';
  let d;
  try { d = await (await api(`/api/linear/${id}/detail`)).json(); }
  catch { $('issueScroll').innerHTML = '<p class="empty">Could not load issue.</p>'; return; }
  if (d.error) { $('issueScroll').innerHTML = `<p class="empty">${esc(d.error)}</p>`; return; }
  curIssue = d;
  // The ticket title is available only after the detail fetch. Replace the route
  // in place so a copied URL is readable without creating another Back entry.
  if (!navSuppress && history.state && history.state.view === 'issue' && history.state.id === id) {
    navTo({ ...history.state, title: d.title || '' }, { replace: true });
  }
  renderIssue(d);
  // find sessions that filed/worked this ticket (so the user can jump back in)
  curIssueSessions = [];
  try {
    const sj = await (await api(`/api/linear/${id}/sessions?exclude=${encodeURIComponent(cur.id || '')}`)).json();
    curIssueSessions = sj.sessions || []; renderIssueSessions(curIssueSessions);
  } catch {}
}
function renderIssueSessions(list) {
  const box = $('issueScroll'); const old = box.querySelector('.issueSess'); if (old) old.remove();
  if (!list.length) return;
  const delegId = (curIssue && (latestDeleg(curIssue.delegations) || {}).sessionId) || null;
  const sec = document.createElement('div'); sec.className = 'issueSess';
  sec.innerHTML = '<div class="issueCmtHd">Sessions that worked on this</div>';
  for (const s of list) {
    const row = document.createElement('div'); row.className = 'sessRow';
    const deleg = s.id && s.id === delegId;
    row.innerHTML = `<span class="sessIc">${agentIcon(s.agent)}</span><div class="sessMain"><div class="sessTitle"></div><div class="sessSub"></div></div><span class="sessGo">→</span>`;
    row.querySelector('.sessTitle').textContent = s.title;
    row.querySelector('.sessSub').textContent = `${s.agent}${s.category === 'auto' ? ' · auto' : ''} · ${s.mentions}× · ${relTime(s.mtime)}${deleg ? ' · 🤖 delegated' : ''}`;
    if (deleg) row.classList.add('sessDeleg');
    row.onclick = () => openChat({ id: s.id, title: s.title, cwd: s.cwd, agent: s.agent, workspace: s.workspace, shared: s.workspace === 'team', team: s.workspace === 'team' });
    sec.appendChild(row);
  }
  $('issueScroll').appendChild(sec);
}
// The current (most recent) delegation record for an open issue, or null.
function latestDeleg(arr) { return (Array.isArray(arr) && arr.length) ? arr[arr.length - 1] : null; }
function pickDelegatedSession(dg, sessions) {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.id) : [];
  if (!list.length) return null;
  const sid = dg && dg.sessionId;
  if (sid) return list.find((s) => s.id === sid) || { id: sid };
  const title = String((dg && dg.sessionTitle) || '').trim();
  const agent = String((dg && dg.agent) || '').trim();
  const main = list.filter((s) => s.category !== 'auto');
  return (title && list.find((s) => s.title === title))
    || (title && list.find((s) => s.title && (s.title.startsWith(title) || title.startsWith(s.title))))
    || (agent && main.find((s) => s.agent === agent))
    || (agent && list.find((s) => s.agent === agent))
    || main[0]
    || list[0];
}
async function resolveDelegatedSession(dg, issueId) {
  const sid = dg && dg.sessionId;
  let related = sid ? (curIssueSessions || []).find((s) => s.id === sid) : pickDelegatedSession(dg, curIssueSessions);
  if (!related && issueId) {
    try {
      const d = await (await api(`/api/linear/${issueId}/sessions`)).json();
      related = pickDelegatedSession(dg, d.sessions || []);
    } catch {}
  }
  if (!related && sid) related = { id: sid };
  return related || null;
}
async function openDelegatedChat(dg, ev, opts = {}) {
  if (ev) { ev.preventDefault(); ev.stopPropagation(); }
  const issueId = opts.issueId || (curIssue && curIssue.identifier) || '';
  const related = await resolveDelegatedSession(dg, issueId);
  const sessionId = related && related.id;
  if (!sessionId) return toast('No delegated chat found yet');
  const fallbackTitle = dg.sessionTitle || related.title || `${agentLabel(dg.agent)} agent`;
  let hist = {};
  try { hist = await (await api(`/api/sessions/${sessionId}/history`)).json(); } catch {}
  await openChat({
    id: sessionId,
    title: related.title || fallbackTitle,
    cwd: related.cwd || hist.cwd || defaultCwd,
    agent: agentType(hist.agent || related.agent || dg.agent),
    settings: hist.settings,
    parentId: hist.parentId || null,
    parentTitle: hist.parentTitle || '',
  });
}
function renderIssue(d) {
  $('issueId').textContent = d.identifier;
  const [plabel, pcolor] = PRIO[d.priority] || [];
  const sc = (d.state && d.state.color) || '#9aa0a6';
  const box = $('issueScroll'); box.innerHTML = '';
  const wrap = document.createElement('div'); wrap.className = 'issueDetail';
  const h = document.createElement('div'); h.className = 'issueTitle'; h.textContent = d.title; wrap.appendChild(h);
  const chips = document.createElement('div'); chips.className = 'issueChips';
  chips.innerHTML =
    `<span class="iChip iState" style="--c:${sc}">${esc((d.state && d.state.name) || '')}</span>` +
    (pcolor ? `<span class="iChip"><span class="tktPrio" style="background:${pcolor}"></span>${plabel}</span>` : '') +
    (d.assignee ? `<span class="iChip">@${esc(d.assignee)}</span>` : '') +
    (d.labels || []).map((l) => `<span class="iChip" style="--c:${l.color || '#9aa0a6'}">${esc(l.name)}</span>`).join('');
  wrap.appendChild(chips);
  const dates = document.createElement('div'); dates.className = 'issueDates';
  dates.textContent = `updated ${relTime(Date.parse(d.updatedAt))} · created ${relTime(Date.parse(d.createdAt))}`;
  wrap.appendChild(dates);
  // the agent the user delegated this to — highlighted + one tap into the session
  const dl = latestDeleg(d.delegations);
  if (dl) {
    const who = dl.sessionTitle || `${agentLabel(dl.agent)} agent`;
    const card = document.createElement('button'); card.className = 'delegCard clk';
    card.type = 'button';
    card.title = 'Open delegated chat';
    card.setAttribute('aria-label', `Open delegated chat: ${who}`);
    card.innerHTML = `<div class="delegHd">🤖 Delegated to</div><div class="delegRow"><span class="sessIc">${agentIcon(dl.agent)}</span><div class="sessMain"><div class="delegName"></div><div class="delegSub"></div></div><span class="sessGo">→</span></div>`;
    card.querySelector('.delegName').textContent = who;
    card.querySelector('.delegSub').textContent = `${dl.agent}${dl.kind === 'resume' ? ' · resumed' : ''} · delegated ${relTime(dl.ts)}`;
    card.onclick = (e) => openDelegatedChat(dl, e, { issueId: d.identifier });
    wrap.appendChild(card);
  }
  if (d.pr) {
    const pr = document.createElement('a'); pr.className = 'issuePr'; pr.href = d.pr.url; pr.target = '_blank';
    pr.innerHTML = `<span class="prState ${esc(d.pr.state || 'open')}">${esc(d.pr.state || 'PR')}</span> ${esc(d.pr.repo)}#${d.pr.number}${d.pr.title ? ' · ' + esc(d.pr.title) : ''}`;
    wrap.appendChild(pr);
  }
  if (d.description && d.description.trim()) {
    const desc = document.createElement('div'); desc.className = 'issueDesc attnMd'; desc.innerHTML = md(d.description);
    wrap.appendChild(desc); paintIcons(desc);
  }
  const cs = document.createElement('div'); cs.className = 'issueComments';
  if (d.comments && d.comments.length) {
    cs.innerHTML = `<div class="issueCmtHd">${d.comments.length} comment${d.comments.length > 1 ? 's' : ''}</div>`;
    for (const c of d.comments) {
      const el = document.createElement('div'); el.className = 'issueCmt';
      el.innerHTML = `<div class="issueCmtMeta"><b>${esc(c.user)}</b> · ${relTime(Date.parse(c.createdAt))}</div><div class="issueCmtBody attnMd"></div>`;
      el.querySelector('.issueCmtBody').innerHTML = md(c.body || '');
      cs.appendChild(el);
    }
  }
  wrap.appendChild(cs); box.appendChild(wrap); box.scrollTop = 0;
  const bar = $('issueBar'); bar.innerHTML = '';
  const act = (label, fn, cls) => { const b = document.createElement('button'); b.className = 'iAct' + (cls ? ' ' + cls : ''); b.textContent = label; b.onclick = fn; bar.appendChild(b); };
  act('🤖 Delegate', () => delegateIssue(d));
  act('Status', () => changeStatus(d));
  if (d.pr && d.pr.state !== 'merged') act('Merge PR', () => mergeIssuePr(d), 'accent');
  act('Dismiss', () => dismissIssue(d), 'danger');
}
async function sendIssueComment() {
  if (!curIssue) return;
  const inp = $('issueComment'); const body = inp.value.trim(); if (!body) return;
  inp.value = ''; inp.disabled = true;
  try {
    const r = await (await api(`/api/linear/${curIssue.identifier}/comment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) })).json();
    if (r.ok) { toast('comment added'); await openIssue(curIssue.identifier); } else { toast(r.error || 'comment failed'); inp.value = body; }
  } catch { toast('comment failed'); inp.value = body; }
  inp.disabled = false;
}
async function changeStatus(d) {
  const meta = await loadLinearMeta();
  openSheet('Set status', (meta.states || []).map((s) => ({
    ic: (d.state && s.name === d.state.name) ? '✓' : '', label: s.name, sel: !!(d.state && s.name === d.state.name),
    fn: () => setIssueState(d.identifier, s.id, s.name),
  })));
}
async function setIssueState(id, stateId, name, reload = true) {
  try {
    const r = await (await api(`/api/linear/${id}/state`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stateId }) })).json();
    if (r.ok) { toast(`→ ${r.state || name}`); boardDirty = true; if (reload && curIssue && curIssue.identifier === id) await openIssue(id); }
    else toast(r.error || 'failed');
    return r.ok;
  } catch { toast('failed'); return false; }
}
function dismissIssue(d) {
  openSheet(`Dismiss ${d.identifier}?`, [
    { ic: '🚫', label: 'Cancel issue (dismiss)', desc: 'Move to Canceled', fn: () => dismissTo(d, 'canceled', 'Canceled') },
    { ic: '✓', label: 'Mark Done', desc: 'Move to Done', fn: () => dismissTo(d, 'completed', 'Done') },
  ]);
}
async function dismissTo(d, type, name) {
  const m = await loadLinearMeta(); const s = (m.states || []).find((x) => x.type === type);
  if (!s) { toast(`no ${name} state`); return; }
  if (await setIssueState(d.identifier, s.id, name, false)) { boardDirty = false; openBoard(); }
}
async function mergeIssuePr(d) {
  toast('merging…');
  try { const r = await (await api(`/api/linear/${d.identifier}/merge`, { method: 'POST' })).json(); toast(r.merged ? 'merged ✓' : (r.error || 'merge failed')); if (r.merged) await openIssue(d.identifier); }
  catch { toast('merge failed'); }
}
// Delegate an issue: resume the original session that worked it (full context) OR spin up a fresh agent.
function delegateIssue(d) {
  const rows = [];
  for (const s of (curIssueSessions || []).slice(0, 4)) {
    rows.push({ ic: '↻', label: `Resume: ${s.title}`.slice(0, 46), desc: `${s.agent} · ${s.mentions}× · ${relTime(s.mtime)} — continue with full context`, fn: () => resumeIssueSession(s, d) });
  }
  rows.push({ ic: agentIcon('claude'), label: 'New Claude agent', desc: 'Fresh Claude Code session', fn: () => spawnIssueAgent(d, 'claude') });
  rows.push({ ic: agentIcon('codex'), label: 'New Codex agent', desc: 'Fresh Codex session on the box', fn: () => spawnIssueAgent(d, 'codex') });
  if (agentEnabled('gemini')) rows.push({ ic: agentIcon('gemini'), label: 'New Gemini agent', desc: 'Fresh Gemini session on the box', fn: () => spawnIssueAgent(d, 'gemini') });
  if (agentEnabled('deepseek')) rows.push({ ic: agentIcon('deepseek'), label: 'New DeepSeek agent', desc: 'Fresh DeepSeek session on the box', fn: () => spawnIssueAgent(d, 'deepseek') });
  if (agentEnabled('experiential')) rows.push({ ic: agentIcon('experiential'), label: 'New Experiential agent', desc: 'Fresh Experiential session on the box', fn: () => spawnIssueAgent(d, 'experiential') });
  if (agentEnabled('agy')) rows.push({ ic: agentIcon('agy'), label: 'New Antigravity agent', desc: 'Fresh agy session on the box', fn: () => spawnIssueAgent(d, 'agy') });
  openSheet(`Delegate ${d.identifier}`, rows);
}
// Our own delegation breadcrumb comments — filtered out of the context we hand back to
// an agent (they're noise and would compound across re-delegations).
function isDelegationMarker(body) {
  const b = String(body || '').trim();
  return /box-session:/.test(b) || /^🤖 (Delegated to|Resumed in) a box/.test(b) || /^↻ Resumed in a box/.test(b);
}
// Assemble a rich, self-contained context block from the issue detail we ALREADY have
// loaded (description + every real comment + labels + the agents that touched it). This
// gets baked into the delegation prompt so the agent doesn't have to go re-fetch the
// Linear ticket and is GUARANTEED the context/comments we already hold.
function fmtIssueDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}
function buildIssueContext(d, sessions) {
  const L = [`# ${d.identifier} — ${d.title}`];
  const meta = [];
  if (d.state && d.state.name) meta.push(`State: ${d.state.name}`);
  const pr0 = PRIO[d.priority]; if (pr0) meta.push(`Priority: ${pr0[0]}`);
  if (d.assignee) meta.push(`Assignee: ${d.assignee}`);
  const labels = (d.labels || []).map((l) => l.name).filter((n) => !/^agent[:-]/.test(n));
  if (labels.length) meta.push(`Labels: ${labels.join(', ')}`);
  if (meta.length) L.push(meta.join(' · '));
  const dates = [`Created: ${fmtIssueDate(d.createdAt) || d.createdAt || 'unknown'}`, `Updated: ${fmtIssueDate(d.updatedAt) || d.updatedAt || 'unknown'}`];
  L.push(dates.join(' · '));
  if (d.url) L.push(`Linear: ${d.url}`);
  if (d.pr) L.push(`PR: ${d.pr.url} (${d.pr.state || 'open'})`);
  L.push('', '## Description', (d.description && d.description.trim()) ? d.description.trim() : '(no description)');
  const attachments = (d.attachments || []).filter((a) => a && (a.url || a.title));
  if (attachments.length) {
    L.push('', `## Attachments (${attachments.length})`);
    for (const a of attachments) L.push(`- ${a.title || a.url}${a.url && a.title ? `: ${a.url}` : ''}`);
  }
  if (d.meetingContext && String(d.meetingContext).trim()) {
    L.push('', '## Meeting-Source Context', String(d.meetingContext).trim());
  }
  const cmts = (d.comments || []).filter((c) => !isDelegationMarker(c.body));
  if (cmts.length) {
    L.push('', `## Comments (${cmts.length}) — context already gathered; read these before re-deriving anything`);
    for (const c of cmts) L.push('', `### ${c.user || 'someone'} · ${fmtIssueDate(c.createdAt) || c.createdAt || 'unknown time'}`, (c.body || '').trim());
  }
  if (sessions && sessions.length) {
    L.push('', '## Agents that have already worked on this');
    for (const s of sessions.slice(0, 8)) L.push(`- ${s.title} (${s.agent}, ${s.mentions}× mentions, last active ${fmtIssueDate(s.mtime) || relTime(s.mtime)})`);
    L.push('If you are one of these, you already hold the full transcript — keep using that context.');
  }
  return L.join('\n');
}
function buildIssueDelegationPrompt(d, sessions, agent = 'claude') {
  const slug = d.identifier.toLowerCase();
  const issueContext = buildIssueContext(d, sessions);
  return renderPromptTemplate('linear-delegation', `Work the Linear issue ${d.identifier}: "${d.title}".\n\n${issueContext}`, {
    issueId: d.identifier,
    issueTitle: d.title,
    issueContext,
    branchSlug: slug,
    agentBranch: agentBranch(agent),
  });
}
// Wait for a freshly-spawned chat's session id to resolve (the RC bridge reports it via
// the {type:'session'} WS event a beat after spawn). Keyed to this chat so navigating
// away can't bind the wrong id; resolves null on timeout (delegation still records, just
// without a deep-link).
function awaitSessionId(key, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    (function tick() {
      if (cur && cur.key === key && cur.id) return resolve(cur.id);
      if (Date.now() - t0 > timeoutMs) return resolve(null);
      setTimeout(tick, 250);
    })();
  });
}
// Record (server-side) which session a ticket was delegated to — drives the board badge
// + the clickable "Delegated to" card — and claims the ticket in Linear (In Progress +
// agent:delegated label + breadcrumb comment).
async function recordDelegation(inc, { agent, kind, sessionId, sessionTitle, key }) {
  let sid = sessionId || null;
  if (!sid && key) sid = await awaitSessionId(key);
  try {
    await api(`/api/linear/${inc}/delegation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, sessionTitle: sessionTitle || '', agent, kind }) });
  } catch {}
  boardDirty = true;   // so the badge shows when the user returns to the board
}
// Resume the existing session that already has this issue's context and tell it to continue.
async function resumeIssueSession(s, d) {
  const issueContext = buildIssueContext(d, curIssueSessions);
  const cont = renderPromptTemplate('linear-resume', `Continue working on ${d.identifier}: "${d.title}".\n\n${issueContext}`, {
    issueId: d.identifier,
    issueTitle: d.title,
    issueContext,
    branchSlug: d.identifier.toLowerCase(),
    agentBranch: agentBranch(s.agent),
  });
  await openChat({ id: s.id, title: s.title, cwd: s.cwd, agent: s.agent, workspace: s.workspace, shared: s.workspace === 'team', team: s.workspace === 'team' });
  enqueueText(cont);
  await recordDelegation(d.identifier, { agent: s.agent, kind: 'resume', sessionId: s.id, sessionTitle: s.title });
  toast(`Resumed ${d.identifier} in ${AGENT_LABEL[s.agent] || s.agent}`);
}
async function spawnIssueAgent(d, agent) {
  const seed = buildIssueDelegationPrompt(d, curIssueSessions, agent);
  const title = `${d.identifier}: ${d.title}`.slice(0, 60);
  setAgent(agent);
  const opened = await openChat({ id: null, title, cwd: defaultCwd, agent });
  if (!opened || cur !== opened) return;
  enqueueText(seed, { title });
  toast(`Dispatching ${AGENT_LABEL[agent]} agent...`);
  await recordDelegation(d.identifier, { agent, kind: 'new', sessionTitle: title, key: cur.key });
  toast(`Dispatched ${d.identifier} to ${AGENT_LABEL[agent]}`);
}

/* ---------- new Linear issue ---------- */
const PRIO_OPTS = [[0, 'None'], [1, 'Urgent'], [2, 'High'], [3, 'Medium'], [4, 'Low']];
let icrPrio = 0, icrStateId = '';
$('boardNew').onclick = openIssueNew;
$('icrBack').onclick = () => history.back();
$('icrCreate').onclick = createIssue;
async function openIssueNew() {
  navTo({ view: 'issueNew' });
  show('issueNew'); paintIcons($('issueNew'));
  $('icrTitle').value = ''; $('icrDesc').value = ''; icrPrio = 0; icrStateId = '';
  const pr = $('icrPrio'); pr.innerHTML = '';
  for (const [v, lbl] of PRIO_OPTS) { const c = document.createElement('button'); c.className = 'icrChip' + (v === icrPrio ? ' sel' : ''); c.textContent = lbl; c.onclick = () => { icrPrio = v; [...pr.children].forEach((x, i) => x.classList.toggle('sel', PRIO_OPTS[i][0] === v)); }; pr.appendChild(c); }
  const meta = await loadLinearMeta();
  const st = $('icrState'); st.innerHTML = '';
  const def = (meta.states || []).find((s) => s.type === 'backlog') || (meta.states || [])[0];
  icrStateId = def ? def.id : '';
  for (const s of (meta.states || [])) { const c = document.createElement('button'); c.className = 'icrChip' + (s.id === icrStateId ? ' sel' : ''); c.textContent = s.name; c.onclick = () => { icrStateId = s.id; [...st.children].forEach((x) => x.classList.toggle('sel', x === c)); }; st.appendChild(c); }
  setTimeout(() => $('icrTitle').focus(), 60);
}
async function createIssue() {
  const title = $('icrTitle').value.trim(); if (!title) { toast('title required'); return; }
  const description = $('icrDesc').value.trim();
  $('icrCreate').disabled = true;
  try {
    const r = await (await api('/api/linear/issue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, description, priority: icrPrio, stateId: icrStateId }) })).json();
    if (r.ok && r.identifier) { toast(`created ${r.identifier}`); boardDirty = true; issueOrigin = { kind: 'board' }; openIssue(r.identifier); }
    else toast(r.error || 'create failed');
  } catch { toast('create failed'); }
  $('icrCreate').disabled = false;
}

// Harness activity feed: the event stream (meetings/emails/Linear/locks/session-outcomes)
// + active resource locks — what's happening across the agent fleet, where the user looks.
const ACT_ICON = { meeting: '📋', email: '✉️', signal: '✉️', slack: '💬', linear: '🔷', linear_comment: '💬', lock: '🔒', 'session-outcome': '✳️', project: '🧠', learning: '🧠', deal: '🤝', person: '👤', company: '🏢', note: '•' };
function activityCard(a) {
  const card = document.createElement('div'); card.className = 'pipeCard';
  const locks = a.locks || [], events = a.events || [];
  const head = document.createElement('div'); head.className = 'pipeHead';
  head.innerHTML = `<span class="pipeTitle">⚡ Activity</span><span class="pipeMeta">${events.length} recent${locks.length ? ` · ${locks.length} 🔒 held` : ''}</span>`;
  card.appendChild(head);
  for (const l of locks) {
    const row = document.createElement('div'); row.className = 'pipeRow';
    row.innerHTML = `<div class="pipeRowMain"><div class="pipeRowTitle"></div><div class="pipeRowSub"></div></div>`;
    row.querySelector('.pipeRowTitle').textContent = `🔒 ${l.resource} — ${l.agent}`;
    row.querySelector('.pipeRowSub').textContent = `${l.ageMin}m · ${l.task || ''}`;
    card.appendChild(row);
  }
  for (const e of events) {
    const row = document.createElement('div'); row.className = 'pipeRow';
    row.innerHTML = `<div class="pipeRowMain"><div class="pipeRowTitle"></div><div class="pipeRowSub"></div></div>`;
    row.querySelector('.pipeRowTitle').textContent = `${ACT_ICON[e.type] || '•'} ${(e.title || '').replace(/^[🔒🔓📨✳️]\s*/, '')}`.slice(0, 92);
    row.querySelector('.pipeRowSub').textContent = [relTime(e.ts), (e.summary || '').replace(/\s+/g, ' ').slice(0, 80)].filter(Boolean).join(' · ');
    if (e.url) { row.classList.add('tap'); row.onclick = () => window.open(e.url, '_blank'); }
    card.appendChild(row);
  }
  if (!events.length && !locks.length) { const x = document.createElement('div'); x.className = 'pipeEmpty'; x.textContent = 'No recent activity.'; card.appendChild(x); }
  return card;
}
function dreamCard(dr) {
  const card = document.createElement('div'); card.className = 'pipeCard';
  const head = document.createElement('div'); head.className = 'pipeHead';
  head.innerHTML = `<span class="pipeTitle">🌀 Dream-cycle</span><span class="pipeMeta">${dr.lastRunAt ? 'ran ' + relTime(Date.parse(dr.lastRunAt)) : ''}</span>`;
  card.appendChild(head);
  if (dr.summary || dr.found) {
    const s = document.createElement('div'); s.className = 'pipeEmpty';
    s.textContent = (dr.found ? dr.found + ' candidates · ' : '') + (dr.summary || '');
    card.appendChild(s);
  }
  const decs = dr.decisions || [];
  for (const dec of decs) {
    const row = document.createElement('div'); row.className = 'pipeRow';
    row.innerHTML = `<span class="pipeFlag dec-${dec.action}"></span><div class="pipeRowMain"><div class="pipeRowSub"></div></div>`;
    row.querySelector('.pipeFlag').textContent = dec.action;
    row.querySelector('.pipeRowSub').textContent = dec.text;
    card.appendChild(row);
  }
  if (!decs.length) { const e = document.createElement('div'); e.className = 'pipeEmpty'; e.textContent = 'No recent run decisions.'; card.appendChild(e); }
  return card;
}
function healthCard(h) {
  const card = document.createElement('div'); card.className = 'pipeCard';
  const worst = h.checks.some((c) => c.status === 'fail') ? 'fail' : h.checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';
  const head = document.createElement('div'); head.className = 'pipeHead';
  head.innerHTML = `<span class="pipeTitle">🩺 Health</span><span class="pipeMeta">checked ${relTime(Date.parse(h.checkedAt))}</span>`;
  card.appendChild(head);
  for (const c of h.checks) {
    const row = document.createElement('div'); row.className = 'pipeRow';
    row.innerHTML = `<span class="hdot ${c.status}"></span><div class="pipeRowMain"><div class="pipeRowTitle"></div><div class="pipeRowSub"></div></div>`;
    row.querySelector('.pipeRowTitle').textContent = c.label;
    row.querySelector('.pipeRowSub').textContent = c.detail;
    card.appendChild(row);
  }
  card.dataset.worst = worst;
  return card;
}
function pipeCard(title, sec, mapper) {
  const card = document.createElement('div'); card.className = 'pipeCard';
  const items = (sec && sec.items) || [];
  const total = (sec && sec.count) || 0;
  const last = items[0] ? relTime(items[0].mtime) : '—';
  const head = document.createElement('div'); head.className = 'pipeHead';
  head.innerHTML = `<span class="pipeTitle"></span><span class="pipeMeta">${total} total · last ${last}</span>`;
  head.querySelector('.pipeTitle').textContent = title;
  card.appendChild(head);
  if (!items.length) { const e = document.createElement('div'); e.className = 'pipeEmpty'; e.textContent = 'Nothing recorded yet.'; card.appendChild(e); return card; }
  for (const it of items) {
    const m = mapper(it);
    const row = document.createElement('div'); row.className = 'pipeRow';
    row.innerHTML = `<div class="pipeRowMain"><div class="pipeRowTitle"></div><div class="pipeRowSub"></div></div>${m.flag ? '<span class="pipeFlag"></span>' : ''}`;
    row.querySelector('.pipeRowTitle').textContent = m.title;
    row.querySelector('.pipeRowSub').textContent = m.sub;
    if (m.flag) row.querySelector('.pipeFlag').textContent = m.flag;
    if (it.path) { row.classList.add('tap'); row.onclick = () => openPipeDetail(it.path, m.title); }
    card.appendChild(row);
  }
  return card;
}
async function openPipeDetail(path, title) {
  const body = $('pipesBody'); body.innerHTML = '<p class="empty">Loading…</p>';
  let r; try { r = await (await api('/api/fs?path=' + encodeURIComponent(path))).json(); }
  catch { body.innerHTML = '<p class="empty">Could not load.</p>'; return; }
  body.innerHTML = ''; pipeView = 'detail';
  const back = document.createElement('button'); back.className = 'tab'; back.style.margin = '10px 14px 4px';
  back.textContent = '‹ Pipelines'; back.onclick = openPipelines; body.appendChild(back);
  const doc = document.createElement('div'); doc.className = 'pipeDoc';
  if (r.tooBig) doc.textContent = 'File too large to preview.';
  else doc.innerHTML = md((r.content || '').replace(/^---\n[\s\S]*?\n---\n/, '')); // drop frontmatter
  body.appendChild(doc);
  $('pipesBody').scrollTop = 0;
}

/* ---------- chat ---------- */
// Keep first paint cheap for long-running chats. The rest of the already-fetched
// history stays in `localEarlier` and appears normally when the user scrolls up.
const INITIAL_HISTORY_RENDER_LIMIT = 40;
const EARLIER_HISTORY_BATCH = 120;
const HISTORY_LOAD_TIMEOUT_MS = 15000;
let wsLastMsg = 0, wsWatchdog = null;
let historyAbortController = null;
function beginHistoryRequest() {
  if (historyAbortController) historyAbortController.abort();
  historyAbortController = new AbortController();
  return historyAbortController;
}
async function loadHistoryWithDeadline(path, { ep, controller, timeoutMs = HISTORY_LOAD_TIMEOUT_MS } = {}) {
  let timeoutId;
  const deadline = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      const error = new Error('History timed out.');
      error.name = 'HistoryTimeoutError';
      reject(error);
    }, timeoutMs);
  });
  try {
    const request = api(path, { ep, signal: controller.signal, cache: 'no-store' }).then((response) => response.json());
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timeoutId);
  }
}
function resetWsWatchdog() {
  wsLastMsg = Date.now();
  if (wsWatchdog) return;
  wsWatchdog = setInterval(() => {
    if (!ws || $('chat').classList.contains('hidden')) return;
    if (Date.now() - wsLastMsg > 40000) {
      // no message in 40s → zombie socket; force close to trigger reconnect
      try { ws.close(); } catch {}
      ws = null;
      clearInterval(wsWatchdog); wsWatchdog = null;
      connectWS();
    }
  }, 10000);
}
function subscribeCurrentWS() {
  if (!cur.key || !ws || ws.readyState !== 1) return;
  const payload = { type: 'subscribe', key: cur.key };
  if (!cur.liveCursorSent && cur.liveCursor != null) {
    payload.liveCursor = cur.liveCursor;
    cur.liveCursorSent = true;
  }
  try {
    ws.send(JSON.stringify(payload));
    // A provisional chat has no saved server settings. Send its local defaults (or
    // an explicit fork/model choice) before the first turn can be enqueued.
    if (!cur.id) ws.send(JSON.stringify({ type: 'settings', key: cur.key, settings: normalizeSettings(cur.settings), cwd: cur.cwd }));
  } catch {}
}
function connectWS() {
  if (ws && ws.readyState <= 1) { if (ws.readyState === 1) subscribeCurrentWS(); return; }
  if (wsWatchdog) { clearInterval(wsWatchdog); wsWatchdog = null; }
  // A shared chat opened from the Team screen lives on the HOST's box, so its socket must
  // go there, not to this origin. cur.ep is only set for those; solo chats stay local.
  const ep = chatEp();
  const socket = new WebSocket(epWsUrl(ep, '/ws', { token: ep.token }));
  ws = socket;
  socket.onmessage = (e) => { if (ws !== socket) return; resetWsWatchdog(); onServer(JSON.parse(e.data)); };
  socket.onopen = () => { if (ws !== socket) return; resetWsWatchdog(); subscribeCurrentWS(); };
  socket.onerror = () => { try { socket.close(); } catch {} };
  socket.onclose = () => { if (ws !== socket) return; ws = null; if (wsWatchdog) { clearInterval(wsWatchdog); wsWatchdog = null; } pendingTeamChat = null; if (!$('chat').classList.contains('hidden')) setTimeout(connectWS, 800); };
}
function disconnectChatWS() {
  const socket = ws;
  ws = null; // Invalidate callbacks before closing; queued frames can still fire.
  if (wsWatchdog) { clearInterval(wsWatchdog); wsWatchdog = null; }
  if (socket) { try { socket.close(); } catch {} }
}
function setNewChatIntro(on) {
  const chat = $('chat');
  if (chat) chat.classList.toggle('newChatIntro', !!on);
}
function focusComposerSoon(delay = 60) {
  setTimeout(() => { try { $('input').focus(); } catch {} }, delay);
}
function addHistoryLoader() {
  const loader = document.createElement('div');
  loader.className = 'histLoader';
  loader.textContent = 'Loading…';
  $('messages').appendChild(loader);
  return loader;
}
function showHistoryLoadError(loader, session, message) {
  loader.textContent = `${message} `;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'histRetry';
  retry.textContent = 'Retry';
  retry.onclick = () => openChat(session);
  loader.appendChild(retry);
}
function annotateHistoryMessages(messages, start = 0) {
  return (messages || []).map((m, i) => ({ ...m, _idx: start + i }));
}
async function openChat(s) {
  if (historyAbortController) historyAbortController.abort();
  const renderSeq = ++chatRenderSeq;
  disconnectChatWS(); // Never let the previous chat's stream update this chat while history loads.
  if (!s.id && !s.settings) {
    navTo({ view: 'chat', new: true, agent: s.agent, remote: !!(s.ep && s.ep.remote), team: !!(s.team || s.shared), workspace: s.workspace === 'team' || s.team || s.shared ? 'team' : 'personal' });
    const navigationAtOpen = navigationSeq;
    await loadModelCatalog(s.ep || LOCAL_EP);
    if (renderSeq !== chatRenderSeq || navigationAtOpen !== navigationSeq) return;
  }
  const key = s.id || ('new-' + Math.random().toString(16).slice(2, 10));
  const workspace = s.workspace === 'team' || s.team || s.shared ? 'team' : 'personal';
  rememberWorkspace(workspace);
  // A BRAND-NEW chat starts from DEFAULT_SETTINGS, not from whatever the chat you were
  // just in happened to use — otherwise one manual model/effort pick leaks into every
  // chat you open afterwards and the configured default never actually applies. Callers
  // that mean to carry settings forward (fork, branch, child) pass s.settings.
  // An existing chat (s.id) keeps cur.settings only as a placeholder until its own
  // settings arrive with the history load below.
  cur = { id: s.id || null, key, cwd: s.cwd || defaultCwd, title: s.title || 'New chat', mode: 'normal', agent: s.agent || cur.agent || 'claude', category: s.category || '', archived: !!s.archived, favorite: !!s.favorite, parentId: s.parentId || null, parentTitle: s.parentTitle || '', settings: (s.settings || s.id) ? normalizeSettings(s.settings || cur.settings) : newChatSettings(s.ep || LOCAL_EP), context: s.context || null, firstUser: null, hadHistory: !!s.id, workspace,
    // A chat opened from the Team screen runs on the HOST's box: every request and the
    // live socket for it must target that endpoint for as long as it stays open.
    ep: s.ep || null, shared: workspace === 'team', team: workspace === 'team', teamChat: [] };
  syncCurrentCard();   // move the sidebar highlight onto the chat we're opening (desktop sidebar persists across nav)
  navTo({ view: 'chat', id: cur.id, title: cur.title, agent: cur.agent, key: cur.key, archived: cur.archived, remote: !!(cur.ep && cur.ep.remote), team: cur.team, workspace: cur.workspace });
  images = []; renderAttach(); renderQueue([]); setMode('normal'); setAgent(cur.agent);
  restoreDraft();   // per-chat composer text (replaces whatever was left from the previous chat)
  setChatTitle(cur.title);
  updateFavoriteButton();
  updateArchiveButton();
  renderPresence(); renderTeamChat(); // clear the previous chat's team state before sync arrives
  applyChatCapabilities();
  renderContextMeter();
  $('messages').innerHTML = ''; live = null; liveUser = null; running = false; waitingState = null;  // drop any stale waiting-prompt state from the chat we just left, else submit() stays blocked here
  if ($('attnPanel')) closeAttention();   // never open the attention page on top of a freshly-opened chat
  show('chat');
  setNewChatIntro(!s.id && !(s.carry && s.carry.length));
  renderSessionModes(); // never flash the previous chat's active modes while this one loads
  refreshSessionModes();
  // Linear-agent session → show an approval bar (merge PR / mark done / archive)
  const inc = (s.subcat === 'linear' || /linear-dispatch/.test(s.cwd || '')) && (String(s.cwd || '') + ' ' + (s.title || '')).match(/INC-\d+/);
  renderLinearBar(inc ? inc[0] : null, s.id);
  cur.histCursor = 0; cur.hasMoreHistory = false; cur.remoteHasMoreHistory = false; cur.loadingEarlier = false; cur.localEarlier = [];
  refreshButton();
  setAttnBadge(0); // reset badge on every new chat; refreshAttnBadge below will set the real count
  focusComposerSoon();
  if (s.id) {
    const loader = addHistoryLoader();
    const historyRequest = beginHistoryRequest();
    try {
      const h = await loadHistoryWithDeadline(`/api/sessions/${s.id}/history`, {
        ep: cur.ep || LOCAL_EP,
        controller: historyRequest,
      });
      if (renderSeq !== chatRenderSeq) return;
      loader.remove();
      cur.cwd = h.cwd || cur.cwd; cur.settings = normalizeSettings(h.settings || cur.settings); if (h.agent) setAgent(h.agent); else refreshAgentChip();
      if (typeof h.archived === 'boolean') { cur.archived = h.archived; updateArchiveButton(); }
      if (typeof h.favorite === 'boolean') { cur.favorite = h.favorite; updateFavoriteButton(); }
      cur.parentId = h.parentId || cur.parentId || null; cur.parentTitle = h.parentTitle || cur.parentTitle || '';
      cur.context = h.context || cur.context; cur.historyCompaction = h.historyCompaction || null; renderContextMeter();
      cur.histCursor = h.cursor || 0; cur.remoteHasMoreHistory = !!h.hasMore;
      cur.liveCursor = h.liveCursor != null ? h.liveCursor : null; cur.liveCursorSent = false;
      const messages = annotateHistoryMessages(h.messages || []);
      cur.localEarlier = messages.length > INITIAL_HISTORY_RENDER_LIMIT ? messages.slice(0, -INITIAL_HISTORY_RENDER_LIMIT) : [];
      cur.hasMoreHistory = cur.remoteHasMoreHistory || cur.localEarlier.length > 0;
      await renderHistoryBatch(messages.slice(-INITIAL_HISTORY_RENDER_LIMIT), renderSeq);
      if (renderSeq !== chatRenderSeq) return;
      scrollBottom();
    } catch (err) {
      if (renderSeq === chatRenderSeq && err && err.name !== 'AbortError') {
        showHistoryLoadError(loader, s, err.name === 'HistoryTimeoutError' ? 'History timed out.' : 'Could not load history.');
      }
    } finally {
      if (historyAbortController === historyRequest) historyAbortController = null;
    }
  } else if (s.carry && s.carry.length) {
    // Agent switch: render the prior transcript inline so it reads as ONE continuous
    // conversation, capped to the last 40 messages for snappiness (the agent still gets
    // the fuller context via the seed prompt).
    await renderHistoryBatch(annotateHistoryMessages(s.carry.slice(-40)), renderSeq);
    if (renderSeq !== chatRenderSeq) return;
    addSwitchDivider(s.carryFrom || 'previous agent', cur.agent === 'codex' ? 'Codex' : 'Claude');
    scrollBottom();
  } else {
    addNote(cur.parentId ? `Forked from ${cur.parentTitle || cur.parentId.slice(0, 8)}. The first turn includes parent context.` : `New ${agentLabel(cur.agent)} chat in ${shortCwd(cur.cwd)} — say anything to begin.`);
    renderContextMeter();
  }
  connectWS();
  refreshAttnBadge();
  refreshSessionModesSoon();
  return cur;
}

async function renderLinearBar(inc, sessionId) {
  const bar = $('linearBar'); if (!bar) return;
  if (!inc) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden'); bar.innerHTML = `<span class="lbLoad">Loading ${inc}…</span>`;
  let d; try { d = await (await api('/api/linear/' + inc)).json(); } catch { bar.innerHTML = `<span class="lbLoad">${inc} — Linear unavailable</span>`; return; }
  if (d.error) { bar.innerHTML = `<span class="lbLoad">${inc}: ${esc(d.error)}</span>`; return; }
  const done = d.state && d.state.type === 'completed';
  const pr = d.pr;
  bar.innerHTML = '';
  const top = document.createElement('div'); top.className = 'lbTop';
  top.innerHTML = `<a href="${d.url}" target="_blank" class="lbId"></a><span class="lbState ${d.state ? d.state.type : ''}"></span><div class="lbTitle"></div>`;
  top.querySelector('.lbId').textContent = d.identifier;
  top.querySelector('.lbState').textContent = d.state ? d.state.name : '';
  top.querySelector('.lbTitle').textContent = d.title || '';
  bar.appendChild(top);
  if (pr) { const p = document.createElement('div'); p.className = 'lbPr'; p.innerHTML = `PR <a href="${pr.url}" target="_blank">#${pr.number}</a> <span class="lbState ${pr.state || 'open'}">${pr.state || 'open'}</span>`; bar.appendChild(p); }
  else { const p = document.createElement('div'); p.className = 'lbPr muted'; p.textContent = 'no PR linked'; bar.appendChild(p); }
  const actions = document.createElement('div'); actions.className = 'lbActions';
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.className = 'lbBtn ' + cls; b.textContent = label; b.onclick = async () => { b.disabled = true; await fn(); b.disabled = false; }; actions.appendChild(b); };
  if (pr && pr.state !== 'merged') btn('Merge PR', 'merge', async () => {
    if (!confirm(`Squash-merge PR #${pr.number}?`)) return;
    const r = await (await api(`/api/linear/${inc}/merge`, { method: 'POST' })).json();
    toast(r.ok ? '✅ PR merged' : (r.error || 'merge failed'), 3000); renderLinearBar(inc, sessionId);
  });
  if (!done) btn('Mark Done', 'done', async () => {
    const r = await (await api(`/api/linear/${inc}/done`, { method: 'POST' })).json();
    toast(r.ok ? `✅ ${inc} → Done` : (r.error || 'failed'), 3000); renderLinearBar(inc, sessionId);
  });
  if (sessionId) btn('Archive', 'arch', async () => openArchiveConfirm({ id: sessionId, title: cur.title, archived: false }, { leaveChat: true }));
  bar.appendChild(actions);
}
// Back from the chat, kept in lock-step with the browser history stack: the
// attention overlay and (for a fork) the parent chat are their own entries /
// forward jumps; everything else just steps history back — so the browser Back
// button, this arrow, and swipe-back all do the same thing. (ws is closed by
// renderRoute when the popped route leaves the chat.)
function goBackFromChat() {
  if (attnMode) return history.back();   // pops the chatAttn entry → renderRoute closes the overlay
  // A newly-created fork already sits directly after its parent in browser history.
  // Pushing the parent again here produced parent → fork → parent; the next Back
  // returned to the fork and trapped the user in a two-page loop. Pop history for
  // every chat instead: a fresh fork returns to its parent, while a fork opened from
  // the session list correctly returns to the list.
  return history.back();
}
$('backBtn').onclick = goBackFromChat;

function addNote(t) { const e = document.createElement('div'); e.className = 'muted'; e.style.textAlign = 'center'; e.style.fontSize = '13px'; e.textContent = t; $('messages').appendChild(e); }
// Visual seam in a switched chat: everything above came from the previous agent; the
// new agent picks up below with the full prior context.
function addSwitchDivider(fromLabel, toLabel) {
  const e = document.createElement('div');
  e.className = 'switchDivider';
  e.innerHTML = `<span></span>`;
  e.querySelector('span').textContent = `↪ continued in ${toLabel} from ${fromLabel}`;
  $('messages').appendChild(e);
}
function fmtTs(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = Date.now(), diff = now - d.getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}
function fmtClock(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}
function historyParts(m) {
  if (!m || typeof m !== 'object') return [];
  if (Array.isArray(m.parts)) return m.parts.filter((p) => p && typeof p === 'object');
  if (typeof m.text === 'string') return [{ t: 'text', text: m.text }];
  if (typeof m.content === 'string') return [{ t: 'text', text: m.content }];
  if (Array.isArray(m.content)) {
    return m.content.flatMap((p) => {
      if (!p || typeof p !== 'object') return [];
      if ((p.type === 'text' || p.type === 'input_text' || p.type === 'output_text') && p.text) return [{ t: 'text', text: p.text }];
      return [];
    });
  }
  return [];
}
/* ---------- "who sent this" ----------
   In a shared session every prompt is prefixed with the sender's name before it reaches
   the agent, and the server hands that back as a structured `author` (both live and when
   replaying the transcript). A solo box never sets one, so nothing below renders and the
   chat looks exactly as it always did. */
function myMemberId() {
  if (cur && cur.me && cur.me.id) return cur.me.id;              // authoritative: from the WS sync
  if (cur && cur.ep && cur.ep.remote) return (TEAM && TEAM.member && TEAM.member.id) || '';
  if (isGuestHere()) return CFG.guest.id;
  return 'owner';
}
function authorBadge(a) {
  if (!a || !a.name) return null;
  const el = document.createElement('div'); el.className = 'msgAuthor';
  const dot = document.createElement('span'); dot.className = 'msgAuthorDot';
  if (a.color) dot.style.background = a.color;
  const name = document.createElement('span');
  name.textContent = a.id && a.id === myMemberId() ? `${a.name} (you)` : a.name;
  el.appendChild(dot); el.appendChild(name);
  if (a.role === 'owner') { const t = document.createElement('span'); t.className = 'msgAuthorRole'; t.textContent = 'host'; el.appendChild(t); }
  return el;
}
// Teammates' messages get their own tint so a fast-moving shared chat stays readable
// without having to read the name on every bubble.
function applyAuthor(wrap, author) {
  const badge = authorBadge(author);
  if (!badge) return;
  wrap.classList.add(author.id === myMemberId() ? 'fromMe' : 'fromOther');
  wrap.dataset.authorId = author.id || '';
  wrap.appendChild(badge);
}
// Claude's compaction summary is stored as a user-role row, but it is context handed back
// to the model, not something the user said — show a collapsed divider instead of a bubble.
function compactDivider(text, ts) {
  const d = document.createElement('details'); d.className = 'compactDivider';
  if (ts) d.dataset.ts = ts;
  const sum = document.createElement('summary');
  sum.textContent = ts ? `Context compacted · ${fmtTs(ts)}` : 'Context compacted';
  d.appendChild(sum);
  if (text) { const body = document.createElement('div'); body.className = 'compactText'; body.textContent = text; d.appendChild(body); }
  return d;
}
// Box sends a short label over the socket and persists the full scheduler prompt.
// Keep those nodes for history indices and live turn matching. Do not hide manual
// Continue requests, custom reminders, attachments or the agent's response.
function isAutoReminder(text) {
  const s = String(text || '').trim();
  return s === '↻ Automatic continuation reminder'
    || /^This is an automated message\. Continue\. If done already, run the command `bash ~\/(?:\.cc-mobile\/autocontinue-bin\/)?stop\.sh(?: '[^'\r\n]+')?` to stop future automated continuation reminders and prevent going in a loop\.$/.test(s);
}
// Turns no person typed (continuation reminders, background-task notices, skill loads,
// interrupts) render as one dim line so the real conversation stays readable. The node
// keeps its raw text for history indices and live-turn matching.
const AUTO_TURN_TEXT = {
  continuation: () => 'Auto-continued',
  task: (label) => !label ? 'Background task update' : /^background\b/i.test(label) ? label : `Background task · ${label}`,
  skill: (label) => label ? `Skill loaded · ${label}` : 'Skill loaded',
  interrupt: () => 'Interrupted',
};
function autoTurnOf(text, auto) {
  if (auto && AUTO_TURN_TEXT[auto.kind]) return auto;
  return isAutoReminder(text) ? { kind: 'continuation', label: '' } : null;
}
function renderAutoTurn(wrap, auto, ts) {
  wrap.classList.add('autoTurn');
  wrap.dataset.autoKind = auto.kind;
  const body = document.createElement('div'); body.className = 'body autoTurnBody';
  const label = document.createElement('span'); label.className = 'autoTurnLabel';
  label.textContent = AUTO_TURN_TEXT[auto.kind](auto.label || '');
  label.title = label.textContent;
  body.appendChild(label);
  if (ts) { const t = document.createElement('span'); t.className = 'autoTurnTs'; t.textContent = fmtTs(ts); body.appendChild(t); }
  wrap.appendChild(body);
  return wrap;
}
function buildHistElement(m) {
  m = (m && typeof m === 'object') ? m : { role: 'assistant', parts: [{ t: 'text', text: String(m || '') }] };
  if (m.compacted) {
    const d = compactDivider((m.parts || []).filter((p) => p && p.t === 'text').map((p) => p.text || '').join('\n'), m.ts);
    if (m._idx != null) d.dataset.idx = String(m._idx);
    return d;
  }
  const role = m.role === 'user' ? 'user' : 'assistant';
  const wrap = document.createElement('div'); wrap.className = 'msg ' + role;
  if (m._idx != null) wrap.dataset.idx = String(m._idx);
  if (m.live) wrap.dataset.historyLive = 'true';
  const userText = role === 'user' ? historyParts(m).filter((p) => p && p.t === 'text').map((p) => p.text || '').join('\n').trim() : '';
  const auto = role === 'user' && !m.images?.length && !historyParts(m).some((p) => p && (p.t === 'image' || p.t === 'file')) ? autoTurnOf(userText, m.auto) : null;
  if (auto) {
    wrap.dataset.rawText = userText;
    if (m.ts) wrap.dataset.ts = m.ts;
    return renderAutoTurn(wrap, auto, m.ts);
  }
  if (role === 'user' && cur && cur.shared) applyAuthor(wrap, m.author);
  const body = document.createElement('div'); body.className = 'body';
  let rawText = '';
  for (const p of historyParts(m)) {
    if (p.t === 'text') {
      let text = String(p.text == null ? '' : p.text);
      if (role === 'user') {
        const paths = [...text.matchAll(/\[Image attached at (.+?) —/g)].map((x) => x[1]);
        text = text.replace(/^\[Image attached at .+?\]\n?/gm, '').trim();
        if (paths.length) body.appendChild(userAttachmentGrid(paths));
      } else text = assistantDisplayText(text, m.live);
      rawText += (rawText ? '\n' : '') + text;
      if (text) {
        const d = document.createElement('div');
        if (role === 'user') d.innerHTML = esc(text);
        else { d.className = 'mdBlock'; d._rawMdText = text; d.innerHTML = md(text); }
        body.appendChild(d);
      }
    } else if (role === 'user' && (p.t === 'image' || p.t === 'file') && p.path) {
      body.appendChild(userAttachmentGrid([p.path]));
    } else if (role === 'assistant' && p.t === 'image' && p.path) {
      body.appendChild(imageDeliveryCard(p.path, p.alt || String(p.path).split('/').pop() || 'Generated image'));
    } else if (p.t === 'tool') body.appendChild(toolChip(p.name, summarize(p.name, p.input), { input: p.detail || p.input, result: p.result }));
  }
  rawText = rawText.trim();
  wrap.dataset.rawText = rawText;
  if (m.ts) wrap.dataset.ts = m.ts;   // stable key so "My messages" can jump to this exact message
  if (!rawText) wrap.classList.add('toolonly');   // tool-only step → no copy/timestamp footer (native-style)
  wrap.appendChild(body);
  // Only show the copy/timestamp footer on messages with actual text — tool-only steps
  // stay clean (no "1m ago" + copy between every tool row).
  if (rawText) {
    const acts = document.createElement('div'); acts.className = 'msgActions';
    const cpBtn = document.createElement('button'); cpBtn.className = 'iconbtn ghost msgCopy'; cpBtn.title = 'copy'; cpBtn.innerHTML = ICONS.copy;
    cpBtn.onclick = () => writeClipboardText(rawText, 'Copied!');
    if (m.ts) {
      const ts = document.createElement('span'); ts.className = 'msgTs';
      ts.textContent = `${role === 'assistant' ? 'Response started' : 'Sent'} ${fmtTs(m.ts)}`;
      ts.title = new Date(m.ts).toLocaleString();
      acts.appendChild(ts);
    }
    if (cur.id && m._idx != null) {
      const forkBtn = document.createElement('button'); forkBtn.className = 'iconbtn ghost msgCopy'; forkBtn.title = 'fork from here'; forkBtn.innerHTML = ICONS.branch;
      forkBtn.onclick = (e) => { e.stopPropagation(); confirmFork({ throughIndex: Number(m._idx) }); };
      acts.appendChild(forkBtn);
    }
    acts.appendChild(cpBtn); wrap.appendChild(acts);
  }
  return wrap;
}
function addHistMessage(m) { const el = buildHistElement(m); $('messages').appendChild(el); return el.querySelector('.body'); }
function nextPaint() {
  return new Promise((resolve) => {
    if (window.requestAnimationFrame) requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}
async function renderHistoryBatch(messages, seq) {
  const list = messages || [];
  const batchSize = list.length > 140 ? 12 : 24;
  scheduleHistoryPathResolve(list, seq);
  for (let i = 0; i < list.length; i += batchSize) {
    if (seq !== chatRenderSeq) return false;
    const frag = document.createDocumentFragment();
    for (const m of list.slice(i, i + batchSize)) frag.appendChild(buildHistElement(m));
    $('messages').appendChild(frag);
    if (i + batchSize < list.length) await nextPaint();
  }
  return true;
}
async function prependHistoryBatch(messages, container, seq) {
  const list = messages || [];
  const batchSize = list.length > 140 ? 12 : 24;
  scheduleHistoryPathResolve(list, seq);
  // Insert the newest chunk first, then each older chunk before it. This preserves the
  // transcript order while giving the browser a paint opportunity between markdown work.
  for (let end = list.length; end > 0; end -= batchSize) {
    if (seq !== chatRenderSeq) return false;
    const start = Math.max(0, end - batchSize);
    const frag = document.createDocumentFragment();
    for (const m of list.slice(start, end)) frag.appendChild(buildHistElement(m));
    container.insertBefore(frag, container.firstChild);
    if (start > 0) await nextPaint();
  }
  return true;
}
function scheduleHistoryPathResolve(messages, seq) {
  const refs = (messages || []).flatMap(messagePathRefs);
  if (!refs.length) return;
  const cwd = (cur && cur.cwd) || '';
  setTimeout(() => {
    if (seq != null && seq !== chatRenderSeq) return;
    resolvePathRefs(refs, cwd).then((changed) => {
      if (changed && (seq == null || seq === chatRenderSeq)) rerenderResolvedMarkdown(Array.isArray(changed) ? changed : null);
    }).catch(() => {});
  }, 0);
}

/* load older history when user scrolls to top */
async function loadEarlierMessages() {
  if (!cur.id || !cur.hasMoreHistory || cur.loadingEarlier) return;
  const renderSeq = chatRenderSeq;
  const sessionKey = cur.key;
  cur.loadingEarlier = true;
  const container = $('messages');
  const loader = document.createElement('div'); loader.className = 'histLoader'; loader.textContent = 'Loading earlier…';
  container.insertBefore(loader, container.firstChild);
  const prevHeight = container.scrollHeight;
  try {
    if (cur.localEarlier && cur.localEarlier.length) {
      const start = Math.max(0, cur.localEarlier.length - EARLIER_HISTORY_BATCH);
      const messages = cur.localEarlier.splice(start);
      loader.remove();
      if (!await prependHistoryBatch(messages, container, renderSeq)) return;
      cur.hasMoreHistory = cur.localEarlier.length > 0 || !!cur.remoteHasMoreHistory;
      if (!cur.hasMoreHistory) { const note = document.createElement('div'); note.className = 'histEnd'; note.textContent = '— beginning of conversation —'; container.insertBefore(note, container.firstChild); }
      container.scrollTop += container.scrollHeight - prevHeight;
      return;
    }
    const historyRequest = beginHistoryRequest();
    const h = await (await api(`/api/sessions/${cur.id}/history?before=${cur.histCursor}`, { ep: chatEp(), signal: historyRequest.signal })).json();
    if (historyAbortController === historyRequest) historyAbortController = null;
    if (renderSeq !== chatRenderSeq || sessionKey !== cur.key) return;
    loader.remove();
    if (!h.messages || !h.messages.length) { cur.hasMoreHistory = false; const note = document.createElement('div'); note.className = 'histEnd'; note.textContent = '— beginning of conversation —'; container.insertBefore(note, container.firstChild); return; }
    if (!await prependHistoryBatch(h.messages, container, renderSeq)) return;
    cur.histCursor = h.cursor; cur.remoteHasMoreHistory = !!h.hasMore; cur.hasMoreHistory = cur.remoteHasMoreHistory;
    if (!cur.hasMoreHistory) { const note = document.createElement('div'); note.className = 'histEnd'; note.textContent = '— beginning of conversation —'; container.insertBefore(note, container.firstChild); }
    // restore scroll position — shift by how much content was added above
    container.scrollTop += container.scrollHeight - prevHeight;
  } catch { loader.remove(); }
  finally { cur.loadingEarlier = false; }
}
$('messages').addEventListener('scroll', () => {
  if ($('messages').scrollTop < 400 && cur.hasMoreHistory && !cur.loadingEarlier) loadEarlierMessages();
});
function fileExtIcon(ext) {
  const e = (ext || '').toLowerCase();
  if (['txt', 'md', 'csv', 'log', 'json', 'xml', 'yaml', 'yml'].includes(e)) return ICONS.copy;
  if (['pdf'].includes(e)) return ICONS.folder;
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(e)) return ICONS.copy;
  return ICONS.copy;
}
// PDF_EXT_RE is declared with the other path regexes near the top of this file.
function fileExtOf(fp) {
  const fname = String(fp || '').split('/').pop() || '';
  return fname.includes('.') ? fname.split('.').pop().toLowerCase() : '';
}
function fmtBytes(n) {
  n = Number(n);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB']; let i = -1, v = n;
  do { v /= 1024; i++; } while (v >= 1024 && i < u.length - 1);
  return (v >= 10 ? Math.round(v) : v.toFixed(1)) + ' ' + u[i];
}
// Lazily fill an element with the delivered file's size (HEAD /api/raw → Content-Length).
// Best-effort: any failure just leaves the slot blank rather than blocking the card.
function fillFileSize(el, fp) {
  if (!el) return;
  fetch(rawFileUrl(fp), { method: 'HEAD' })
    .then((r) => { const s = fmtBytes(r.headers.get('content-length')); if (s) el.textContent = s; })
    .catch(() => {});
}
const preparedDownloadFiles = new Map();
function isMobileFileClient() {
  const ua = String(navigator.userAgent || '');
  return /Android|iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function browserDownloadFile(fp, fname) {
  const a = document.createElement('a');
  const name = fname || String(fp || '').split('/').pop() || 'download';
  if (isMobileFileClient()) {
    // iOS ignores Content-Disposition/download for PDFs and otherwise replaces the
    // standalone PWA with a chrome-less PDF view. A new browsing context preserves Box.
    a.href = rawFileUrl(fp);
    a.target = '_blank';
    a.rel = 'noopener';
  } else {
    a.href = rawFileUrl(fp, true);
    a.download = name;
  }
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
function rememberPreparedDownload(key, file) {
  if (preparedDownloadFiles.size >= 3 && !preparedDownloadFiles.has(key)) {
    preparedDownloadFiles.delete(preparedDownloadFiles.keys().next().value);
  }
  preparedDownloadFiles.set(key, file);
}
async function downloadFile(fp, fname) {
  const name = fname || String(fp || '').split('/').pop() || 'download';
  if (!isMobileFileClient() || typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    browserDownloadFile(fp, name);
    return;
  }

  const key = rawFileUrl(fp);
  let file = preparedDownloadFiles.get(key);
  try {
    if (!file) {
      toast(`Preparing ${name}…`, 5000);
      const response = await fetch(key);
      if (!response.ok) throw new Error(`Download failed (${response.status})`);
      const blob = await response.blob();
      file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
      rememberPreparedDownload(key, file);
    }
    if (!navigator.canShare({ files: [file] })) throw new Error('File sharing is unavailable');
    // On iPhone/iPad this opens the native sheet, including "Save to Files",
    // without navigating the PWA away from Box.
    await navigator.share({ files: [file], title: name });
    preparedDownloadFiles.delete(key);
  } catch (error) {
    if (error && error.name === 'AbortError') {
      preparedDownloadFiles.delete(key);
      return;
    }
    if (error && error.name === 'NotAllowedError' && file) {
      // A slow fetch can outlive Safari's transient user activation. Retain the
      // prepared file so the next tap invokes navigator.share synchronously.
      toast(`${name} is ready — tap Save / Share again`, 5000);
      return;
    }
    preparedDownloadFiles.delete(key);
    toast('Couldn’t open sharing. Opening the file in your browser…', 3500);
    browserDownloadFile(fp, name);
  }
}
function fileDlBtn(fp, fname) {
  const dl = document.createElement('button'); dl.className = 'fileCardDl'; dl.title = 'Save / Share'; dl.setAttribute('aria-label', `Save or share ${fname || 'file'}`); dl.innerHTML = ICONS['arrow-down'];
  dl.addEventListener('click', (e) => { e.stopPropagation(); downloadFile(fp, fname); });
  return dl;
}
// Delivered image → render the picture inline, tappable into the shared lightbox gallery.
function imageDeliveryCard(fp, fname) {
  const card = document.createElement('figure'); card.className = 'fileImgCard';
  const img = document.createElement('img'); img.className = 'fileImgPreview'; img.src = rawFileUrl(fp); img.alt = fname; img.loading = 'lazy';
  img.onerror = () => card.classList.add('fileMissing');
  img.onclick = () => {
    const all = [...$('messages').querySelectorAll('.fileImgPreview, .umgs img, .tchipThumb')];
    window.openImageLightbox(all.map((i) => i.src), Math.max(0, all.indexOf(img)));
  };
  const cap = document.createElement('figcaption'); cap.className = 'fileMetaRow';
  cap.innerHTML = `<span class="fileCardName">${esc(fname)}</span><span class="fileCardSize"></span>`;
  cap.appendChild(fileDlBtn(fp, fname));
  card.append(img, cap);
  fillFileSize(cap.querySelector('.fileCardSize'), fp);
  return card;
}
// Delivered PDF → inline embedded preview (full viewer on desktop, first page on iOS Safari)
// plus explicit Open/Download actions so the full document is always reachable.
function pdfDeliveryCard(fp, fname) {
  const card = document.createElement('div'); card.className = 'filePdfCard';
  const head = document.createElement('div'); head.className = 'fileMetaRow filePdfHead';
  head.innerHTML = `<span class="fileCardIcon pdf">PDF</span><span class="fileCardName">${esc(fname)}</span><span class="fileCardSize"></span>`;
  head.appendChild(fileDlBtn(fp, fname));
  const prev = document.createElement('div'); prev.className = 'filePdfPreview';
  const frame = document.createElement('iframe'); frame.className = 'filePdfFrame'; frame.title = fname; frame.loading = 'lazy';
  frame.src = rawFileUrl(fp) + '#view=FitH&toolbar=0&navpanes=0';
  prev.appendChild(frame);
  const actions = document.createElement('div'); actions.className = 'filePreviewActions';
  const open = document.createElement('button'); open.className = 'filePreviewBtn'; open.textContent = 'Open fullscreen';
  open.addEventListener('click', () => openFile(fp));
  actions.appendChild(open);
  card.append(head, prev, actions);
  fillFileSize(head.querySelector('.fileCardSize'), fp);
  return card;
}
// Anything else → a download affordance with filename + size; tap opens the file viewer.
function genericFileCard(fp, fname, ext) {
  const card = document.createElement('div'); card.className = 'fileCard';
  card.innerHTML = `<span class="fileCardIcon">${ICONS.file}</span>` +
    `<div class="fileCardMain"><span class="fileCardName">${esc(fname)}</span><span class="fileCardSize"></span></div>` +
    `<span class="fileCardExt">${ext ? esc(ext.toUpperCase()) : 'FILE'}</span>`;
  card.appendChild(fileDlBtn(fp, fname));
  card.addEventListener('click', (e) => { if (e.target.closest('.fileCardDl')) return; openFile(fp); });
  fillFileSize(card.querySelector('.fileCardSize'), fp);
  return card;
}
function sendFileCards(files, caption) {
  const wrap = document.createElement('div'); wrap.className = 'fileCards';
  if (caption) { const cap = document.createElement('div'); cap.className = 'fileCaption'; cap.textContent = caption; wrap.appendChild(cap); }
  for (const fp of (files || [])) {
    const fname = fp.split('/').pop();
    if (PREVIEW_IMG_EXT_RE.test(fp)) { wrap.appendChild(imageDeliveryCard(fp, fname)); continue; }
    if (PDF_EXT_RE.test(fp)) { wrap.appendChild(pdfDeliveryCard(fp, fname)); continue; }
    wrap.appendChild(genericFileCard(fp, fname, fileExtOf(fp)));
  }
  return wrap;
}
// Tool steps are hidden by default so a turn reads as prose. Each run of assistant rows
// between two user turns gets one "N steps" toggle; Settings → Tool steps shows them all.
const STEPS_PREF_KEY = 'box_show_tool_steps';
const STEP_SELECTOR = '.toolchip:not(.imgchip)';
const showToolSteps = () => LS.getItem(STEPS_PREF_KEY) === '1';
function applyToolStepsPref() { const box = $('messages'); if (box) box.classList.toggle('hideSteps', !showToolSteps()); }
function toggleToolStepsPref() {
  LS.setItem(STEPS_PREF_KEY, showToolSteps() ? '0' : '1');
  applyToolStepsPref();
  toast(showToolSteps() ? 'Tool steps shown' : 'Tool steps hidden');
}
// A row whose visible content is only steps disappears with them.
function isStepsOnlyRow(el) {
  const body = el.querySelector(':scope > .body');
  if (!body || !body.querySelector(STEP_SELECTOR)) return false;
  return [...body.children].every((child) => child.matches(STEP_SELECTOR)
    || (!child.textContent.trim() && !child.querySelector('img, video, iframe, canvas, button')));
}
function assistantRunFrom(toggle) {
  const run = [];
  for (let el = toggle.nextElementSibling; el && el.classList.contains('msg') && el.classList.contains('assistant'); el = el.nextElementSibling) run.push(el);
  return run;
}
function stepsToggleButton() {
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'stepsToggle'; btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = '<span class="stepsChevron" aria-hidden="true">›</span><span class="stepsCount"></span>';
  btn.onclick = () => {
    const viewport = captureChatViewport();
    const open = btn.getAttribute('aria-expanded') !== 'true';
    btn.setAttribute('aria-expanded', String(open));
    for (const el of assistantRunFrom(btn)) el.classList.toggle('stepsOpen', open);
    restoreChatViewport(viewport);
  };
  return btn;
}
function layoutToolSteps() {
  const box = $('messages'); if (!box) return;
  const viewport = captureChatViewport();
  const kept = new Set();
  let run = [], changed = false;
  const setClass = (el, name, on) => { if (el.classList.contains(name) !== on) { el.classList.toggle(name, on); changed = true; } };
  const flush = () => {
    if (!run.length) return;
    const steps = run.reduce((n, el) => n + el.querySelectorAll(STEP_SELECTOR).length, 0);
    const before = run[0].previousElementSibling;
    let toggle = before && before.classList.contains('stepsToggle') ? before : null;
    if (steps) {
      if (!toggle) { toggle = stepsToggleButton(); run[0].before(toggle); changed = true; }
      kept.add(toggle);
      const label = `${steps} step${steps === 1 ? '' : 's'}`;
      if (toggle.lastElementChild.textContent !== label) toggle.lastElementChild.textContent = label;
      const open = toggle.getAttribute('aria-expanded') === 'true';
      for (const el of run) { setClass(el, 'stepsOpen', open); setClass(el, 'stepsOnly', isStepsOnlyRow(el)); }
    }
    run = [];
  };
  for (const el of [...box.children]) {
    if (el.classList.contains('stepsToggle')) continue;
    if (el.classList.contains('msg') && el.classList.contains('assistant')) run.push(el);
    else flush();
  }
  flush();
  for (const t of box.querySelectorAll(':scope > .stepsToggle')) if (!kept.has(t)) { t.remove(); changed = true; }
  if (changed) restoreChatViewport(viewport);
}
let toolStepsFrame = 0;
function layoutToolStepsSoon() {
  if (toolStepsFrame) return;
  toolStepsFrame = requestAnimationFrame(() => { toolStepsFrame = 0; layoutToolSteps(); });
}
if ($('messages')) {
  applyToolStepsPref();
  new MutationObserver(layoutToolStepsSoon).observe($('messages'), { childList: true, subtree: true });
}
function toolChip(name, info, data) {
  // AskUserQuestion → interactive card with tappable options
  if (name === 'AskUserQuestion') {
    let questions = (data && data.input && data.input.questions) || [];
    // Defensive shape fallbacks so a slightly different payload still renders.
    if (!questions.length && data && data.input) {
      if (Array.isArray(data.input)) questions = data.input;
      else if (data.input.question) questions = [data.input];
    }
    const wrap = document.createElement('div'); wrap.className = 'askUserCard';
    // Never render a SILENT empty card — that's what made the chat look stuck. If the
    // options didn't come through, show a clear, visible prompt so the user knows a question
    // is waiting and can just type the answer to continue.
    if (!questions.length) {
      const fb = document.createElement('div'); fb.className = 'askUserQ askUserFallback';
      fb.innerHTML = '<div class="askUserQuestion">⚠️ A question is waiting for your answer, but its options couldn’t be rendered here. Type your answer below to continue (or open this chat on desktop).</div>';
      wrap.appendChild(fb);
      return wrap;
    }
    // One pick per question. While the session is parked on this ask, taps ANSWER the live prompt
    // (all questions at once, + the multi-question review screen) — never queue a chat message,
    // which would sit behind the parked turn forever.
    const picks = new Array(questions.length).fill(null);
    const askHint = document.createElement('div'); askHint.className = 'waitHint askUserHint';
    const answered = !!(data && data.result);
    questions.forEach((q, qi) => {
      const qEl = document.createElement('div'); qEl.className = 'askUserQ';
      if (q.header) { const h = document.createElement('div'); h.className = 'askUserHeader'; h.textContent = q.header; qEl.appendChild(h); }
      if (q.question) { const qt = document.createElement('div'); qt.className = 'askUserQuestion'; qt.textContent = q.question; qEl.appendChild(qt); }
      (q.options || []).forEach((opt, oi) => {
        const btn = document.createElement('button'); btn.className = 'askUserOpt';
        btn.innerHTML = `<span class="askOptLabel">${esc(opt.label)}</span>` + (opt.description ? `<span class="askOptDesc">${esc(opt.description)}</span>` : '');
        btn.onclick = () => {
          if (answered || wrap.dataset.sent) return;
          if (waitingState && waitingState.answerable) {
            qEl.querySelectorAll('.askUserOpt').forEach((b) => b.classList.remove('selected'));
            btn.classList.add('selected');
            picks[qi] = { index: oi + 1, label: opt.label };
            const left = picks.filter((x) => !x).length;
            if (left) { askHint.textContent = `Now pick ${left === 1 ? 'the last answer' : `${left} more answers`} below.`; return; }
            wrap.dataset.sent = '1';
            wrap.querySelectorAll('.askUserOpt').forEach((b) => { b.disabled = true; });
            askHint.textContent = 'Sending your answers…';
            try { ws.send(JSON.stringify({ type: 'answer_waiting', key: cur.key, sel: { ask: picks } })); }
            catch { delete wrap.dataset.sent; wrap.querySelectorAll('.askUserOpt').forEach((b) => { b.disabled = false; }); askHint.textContent = 'Connection lost — reconnect and tap again.'; }
            return;
          }
          if (btn.classList.contains('selected')) return;
          wrap.querySelectorAll('.askUserOpt').forEach((b) => b.classList.remove('selected'));
          btn.classList.add('selected');
          enqueueText(opt.label, { force: true, displayText: opt.label });
        };
        qEl.appendChild(btn);
      });
      // "Other" — just focuses the composer so they can type freely
      const other = document.createElement('button'); other.className = 'askUserOpt askUserOther'; other.textContent = 'Other…';
      other.onclick = () => { try { $('input').focus(); } catch {} };
      qEl.appendChild(other);
      wrap.appendChild(qEl);
    });
    if (questions.length > 1 && !answered) askHint.textContent = `Pick one answer for each of the ${questions.length} questions.`;
    wrap.appendChild(askHint);
    return wrap;
  }
  // SendUserFile → render as tappable file download cards instead of a generic chip
  if (name === 'SendUserFile') {
    const files = data && data.input && data.input.files || [];
    const caption = data && data.input && data.input.caption || '';
    return sendFileCards(files, caption);
  }
  const c = document.createElement('div'); c.className = 'toolchip clickable';
  const rawInput = (data && data.input) || {};
  const path = rawInput.file_path || rawInput.path;
  const isImg = name === 'Read' && path && /\.(png|jpe?g|gif|webp|svg|bmp|heic)$/i.test(path);
  // Native-style subtle row: bold verb + muted description + chevron. For Bash, prefer
  // the human-readable description over the raw command (matches the desktop app).
  let desc = info;
  if (name === 'Bash' && rawInput.description) desc = rawInput.description;
  const mono = ['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Grep', 'Glob'].includes(name);
  c.innerHTML = `<div class="tchipHead"><span class="tverb">${esc(toolVerb(name))}</span>` +
    (desc ? `<span class="tdesc${mono ? ' mono' : ''}">${esc(desc)}</span>` : '') +
    `<span class="tgo">›</span></div>`;
  if (isImg) {
    c.classList.add('imgchip');
    const preview = document.createElement('img'); preview.src = rawFileUrl(path); preview.className = 'tchipThumb';
    c.appendChild(preview);
    preview.onclick = (e) => {
      e.stopPropagation();
      const all = [...$('messages').querySelectorAll('.umgs img, .tchipThumb')];
      window.openImageLightbox(all.map((i) => i.src), all.indexOf(preview));
    };
  }
  c.onclick = () => openToolDetail(name, data || {});
  return c;
}
function summarize(name, input) {
  if (!input) return '';
  if (name === 'Bash') return (input.command || '').slice(0, 60);
  if (['Read', 'Edit', 'Write'].includes(name)) return (input.file_path || input.path || '').split('/').slice(-1)[0];
  if (['Grep', 'Glob'].includes(name)) return input.pattern || '';
  if (name === 'Task') return input.description || '';
  return '';
}
// Friendly past-tense verb per tool (native-app style: "Read index.mjs", "Ran <desc>").
const TOOL_VERB = { Read: 'Read', Bash: 'Ran', Edit: 'Edited', MultiEdit: 'Edited', Write: 'Wrote', NotebookEdit: 'Edited', Grep: 'Searched', Glob: 'Searched', Task: 'Delegated', WebFetch: 'Fetched', WebSearch: 'Searched', TodoWrite: 'Updated plan', SlashCommand: 'Ran', ApplyPatch: 'Edited', MCP: 'Tool' };
const toolVerb = (name) => TOOL_VERB[name] || name;

/* busy / stop / queue state — server is the source of truth */
let running = false;     // a turn is currently running for this session
let recording = false;   // mic is recording (live transcription in progress)
let attnMode = false;    // the needs-attention reply page is open → composer is Send-only (never Stop)
let attnLinear = true;   // Linear tab: show the INC issues this session touched, or the global board queue
function refreshButton() {
  const input = $('input');
  const btn = $('sendBtn');
  const busy = running && !recording && !attnMode;
  // A second tap on Send must never cancel a turn. Stop has a separate target.
  const stop = $('stopBtn');
  const wasBusy = !stop.classList.contains('hidden');
  stop.classList.toggle('hidden', !busy);
  if (wasBusy !== busy && input.value) autoGrow();
  btn.disabled = recording || !(input.value.trim() || images.length);
  btn.title = busy && !waitingState?.answerable ? 'Queue after this reply' : 'Send';
  btn.setAttribute('aria-label', btn.title);
  input.placeholder = recording ? 'Listening… speak freely' : attnMode ? 'Reply to your inbox…'
    : waitingState?.answerable ? 'Type your answer…' : cur.mode === 'bash' ? 'Run a command on the box…'
    : busy ? 'Queue a follow-up…' : 'Message…';
}
function updateSend() { refreshButton(); }

/* Per-chat composer drafts. Unsent text is scoped to its chat (keyed by cur.key) and
   persisted to localStorage, so it survives switching chats AND reloading the app — but
   does NOT bleed across chats the way a single shared <input> value did. */
const draftKey = (k) => 'box_draft:' + (k || '');
function loadDraft(k) { try { return LS.getItem(draftKey(k)) || ''; } catch { return ''; } }
function saveDraft(k, text) { try { if (text && text.trim()) LS.setItem(draftKey(k), text); else LS.removeItem(draftKey(k)); } catch {} }
function restoreDraft() { const inp = $('input'); inp.value = loadDraft(cur.key); autoGrow(); updateSend(); }

/* queued (pending) messages shown above the composer, each removable / tap-to-edit */
const queueCancelUndo = new Map();
function showQueueCancelUndo() {
  const now = Date.now();
  for (const [qid, expiresAt] of queueCancelUndo) if (expiresAt <= now) queueCancelUndo.delete(qid);
  if (!queueCancelUndo.size) return;
  const count = queueCancelUndo.size;
  const duration = Math.max(500, Math.min(...queueCancelUndo.values()) - now);
  toast(`${count} queued message${count === 1 ? '' : 's'} canceled`, duration, {
    label: 'Undo',
    fn: () => {
      const qids = [...queueCancelUndo.keys()]; queueCancelUndo.clear();
      for (const qid of qids) { try { ws.send(JSON.stringify({ type: 'undo_queue_cancel', key: cur.key, qid })); } catch {} }
    },
  });
}
function renderQueue(items) {
  const area = $('queueArea'); area.innerHTML = '';
  const all = (items || []).filter((q) => q.images?.length || !isAutoReminder(q.text));
  area.classList.toggle('hidden', all.length === 0);
  for (const q of all) {
    const imgs = Array.isArray(q.images) ? q.images : [];
    const wakeFired = /^⏰ Scheduled wake-up\s*·/.test(q.text || '');
    const el = document.createElement('div'); el.className = 'qchip' + (q.running ? ' running' : '') + (wakeFired ? ' wakeFired' : '');
    // In a shared chat the queue holds everyone's pending messages — say whose is whose,
    // otherwise "Cancel" looks like it applies to your own.
    const who = q.author && q.author.name && q.author.id !== myMemberId()
      ? `<span class="qmode qwho" style="${q.author.color ? `background:${esc(q.author.color)}` : ''}">${esc(q.author.name)}</span>` : '';
    el.innerHTML = `${who}${q.agent && q.agent !== 'claude' ? `<span class="qmode">${esc(q.agent)}</span>` : q.mode === 'bash' ? '<span class="qmode">bash</span>' : ''}${imgs.length ? '<span class="qthumbs"></span>' : ''}<span class="qcopy"><span class="qt"></span></span><button class="qcancel" type="button">Cancel</button>`;
    if (imgs.length) { const th = el.querySelector('.qthumbs'); imgs.forEach((p) => { const im = document.createElement('img'); im.src = imgUrl(p); th.appendChild(im); }); }
    const queueText = q.text || (imgs.length ? `${imgs.length} image${imgs.length > 1 ? 's' : ''}` : '');
    el.querySelector('.qt').textContent = wakeFired ? queueText.replace(/^⏰ Scheduled wake-up/, '⏰ Wake-up fired') : queueText;
    if (wakeFired || !q.running) {
      const status = document.createElement('span'); status.className = 'qstatus';
      status.textContent = wakeFired ? 'Waiting in queue for the current turn to finish' : 'Queued';
      el.querySelector('.qcopy').appendChild(status);
    }
    const cancel = el.querySelector('.qcancel');
    if (q.running) {
      cancel.classList.add('hidden');
    } else {
      el.title = 'Tap the message to edit it';
      cancel.onclick = (e) => { e.stopPropagation(); try { ws.send(JSON.stringify({ type: 'cancel_queue', key: cur.key, qid: q.qid })); } catch {} };
      // tap chip body → pull it back into the composer (and remove from the queue) for editing.
      // Don't clobber half-typed text: if the box already has content, append on a new line.
      el.addEventListener('click', (e) => {
        if (e.target.closest('.qcancel')) return;
        if (!q.text) { try { ws.send(JSON.stringify({ type: 'dequeue', key: cur.key, qid: q.qid })); } catch {} return; }
        const inp = $('input');
        const existing = inp.value.trim();
        inp.value = existing ? existing + '\n' + q.text : q.text;
        saveDraft(cur.key, inp.value);
        autoGrow(); updateSend(); inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length);
        try { ws.send(JSON.stringify({ type: 'dequeue', key: cur.key, qid: q.qid })); } catch {}
      });
    }
    area.appendChild(el);
  }
}

/* live turn rendering */
let live = null;
let liveUser = null;
let pendingLiveActivity = null;
function activityAge(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 5) return 'active now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}
function renderLiveProgress() {
  if (!live || !live.progress || !live.progress.isConnected) return;
  const viewport = captureChatViewport();
  const ageMs = Math.max(0, Date.now() - (live.lastActivityAt || Date.now()));
  const stale = ageMs >= 90_000;
  const started = fmtClock(live.startedAt);
  live.progress.classList.toggle('stale', stale);
  live.progressText.textContent = stale
    ? `Still running${started ? ` since ${started}` : ''} · last activity ${activityAge(ageMs)}`
    : `${live.activityLabel || 'Working'} · ${activityAge(ageMs)}${started ? ` · started ${started}` : ''}`;
  live.progress.title = stale && live.activityLabel ? `Last phase: ${live.activityLabel}` : '';
  // Keep the status immediately below the newest tool/text block. Otherwise a long
  // tool-heavy turn leaves it above the fold and still looks frozen at the bottom.
  if (live.body.lastElementChild !== live.progress) live.body.appendChild(live.progress);
  restoreChatViewport(viewport);
}
function setLiveActivity(label, at = Date.now()) {
  if (!live) { pendingLiveActivity = { label: label || 'Working', at: Number(at) || Date.now() }; return; }
  live.activityLabel = label || live.activityLabel || 'Working';
  live.lastActivityAt = Number(at) || Date.now();
  renderLiveProgress();
}
function stopLiveProgress(target = live) {
  if (!target) return;
  if (target.progressTimer) clearInterval(target.progressTimer);
  target.progressTimer = null;
  if (target.progress) target.progress.remove();
}
function startAssistant() {
  const viewport = captureChatViewport();
  killGhostIndicators();
  const wrap = document.createElement('div'); wrap.className = 'msg assistant';
  const body = document.createElement('div'); body.className = 'body';
  wrap.appendChild(body); $('messages').appendChild(wrap);
  const progress = document.createElement('div'); progress.className = 'liveProgress';
  progress.innerHTML = '<span class="liveProgressDot"></span><span class="liveProgressText">Starting · active now</span>';
  body.appendChild(progress);
  const loading = document.createElement('div'); loading.className = 'loading'; loading.innerHTML = '<span></span><span></span><span></span>'; body.appendChild(loading);
  const textEl = document.createElement('div'); textEl.className = 'cursor mdBlock'; textEl._rawMdText = ''; body.appendChild(textEl);
  const userTs = Date.parse((liveUser && liveUser.dataset && liveUser.dataset.ts) || '');
  live = { body, raw: '', copyText: '', textEl, loading, progress, progressText: progress.querySelector('.liveProgressText'), activityLabel: 'Starting', lastActivityAt: Date.now(), startedAt: Number.isFinite(userTs) ? userTs : Date.now(), progressTimer: null };
  live.progressTimer = setInterval(renderLiveProgress, 5000);
  if (pendingLiveActivity) { const pending = pendingLiveActivity; pendingLiveActivity = null; setLiveActivity(pending.label, pending.at); }
  running = true; refreshButton(); restoreChatViewport(viewport);
  liveMdCache = { cut: -1, html: '' };   // never reuse a previous turn's cached prefix
}
function clearLoading() { if (live && live.loading) { live.loading.remove(); live.loading = null; } }
function insertLiveImagePart(path, alt) {
  if (!path) return;
  if (!live) startAssistant();
  clearLoading();
  live.textEl.classList.remove('cursor');
  renderLiveText();
  const card = imageDeliveryCard(path, alt || String(path).split('/').pop() || 'Generated image');
  live.textEl.insertAdjacentElement('afterend', card);
  live.raw = '';
  const nextText = document.createElement('div');
  nextText.className = 'cursor mdBlock';
  nextText._rawMdText = '';
  card.insertAdjacentElement('afterend', nextText);
  live.textEl = nextText;
}
// remove orphaned streaming indicators (blinking cursor / loading dots) left by a previous
// turn or a reconnect — prevents stray ghost indicators lingering in the transcript.
function killGhostIndicators() { stopLiveProgress(); $('messages').querySelectorAll('.cursor').forEach((e) => e.classList.remove('cursor')); $('messages').querySelectorAll('.loading').forEach((e) => e.remove()); $('messages').querySelectorAll('.liveProgress').forEach((e) => e.remove()); }
// Attachments belong to whichever box the open chat runs on (chatEp), not necessarily this one.
const imgUrl = (p) => epUrl(chatEp(), '/api/img?path=' + encodeURIComponent(p)) + '&token=' + encodeURIComponent(chatEp().token);
// For arbitrary filesystem paths (e.g. tool Read on an image), use /api/raw which has no dir restriction
const rawFileUrl = (p, download = false) => epUrl(chatEp(), '/api/raw?path=' + encodeURIComponent(expandBoxPath(p))) + '&token=' + encodeURIComponent(chatEp().token) + (download ? '&dl=1' : '');
// Remember the last user bubble we drew, so a re-echoed copy of the SAME message (e.g. the
// server's own injected-echo suppression desyncing on a force-queue + Stop, which leaks the
// echo back as a `remote_user`) can be dropped instead of rendering the message twice.
let lastUserRender = { text: '', at: 0 };
function isRecentDupUser(text) { return (text || '') === lastUserRender.text && (Date.now() - lastUserRender.at) < 15000; }
function userAttachmentGrid(paths) {
  const r = document.createElement('div'); r.className = 'umgs';
  (paths || []).forEach((p) => {
    if (isImagePath(p)) { const im = document.createElement('img'); im.src = imgUrl(p); r.appendChild(im); }
    else { const fc = document.createElement('div'); fc.className = 'umgFile'; fc.innerHTML = `<span class="umgFileIcon">${ICONS.file}</span><span class="umgFileName">${esc(String(p).split('/').pop())}</span>`; r.appendChild(fc); }
  });
  return r;
}
function addUser(text, images, author, autoInfo) {
  setNewChatIntro(false);
  lastUserRender = { text: text || '', at: Date.now() };
  const wrap = document.createElement('div'); wrap.className = 'msg user';
  wrap.dataset.rawText = text || '';
  wrap.dataset.ts = new Date().toISOString();
  const auto = images?.length ? null : autoTurnOf(text, autoInfo);
  if (auto) { renderAutoTurn(wrap, auto, wrap.dataset.ts); $('messages').appendChild(wrap); return wrap; }
  if (cur && cur.shared) applyAuthor(wrap, author);
  const body = document.createElement('div'); body.className = 'body';
  if (images && images.length) {
    body.appendChild(userAttachmentGrid(images));
  }
  if (text) { const t = document.createElement('div'); t.textContent = text; body.appendChild(t); }
  wrap.appendChild(body);
  const acts = document.createElement('div'); acts.className = 'msgActions';
  const cpBtn = document.createElement('button'); cpBtn.className = 'iconbtn ghost msgCopy'; cpBtn.title = 'copy'; cpBtn.innerHTML = ICONS.copy;
  cpBtn.onclick = () => writeClipboardText(text || '', 'Copied!');
  acts.appendChild(cpBtn); wrap.appendChild(acts);
  $('messages').appendChild(wrap);
  return wrap;
}
function beginTurn(text, images, author, auto) { clearWaitingCard(); liveUser = addUser(text || '', images, author, auto); startAssistant(); running = true; refreshButton(); }

function onServer(o) {
  if (o.type === 'ping') return; // server heartbeat — onmessage wrapper already reset watchdog
  if (o.key && o.key !== cur.key) return;
  if (window.ThreadVoice && ThreadVoice.active) { try { ThreadVoice.onChatEvent(o); } catch (e) { console.warn('[thread-voice]', e); } }
  if (o.type === 'sync') return onSync(o);
  if (o.activityAt || o.activityLabel) setLiveActivity(o.activityLabel, o.activityAt);
  // cur.hadHistory MUST flip true once the real id is known: a brand-new chat opens with
  // hadHistory=false, renders the user bubble from turn_start, THEN learns its id here. If
  // the WS later reconnects mid-first-turn, onSync re-adds the user bubble (guarded only by
  // !cur.hadHistory) → the message renders twice. Marking it now suppresses that re-add.
  if (o.type === 'session') {
    // Replace the new-chat URL as soon as the agent assigns its durable session id.
    cur.id = o.id;
    navTo({ view: 'chat', id: cur.id, title: o.title || cur.title, agent: o.agent || cur.agent, key: cur.key, archived: cur.archived, remote: !!(cur.ep && cur.ep.remote), team: cur.team, workspace: cur.workspace }, { replace: true });
    cur.hadHistory = true; if (o.agent) setAgent(o.agent); if (o.parentId) cur.parentId = o.parentId; if (o.parentTitle) cur.parentTitle = o.parentTitle; if (o.title) { cur.title = o.title; setChatTitle(o.title); } refreshSessionsSoon(); refreshSessionModesSoon(); return; }
  if (o.type === 'settings') { cur.settings = normalizeSettings(o.settings); if (o.cwd) cur.cwd = o.cwd; refreshAgentChip(); return; }
  // a user message typed from ANOTHER device (desktop / official app) — sync it in.
  // Drop it if it just duplicates a bubble we rendered moments ago (a leaked self-echo from
  // force-queue + Stop), so the message doesn't render twice.
  // A compaction (including Claude's idle one) is not a new turn: never start a spinner for it.
  if (o.type === 'compacted') { const viewport = captureChatViewport(); (live ? live.body : $('messages')).appendChild(compactDivider(o.text || '', new Date().toISOString())); restoreChatViewport(viewport); return; }
  if (o.type === 'remote_user') { if (isRecentDupUser(o.text || '')) return; if (live) finishTurn({ sessionId: cur.id }); beginTurn(o.text || '', [], o.author, o.auto); return; }
  if (o.type === 'queue') { renderQueue(o.queue); refreshSessionModesSoon(); return; }
  if (o.type === 'queue_canceled') { queueCancelUndo.set(o.qid, Number(o.expiresAt) || Date.now() + 8000); showQueueCancelUndo(); return; }
  if (o.type === 'queue_restored') { queueCancelUndo.delete(o.qid); toast('Queued message restored'); return; }
  if (o.type === 'queue_undo_expired') { queueCancelUndo.delete(o.qid); toast('Undo window expired'); return; }
  if (o.type === 'attention_updated') { refreshAttnBadge(); if (attnMode) showAttention(); return; }
  if (o.type === 'context') { cur.context = o.context || null; renderContextMeter(); return; }
  if (o.type === 'turn_start') { refreshSessionsSoon(150); return beginTurn(o.text, o.images, o.author); }
  if (o.type === 'idle') { running = false; killGhostIndicators(); refreshButton(); refreshSessionsSoon(); refreshSessionModesSoon(); return; }
  if (o.type === 'thinking') { if (live) { const viewport = captureChatViewport(); clearLoading(); if (!live.think) { live.think = document.createElement('div'); live.think.className = 'thinking'; live.body.insertBefore(live.think, live.textEl); } live.think.textContent += o.delta; restoreChatViewport(viewport); } }
  else if (o.type === 'text') { if (!live) startAssistant(); clearLoading(); live.raw += o.delta; live.copyText += o.delta; queueRender(); }
  else if (o.type === 'image') { const viewport = captureChatViewport(); insertLiveImagePart(o.path, o.alt); restoreChatViewport(viewport); }
  else if (o.type === 'tool') {
    const viewport = captureChatViewport();
    if (!live) startAssistant(); clearLoading();
    live.textEl.classList.remove('cursor'); renderLiveText();
    const data = { input: o.detail }; (live.toolData = live.toolData || {})[o.id] = data;
    // Place the chip AFTER the text that preceded it. live.textEl holds the just-streamed
    // pre-tool text; inserting the chip BEFORE it pushed that text below the chip — so a
    // summary written right before an AskUserQuestion rendered UNDER the question card.
    const chip = toolChip(o.name, o.input || '', data);
    live.textEl.insertAdjacentElement('afterend', chip);
    live.raw = ''; const nt = document.createElement('div'); nt.className = 'cursor mdBlock'; nt._rawMdText = ''; chip.insertAdjacentElement('afterend', nt); live.textEl = nt; restoreChatViewport(viewport);
    // AskUserQuestion pauses the turn waiting for user input — clear the running/loading state so Send shows
    if (o.name === 'AskUserQuestion') { live.textEl.classList.remove('cursor'); running = false; killGhostIndicators(); refreshButton(); }
  }
  else if (o.type === 'tool_result') { if (live && live.toolData && live.toolData[o.id]) live.toolData[o.id].result = o.content; }
  else if (o.type === 'bash_out') { const viewport = captureChatViewport(); if (!live) startAssistant(); clearLoading(); if (!live.bash) { live.bash = document.createElement('div'); live.bash.className = 'bashout'; live.body.appendChild(live.bash); } live.bash.textContent += o.text; restoreChatViewport(viewport); }
  else if (o.type === 'notice') { const viewport = captureChatViewport(); if (!live) startAssistant(); const n = document.createElement('div'); n.className = 'notice'; n.textContent = o.text; live.body.appendChild(n); restoreChatViewport(viewport); }
  else if (o.type === 'error') { document.querySelectorAll('.askUserCard[data-sent]').forEach((c) => { delete c.dataset.sent; c.querySelectorAll('.askUserOpt').forEach((b) => { b.disabled = false; }); const h = c.querySelector('.askUserHint'); if (h) h.textContent = 'Not sent — see the error below.'; }); const viewport = captureChatViewport(); if (!live) startAssistant(); clearLoading(); const e = document.createElement('div'); e.className = 'err'; e.textContent = o.msg; live.body.appendChild(e); restoreChatViewport(viewport); }
  else if (o.type === 'blocked') renderBlocked(o);
  else if (o.type === 'native_wait') toast(o.msg || 'Queued behind the terminal turn.', 3500);
  else if (o.type === 'waiting') renderWaiting(o);
  else if (o.type === 'waiting_clear') { clearWaitingCard(); document.querySelectorAll('.askUserCard[data-sent] .askUserHint').forEach((h) => { h.textContent = 'Answered ✓'; }); }
  else if (o.type === 'done') finishTurn(o);
  else if (o.type === 'presence') { cur.viewers = o.viewers || []; cur.typing = o.typing || []; renderPresence(); }
  else if (o.type === 'team_chat') {
    if (!cur.shared || !o.message) return;
    const messages = Array.isArray(cur.teamChat) ? cur.teamChat : [];
    if (!messages.some((message) => message.id === o.message.id)) messages.push(o.message);
    cur.teamChat = messages.slice(-500); renderTeamChat();
  }
  else if (o.type === 'team_chat_ack') {
    if (!pendingTeamChat || o.clientMessageId !== pendingTeamChat.id) return;
    const pending = pendingTeamChat; pendingTeamChat = null;
    const input = $('teamChatInput');
    if (cur.key === pending.key && String(input.value || '').trim() === pending.text) input.value = '';
  }
  else if (o.type === 'team_chat_error') {
    if (pendingTeamChat && o.clientMessageId === pendingTeamChat.id) pendingTeamChat = null;
    toast(o.msg || 'Team message was not sent. Your text is still here.', 4500);
  }
  // The broadcast is what tells OTHER viewers (and other tabs) that sharing changed, so it
  // repaints the list too — otherwise the Team badge and the Shared tab count stay stale
  // until the next poll. The person who tapped gets their own toast from doShare().
  else if (o.type === 'share') { cur.workspace = o.workspace === 'team' || o.shared ? 'team' : 'personal'; cur.shared = cur.workspace === 'team'; cur.team = cur.shared; renderPresence(); renderTeamChat(); toast(o.shared ? 'Shared with your team' : 'No longer shared'); refreshSessionsSoon(150); }
  else if (o.type === 'revoked') { onTeamAccessLost(); }
}
function onSync(o) {
  // restore in-flight turn + pending queue after a (re)connect
  const viewport = captureChatViewport();
  if (o.sessionId) cur.id = o.sessionId;
  // Identity + presence for a shared chat. `me` is per-connection and authoritative —
  // it's how the same transcript can say "(you)" on the host's box and on a guest's.
  if (o.me) cur.me = o.me;
  if (o.workspace === 'team' || o.workspace === 'personal') {
    cur.workspace = o.workspace; cur.shared = o.workspace === 'team'; cur.team = cur.shared;
  } else if (typeof o.shared === 'boolean') {
    cur.shared = o.shared; cur.team = o.shared; cur.workspace = o.shared ? 'team' : 'personal';
  }
  if (Array.isArray(o.teamChat)) cur.teamChat = o.teamChat;
  cur.viewers = o.viewers || []; cur.typing = o.typing || [];
  renderPresence(); renderTeamChat();
  // Only let the server's agent win for a REAL, already-created session. A brand-new chat
  // has no server-side session yet, so subscribe returns the default agent ('claude') — applying
  // it here would clobber the agent the user just picked (e.g. Codex), making the menu flip back
  // to Claude a tick after opening. The local pick stays authoritative until the session exists.
  if (o.agent && o.sessionId) setAgent(o.agent);
  if (o.parentId) cur.parentId = o.parentId;
  if (o.parentTitle) cur.parentTitle = o.parentTitle;
  if (o.cwd) cur.cwd = o.cwd;
  if (o.title && isPlaceholderChatTitle(cur.title)) { cur.title = o.title; setChatTitle(o.title); }
  if (typeof o.archived === 'boolean') { cur.archived = o.archived; updateArchiveButton(); }
  if (typeof o.favorite === 'boolean') { cur.favorite = o.favorite; updateFavoriteButton(); }
  // A provisional chat uses the settings just sent by this client. The initial
  // subscribe snapshot can still contain an older server default during rollout.
  if (o.settings && o.sessionId) { cur.settings = normalizeSettings(o.settings); refreshAgentChip(); }
  if (o.context) { cur.context = o.context; renderContextMeter(); }
  // Remove stale live bubble from DOM before recreating it below (prevents duplicate
  // assistant bubbles when the WS reconnects mid-stream and onSync fires again).
  if (live && live.body && live.body.parentElement) live.body.parentElement.remove();
  live = null; killGhostIndicators();
  if (o.running) {
    // Reopening/reloading a session whose latest turn is still in-flight would render
    // that turn TWICE: REST /history already drew the in-flight turn's assistant blocks
    // (they're flushed to the JSONL as the turn runs), and the live path below redraws
    // the SAME turn from curParts. The old cleanup deleted *everything* after the last
    // rendered user bubble. On a reconnect race, the new turn can reach sync before its
    // turn_start bubble; "last user" then belongs to the PREVIOUS turn, so its completed
    // answer vanished until the chat was reopened. First prove that the last user bubble
    // is this turn, then remove only the durable live row for Codex-like histories.
    const kids = [...$('messages').children];
    let lastUser = -1;
    kids.forEach((el, i) => { if (el.classList && el.classList.contains('msg') && el.classList.contains('user')) lastUser = i; });
    const tail = lastUser >= 0 ? kids.slice(lastUser + 1) : kids;
    const lastUserEl = lastUser >= 0 ? kids[lastUser] : null;
    // Matching text is the whole proof: the last user bubble on screen IS this turn's prompt.
    // (On the reconnect race above the texts differ, so we still append below.) This used to
    // additionally demand `lastUserEl === liveUser || tail.length === 0 || a `live`-flagged
    // tail row` — but a Codex thread backed by a ROLLOUT file renders its in-flight turn as
    // ordinary history rows that carry no `live` flag, so all three failed on a mid-turn open
    // and the prompt was appended a SECOND time below the answer it had already produced.
    const hasCurrentUser = !!lastUserEl && ((lastUserEl.dataset.rawText || '') === (o.curUser || '')
      || (isAutoReminder(lastUserEl.dataset.rawText) && isAutoReminder(o.curUser)));
    // Whether to REDRAW that turn is a separate question. `curParts` only holds what the live
    // tail has seen, and the tail starts at the history cursor — so opening a session whose
    // turn began earlier gives an EMPTY snapshot while the durable transcript already holds
    // the whole answer. Wiping the tail then would blank a running turn.
    const durableLiveHistory = ['codex', 'gemini', 'mac', 'experiential'].includes(o.agent || cur.agent);
    const liveRows = tail.filter((el) => el.dataset && el.dataset.historyLive === 'true');
    // Rollout-backed Codex history has no removable `live` row: those durable rows ARE the
    // turn, so the snapshot must never be drawn on top of them.
    const historyOwnsTurn = hasCurrentUser && durableLiveHistory && tail.length > 0 && !liveRows.length;
    const snapshotHasTurn = (Array.isArray(o.curParts) && o.curParts.length > 0) || !!o.curText || (o.curTools || []).length > 0;
    const redraw = snapshotHasTurn && !historyOwnsTurn;
    if (hasCurrentUser) {
      liveUser = lastUserEl; // adopt it, so a later reconnect recognises the turn as ours
      if (redraw) {
        for (const el of tail) {
          if (!durableLiveHistory || (el.dataset && el.dataset.historyLive === 'true')) el.remove();
        }
      }
    } else if (o.curUser || (o.curUserImages || []).length) {
      // sync arrived before turn_start (or REST history had not persisted the user yet):
      // append the actual current user after the intact previous answer.
      liveUser = addUser(o.curUser || '', o.curUserImages || [], o.curAuthor);
    }
    startAssistant();
    setLiveActivity(o.activityLabel || 'Working', o.activityAt || Date.now());
    if (redraw && Array.isArray(o.curParts) && o.curParts.length) {
      // Any persisted text/tool proves the turn has started. Drop the generic
      // three-dot placeholder so reconnects show the real phase line instead.
      clearLoading();
      // Rebuild the in-flight turn in its REAL order — interleaved tool chips and
      // SEPARATE text segments — mirroring the live text/tool handlers exactly, so a
      // mid-turn reconnect doesn't jam every message into one block.
      for (const p of o.curParts) {
        if (p.t === 'tool') {
          live.textEl.classList.remove('cursor'); renderLiveText();
          (live.toolData = live.toolData || {})[p.id] = { input: p.detail, result: p.result };
          // chip AFTER the preceding text segment (not before live.textEl) — keep real order
          const chip = toolChip(p.name, p.input || '', live.toolData[p.id]);
          live.textEl.insertAdjacentElement('afterend', chip);
          live.raw = ''; const nt = document.createElement('div'); nt.className = 'cursor mdBlock'; nt._rawMdText = ''; chip.insertAdjacentElement('afterend', nt); live.textEl = nt;
        } else if (p.t === 'image' && p.path) {
          insertLiveImagePart(p.path, p.alt);
        } else if (p.t === 'text' && p.text) { clearLoading(); live.raw += p.text; live.copyText += p.text; renderLiveText(true); }
      }
    } else if (redraw) {
      // legacy fallback (server snapshot without curParts)
      (o.curTools || []).forEach((t) => { live.textEl.classList.remove('cursor'); renderLiveText(); live.body.insertBefore(toolChip(t.name, t.input || '', { input: t.detail, result: t.result }), live.textEl); const nt = document.createElement('div'); nt.className = 'cursor mdBlock'; nt._rawMdText = ''; live.body.appendChild(nt); live.textEl = nt; });
      if (o.curText) { clearLoading(); live.raw = o.curText; live.copyText = o.curText; renderLiveText(true); }
    }
    running = true;
    // If the in-flight turn is parked on an AskUserQuestion (tool emitted, no result yet),
    // claude is waiting on the user — surface it as ANSWERABLE (enable the composer) just
    // like the live handler does, so a reconnect doesn't leave the question looking like
    // it's still "running" with no way to respond.
    const parts = (o.curParts && o.curParts.length) ? o.curParts : (o.curTools || []);
    const lastTool = [...parts].reverse().find((p) => (p.t === 'tool' || p.name) && p.name);
    if (lastTool && lastTool.name === 'AskUserQuestion' && !lastTool.result) { running = false; killGhostIndicators(); }
  } else running = false;
  renderQueue(o.queue); refreshButton(); restoreChatViewport(viewport); refreshSessionModesSoon();
}
let raf = 0, lastLiveRenderAt = 0;
// While a reply streams we used to re-run md() over the ENTIRE accumulated text on every
// animation frame — O(n²) over the turn, ~30ms/frame once a reply passes ~100KB, i.e. a
// visibly janky phone for the whole turn. Two fixes: (1) cache the rendered HTML of the
// "stable prefix" (everything up to the last blank line outside a code fence) and re-parse
// only the tail each frame; (2) cap live renders at one per LIVE_RENDER_MIN_MS — the eye
// can't follow faster than ~10Hz text updates anyway. finishTurn still does a final full
// md() pass, so any prefix/tail seam (e.g. a list split across the cut) self-heals at end.
const LIVE_RENDER_MIN_MS = 100;
let liveMdCache = { cut: -1, html: '' };
function liveMdHtml(raw) {
  if (raw.length < 2000) return md(raw);
  const i = raw.lastIndexOf('\n\n');
  // never cut inside a fenced code block (odd number of ``` fences before the cut)
  const cut = (i > 0 && ((raw.slice(0, i).match(/^```/gm) || []).length % 2 === 0)) ? i + 2 : 0;
  if (!cut) return md(raw);
  if (liveMdCache.cut !== cut) liveMdCache = { cut, html: md(raw.slice(0, cut)) };
  return liveMdCache.html + md(raw.slice(cut));
}
function renderLiveNow() {
  if (!live) return;
  const viewport = captureChatViewport();
  lastLiveRenderAt = performance.now();
  renderLiveText(true, true);
  restoreChatViewport(viewport);
}
function queueRender() {
  if (raf) return;
  const wait = Math.max(0, LIVE_RENDER_MIN_MS - (performance.now() - lastLiveRenderAt));
  raf = setTimeout(() => { requestAnimationFrame(() => { raf = 0; renderLiveNow(); }); }, wait);
}
function finishTurn(o) {
  const viewport = captureChatViewport();
  pendingLiveActivity = null;
  if (live) {
    stopLiveProgress(live);
    clearLoading(); live.textEl.classList.remove('cursor'); renderLiveText();
    if (o.canceled) { const s = document.createElement('div'); s.className = 'stoppedTag'; s.textContent = 'stopped'; live.body.appendChild(s); }
    const rawText = cleanCopyText(assistantDisplayText(live.copyText || live.raw)); const msgWrap = live.body.parentElement;
    if (msgWrap) {
      msgWrap.dataset.rawText = rawText;
      if (rawText) {
        const acts = document.createElement('div'); acts.className = 'msgActions';
        const cpBtn = document.createElement('button'); cpBtn.className = 'iconbtn ghost msgCopy'; cpBtn.title = 'copy'; cpBtn.innerHTML = ICONS.copy;
        cpBtn.onclick = () => writeClipboardText(rawText, 'Copied!');
        acts.appendChild(cpBtn); msgWrap.appendChild(acts);
      } else {
        msgWrap.classList.add('toolonly');
      }
    }
  }
  live = null; liveUser = null; killGhostIndicators();
  running = false; refreshButton();
  if (o.sessionId && !cur.id) cur.id = o.sessionId;
  if (isPlaceholderChatTitle(cur.title) && cur.firstUser) { cur.title = cur.firstUser.slice(0, 50); setChatTitle(cur.title); }
  refreshSessionsSoon();
  refreshSessionModesSoon();
  restoreChatViewport(viewport);
}

function normalizeSettings(settings) {
  const deepseek = (settings && settings.deepseek) || {};
  const deepseekEffort = ['low', 'high', 'max'].includes(deepseek.reasoningEffort) ? deepseek.reasoningEffort : DEFAULT_SETTINGS.deepseek.reasoningEffort;
  const claude = { ...DEFAULT_SETTINGS.claude, ...((settings && settings.claude) || {}) };
  if (!claude.model || LEGACY_CLAUDE_MODELS.has(claude.model)) claude.model = DEFAULT_SETTINGS.claude.model;
  else if (LEGACY_FABLE_MODELS.has(claude.model)) claude.model = FABLE_MODEL;
  return {
    codex: { ...DEFAULT_SETTINGS.codex, ...((settings && settings.codex) || {}) },
    gemini: { ...DEFAULT_SETTINGS.gemini, ...((settings && settings.gemini) || {}) },
    experiential: { model: 'gpt-6-astra', reasoningEffort: clampCodexEffort('gpt-6-astra', settings?.experiential?.reasoningEffort || 'high', false) },
    deepseek: { ...DEFAULT_SETTINGS.deepseek, ...deepseek, model: DEFAULT_SETTINGS.deepseek.model, reasoningEffort: deepseekEffort },
    agy: { ...DEFAULT_SETTINGS.agy, ...((settings && settings.agy) || {}) },
    mac: { ...DEFAULT_SETTINGS.mac, ...((settings && settings.mac) || {}) },
    claude,
  };
}
function sendSettings() {
  cur.settings = normalizeSettings(cur.settings);
  refreshAgentChip();
  const payload = { type: 'settings', key: cur.key, settings: cur.settings, cwd: cur.cwd };
  connectWS();
  const socket = ws;
  const go = () => { if (ws === socket && cur.key === payload.key) try { socket.send(JSON.stringify(payload)); } catch {} };
  if (socket.readyState === 1) go();
  else socket.addEventListener('open', go, { once: true });
}

/* send = enqueue (server owns the queue; it persists + auto-sends even if you leave) */
function enqueueText(text, opts = {}) {
  // Sending a message resumes the chat, which the server un-archives (runWorker →
  // unarchiveOnResume). Reflect that locally so the UI stops showing it as Archived:
  // clear the flag + repaint the button, and if we're viewing the Archived filter,
  // switch to All so the now-active chat stays visible/selected instead of vanishing.
  if (cur && cur.archived) {
    cur.archived = false;
    updateArchiveButton();
    const s = allSessions.find((x) => x.id === cur.id); if (s) s.archived = false;
    fetchSessions(curFilter === 'archived' ? 'all' : curFilter);
  }
  const payload = { type: 'enqueue', key: cur.key, text, images: opts.images || [], mode: cur.mode, agent: cur.agent || 'claude', cwd: cur.cwd, workspace: cur.workspace, team: cur.workspace === 'team' };
  if (opts.force) payload.force = true;  // take-over: spawn the box's bridge even though a foreign owner is live
  if (opts.displayText != null) payload.displayText = opts.displayText;
  if (opts.parentId || cur.parentId) payload.parentId = opts.parentId || cur.parentId;
  if (opts.parentTitle || cur.parentTitle) payload.parentTitle = opts.parentTitle || cur.parentTitle;
  if (opts.title) payload.title = opts.title;
  connectWS();
  const socket = ws;
  let sent = false;
  const preserve = () => { if (!sent && !loadDraft(payload.key)) saveDraft(payload.key, text); };
  const go = () => {
    if (ws !== socket || cur.key !== payload.key) {
      preserve(); // preserve an unsent turn after navigation
      return;
    }
    try { socket.send(JSON.stringify(payload)); sent = true; } catch { preserve(); }
    sendTyping(false);
  };
  if (socket.readyState === 1) go();
  else { socket.addEventListener('open', go, { once: true }); socket.addEventListener('close', preserve, { once: true }); }
  refreshButton(); scrollBottom();
}
function clearComposerInput() {
  $('input').value = ''; saveDraft(cur.key, ''); autoGrow(); refreshButton();
}
async function handleNativeSlash(text) {
  const match = String(text || '').match(/^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i);
  if (!match) return false;
  const name = match[1].toLowerCase();
  const args = String(match[2] || '').trim();
  if (name === 'schedule') { openScheduleSheet(); return true; }
  if (name === 'autocontinue') { await toggleAutoContinue(); return true; }
  if (name === 'stop') { await stopAutoContinue(); return true; }
  if (cur.agent !== 'codex') return false;
  if (name === 'goal') return setGoalFromSlash(args);
  if (name === 'model') { openModelSheet(); return true; }
  if (name === 'fast') { toggleCodexFast(); return true; }
  if (name === 'permissions') { openApprovalsSheet(); return true; }
  if (name === 'personality') {
    if (['friendly', 'pragmatic', 'none'].includes(args)) { cur.settings.codex.personality = args; sendSettings(); toast(`Personality: ${args}`); }
    else openPersonalitySheet();
    return true;
  }
  if (name === 'skills') { openCodexSkillsSheet(); return true; }
  if (name === 'status') { openStatusSheet(); return true; }
  if (name === 'compact') { compactCodexThread(); return true; }
  if (name === 'copy' || name === 'raw') { openCopySheet(); return true; }
  if (name === 'rename') {
    if (!args) renameChat(cur);
    else {
      cur.title = args.slice(0, 80); setChatTitle(cur.title);
      if (cur.id) await api(`/api/sessions/${encodeURIComponent(cur.id)}/rename`, { method: 'POST', body: JSON.stringify({ name: cur.title }) });
      toast('Chat renamed');
    }
    return true;
  }
  if (name === 'archive') { if (cur.id) openArchiveConfirm({ id: cur.id, title: cur.title, archived: cur.archived }, { leaveChat: true }); else toast('Nothing to archive yet'); return true; }
  if (name === 'delete') { confirmDeleteCodexThread(); return true; }
  if (name === 'resume' || name === 'exit') { openSessions('all'); return true; }
  if (name === 'new' || name === 'clear') { openChat({ id: null, title: 'New Codex chat', cwd: cur.cwd || defaultCwd, agent: 'codex', workspace: cur.workspace, ep: cur.ep, shared: cur.workspace === 'team', team: cur.workspace === 'team' }); return true; }
  if (name === 'fork') { confirmFork(); return true; }
  if (name === 'side') { if (args) await runBtw(args); else putComposer('/side '); return true; }
  if (name === 'mention' || name === 'ide') { putComposer(args ? `@${args} ` : '@'); setTimeout(onType, 30); return true; }
  if (name === 'theme') { toggleTheme(); return true; }
  if (name === 'review') { reviewCurrent(); return true; }
  if (name === 'logout') { confirmCodexLogout(); return true; }
  if (name === 'ps') { openBackgroundTerminals(); return true; }
  return false;
}
async function submit() {
  const submitKey = cur.key;
  const text = $('input').value.trim();
  if (!text && !images.length) return;
  hideSuggest();
  // A pending question/plan is up → a typed reply is a free-text ("Other") answer to it.
  if (waitingState && waitingState.answerable) {
    if (!text) return;
    // A MENU is up (AskUserQuestion / plan): a typed reply only maps to its free-text ("Other")
    // option — if the menu has none, the user must tap a button. But a permission / generic
    // "Claude is waiting for your input" prompt has NO menu (hasOptions=false); there the typed
    // reply IS the answer and must go straight through. (This case used to be wrongly blocked,
    // so you could never answer a permission prompt from the phone.)
    // A menu with no free-text row (multi-question asks, the "Submit answers" review screen) used
    // to block typing here. Now: a bare option number picks that option; any other text dismisses
    // the menu and is sent to Claude as a normal message — typing is never blocked.
    const ft = waitingState.freeTextIndex; const hadMenu = waitingState.hasOptions;
    const nums = waitingState.optionNumbers || [];
    const picked = hadMenu && /^\d{1,2}$/.test(text) && nums.includes(Number(text)) ? Number(text) : null;
    waitingState = null;   // optimistic
    $('input').value = ''; saveDraft(cur.key, ''); autoGrow(); sendTyping(false); addUser(text, [], cur.shared ? cur.me : null);
    // An unparsed AskUserQuestion menu (card still pending) can't take plain typed chars either.
    const askOpen = [...document.querySelectorAll('.askUserCard')].some((c) => !c.dataset.sent && c.querySelector('.askUserOpt:not(.askUserOther)'));
    const sel = picked ? { index: picked }
      : !hadMenu ? (askOpen ? { text, dismiss: true } : { text })
      : ft >= 1 ? { text, freeTextIndex: ft }
      : { text, dismiss: true };
    // The tappable AskUserQuestion card is superseded by the typed reply.
    document.querySelectorAll('.askUserCard:not([data-sent])').forEach((c) => { c.dataset.sent = '1'; c.querySelectorAll('.askUserOpt').forEach((b) => { b.disabled = true; }); });
    try {
    if (index?.dialog && typeof ws?.readyState === 'number' && ws.readyState !== WebSocket.OPEN) throw new Error('Disconnected');
    ws.send(JSON.stringify({ type: 'answer_waiting', key: cur.key, sel })); } catch {}
    document.querySelectorAll('.waitingCard').forEach((el) => el.remove());
    refreshButton(); scrollBottom();
    return;
  }
  const btw = text.match(/^\/btw(?:\s+([\s\S]*))?$/i);
  if (btw) {
    $('input').value = ''; saveDraft(cur.key, ''); autoGrow(); refreshButton();
    return runBtw(btw[1] || '');
  }
  if (await handleNativeSlash(text)) {
    // Some native commands intentionally replaced the composer (for example
    // /mention and argument-less /side); preserve that replacement.
    if ($('input').value.trim() === text) clearComposerInput();
    return;
  }
  if (cur.key !== submitKey) return; // a native command may have navigated while awaiting
  if (!cur.firstUser) cur.firstUser = text;
  const imgPaths = images.map((i) => i.path);
  $('input').value = ''; saveDraft(cur.key, ''); autoGrow(); images = []; renderAttach();
  setNewChatIntro(false);
  enqueueText(text, { images: imgPaths });
  // If they were answering on the needs-attention page, drop back to the chat to watch it land.
  if (!$('attnPanel').classList.contains('hidden')) closeAttention();
}
// Only shown for a REAL external owner: this chat is live on your laptop / the
// official Claude app (NOT a box-side twin — those are now reattached to
// automatically, so directing a box session "just works"). Opening a second
// remote-control bridge here would make the two owners archive-loop each other, so
// the box held the message. One-tap take-over: re-send with force — the box becomes
// the live owner. (Close the chat on the other device first to avoid a brief fight.)
function renderBlocked(o) {
  const viewport = captureChatViewport();
  if (!live) startAssistant();
  clearLoading();
  running = false; killGhostIndicators(); refreshButton();
  const box = document.createElement('div'); box.className = 'blocked';
  const msg = document.createElement('div'); msg.className = 'blockedMsg';
  msg.textContent = 'This chat is open live on another device (your laptop or the official Claude app). To avoid the two fighting, it wasn’t sent. Close it there, then take over — or tap below to take over now.';
  const btn = document.createElement('button'); btn.className = 'takeover'; btn.textContent = 'Take over here';
  btn.onclick = () => { box.remove(); enqueueText(o.text || '', { images: o.images || [], force: true }); };
  box.appendChild(msg); box.appendChild(btn);
  live.body.appendChild(box); restoreChatViewport(viewport);
}
// A pending interactive prompt (AskUserQuestion / plan approval / permission). These never reach
// the JSONL until answered, so the server detects the parked state + scrapes the TUI and pushes it
// here; tapping an option (or typing a reply) injects the answer back into the live session.
function clearWaitingCard() {
  const viewport = captureChatViewport();
  waitingState = null;
  document.querySelectorAll('.waitingCard').forEach((el) => el.remove());
  refreshButton();
  restoreChatViewport(viewport);
}
function renderWaiting(o) {
  const viewport = captureChatViewport();
  clearWaitingCard();                 // never stack two cards
  if (!live) startAssistant();
  clearLoading(); running = false; killGhostIndicators();
  waitingState = { answerable: !!o.answerable, freeTextIndex: null, hasOptions: false };
  const card = document.createElement('div'); card.className = 'waitingCard';
  const p = o.prompt;
  if (p?.kind === 'dialog' && p.settings?.id === 'auto-mode-environment') {
    waitingState.hasOptions = true;
    const settings = p.settings;
    const q = document.createElement('div'); q.className = 'waitQuestion'; q.textContent = p.title;
    card.appendChild(q);
    if (settings.description) {
      const desc = document.createElement('div'); desc.className = 'waitSettingsDesc'; desc.textContent = settings.description; card.appendChild(desc);
    }
    const fields = document.createElement('div'); fields.className = 'waitSettings';
    const intent = (action, row) => ({dialog:{id:settings.id, revision:settings.revision, action, ...(row ? {row} : {})}});
    for (const row of settings.rows) {
      const btn = document.createElement('button'); btn.className = 'waitOpt waitSetting'; btn.disabled = !o.answerable;
      const label = document.createElement('span'); label.className = 'waitOptLabel'; label.textContent = row.label;
      const value = document.createElement('span'); value.className = 'waitSettingValue';
      if (row.type === 'boolean') {
        btn.setAttribute('role', 'switch'); btn.setAttribute('aria-checked', String(row.value === 'true')); btn.setAttribute('aria-label', row.label);
        value.textContent = row.value === 'true' ? 'On' : 'Off';
        const track = document.createElement('span'); track.className = 'waitSwitch'; track.setAttribute('aria-hidden', 'true');
        value.appendChild(track);
      } else {
        value.textContent = row.value + ' ↻'; btn.setAttribute('aria-label', row.label + ': ' + row.value + '. Tap to change');
      }
      btn.append(label, value); btn.onclick = () => chooseWaiting(intent('change', row.id), btn); fields.appendChild(btn);
    }
    card.appendChild(fields);
    const controls = document.createElement('div'); controls.className = 'waitControls';
    for (const [action, label] of [['cancel','Cancel'], ['continue','Continue']]) {
      const btn = document.createElement('button'); btn.className = 'waitOpt waitSettingsAction' + (action === 'continue' ? ' waitContinue' : '');
      btn.textContent = label; btn.disabled = !o.answerable; btn.onclick = () => chooseWaiting(intent(action), btn); controls.appendChild(btn);
    }
    card.appendChild(controls);
    const hint = document.createElement('div'); hint.className = 'waitHint waitSettingsStatus'; hint.setAttribute('role','status'); hint.setAttribute('aria-live','polite');
    hint.textContent = o.answerable ? 'Tap a setting to change it, then Continue.' : 'This session is running on another device — answer it there.'; card.appendChild(hint);
    const terminal = document.createElement('details'); terminal.className = 'waitTerminal';
    const summary = document.createElement('summary'); summary.textContent = 'Terminal view';
    const body = document.createElement('pre'); body.className = 'waitDialog'; body.textContent = p.body; terminal.append(summary, body); card.appendChild(terminal);
  } else if (p && p.kind === 'dialog' && Array.isArray(p.actions)) {
    waitingState.hasOptions = true;
    const q = document.createElement('div'); q.className = 'waitQuestion'; q.textContent = p.title;
    const body = document.createElement('pre'); body.className = 'waitDialog'; body.textContent = p.body;
    card.append(q, body);
    const controls = document.createElement('div'); controls.className = 'waitControls';
    const labels = { up: '↑ Up', down: '↓ Down', left: '← Change', right: 'Change →', enter: 'Enter / Select', escape: 'Esc / Cancel' };
    for (const key of p.actions) {
      if (!Object.hasOwn(labels, key)) continue;
      const btn = document.createElement('button'); btn.className = 'waitOpt'; btn.textContent = labels[key];
      btn.disabled = !o.answerable;
      btn.onclick = () => chooseWaiting({ key }, btn);
      controls.appendChild(btn);
    }
    card.appendChild(controls);
    const hint = document.createElement('div'); hint.className = 'waitHint';
    hint.textContent = o.answerable ? 'Use Up/Down to move and Left/Right to change a setting. To finish, highlight Continue, then tap Enter. Cancel dismisses this setup panel.' : 'This session is running on another device — answer it there.';
    card.appendChild(hint);
  } else if (p && Array.isArray(p.options) && p.options.length) {
    waitingState.hasOptions = true;
    if (p.header) { const h = document.createElement('div'); h.className = 'waitHeader'; h.textContent = p.header; card.appendChild(h); }
    const q = document.createElement('div'); q.className = 'waitQuestion';
    q.textContent = p.title || (p.kind === 'plan' ? 'Review the plan and choose how to proceed' : 'Claude is asking a question');
    card.appendChild(q);
    const ft = p.options.find((x) => x.freeText); if (ft) waitingState.freeTextIndex = ft.n;
    waitingState.optionNumbers = p.options.filter((x) => !x.freeText).map((x) => x.n);
    for (const opt of p.options) {
      if (opt.freeText) continue;                          // the composer is the free-text path
      if (/^chat about this$/i.test(opt.label)) continue;  // TUI escape, not a real answer
      const btn = document.createElement('button'); btn.className = 'waitOpt';
      btn.innerHTML = `<span class="waitOptLabel">${esc(opt.label)}</span>` + (opt.desc ? `<span class="waitOptDesc">${esc(opt.desc)}</span>` : '');
      if (o.answerable) btn.onclick = () => chooseWaiting(opt.n, btn); else btn.disabled = true;
      card.appendChild(btn);
    }
    const hint = document.createElement('div'); hint.className = 'waitHint';
    hint.textContent = o.answerable ? 'or type your own answer below ↓' : 'This session is running on another device — answer it there.';
    card.appendChild(hint);
  } else {
    const q = document.createElement('div'); q.className = 'waitQuestion';
    q.textContent = '⏸ Claude is waiting for your input' + (o.waitingFor ? ` (${o.waitingFor})` : '') + '.';
    card.appendChild(q);
    const hint = document.createElement('div'); hint.className = 'waitHint';
    const askPending = [...document.querySelectorAll('.askUserCard')].some((c) => !c.dataset.sent && c.querySelector('.askUserOpt:not(.askUserOther)'));
    hint.textContent = o.answerable
      ? (askPending ? 'Tap your answer(s) on the question card above, or type a reply below.' : 'Type a reply below to continue — for a yes/no or numbered menu, type the option number (e.g. 1).')
      : 'Open this chat on desktop to answer.';
    card.appendChild(hint);
  }
  live.body.appendChild(card); restoreChatViewport(viewport);
  refreshButton();
}
function chooseWaiting(index, btn) {
  if (!waitingState || !waitingState.answerable || waitingState.pending) return;
  document.querySelectorAll('.waitOpt').forEach((b) => { b.disabled = true; b.classList.remove('chosen'); });
  if (btn) btn.classList.add('chosen');
  // Enter can change a setting or open another panel. Even Escape may return to a
  // parent menu. Keep keyboard controls usable until Claude confirms it has closed.
  const dialogKey = typeof index === 'object' && ['up', 'down', 'left', 'right', 'enter', 'escape'].includes(index?.key);
  if (index?.dialog) {
    waitingState.pending = true;
    const status = document.querySelector('.waitSettingsStatus');
    if (status) status.textContent = index.dialog.action === 'continue' ? 'Continuing…' : index.dialog.action === 'cancel' ? 'Closing…' : 'Updating setting…';
  } else if (dialogKey) {
    document.querySelectorAll('.waitControls .waitOpt').forEach((b) => { b.disabled = false; b.classList.remove('chosen'); });
  } else {
    waitingState = null;   // optimistic; server confirms with waiting_clear
  }
  try {
    if (index?.dialog && typeof ws?.readyState === 'number' && ws.readyState !== WebSocket.OPEN) throw new Error('Disconnected');
    ws.send(JSON.stringify({ type: 'answer_waiting', key: cur.key, sel: typeof index === 'object' ? index : { index } })); } catch {
    if (index?.dialog && waitingState) {
      waitingState.pending = false;
      document.querySelectorAll('.waitingCard .waitOpt').forEach(b => { b.disabled = false; b.classList.remove('chosen'); });
      const status = document.querySelector('.waitSettingsStatus'); if (status) status.textContent = 'Connection lost. Reconnect and try again.';
    }
  }
}
function stopCurrent() {
  try { ws.send(JSON.stringify({ type: 'cancel', key: cur.key })); } catch {}
  if (live) { clearLoading(); live.textEl.classList.remove('cursor'); if (live.raw) { renderLiveText(); } }
  // The server owns the running state. Its canceled `done` is immediately followed by
  // `turn_start` when queued messages exist, so a local fallback must not mark that new
  // turn idle after it has already begun.
}
$('stopBtn').onclick = stopCurrent;
$('sendBtn').onclick = submit;
$('teamChatBtn').onclick = () => { teamChatOpen = !teamChatOpen; renderTeamChat(); };
$('teamChatClose').onclick = () => { teamChatOpen = false; renderTeamChat(); };
$('teamChatForm').onsubmit = (e) => { e.preventDefault(); sendTeamChat(); };
$('copyInputBtn').onclick = () => {
  const text = $('input').value;
  if (!text) return;
  writeClipboardText(text, 'Copied!');
};
// Enter behavior: on desktop (mouse/fine pointer) Enter sends, Shift+Enter inserts a newline.
// On mobile (coarse/touch pointer) Enter inserts a newline (default); send via the ↑ button.
// ⌘/Ctrl+Enter always sends on either. IME composition (e.g. Chinese) is never treated as send.
const isTouchDevice = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
$('input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.isComposing || e.keyCode === 229) return;            // mid-IME-composition: let it confirm, don't send
  if (e.metaKey || e.ctrlKey) { e.preventDefault(); submit(); return; }  // ⌘/Ctrl+Enter sends anywhere
  if (isTouchDevice) return;                                 // mobile: Enter = newline (default)
  if (e.shiftKey) return;                                    // desktop: Shift+Enter = newline (default)
  e.preventDefault(); submit();                              // desktop: Enter = send
});

/* textarea autogrow + @// triggers */
function autoGrow() { const t = $('input'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.38) + 'px'; }
$('input').addEventListener('input', () => { autoGrow(); onType(); updateSend(); saveDraft(cur.key, $('input').value); });

/* ---------- mode (normal / bash) ---------- */
function setMode(m) { cur.mode = m; $('modeLabel').textContent = m; $('modeChip').title = m; $('modeChip').classList.toggle('bash', m === 'bash'); refreshButton(); }
$('modeChip').onclick = () => openSheet('Mode', [
  { ic: '⌗', label: 'normal', sel: cur.mode === 'normal', desc: `Chat with ${agentLabel(cur.agent)}`, fn: () => setMode('normal') },
  // The server refuses bash from a guest. Offering the mode and then rejecting the command
  // is a worse experience than saying so here — and the reason is worth stating, because
  // "ask the agent instead" genuinely is the way to get the same work done.
  isGuestHere()
    ? { ic: '⌘', label: 'bash', sel: false, desc: 'Not available to team guests — ask the agent to run it', fn: () => toast('Bash runs on the host’s box. Ask the agent to run the command for you.', 4000) }
    : { ic: '⌘', label: 'bash', sel: cur.mode === 'bash', desc: 'Run commands on the box', fn: () => setMode('bash') },
]);
function refreshAgentChip() {
  const agent = agentType(cur.agent);
  const cfg = (cur.settings || {})[agent];
  const rawModel = (cfg && cfg.model) || ((DEFAULT_SETTINGS[agent] || {}).model ?? DEFAULT_SETTINGS.claude.model);
  const effort = (agent === 'codex' || agent === 'experiential' || agent === 'mac' || agent === 'deepseek') ? (cfg && cfg.reasoningEffort) : (agent === 'claude' ? (cfg && cfg.effort) : '');
  const modelName = agent === 'agy' && !rawModel ? 'Antigravity' : agentModelLabel(agent, rawModel);
  $('agentLabel').textContent = effort ? `${modelName} · ${effort}` : modelName;
  $('agentChip').classList.toggle('codex', agent === 'codex');
  $('agentChip').classList.toggle('gemini', agent === 'gemini');
  $('agentChip').classList.toggle('agy', agent === 'agy');
  $('agentChip').classList.toggle('mac', agent === 'mac');
  // "View screen" button only makes sense while driving the Mac.
  { const vb = $('viewScreenBtn'); if (vb) vb.classList.toggle('hidden', agent !== 'mac'); }
}
function setAgent(agent) {
  cur.agent = agentType(agent);
  LS.setItem('box_agent', cur.agent);
  refreshAgentChip();
  renderContextMeter();
}
$('agentChip').onclick = () => {
  const rows = [
    { ic: agentIcon('claude'), label: 'Claude', sel: cur.agent === 'claude', desc: 'Remote-control Claude Code', fn: () => setAgent('claude') },
    { ic: agentIcon('codex'), label: 'Codex', sel: cur.agent === 'codex', desc: 'Run Codex on the box', fn: () => setAgent('codex') },
  ];
  if (agentEnabled('gemini') || cur.agent === 'gemini') rows.push({ ic: agentIcon('gemini'), label: 'Gemini', sel: cur.agent === 'gemini', desc: 'Run Gemini on the box', fn: () => setAgent('gemini') });
  if (agentEnabled('deepseek') || cur.agent === 'deepseek') rows.push({ ic: agentIcon('deepseek'), label: 'DeepSeek', sel: cur.agent === 'deepseek', desc: 'Run DeepSeek on the box', fn: () => setAgent('deepseek') });
  if (agentEnabled('experiential') || cur.agent === 'experiential') rows.push({ ic: agentIcon('experiential'), label: 'Experiential', sel: cur.agent === 'experiential', desc: 'Run Experiential on the box', fn: () => setAgent('experiential') });
  if (agentEnabled('agy') || cur.agent === 'agy') rows.push({ ic: agentIcon('agy'), label: 'Antigravity', sel: cur.agent === 'agy', desc: 'Use local agy / AI Pro', fn: () => setAgent('agy') });
  if (agentEnabled('mac') || cur.agent === 'mac') rows.push({ ic: agentIcon('mac'), label: 'Computer Use', sel: cur.agent === 'mac', desc: 'Drive your Mac (Codex Computer Use)', fn: () => setAgent('mac') });
  // Tapping the CURRENT agent always opens its model switcher (works in a new chat too, not just
  // once the thread has an id). Tapping a DIFFERENT agent switches to it — continuing the transcript
  // when one exists, otherwise just selecting it for the new chat (its original fn).
  for (const row of rows) {
    const target = row.label === 'Antigravity' ? 'agy' : row.label === 'Computer Use' ? 'mac' : row.label === 'DeepSeek' ? 'deepseek' : row.label.toLowerCase();
    if (cur.agent === target) { row.desc = 'Current agent · tap to switch model'; row.fn = () => openModelSheet(); }
    else if (cur.id) { row.desc = `Continue this transcript in ${row.label}`; row.fn = () => continueWithAgent(target); }
  }
  rows.push({ ic: '', label: 'Model settings', desc: `Switch model / effort for ${agentLabel(cur.agent)}`, fn: () => openModelSheet() });
  openSheet('Agent', rows);
};

/* ---------- attach files (images + any file type) ---------- */
// Straight to the native iOS picker (it already offers Take Photo / Photo Library / Choose Files).
// "View screen" — grab a live screenshot of the Mac (no agent, no cost) and pop it in the
// shared image lightbox. Works whenever the Computer Use bridge is up.
async function viewMacScreen() {
  try {
    toast('Capturing your Mac screen…');
    const r = await api('/api/mac/screenshot');
    if (!r.ok) { toast('Screen capture failed — is your Mac connected?'); return; }
    const blob = await r.blob();
    window.openImageLightbox([URL.createObjectURL(blob)], 0);
  } catch (e) { toast('Screen capture failed'); }
}
$('viewScreenBtn').onclick = viewMacScreen;
$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => uploadFiles(e.target.files);
$('camInput').onchange = (e) => uploadFiles(e.target.files);
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|heic|heif|avif|tiff?)$/i;
const isImageFile = (f) => /^image\//.test((f && f.type) || '') || IMG_EXT_RE.test((f && f.name) || '');
const isImagePath = (p) => IMG_EXT_RE.test(p || '');
// Desktop web: attach by pasting (Cmd/Ctrl+V) or dragging onto the page. Accepts ANY file type.
// Works for both ClipboardEvent.clipboardData and DragEvent.dataTransfer (same DataTransfer API).
function filesFrom(dt) {
  const out = [];
  for (const it of (dt && dt.items) || []) {
    if (it.kind === 'file') { const f = it.getAsFile(); if (f) out.push(f); }
  }
  if (!out.length && dt && dt.files) for (const f of dt.files) out.push(f);
  return out;
}
$('input').addEventListener('paste', (e) => {
  const files = filesFrom(e.clipboardData);
  if (!files.length) return;          // plain text/other paste → let it through unchanged
  e.preventDefault();                // don't also dump raw file bytes as junk text
  uploadFiles(files);
});
// Full-screen drop zone: drag a file anywhere over the window → overlay appears → drop to attach.
// Window-scoped so a near-miss drop can't make the browser navigate away to the file.
const dragHasFiles = (e) => { const t = e.dataTransfer && e.dataTransfer.types; return !!t && [...t].includes('Files'); };
let dragDepth = 0;
const setDragHint = (on) => { const o = $('dropOverlay'); if (o) o.classList.toggle('show', on); };
window.addEventListener('dragenter', (e) => { if (dragHasFiles(e)) { dragDepth++; setDragHint(true); } });
window.addEventListener('dragover', (e) => { if (dragHasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => { if (dragHasFiles(e)) { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) setDragHint(false); } });
window.addEventListener('drop', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; setDragHint(false);
  const files = filesFrom(e.dataTransfer);
  if (files.length) uploadFiles(files);
});
// Downscale + re-encode big photos client-side before upload — on a slow uplink a full-res
// phone photo (3–8 MB HEIC/JPEG) is the whole wait. Longest edge is capped at RESIZE_MAX_DIM;
// that's already above the ~1568px Claude's vision downsizes to, so the model loses nothing and
// Jimmy's lightbox stays sharp. GIF (animated) / SVG (vector) are never rasterized, and if the
// re-encode fails (e.g. browser can't decode HEIC) or doesn't shrink, we keep the original bytes.
const RESIZE_MAX_DIM = 1600;             // px, longest edge
const RESIZE_QUALITY = 0.82;             // jpeg quality
const RESIZE_MIN_BYTES = 200 * 1024;     // skip files already this small — not worth the CPU
const NO_RESIZE_RE = /\.(gif|svg)$/i;
const canResize = (f) => isImageFile(f) && !NO_RESIZE_RE.test((f && f.name) || '') && !/gif|svg/.test((f && f.type) || '');
async function shrinkImage(file) {
  if (!canResize(file) || file.size < RESIZE_MIN_BYTES || typeof createImageBitmap !== 'function') return file;
  let bmp;
  try {
    // imageOrientation:'from-image' bakes in EXIF rotation (older Safari ignores/throws → plain decode).
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch { bmp = await createImageBitmap(file); }
    const scale = Math.min(1, RESIZE_MAX_DIM / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', RESIZE_QUALITY));
    if (!blob || blob.size >= file.size) return file;   // no win (already-small/opaque source) → keep original
    const base = ((file.name || 'image').replace(/\.[^.]+$/, '')) || 'image';
    return new File([blob], base + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified || Date.now() });
  } catch { return file; }               // decode/encode failed → upload the original untouched
  finally { if (bmp && bmp.close) bmp.close(); }
}
// `images` is the composer's attachment buffer — images AND other files. Each entry:
// { path, url (object-url preview for images, '' otherwise), name, isImage }.
async function uploadFiles(files) {
  if (!files || !files.length) return;
  const picked = [...files].slice(0, 6);
  toast('optimizing…');
  const prepared = await Promise.all(picked.map(shrinkImage));   // order preserved → previews still line up
  const fd = new FormData(); prepared.forEach((f) => fd.append('images', f));
  toast('uploading…');
  try {
    // Upload to the box that will actually run the turn, so the agent can read the path.
    const d = await (await api('/api/upload', { method: 'POST', body: fd, ep: chatEp() })).json();
    d.paths.forEach((p, i) => {
      const f = picked[i]; const img = isImageFile(f);   // preview from the original (nicer, already local)
      images.push({ path: p, url: img ? URL.createObjectURL(f) : '', name: (f && f.name) || p.split('/').pop(), isImage: img });
    });
    renderAttach();
  } catch { toast('upload failed'); }
}
function renderAttach() {
  const row = $('attachRow'); row.innerHTML = ''; row.classList.toggle('hidden', !images.length);
  images.forEach((im, i) => {
    const t = document.createElement('div');
    if (im.isImage) {
      t.className = 'thumb';
      t.innerHTML = `<img src="${im.url}"><div class="x">✕</div>`;
      t.querySelector('img').onclick = () => { const imgs = images.filter((x) => x.isImage); window.openImageLightbox(imgs.map((x) => x.url), imgs.indexOf(im)); };
    } else {
      t.className = 'thumb fileThumb';
      const ext = ((im.name || '').split('.').pop() || '').toUpperCase();
      t.innerHTML = `<span class="fileThumbIcon">${ICONS.file}</span><span class="fileThumbName">${esc(im.name || 'file')}</span><span class="fileThumbExt">${esc(ext.slice(0, 4)) || 'FILE'}</span><div class="x">✕</div>`;
    }
    t.querySelector('.x').onclick = () => { images.splice(i, 1); renderAttach(); };
    row.appendChild(t);
  });
  updateSend();
}

/* ---------- @ files and / commands ---------- */
let suggestOpen = false;
function hideSuggest() { suggestOpen = false; $('suggest').classList.add('hidden'); }
function curToken() {
  const t = $('input'); const pos = t.selectionStart; const upto = t.value.slice(0, pos);
  const m = upto.match(/(^|\s)([@/][^\s]*)$/);
  return m ? { trigger: m[2][0], frag: m[2].slice(1), start: pos - m[2].length, end: pos } : null;
}
async function onType() {
  sendTyping($('input').value.trim().length > 0);
  const tok = curToken();
  if (!tok) return hideSuggest();
  if (tok.trigger === '/') return showCommands(tok);
  if (tok.trigger === '@') return showFiles(tok);
}

/* ---------- presence + typing (shared sessions only) ----------
   Both are derived server-side from who is actually subscribed, so they can't go stale:
   a viewer disappears the instant their socket closes. On a solo box `viewers` is just
   you and `shared` is false, so the bar never appears. */
let lastTypingSentAt = 0, lastTypingState = false;
// The chip is a live control only where the toggle would actually work: this box's own
// chat, already saved. Elsewhere it stays a plain label rather than a button that toasts.
function canToggleShare() {
  return !!(hasTeam() && cur && cur.id && !isGuestHere() && !chatIsForeign() && typeof toggleShareCurrentChat === 'function');
}
function sendTyping(on) {
  if (!cur.shared || !ws || ws.readyState !== 1) return;
  // The server expires a typing flag after 4s, so a steady typist needs a refresh every
  // couple of seconds — but not one frame per keystroke.
  const now = Date.now();
  if (on === lastTypingState && now - lastTypingSentAt < 2000) return;
  lastTypingState = on; lastTypingSentAt = now;
  try { ws.send(JSON.stringify({ type: 'typing', key: cur.key, on })); } catch {}
}
function renderPresence() {
  const bar = $('presenceBar'); if (!bar) return;
  const me = myMemberId();
  const viewers = (cur.viewers || []).filter((v) => v.id !== me);
  const typing = (cur.typing || []).filter((t) => t.id !== me);
  // Workspace selection makes the private state clear. Presence belongs to team chats,
  // where it can show who is viewing or that nobody else is here.
  if (!cur.shared) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
  bar.classList.remove('hidden');
  bar.innerHTML = '';
  const chip = document.createElement(canToggleShare() ? 'button' : 'span');
  chip.className = 'presShared' + (cur.shared ? ' on' : '');
  chip.textContent = cur.shared ? 'Shared' : 'Private';
  if (canToggleShare()) {
    chip.type = 'button';
    chip.title = cur.shared ? 'Tap to stop sharing with your team' : 'Tap to share this chat with your team';
    chip.onclick = () => toggleShareCurrentChat(!cur.shared);
  }
  bar.appendChild(chip);
  for (const v of viewers) {
    const p = document.createElement('span'); p.className = 'presPerson';
    const dot = document.createElement('span'); dot.className = 'presDot';
    if (v.color) dot.style.background = v.color;
    const nm = document.createElement('span'); nm.textContent = v.name;
    p.appendChild(dot); p.appendChild(nm); bar.appendChild(p);
  }
  if (!viewers.length) { const m = document.createElement('span'); m.className = 'presMuted'; m.textContent = 'only you here'; bar.appendChild(m); }
  if (typing.length) {
    const t = document.createElement('span'); t.className = 'presTyping';
    t.textContent = `${typing.map((x) => x.name).join(', ')} ${typing.length > 1 ? 'are' : 'is'} typing…`;
    bar.appendChild(t);
  }
  const copyLink = document.createElement('button');
  copyLink.className = 'presCopyLink';
  copyLink.type = 'button';
  copyLink.title = 'Copy a link to this team chat';
  copyLink.setAttribute('aria-label', 'Copy team chat link');
  copyLink.innerHTML = `${ICONS.copy}<span>Copy link</span>`;
  copyLink.onclick = () => copyTeamChatLink();
  bar.appendChild(copyLink);
}
let teamChatOpen = false;
let pendingTeamChat = null;
function teamChatTime(ts) {
  try { return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(ts)); } catch { return ''; }
}
function renderTeamChat() {
  const btn = $('teamChatBtn'), panel = $('teamChatPanel'), list = $('teamChatMessages');
  if (!btn || !panel || !list) return;
  const enabled = !!(cur && cur.shared && cur.id);
  btn.classList.toggle('hidden', !enabled);
  if (!enabled) { teamChatOpen = false; panel.classList.add('hidden'); list.replaceChildren(); return; }
  panel.classList.toggle('hidden', !teamChatOpen);
  if (!teamChatOpen) return;
  list.replaceChildren();
  const messages = Array.isArray(cur.teamChat) ? cur.teamChat : [];
  if (!messages.length) {
    const empty = document.createElement('div'); empty.className = 'presMuted'; empty.textContent = 'No team messages yet.'; list.appendChild(empty);
  }
  for (const message of messages) {
    const row = document.createElement('div'); row.className = 'teamChatMessage' + (message.author?.id === myMemberId() ? ' mine' : '');
    const meta = document.createElement('div'); meta.className = 'teamChatMeta';
    const name = document.createElement('span'); name.textContent = message.author?.id === myMemberId() ? 'You' : (message.author?.name || 'Teammate');
    const time = document.createElement('span'); time.textContent = teamChatTime(message.ts);
    const body = document.createElement('div'); body.textContent = message.text || '';
    meta.append(name, time); row.append(meta, body); list.appendChild(row);
  }
  list.scrollTop = list.scrollHeight;
}
function sendTeamChat() {
  const input = $('teamChatInput');
  const text = String(input.value || '').trim();
  if (!text || !cur || !cur.shared || !cur.id) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) { toast('Reconnecting…'); return; }
  if (pendingTeamChat) { toast('Waiting for the previous team message to be saved…'); return; }
  const clientMessageId = `team-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  pendingTeamChat = { id: clientMessageId, key: cur.key, text };
  try {
    ws.send(JSON.stringify({ type: 'team_chat', key: cur.key, text, clientMessageId }));
  } catch {
    pendingTeamChat = null;
    toast('Team message was not sent. Your text is still here.', 4500);
  }
}
// Built-in CLI slash commands, shown for the ACTIVE agent. Agent-specific skills
// and custom commands are loaded from /api/commands?agent=...
const BUILTIN_CMDS = {
  claude: [
    { name: 'settings', desc: 'Open Box app settings', action: 'settings' },
    { name: 'prompts', desc: 'Edit built-in prompts and hooks', action: 'prompts' },
    { name: 'workspace', desc: 'Change this chat workspace', action: 'workspace' },
    { name: 'schedule', desc: 'Wake this session at a scheduled time', action: 'schedule' },
    { name: 'autocontinue', desc: 'Toggle automatic task finishing', action: 'autocontinue' },
    { name: 'stop', desc: 'Stop auto-continue for this task', action: 'stop-autocontinue' },
    { name: 'login', desc: 'Add / switch Claude accounts (pool & failover)', action: 'accounts' },
    { name: 'accounts', desc: 'Manage Claude accounts on the box', action: 'accounts' },
    { name: 'switch', desc: 'Move THIS chat to another Claude account', action: 'switch-account' },
    { name: 'theme', desc: 'Switch Box light/dark appearance', action: 'theme' },
    { name: 'model', desc: 'Switch the Claude model', action: 'model' },
    { name: 'compact', desc: 'Summarize & compact the conversation', send: true },
    { name: 'clear', desc: 'Clear conversation history', send: true },
    { name: 'context', desc: 'Show context / token usage', send: true },
    { name: 'btw', desc: 'Ask a side question in a child thread', action: 'btw' },
    { name: 'fork', desc: 'Branch this chat into a child with parent context', action: 'fork' },
    { name: 'review', desc: 'Review the current diff', action: 'review' },
  ],
  codex: [
    { name: 'settings', desc: 'Open Box app settings', action: 'settings' },
    { name: 'prompts', desc: 'Edit built-in prompts and hooks', action: 'prompts' },
    { name: 'workspace', desc: 'Change this chat workspace', action: 'workspace' },
    { name: 'schedule', desc: 'Wake this session at a scheduled time', action: 'schedule' },
    { name: 'autocontinue', desc: 'Toggle automatic task finishing', action: 'autocontinue' },
    { name: 'stop', desc: 'Stop auto-continue for this task', action: 'stop-autocontinue' },
    { name: 'theme', desc: 'Switch Box light/dark appearance', action: 'theme' },
    { name: 'model', desc: 'Switch the Codex model / reasoning effort', action: 'model' },
    { name: 'permissions', desc: 'Change approval & sandbox mode', action: 'approvals' },
    { name: 'approvals', desc: 'Change approval & sandbox mode', action: 'approvals' },
    { name: 'status', desc: 'Show current Box/Codex thread state', action: 'status' },
    { name: 'compact', desc: 'Summarize & compact the thread', action: 'compact' },
    { name: 'btw', desc: 'Ask a side question in a child thread', action: 'btw' },
    { name: 'fork', desc: 'Branch this thread into a child with parent context', action: 'fork' },
    { name: 'new', desc: 'Start a fresh Codex thread', action: 'new' },
    { name: 'diff', desc: 'Show the working-tree diff', send: true },
    { name: 'review', desc: 'Review the current working-tree diff', action: 'review' },
  ],
  gemini: [
    { name: 'settings', desc: 'Open Box app settings', action: 'settings' },
    { name: 'prompts', desc: 'Edit built-in prompts and hooks', action: 'prompts' },
    { name: 'workspace', desc: 'Change this chat workspace', action: 'workspace' },
    { name: 'theme', desc: 'Switch Box light/dark appearance', action: 'theme' },
    { name: 'model', desc: 'Switch the Gemini model', action: 'model' },
    { name: 'compact', desc: 'Summarize & compact the conversation', send: true },
    { name: 'clear', desc: 'Clear conversation history', send: true },
    { name: 'context', desc: 'Show context / token usage', send: true },
    { name: 'btw', desc: 'Ask a side question in a child thread', action: 'btw' },
    { name: 'fork', desc: 'Branch this chat into a child with parent context', action: 'fork' },
    { name: 'review', desc: 'Review the current diff', send: true },
    { name: 'new', desc: 'Start a fresh Gemini thread', action: 'new' },
  ],
  agy: [
    { name: 'settings', desc: 'Open Box app settings', action: 'settings' },
    { name: 'prompts', desc: 'Edit built-in prompts and hooks', action: 'prompts' },
    { name: 'workspace', desc: 'Change this chat workspace', action: 'workspace' },
    { name: 'theme', desc: 'Switch Box light/dark appearance', action: 'theme' },
    { name: 'model', desc: 'Switch the Antigravity model', action: 'model' },
    { name: 'compact', desc: 'Summarize & compact the conversation', send: true },
    { name: 'clear', desc: 'Clear conversation history', send: true },
    { name: 'context', desc: 'Show context / token usage', send: true },
    { name: 'btw', desc: 'Ask a side question in a child thread', action: 'btw' },
    { name: 'fork', desc: 'Branch this chat into a child with parent context', action: 'fork' },
    { name: 'review', desc: 'Review the current diff', send: true },
    { name: 'new', desc: 'Start a fresh Antigravity thread', action: 'new' },
  ],
  mac: [
    { name: 'screen', desc: 'Snapshot your Mac screen right now', action: 'macscreen' },
    { name: 'model', desc: 'Switch the Computer Use model / effort', action: 'model' },
    { name: 'settings', desc: 'Open Box app settings', action: 'settings' },
    { name: 'theme', desc: 'Switch Box light/dark appearance', action: 'theme' },
    { name: 'btw', desc: 'Ask a side question in a child thread', action: 'btw' },
    { name: 'fork', desc: 'Branch this chat into a child with parent context', action: 'fork' },
    { name: 'new', desc: 'Start a fresh Computer Use chat', action: 'new' },
  ],
};
async function showCommands(tok) {
  const agent = agentType(cur.agent);
  let list = (BUILTIN_CMDS[agent] || []).map((c) => ({ ...c, kind: 'builtin' }));
  if (!commandsCache[agent]) commandsCache[agent] = (await (await api('/api/commands?agent=' + agent)).json()).commands || [];
  const seen = new Set(list.map((command) => command.name));
  list = list.concat(commandsCache[agent].filter((command) => !seen.has(command.name) && seen.add(command.name)));
  const items = list.filter((c) => c.name.toLowerCase().startsWith(tok.frag.toLowerCase())).slice(0, 80)
    .map((c) => ({ ic: c.kind === 'builtin' ? '⚙' : '', nm: '/' + c.name, ds: c.desc || '', fn: () => runSlashCommand(c, tok) }));
  renderSuggest(items);
}
async function showFiles(tok) {
  const slash = tok.frag.lastIndexOf('/');
  const dir = slash >= 0 ? tok.frag.slice(0, slash + 1) : '';
  const partial = slash >= 0 ? tok.frag.slice(slash + 1) : tok.frag;
  const base = dir.startsWith('/') ? dir : (cur.cwd + '/' + dir);
  let d; try { d = await (await api('/api/fs?path=' + encodeURIComponent(base))).json(); } catch { return hideSuggest(); }
  if (d.type !== 'dir') return hideSuggest();
  const items = d.entries.filter((e) => e.name.toLowerCase().startsWith(partial.toLowerCase())).slice(0, 40).map((e) => ({
    ic: e.dir ? '📁' : '📄', nm: e.name, ds: '', file: true,
    fn: () => { const full = '@' + dir + e.name + (e.dir ? '/' : ' '); insertToken(full, tok); if (e.dir) setTimeout(onType, 30); },
  }));
  renderSuggest(items);
}
function messageText(m) {
  return (m.parts || []).map((p) => {
    if (p.t === 'text') return p.text || '';
    if (p.t === 'tool') return `[tool ${p.name || 'unknown'} ${summarize(p.name, p.input || {})}]`;
    return '';
  }).filter(Boolean).join('\n').trim();
}
function compactTranscript(messages, maxChars = 14000, maxMsgs = 28) {
  const rows = [];
  for (const m of (messages || []).filter((x) => !x.auto && !(x.role === 'user' && isAutoReminder(messageText(x)))).slice(-maxMsgs)) {
    let text = messageText(m).replace(/\s+\n/g, '\n').trim();
    if (!text) continue;
    if (text.length > 1800) text = text.slice(0, 900) + '\n[...trimmed...]\n' + text.slice(-700);
    rows.push(`${m.role === 'assistant' ? 'Assistant' : 'User'}:\n${text}`);
  }
  let out = rows.join('\n\n---\n\n');
  if (out.length > maxChars) out = out.slice(out.length - maxChars);
  return out;
}
function visibleConversationText() {
  const rows = [...$('messages').querySelectorAll('.msg.user:not(.hidden):not(.autoTurn), .msg.assistant')].map((m) => {
    const role = m.classList.contains('user') ? 'You' : agentLabel(cur.agent);
    const text = cleanCopyText(m.dataset.rawText || '');
    return text ? `${role}:\n${text}` : null;
  }).filter(Boolean);
  return rows.join('\n\n---\n\n');
}
async function loadUserMessages() {
  if (!cur.id) return [];
  const j = await (await api(`/api/sessions/${cur.id}/user-messages`)).json();
  return (j.messages || []).map((m) => typeof m === 'string' ? { text: m, ts: null } : m)
    .filter((m) => m.images?.length || m.attachments?.length || !isAutoReminder(m.text));
}
async function copyUserMessages(preloaded) {
  if (!cur.id && !preloaded) { toast('No session yet'); return; }
  let msgs = preloaded;
  try { if (!msgs) msgs = await loadUserMessages(); }
  catch { toast('Could not load messages'); return; }
  const text = (msgs || []).map((m) => cleanCopyText(m.text)).filter(Boolean).join('\n\n---\n\n');
  await writeClipboardText(text, `Copied ${(msgs || []).length} messages`);
}
async function copyFullConversation() {
  if (!cur.id) { toast('No session yet'); return; }
  toast('Preparing copy...', 900);
  try {
    const r = await fetch(`/api/sessions/${cur.id}/export?token=${encodeURIComponent(TOKEN)}`);
    if (!r.ok) { toast('Copy failed'); return; }
    await writeClipboardText(cleanConversationCopy(await r.text()), 'Copied conversation');
  } catch { toast('Copy failed'); }
}
function openCopySheet(preloadedUserMessages = null) {
  openSheet('Copy', [
    { ic: '', label: 'Full conversation', desc: 'Clean markdown export of the whole chat', fn: copyFullConversation },
    { ic: '', label: 'My messages only', desc: 'Every user message from this chat', fn: () => copyUserMessages(preloadedUserMessages) },
    { ic: '', label: 'Visible messages', desc: 'Only the messages currently loaded on screen', fn: () => writeClipboardText(visibleConversationText(), 'Copied visible messages') },
  ]);
}
function buildForkPrompt(parent, messages) {
  const transcript = compactTranscript(messages);
  return renderPromptTemplate('fork-thread', `Forked from ${parent.title}.\n\nParent transcript:\n${transcript || '(No parent transcript was available.)'}`, {
    parentTitle: parent.title,
    parentId: parent.id,
    workspace: parent.cwd,
    transcript: transcript || '(No parent transcript was available.)',
  });
}
async function loadConversationSnapshot(throughIndex = null) {
  if (!cur.id) return { messages: [], cwd: cur.cwd || defaultCwd, settings: cur.settings, agent: cur.agent, title: cur.title, mutable: false };
  const qs = throughIndex != null ? `?through=${encodeURIComponent(throughIndex)}` : '';
  const r = await api(`/api/sessions/${cur.id}/snapshot${qs}`);
  if (!r.ok) throw new Error('snapshot failed');
  const h = await r.json();
  h.messages = annotateHistoryMessages(h.messages || []);
  return h;
}
function buildBtwPrompt(parent, messages, question) {
  const transcript = compactTranscript(messages, 40000, 80);
  return `This is a one-off /btw side question from the Box app.

Parent thread: ${parent.title}
Parent id: ${parent.id || '(unsent)'}
Workspace: ${parent.cwd}

Use the parent transcript below as context. Answer only this side question; do not assume you are continuing the parent thread, and do not edit files unless the question explicitly asks for that.

Side question:
${question}

Parent transcript:
${transcript || '(No parent transcript was available.)'}`;
}
function buildSwitchPrompt(source, targetAgent, messages) {
  // Carry the prior conversation at high fidelity (last ~60 turns, ~40k chars) so the
  // hand-off feels like the SAME session continuing — not a fresh chat with a summary.
  const transcript = compactTranscript(messages, 40000, 60);
  const sourceAgent = agentLabel(agentType(source.agent));
  const target = agentLabel(agentType(targetAgent));
  return renderPromptTemplate('switch-agent', `Continue this conversation in ${target} with prior context from ${sourceAgent}.\n\nSource transcript:\n${transcript || '(No source transcript was available.)'}`, {
    targetAgent: target,
    sourceAgent,
    sourceTitle: source.title,
    sourceId: source.id,
    workspace: source.cwd,
    transcript: transcript || '(No source transcript was available.)',
  });
}
async function continueWithAgent(targetAgent) {
  targetAgent = agentType(targetAgent);
  if (!agentEnabled(targetAgent) && targetAgent !== cur.agent) return toast(`${AGENT_LABEL[targetAgent]} is not configured`);
  if (running) return toast('Wait for the current turn to finish before switching');
  if (!cur.id) { setAgent(targetAgent); return toast(`${AGENT_LABEL[targetAgent]} selected`); }
  if (targetAgent === cur.agent) return openModelSheet();
  let h;
  try { h = await (await api(`/api/sessions/${cur.id}/history`)).json(); }
  catch { return toast('Could not load current transcript'); }
  const source = {
    id: cur.id,
    title: cur.title || 'Box chat',
    cwd: h.cwd || cur.cwd || defaultCwd,
    agent: agentType(cur.agent),
    workspace: cur.workspace,
    ep: cur.ep,
  };
  // Don't stack "Codex: Claude: …" titles across repeated switches.
  const baseTitle = source.title.replace(/^(Claude|Codex|Gemini|Antigravity):\s*/, '');
  const title = `${AGENT_LABEL[targetAgent]}: ${baseTitle}`.slice(0, 80);
  const messages = h.messages || [];
  const prompt = buildSwitchPrompt(source, targetAgent, messages);
  // carry = the prior transcript, rendered into the new chat so it reads as ONE continuous
  // conversation; the target agent also gets it as context via the seed prompt.
  await openChat({ id: null, title, cwd: source.cwd, agent: targetAgent, settings: normalizeSettings(h.settings || cur.settings), parentId: source.id, parentTitle: source.title, carry: messages, carryFrom: AGENT_LABEL[source.agent], workspace: source.workspace, ep: source.ep, team: source.workspace === 'team', shared: source.workspace === 'team' });
  cur.firstUser = `Continued from ${source.title}`;
  enqueueText(prompt, { parentId: source.id, parentTitle: source.title, title, displayText: `↪ Continued in ${AGENT_LABEL[targetAgent]} — full prior context carried over` });
  toast(`Continuing in ${AGENT_LABEL[targetAgent]}`);
}
async function forkCurrent(opts = {}) {
  if (!cur.id) return toast('Send at least one message before forking');
  let h;
  try { h = await loadConversationSnapshot(opts.throughIndex); }
  catch { return toast('Could not load parent history'); }
  const agent = agentType(cur.agent);
  const parent = { id: cur.id, title: cur.title || 'Parent chat', cwd: h.cwd || cur.cwd || defaultCwd, settings: normalizeSettings(h.settings || cur.settings), agent, workspace: cur.workspace, ep: cur.ep };
  const childTitle = (`Fork: ${parent.title}`).slice(0, 80);
  const prompt = buildForkPrompt(parent, h.messages || []);
  await openChat({ id: null, title: childTitle, cwd: parent.cwd, agent, settings: parent.settings, parentId: parent.id, parentTitle: parent.title, workspace: parent.workspace, ep: parent.ep, team: parent.workspace === 'team', shared: parent.workspace === 'team' });
  cur.firstUser = `Forked from ${parent.title}`;
  enqueueText(prompt, { parentId: parent.id, parentTitle: parent.title, title: childTitle, displayText: `Forked from ${parent.title}` });
  toast(opts.throughIndex != null ? 'Forked from that point' : 'Fork created');
}
function confirmFork(opts = {}) {
  if (!cur.id) return toast('Send at least one message before forking');
  const scoped = opts.throughIndex != null;
  openSheet(scoped ? 'Fork from this message?' : 'Fork this chat?', [
    {
      ic: '',
      label: scoped ? 'Create fork from here' : 'Create fork',
      desc: scoped
        ? 'Starts a child chat using the transcript up to this message.'
        : 'Starts a child chat using this conversation transcript.',
      fn: () => forkCurrent(opts),
    },
    { ic: '', label: 'Cancel', desc: 'Keep working in this chat', fn: () => {} },
  ]);
}
async function runBtw(question) {
  question = String(question || '').trim();
  if (!question) return toast('Type a question after /btw');
  let h = null;
  if (cur.id) {
    try { h = await loadConversationSnapshot(); }
    catch { h = null; }
  }
  const parent = {
    id: cur.id || '',
    title: cur.title || 'Current chat',
    cwd: (h && h.cwd) || cur.cwd || defaultCwd,
    settings: normalizeSettings((h && h.settings) || cur.settings),
    agent: agentType(cur.agent),
    workspace: cur.workspace,
    ep: cur.ep,
  };
  const title = (`BTW: ${question}`).replace(/\s+/g, ' ').slice(0, 80);
  const prompt = buildBtwPrompt(parent, (h && h.messages) || [], question);
  await openChat({ id: null, title, cwd: parent.cwd, agent: parent.agent, settings: parent.settings, parentId: parent.id || null, parentTitle: parent.title, workspace: parent.workspace, ep: parent.ep, team: parent.workspace === 'team', shared: parent.workspace === 'team' });
  cur.firstUser = `/btw ${question}`;
  enqueueText(prompt, { parentId: parent.id || null, parentTitle: parent.title, title, displayText: `/btw ${question}` });
  toast('BTW side thread started');
}
function openChatWorkspaceSheet() {
  openPathSheet('Chat workspace', cur.cwd || defaultCwd, '~/development', async (path) => {
    const want = path || defaultCwd;
    const d = await (await api('/api/fs?path=' + encodeURIComponent(want))).json();
    if (d.type !== 'dir') throw new Error('not a directory');
    cur.cwd = d.path;
    sendSettings();
    toast(`Chat workspace: ${shortCwd(cur.cwd)}`);
  }, { text: 'This chat uses this directory for files, bash, and the next agent turn.' });
}
function openStatusSheet() {
  cur.settings = normalizeSettings(cur.settings);
  const agent = agentType(cur.agent);
  const cfg = cur.settings[agent];
  const cx = currentContext();
  const rows = [
    { ic: '', label: 'Thread', desc: cur.id || 'New unsaved chat', fn: () => {} },
    { ic: '', label: 'Agent', desc: agentLabel(agent), fn: () => {} },
    { ic: '', label: 'State', desc: running ? 'Running' : 'Idle', fn: () => {} },
    { ic: '', label: 'Context', desc: `${cx.percent}% · ${fmtTokens(cx.usedTokens)} / ${fmtTokens(cx.windowTokens)}${cx.source !== 'reported' ? ' est' : ''}`, fn: () => {} },
    { ic: '⌂', label: 'Workspace', desc: shortCwd(cur.cwd || defaultCwd), fn: openChatWorkspaceSheet },
  ];
  if (cur.parentId) rows.push({ ic: '', label: 'Parent', desc: `${cur.parentTitle || 'Parent chat'} (${cur.parentId.slice(0, 8)})`, fn: () => {} });
  if (agent === 'codex') {
    rows.push({ ic: '', label: 'Model', desc: `${cfg.model || 'default'} / ${cfg.reasoningEffort || 'default'}`, fn: openModelSheet });
    rows.push({ ic: '', label: 'Fast mode', desc: cfg.serviceTier === 'fast' ? 'On · 1.5x speed, increased usage' : 'Off', fn: toggleCodexFast });
    rows.push({ ic: '', label: 'Personality', desc: cfg.personality || 'default', fn: openPersonalitySheet });
    rows.push({ ic: '◆', label: 'Permissions', desc: sandboxLabel(cfg.sandbox || 'off'), fn: openApprovalsSheet });
  }
  else if (agent === 'gemini') rows.push({ ic: '', label: 'Model', desc: `${cfg.model || 'default'}`, fn: openModelSheet });
  else if (agent === 'deepseek') rows.push({ ic: '', label: 'Model', desc: `${cfg.model} / ${cfg.reasoningEffort}`, fn: openModelSheet });
  else if (agent === 'experiential') rows.push({ ic: '', label: 'Model', desc: `${agentModelLabel(agent, cfg.model)} / ${cfg.reasoningEffort}`, fn: openModelSheet });
  else if (agent === 'agy') rows.push({ ic: '', label: 'Model', desc: `${cfg.model || 'Antigravity default'}`, fn: openModelSheet });
  else rows.push({ ic: '', label: 'Model', desc: `${cfg.model || 'default'} / ${cfg.effort || 'default'}`, fn: openModelSheet });
  if (cur.id) rows.push({
    ic: cur.agent === 'codex' ? '⌘' : '◆',
    label: `Continue in ${cur.agent === 'codex' ? 'Claude' : 'Codex'}`,
    desc: 'Translate this transcript into a linked new session',
    fn: () => continueWithAgent(cur.agent === 'codex' ? 'claude' : 'codex'),
  });
  if (cur.id && cur.agent !== 'codex') rows.push({ ic: '', label: 'Switch account', desc: 'move this chat to another Claude account', fn: () => openAccountSwitch() });
  if (cur.id) rows.push({ ic: '⏰', label: 'Schedule', desc: 'Wake-ups and the default-on task finisher', fn: openScheduleSheet });
  openSheet('Status', rows);
}
function reviewCurrent() {
  if (cur.agent !== 'codex') return toast('/review is Codex-only in Box right now');
  enqueueText(renderPromptTemplate('review-current', 'Review the current working tree. Prioritize bugs, behavioral regressions, security risks, and missing tests. Lead with findings ordered by severity and include file/line references where possible.'), { displayText: '/review' });
}
function insertToken(text, tok) {
  const t = $('input'); t.value = t.value.slice(0, tok.start) + text + t.value.slice(tok.end);
  const np = tok.start + text.length; t.setSelectionRange(np, np); t.focus(); autoGrow();
  if (!text.endsWith('/')) hideSuggest();
}
function removeToken(tok) {
  const t = $('input');
  t.value = (t.value.slice(0, tok.start) + t.value.slice(tok.end)).replace(/[ \t]+$/g, '');
  const np = Math.min(tok.start, t.value.length);
  t.setSelectionRange(np, np); t.focus(); autoGrow(); updateSend(); hideSuggest();
}
function runSlashCommand(cmd, tok) {
  removeToken(tok);
  $('input').blur();
  if (cmd.action === 'accounts') return openAccounts();
  if (cmd.action === 'switch-account') return openAccountSwitch();
  if (cmd.action === 'settings') return openAppSettings();
  if (cmd.action === 'prompts') return openPromptHub();
  if (cmd.action === 'workspace') return openChatWorkspaceSheet();
  if (cmd.action === 'schedule') return openScheduleSheet();
  if (cmd.action === 'autocontinue') return toggleAutoContinue();
  if (cmd.action === 'stop-autocontinue') return stopAutoContinue();
  if (cmd.action === 'model') return openModelSheet();
  if (cmd.action === 'fast') return toggleCodexFast();
  if (cmd.action === 'personality') return openPersonalitySheet();
  if (cmd.action === 'macscreen') return viewMacScreen();
  if (cmd.action === 'theme') return toggleTheme();
  if (cmd.action === 'approvals') return openApprovalsSheet();
  if (cmd.action === 'status') return openStatusSheet();
  if (cmd.action === 'goal') return openGoalSheet();
  if (cmd.action === 'skills') return openCodexSkillsSheet();
  if (cmd.action === 'compact') return compactCodexThread();
  if (cmd.action === 'copy') return openCopySheet();
  if (cmd.action === 'rename') return renameChat(cur);
  if (cmd.action === 'archive') return cur.id ? openArchiveConfirm({ id: cur.id, title: cur.title, archived: cur.archived }, { leaveChat: true }) : toast('Nothing to archive yet');
  if (cmd.action === 'delete') return confirmDeleteCodexThread();
  if (cmd.action === 'resume' || cmd.action === 'exit') return openSessions('all');
  if (cmd.action === 'logout-codex') return confirmCodexLogout();
  if (cmd.action === 'ps') return openBackgroundTerminals();
  if (cmd.action === 'stop') return confirmStopBackgroundTerminals();
  if (cmd.action === 'mention') { putComposer('@'); setTimeout(onType, 30); return; }
  if (cmd.action === 'compose') return putComposer(`/${cmd.name} `);
  if (cmd.action === 'side') return putComposer('/side ');
  if (cmd.action === 'fork') return confirmFork();
  if (cmd.action === 'btw') { $('input').value = '/btw '; autoGrow(); refreshButton(); focusComposerSoon(); return; }
  if (cmd.action === 'new') return openChat({ id: null, title: `New ${agentLabel(cur.agent)} chat`, cwd: cur.cwd || defaultCwd, agent: cur.agent, workspace: cur.workspace, ep: cur.ep, shared: cur.workspace === 'team', team: cur.workspace === 'team' });
  if (cmd.action === 'review' && (cur.agent === 'gemini' || cur.agent === 'agy')) return enqueueText(renderPromptTemplate('review-current', 'Review the current working tree. Prioritize bugs, behavioral regressions, security risks, and missing tests. Lead with findings ordered by severity and include file/line references where possible.'), { displayText: '/review' });
  if (cmd.action === 'review') return reviewCurrent();
  if (cmd.kind === 'skill' && (cur.agent === 'codex' || cur.agent === 'gemini' || cur.agent === 'agy')) return enqueueText(`Use the ${cmd.name} skill.`);
  enqueueText('/' + cmd.name);
}
function renderSuggest(items) {
  const s = $('suggest'); s.innerHTML = '';
  if (!items.length) return hideSuggest();
  for (const it of items) { const el = document.createElement('div'); el.className = 'si' + (it.file ? ' file' : ''); el.innerHTML = `${it.ic ? `<span class="ic">${it.ic}</span>` : ''}<div class="t"><div class="nm"></div><div class="ds"></div></div>`; el.querySelector('.nm').textContent = it.nm; el.querySelector('.ds').textContent = it.ds || ''; el.onclick = it.fn; s.appendChild(el); }
  s.classList.remove('hidden'); suggestOpen = true;
}

// Each endpoint owns its catalog: a remote box may have different CLI access.
const modelCatalogs = new Map();
function newChatSettings(ep) {
  const settings = normalizeSettings();
  const catalog = modelCatalogs.get(epUrl(ep, '/api/models'))?.data;
  for (const provider of ['codex', 'claude']) {
    const metadata = catalog?.[provider];
    const model = (metadata?.allModels || metadata?.models || []).find((m) => m.id === metadata.defaultModel);
    if (!model) continue;
    const effortKey = provider === 'codex' ? 'reasoningEffort' : 'effort';
    const effort = model.efforts.some((e) => e.id === 'medium') ? 'medium'
      : model.efforts.some((e) => e.id === model.defaultEffort) ? model.defaultEffort : model.efforts[0]?.id || '';
    settings[provider] = { ...settings[provider], model: model.id, [effortKey]: effort };
  }
  return settings;
}
function activeCatalog(provider, all = false) {
  const catalog = modelCatalogs.get(epUrl(cur.ep || LOCAL_EP, '/api/models'))?.data?.[provider];
  return (all ? catalog?.allModels || catalog?.models : catalog?.models) || [];
}
function modelChoices(provider, fallback, selected) {
  const discovered = activeCatalog(provider);
  const choices = (discovered.length ? [...discovered] : [...fallback]).filter((m) => provider !== 'claude' || !(LEGACY_CLAUDE_MODELS.has(m.id) || LEGACY_FABLE_MODELS.has(m.id)));
  if (selected && !choices.some((m) => m.id === selected)) choices.push(activeCatalog(provider, true).find((m) => m.id === selected) || { id: selected, label: selected, desc: 'Current selection · retained for this chat' });
  return choices;
}
async function loadModelCatalog(ep) {
  const key = epUrl(ep, '/api/models'), cached = modelCatalogs.get(key);
  if (cached && Date.now() - cached.at < 60000) return;
  if (cached?.pending) return cached.pending;
  const entry = cached || {};
  entry.pending = (async () => {
    try {
      const response = await api('/api/models', { ep, signal: AbortSignal.timeout(25000) });
      if (!response.ok) throw new Error('Catalog unavailable');
      const data = await response.json();
      for (const provider of ['codex', 'claude']) {
        if (!Array.isArray(data[provider]?.models)) throw new Error('Invalid catalog');
      }
      entry.data = data;
    } catch { /* Keep cached metadata or the bundled fallback when offline. */ }
    finally { entry.at = Date.now(); delete entry.pending; }
  })();
  modelCatalogs.set(key, entry);
  return entry.pending;
}
const CODEX_MODELS = [
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', desc: 'Default · complex coding and professional work' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', desc: 'Coding and everyday work' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', desc: 'Complex coding and professional work' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', desc: 'Efficient visual and computer work' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', desc: 'Previous Sol model' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', desc: 'Previous Sol model' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', desc: 'Most capable GPT-6 model' },
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', desc: 'Strongest GPT-5.6 model' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', desc: 'Everyday workhorse' },
  { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', desc: 'Fast high-volume work' },
  { id: 'gpt-5.5', label: 'GPT-5.5', desc: 'Previous frontier model' },
  { id: 'gpt-5.4', label: 'GPT-5.4', desc: 'Older frontier fallback' },
  { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini', desc: 'Fast older fallback' },
  { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', desc: 'Previous Codex model' },
  { id: 'gpt-5.2', label: 'GPT-5.2', desc: 'Older fallback' },
];
const GEMINI_MODELS = [
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', desc: 'Fast and low cost' },
  { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', desc: 'Stronger reasoning' },
];
const DEEPSEEK_MODELS = [
  { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', desc: 'Pinned for every DeepSeek chat' },
];
const DEEPSEEK_EFFORTS = [
  { id: 'low', label: 'Low', desc: 'Faster thinking' },
  { id: 'high', label: 'High', desc: 'Default · deeper thinking' },
  { id: 'max', label: 'Max', desc: 'Maximum thinking depth' },
];
const AGY_MODELS = [
  { id: '', label: 'Antigravity default', desc: 'Use the signed-in agy default model' },
  { id: 'Gemini 3.5 Flash (Low)', label: 'Gemini 3.5 Flash Low', desc: 'Fastest Gemini route through agy' },
  { id: 'Gemini 3.5 Flash (Medium)', label: 'Gemini 3.5 Flash Medium', desc: 'Balanced Gemini route through agy' },
  { id: 'Gemini 3.5 Flash (High)', label: 'Gemini 3.5 Flash High', desc: 'Deeper Gemini route through agy' },
  { id: 'Gemini 3.1 Pro (Low)', label: 'Gemini 3.1 Pro Low', desc: 'Faster Pro route through agy' },
  { id: 'Gemini 3.1 Pro (High)', label: 'Gemini 3.1 Pro High', desc: 'Stronger Pro route through agy' },
];
// Ordered cheapest → deepest; a model supports a prefix of this list.
const CODEX_EFFORTS = [
  { id: 'low', label: 'Low', desc: 'Fastest' },
  { id: 'medium', label: 'Medium', desc: 'Balanced' },
  { id: 'high', label: 'High', desc: 'Deeper reasoning' },
  { id: 'xhigh', label: 'XHigh', desc: 'Extra reasoning depth' },
  { id: 'max', label: 'Max', desc: 'Maximum reasoning depth' },
  { id: 'ultra', label: 'Ultra', desc: 'Maximum reasoning + automatic task delegation' },
];
// Live CLI metadata takes precedence over the offline compatibility table.
const codexEffortsForModel = (model, live = true) => {
  const discovered = live && typeof activeCatalog === 'function' ? activeCatalog('codex', true).find((m) => m.id === model) : null;
  if (discovered) return discovered.efforts;
  const m = String(model || '');
  const deepest = (/^gpt-6(?:\.[123])?-(?:sol|astra|terra)$/.test(m)) ? (live ? 'ultra' : 'max') : (!m.startsWith('gpt-5.6') ? 'xhigh' : (/^gpt-5\.6-(sol|terra)/.test(m) ? 'ultra' : 'max'));
  return CODEX_EFFORTS.slice(0, CODEX_EFFORTS.findIndex((e) => e.id === deepest) + 1);
};
// Switching models can strand an effort the new model doesn't take (Sol on Ultra → 5.5).
// Fall back to the deepest that model does support rather than silently sending a bad value.
const clampCodexEffort = (model, effort, live = true) => {
  const allowed = codexEffortsForModel(model, live);
  return allowed.some((e) => e.id === effort) ? effort : (allowed[allowed.length - 1]?.id || '');
};
const CLAUDE_MODELS = [
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', desc: 'Default · 1M context · long-running coding and knowledge work' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', desc: 'Faster, lower cost' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', desc: 'Most capable · 1M context · fewer check-ins' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', desc: 'Fast lightweight tasks' },
];
const CLAUDE_EFFORTS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'XHigh' },
  { id: 'max', label: 'Max' },
];
function settingRow(item, selected, fn) {
  return { ic: selected ? '✓' : '', label: item.label, desc: item.desc || item.id, sel: selected, fn };
}
async function openModelSheet() {
  // This replaces the agent sheet; keep its history entry across async discovery.
  pendingSheetHistory = null;
  const chat = cur, endpoint = cur.ep || LOCAL_EP;
  if (['codex', 'claude'].includes(agentType(cur.agent))) {
    await loadModelCatalog(endpoint);
    if (cur !== chat || (cur.ep || LOCAL_EP) !== endpoint) return;
  }
  cur.settings = normalizeSettings(cur.settings);
  const agent = agentType(cur.agent);
  const cfg = cur.settings[agent];
  const rows = [];
  if (agent === 'codex') {
    rows.push({ ic: '', label: 'Model', desc: 'Applies to the next Codex turn in this Box chat', fn: () => openModelSheet() });
    for (const m of modelChoices('codex', CODEX_MODELS, cfg.model)) rows.push(settingRow(m, cfg.model === m.id, () => {
      cur.settings.codex.model = m.id;
      cur.settings.codex.reasoningEffort = clampCodexEffort(m.id, cur.settings.codex.reasoningEffort);
      sendSettings(); toast(`Codex model: ${m.label}`); openModelSheet();
    }));
    rows.push({ ic: '', label: 'Reasoning effort', desc: 'Higher is slower but more thorough', fn: () => openModelSheet() });
    for (const e of codexEffortsForModel(cfg.model)) rows.push(settingRow(e, cfg.reasoningEffort === e.id, () => { cur.settings.codex.reasoningEffort = e.id; sendSettings(); toast(`Codex effort: ${e.label}`); openModelSheet(); }));
    return openSheet('Codex model', rows);
  }
  if (agent === 'gemini') {
    rows.push({ ic: '', label: 'Model', desc: 'Used on the next Gemini turn in this Box chat', fn: () => openModelSheet() });
    for (const m of GEMINI_MODELS) rows.push(settingRow(m, cfg.model === m.id, () => { cur.settings.gemini.model = m.id; sendSettings(); toast(`Gemini model: ${m.label}`); openModelSheet(); }));
    openSheet('Gemini model', rows);
    return;
  }
  if (agent === 'experiential') {
    rows.push(settingRow({ id: 'gpt-6-astra', label: 'GPT-6 Astra', desc: 'Through Experiential Labs' }, true, () => {}));
    rows.push({ ic: '', label: 'Reasoning effort', desc: 'Applies to the next Experiential turn', fn: openModelSheet });
    for (const e of codexEffortsForModel(cfg.model, false)) rows.push(settingRow(e, cfg.reasoningEffort === e.id, () => {
      cur.settings.experiential.reasoningEffort = e.id;
      sendSettings(); openModelSheet();
    }));
    return openSheet('Experiential model', rows);
  }
  if (agent === 'deepseek') {
    rows.push({ ic: '', label: 'Model', desc: 'DeepSeek is hard-pinned to V4 Flash', fn: () => {} });
    rows.push(settingRow(DEEPSEEK_MODELS[0], true, () => {}));
    rows.push({ ic: '', label: 'Thinking effort', desc: 'Applies to the next DeepSeek turn in this Box chat', fn: () => openModelSheet() });
    for (const e of DEEPSEEK_EFFORTS) rows.push(settingRow(e, cfg.reasoningEffort === e.id, () => {
      cur.settings.deepseek.reasoningEffort = e.id;
      sendSettings(); toast(`DeepSeek effort: ${e.label}`); openModelSheet();
    }));
    openSheet('DeepSeek model', rows);
    return;
  }
  if (agent === 'agy') {
    rows.push({ ic: '', label: 'Model', desc: 'Passed to agy --model on the next turn', fn: () => openModelSheet() });
    for (const m of AGY_MODELS) rows.push(settingRow(m, (cfg.model || '') === m.id, () => { cur.settings.agy.model = m.id; sendSettings(); toast(`Antigravity model: ${m.label}`); openModelSheet(); }));
    openSheet('Antigravity model', rows);
    return;
  }
  if (agent === 'mac') {
    rows.push({ ic: '', label: 'Model', desc: 'Codex model used on the next Computer Use turn (runs on your Mac)', fn: () => openModelSheet() });
    for (const m of CODEX_MODELS) rows.push(settingRow(m, cfg.model === m.id, () => {
      cur.settings.mac.model = m.id;
      cur.settings.mac.reasoningEffort = clampCodexEffort(m.id, cur.settings.mac.reasoningEffort, false);
      sendSettings(); toast(`Computer Use model: ${m.label}`); openModelSheet();
    }));
    rows.push({ ic: '', label: 'Reasoning effort', desc: 'Higher is slower but more thorough', fn: () => openModelSheet() });
    for (const e of codexEffortsForModel(cfg.model, false)) rows.push(settingRow(e, cfg.reasoningEffort === e.id, () => { cur.settings.mac.reasoningEffort = e.id; sendSettings(); toast(`Computer Use effort: ${e.label}`); openModelSheet(); }));
    return openSheet('Computer Use model', rows);
  }
  rows.push({ ic: '', label: 'Model', desc: 'Used when Box starts or reopens the Claude bridge', fn: () => openModelSheet() });
  for (const m of modelChoices('claude', CLAUDE_MODELS, cfg.model)) rows.push(settingRow(m, cfg.model === m.id, () => { cur.settings.claude.model = m.id; const efforts = m.efforts || CLAUDE_EFFORTS; if (!efforts.some((e) => e.id === cfg.effort)) cur.settings.claude.effort = m.defaultEffort || efforts.at(-1)?.id || ''; sendSettings(); toast(`Claude model: ${m.label}`); openModelSheet(); }));
  rows.push({ ic: '', label: 'Effort', desc: 'Used when Box starts or reopens the Claude bridge', fn: () => openModelSheet() });
  for (const e of (activeCatalog('claude', true).find((m) => m.id === cfg.model)?.efforts || CLAUDE_EFFORTS)) rows.push(settingRow(e, cfg.effort === e.id, () => { cur.settings.claude.effort = e.id; sendSettings(); toast(`Claude effort: ${e.label}`); openModelSheet(); }));
  openSheet('Claude model', rows);
}
function openApprovalsSheet() {
  cur.settings = normalizeSettings(cur.settings);
  const active = (cur.settings.codex && cur.settings.codex.sandbox) || DEFAULT_SETTINGS.codex.sandbox || 'off';
  openSheet('Codex permissions', CODEX_SANDBOXES.map((s) => ({
    ic: s.id === active ? '✓' : '',
    label: s.label,
    desc: s.desc,
    sel: s.id === active,
    fn: () => {
      cur.settings.codex.sandbox = s.id;
      sendSettings();
      toast(`Codex permissions: ${s.label}`);
    },
  })));
}

function putComposer(text) {
  const input = $('input'); input.value = text; saveDraft(cur.key, text);
  autoGrow(); updateSend(); focusComposerSoon();
}

function toggleCodexFast() {
  cur.settings = normalizeSettings(cur.settings);
  const enabled = cur.settings.codex.serviceTier !== 'fast';
  cur.settings.codex.serviceTier = enabled ? 'fast' : '';
  sendSettings();
  toast(enabled ? 'Fast mode on · 1.5x speed, increased usage' : 'Fast mode off');
}

function openPersonalitySheet() {
  cur.settings = normalizeSettings(cur.settings);
  const active = cur.settings.codex.personality || '';
  const choices = [
    { id: 'friendly', label: 'Friendly', desc: 'Warm and collaborative' },
    { id: 'pragmatic', label: 'Pragmatic', desc: 'Direct and outcome-focused' },
    { id: 'none', label: 'None', desc: 'No personality instructions' },
  ];
  openSheet('Codex personality', choices.map((choice) => ({
    ic: '', label: choice.label, desc: choice.desc, sel: active === choice.id,
    fn: () => { cur.settings.codex.personality = choice.id; sendSettings(); toast(`Personality: ${choice.label}`); },
  })));
}

let sessionModesRefreshSeq = 0;
let sessionModesRefreshTimer = null;

function modeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function modeDaysLabel(days) {
  const normalized = Array.isArray(days) ? [...new Set(days.map(Number))].sort().join(',') : '';
  if (normalized === '0,1,2,3,4,5,6') return 'Every day';
  if (normalized === '1,2,3,4,5') return 'Mon–Fri';
  const labels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return normalized.split(',').filter(Boolean).map((day) => labels[Number(day)]).filter(Boolean).join(', ') || 'Selected days';
}

function modeZoneLabel(timeZone) {
  if (timeZone === 'America/Los_Angeles') return 'Pacific';
  return String(timeZone || 'local time').split('/').pop().replace(/_/g, ' ');
}

function modeWakeLabel(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return 'scheduled time';
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
}

function renderSessionModes({ goal = null, schedule = null } = {}) {
  const bar = $('sessionModes');
  if (!bar) return;
  bar.innerHTML = '';
  const add = (kind, glyph, title, description, fn) => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = `sessionMode ${kind}`;
    const icon = document.createElement('span'); icon.className = 'sessionModeGlyph'; icon.textContent = glyph;
    const copy = document.createElement('span'); copy.className = 'sessionModeCopy';
    const heading = document.createElement('span'); heading.className = 'sessionModeTitle'; heading.textContent = title;
    const detail = document.createElement('span'); detail.className = 'sessionModeDesc'; detail.textContent = description;
    copy.append(heading, detail); button.append(icon, copy);
    button.title = `${title} — ${description}`; button.onclick = fn; bar.appendChild(button);
  };

  if (goal && goal.status === 'active' && modeText(goal.objective)) {
    add('goal', '◎', 'Active goal', modeText(goal.objective), openGoalSheet);
  }

  const pending = ((schedule && schedule.wakeups) || [])
    .filter((wake) => wake && !wake.firedAt && Number.isFinite(Date.parse(wake.at)))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (pending.length) {
    const next = pending[0];
    const title = pending.length === 1 ? `Wake · ${modeWakeLabel(next.at)}` : `${pending.length} wakes · next ${modeWakeLabel(next.at)}`;
    add('wake', '⏰', title, `Sends “${modeText(next.message) || 'Continue working toward the active goal.'}”`, openScheduleSheet);
  }

  const policy = schedule && schedule.autoContinue;
  if (policy) {
    const stateLabels = {
      ready: 'On by default', watching: 'Watching', checking: 'Checking completion', continuing: 'Continuing',
      complete: 'Complete', blocked: 'Blocked', needs_input: 'Needs input', stopped: 'Stopped',
      error: 'Stopped after error',
    };
    const state = policy.enabled ? (stateLabels[policy.state] || (policy.armed ? 'Watching' : 'On by default')) : 'Off';
    const count = Math.max(0, Number(policy.continuationCount) || 0);
    const description = !policy.enabled
      ? 'Tap to turn on'
      : policy.armed
        ? `${count} continuation${count === 1 ? '' : 's'} · sends immediately after each response${policy.reason ? ` · ${policy.reason}` : ''}`
        : (policy.reason || 'Arms after each message · sends immediately');
    add('auto', policy.armed ? '↻' : policy.enabled ? '✓' : '○', `Task finisher · ${state}`, description, toggleAutoContinue);
  }

  bar.classList.toggle('hidden', bar.childElementCount === 0);
}

async function refreshSessionModes() {
  const bar = $('sessionModes');
  if (!bar) return;
  const id = cur && cur.id;
  const agent = cur && agentType(cur.agent);
  const seq = ++sessionModesRefreshSeq;
  if (!id) { renderSessionModes(); return; }
  const [goal, schedule] = await Promise.all([
    agent === 'codex' ? codexGoal('GET', undefined, id).then((data) => data.goal || null).catch(() => null) : Promise.resolve(null),
    loadSessionSchedule(id).catch(() => null),
  ]);
  if (seq !== sessionModesRefreshSeq || !cur || cur.id !== id) return;
  renderSessionModes({ goal, schedule });
}

function refreshSessionModesSoon(delay = 120) {
  clearTimeout(sessionModesRefreshTimer);
  sessionModesRefreshTimer = setTimeout(() => { sessionModesRefreshTimer = null; refreshSessionModes(); }, delay);
}

async function codexGoal(method = 'GET', body, sessionId = cur.id) {
  if (!sessionId) throw new Error('Send one message first so this chat has a session id');
  const response = await api(`/api/codex/threads/${encodeURIComponent(sessionId)}/goal`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Goal update failed');
  return data;
}

function openGoalEditor(goal = null) {
  openTextEditor({
    title: goal ? 'Edit goal' : 'Start goal',
    text: goal && goal.objective || '',
    meta: 'The goal persists across turns and compaction. Maximum 4,000 characters.',
    save: async (objective) => {
      objective = objective.trim();
      if (!objective || objective.length > 4000) throw new Error('Goal must be 1-4000 characters');
      if (!cur.id) { enqueueText(`/goal ${objective}`, { displayText: `/goal ${objective}` }); return; }
      // An objective edit must not also issue a runtime status transition. That
      // transition can be rejected while this thread is actively running.
      await codexGoal('PUT', { objective });
      await refreshSessionModes();
      toast(goal ? 'Goal updated' : 'Goal started');
    },
  });
}

async function openGoalSheet() {
  if (!cur.id) return openGoalEditor();
  const inner = $('sheetInner'); inner.innerHTML = '<h3>Goal</h3><p class="sheetText">Loading persisted goal…</p>'; showSheet();
  let goal = null;
  try { goal = (await codexGoal()).goal || null; }
  catch (error) { closeSheet(); return toast(String(error.message || error)); }
  if (!goal) return openGoalEditor();
  const status = goal.status || 'active';
  const objective = String(goal.objective || '');
  openSheet('Goal', [
    { ic: status === 'active' ? '●' : 'Ⅱ', label: status === 'active' ? 'Active' : 'Paused', desc: objective, fn: () => openGoalSheet() },
    { ic: '✎', label: 'Edit goal', desc: 'Replace the objective and reset its usage accounting', fn: () => openGoalEditor(goal) },
    status === 'active'
      ? { ic: 'Ⅱ', label: 'Pause', desc: 'Keep the goal but stop automatic continuation', fn: async () => { try { await codexGoal('PUT', { status: 'paused' }); await refreshSessionModes(); toast('Goal paused'); } catch (e) { toast(e.message); } } }
      : { ic: '▶', label: 'Resume', desc: 'Continue working toward this goal', fn: async () => { try { await codexGoal('PUT', { status: 'active' }); await refreshSessionModes(); toast('Goal resumed'); } catch (e) { toast(e.message); } } },
    { ic: '×', label: 'Clear goal', desc: 'Remove the persisted objective from this chat', fn: () => openSheet('Clear this goal?', [
      { ic: '×', label: 'Clear goal', desc: objective, fn: async () => { try { await codexGoal('DELETE'); await refreshSessionModes(); toast('Goal cleared'); } catch (e) { toast(e.message); } } },
      { ic: '', label: 'Cancel', fn: () => {} },
    ]) },
  ]);
}

async function setGoalFromSlash(args) {
  const value = String(args || '').trim();
  if (!cur.id) {
    if (!value || value === 'edit') { openGoalEditor(); return true; }
    if (['pause', 'resume', 'clear'].includes(value)) { toast('Send one message before changing goal state'); return true; }
    enqueueText(`/goal ${value}`, { displayText: `/goal ${value}` });
    return true;
  }
  if (!value || value === 'edit') { openGoalSheet(); return true; }
  try {
    if (value === 'pause') await codexGoal('PUT', { status: 'paused' });
    else if (value === 'resume') await codexGoal('PUT', { status: 'active' });
    else if (value === 'clear') await codexGoal('DELETE');
    else await codexGoal('PUT', { objective: value });
    await refreshSessionModes();
    toast(value === 'clear' ? 'Goal cleared' : value === 'pause' ? 'Goal paused' : value === 'resume' ? 'Goal resumed' : 'Goal started');
  } catch (error) { toast(String(error.message || error)); }
  return true;
}

async function openCodexSkillsSheet() {
  const agent = agentType(cur.agent);
  if (!commandsCache[agent]) commandsCache[agent] = (await (await api(`/api/commands?agent=${agent}`)).json()).commands || [];
  const skills = commandsCache[agent].filter((command) => command.kind === 'skill');
  if (!skills.length) return toast('No skills found');
  openSheet('Skills', skills.map((skill) => ({ ic: '', label: skill.name, desc: skill.desc || 'Use this skill for the next request', fn: () => enqueueText(`Use the ${skill.name} skill.`) })));
}

async function compactCodexThread() {
  if (!cur.id) return toast('Send one message before compacting');
  try {
    const response = await api(`/api/codex/threads/${encodeURIComponent(cur.id)}/compact`, { method: 'POST', body: '{}' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Compaction failed');
    toast('Codex compaction started');
  } catch (error) { toast(String(error.message || error)); }
}

async function openBackgroundTerminals() {
  if (!cur.id) return toast('No active session yet');
  try {
    const response = await api(`/api/codex/threads/${encodeURIComponent(cur.id)}/background-terminals`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not list terminals');
    const terminals = data.data || data.terminals || [];
    openSheet('Background terminals', terminals.length ? terminals.map((terminal) => ({ ic: '›', label: terminal.command || terminal.processId || 'terminal', desc: terminal.status || terminal.cwd || '', fn: () => {} })) : [{ ic: '', label: 'No background terminals', fn: () => {} }]);
  } catch (error) { toast(String(error.message || error)); }
}

function confirmStopBackgroundTerminals() {
  if (!cur.id) return toast('No active session yet');
  openSheet('Stop all background terminals?', [
    { ic: '■', label: 'Stop all', desc: 'Terminate background commands owned by this Codex thread', fn: async () => {
      try {
        const response = await api(`/api/codex/threads/${encodeURIComponent(cur.id)}/background-terminals`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Stop failed'); toast('Background terminals stopped');
      } catch (error) { toast(String(error.message || error)); }
    } },
    { ic: '', label: 'Cancel', fn: () => {} },
  ]);
}

function confirmDeleteCodexThread() {
  if (!cur.id) return toast('Nothing to delete yet');
  const id = cur.id;
  openSheet('Permanently delete this session?', [
    { ic: '×', label: 'Delete permanently', desc: 'Deletes this Codex transcript and descendant sessions. This cannot be undone.', fn: async () => {
      try {
        const response = await api(`/api/codex/threads/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Delete failed'); toast('Session deleted'); openSessions('all');
      } catch (error) { toast(String(error.message || error)); }
    } },
    { ic: '', label: 'Cancel', fn: () => {} },
  ]);
}

function confirmCodexLogout() {
  openSheet('Log out of Codex on this box?', [
    { ic: '×', label: 'Log out of Codex', desc: 'Future Codex turns will require signing in again', fn: async () => {
      try {
        const response = await api('/api/providers/logout', { method: 'POST', body: JSON.stringify({ provider: 'codex' }) });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.error) throw new Error(data.error || 'Logout failed'); toast('Logged out of Codex');
      } catch (error) { toast(String(error.message || error)); }
    } },
    { ic: '', label: 'Cancel', fn: () => {} },
  ]);
}

async function loadSessionSchedule(sessionId = cur.id) {
  if (!sessionId) throw new Error('Send one message first so this chat has a session id');
  const response = await api(`/api/sessions/${encodeURIComponent(sessionId)}/schedule`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load schedule');
  return data;
}

function defaultWakeLocalValue() {
  const next = new Date(); next.setDate(next.getDate() + (next.getHours() >= 5 ? 1 : 0)); next.setHours(5, 0, 0, 0);
  return new Date(next.getTime() - next.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function openWakeEditor() {
  if (!cur.id) return toast('Send one message before scheduling it');
  const inner = $('sheetInner'); inner.innerHTML = '<h3>Schedule wake-up</h3><p class="sheetText">Box will enqueue this message even after a restart or transcript compaction.</p>';
  const when = document.createElement('input'); when.type = 'datetime-local'; when.className = 'sheetInput'; when.value = defaultWakeLocalValue(); inner.appendChild(when);
  const message = document.createElement('textarea'); message.className = 'sheetTextarea'; message.value = 'Continue working toward the active goal.'; inner.appendChild(message);
  const error = document.createElement('p'); error.className = 'err sheetErr'; inner.appendChild(error);
  const save = document.createElement('div'); save.className = 'sheetRow sel'; save.innerHTML = '<span class="ic">✓</span><div><div>Schedule wake-up</div><div class="muted" style="font-size:12.5px">Uses this device’s timezone for the selected time</div></div>';
  save.onclick = async () => {
    error.textContent = '';
    try {
      const at = new Date(when.value); if (!Number.isFinite(at.getTime())) throw new Error('Choose a valid time');
      const response = await api(`/api/sessions/${encodeURIComponent(cur.id)}/wakeups`, { method: 'POST', body: JSON.stringify({ at: at.toISOString(), message: message.value }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Schedule failed'); await refreshSessionModes(); closeSheet(); toast(`Wake-up scheduled for ${at.toLocaleString()}`);
    } catch (e) { error.textContent = String(e.message || e); }
  };
  inner.appendChild(save); showSheet();
}

async function openScheduleSheet() {
  if (!cur.id) return toast('Send one message before scheduling it');
  let data; try { data = await loadSessionSchedule(); } catch (error) { return toast(String(error.message || error)); }
  const pending = (data.wakeups || []).filter((wake) => !wake.firedAt);
  const finisher = data.autoContinue || {};
  const finisherCount = Math.max(0, Number(finisher.continuationCount) || 0);
  const rows = [
    { ic: '＋', label: 'Schedule a wake-up', desc: 'Send a message to this session at a specific time', fn: openWakeEditor },
    {
      ic: finisher.armed ? '●' : finisher.enabled ? '✓' : '○',
      label: 'Task finisher',
      desc: !finisher.enabled ? 'Off' : finisher.armed
        ? `${finisherCount} continuation${finisherCount === 1 ? '' : 's'} · sends immediately after each response`
        : (finisher.reason || 'On by default · arms after each message'),
      fn: toggleAutoContinue,
    },
  ];
  for (const wake of pending) rows.push({ ic: '⏰', label: new Date(wake.at).toLocaleString(), desc: wake.message, fn: () => openSheet('Cancel this wake-up?', [
    { ic: '×', label: 'Cancel wake-up', desc: new Date(wake.at).toLocaleString(), fn: async () => { const response = await api(`/api/sessions/${encodeURIComponent(cur.id)}/wakeups/${encodeURIComponent(wake.id)}`, { method: 'DELETE' }); if (response.ok) await refreshSessionModes(); toast(response.ok ? 'Wake-up canceled' : 'Could not cancel wake-up'); } },
    { ic: '', label: 'Keep it', fn: () => {} },
  ]) });
  openSheet('Session schedule', rows);
}

async function toggleAutoContinue() {
  if (!cur.id) return toast('Send one message before toggling the task finisher');
  try {
    const response = await api(`/api/sessions/${encodeURIComponent(cur.id)}/autocontinue`, { method: 'PUT', body: JSON.stringify({ toggle: true }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Could not toggle task finisher');
    await refreshSessionModes();
    toast(data.autoContinue?.enabled ? 'Task finisher on' : 'Task finisher off');
  } catch (error) { toast(String(error.message || error)); }
}

async function stopAutoContinue() {
  if (!cur.id) return toast('No active task finisher to stop');
  try {
    const response = await api(`/api/sessions/${encodeURIComponent(cur.id)}/autocontinue`, { method: 'PUT', body: JSON.stringify({ stop: true }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Could not stop task finisher');
    await refreshSessionModes();
    toast('Task finisher stopped. Your next message will restart it.');
  } catch (error) { toast(String(error.message || error)); }
}

/* ---------- rename ---------- */
// Rename any chat (from the in-chat header button OR the swipe Edit button) without
// having to open it. Updates the open-chat header too if it's the same session.
function renameChat(s, onDone) {
  const cleanCur = (s.title && !isPlaceholderChatTitle(s.title)) ? s.title : '';
  const inner = $('sheetInner'); inner.innerHTML = '<h3>Rename chat</h3>';
  const inp = document.createElement('input'); inp.className = 'sheetInput'; inp.value = cleanCur; inp.placeholder = 'Chat name';
  inner.appendChild(inp);
  const row = document.createElement('div'); row.className = 'sheetRow sel'; row.innerHTML = '<span class="ic">✓</span>Save';
  row.onclick = async () => {
    const name = inp.value.trim();
    if (name) {
      s.title = name;
      if (cur && s.id && s.id === cur.id) { cur.title = name; setChatTitle(name); }
      if (s.id) { try { await api(`/api/sessions/${s.id}/rename`, { method: 'POST', body: JSON.stringify({ name }) }); } catch {} }
    }
    closeSheet();
    if (onDone) onDone(name);
  };
  inner.appendChild(row); showSheet();
  // Focus synchronously, still inside the tap gesture — iOS only raises the soft keyboard for a
  // user-initiated focus(). A setTimeout breaks that gesture chain, so the keyboard stays down and
  // you have to tap the field again. The sheet un-hides instantly (no transition), so it's focusable now.
  inp.focus(); inp.select();
}
function openChatTitleSheet() {
  const title = cur.title || 'New chat';
  // On someone else's box we can rename and copy; everything that mutates THEIR box's
  // library (fork, pin, archive) is theirs to do.
  if (chatIsForeign()) {
    const rows = [
      { ic: '', label: 'Rename', desc: 'Edit the chat title', fn: () => renameChat(cur) },
      { ic: '', label: 'Copy', desc: 'Copy full conversation, my messages, or visible messages', fn: () => openCopySheet() },
      { ic: '', label: 'My messages', desc: 'Browse and copy just your prompts', fn: openMyMessages },
    ];
    if (cur.shared && cur.id) rows.splice(1, 0,
      { ic: ICONS.copy, label: 'Copy team chat link', desc: 'Share this exact chat with a teammate', fn: () => copyTeamChatLink() });
    return openSheet(title, rows);
  }
  const rows = [
    { ic: '', label: 'Rename', desc: 'Edit the chat title', fn: () => renameChat(cur) },
    { ic: '', label: 'Fork chat', desc: 'Start a child conversation with this transcript', fn: () => confirmFork() },
    { ic: '', label: 'Copy', desc: 'Copy full conversation, my messages, or visible messages', fn: () => openCopySheet() },
    { ic: '', label: 'My messages', desc: 'Browse and copy just your prompts', fn: openMyMessages },
    cur.favorite
      ? { ic: '★', label: 'Unpin', desc: 'Remove from Favorites', fn: () => cur.id ? doFavorite({ id: cur.id, title: cur.title, favorite: true }, false) : toast('No session yet') }
      : { ic: '☆', label: 'Pin', desc: 'Keep at the top of the chat list', fn: () => cur.id ? doFavorite({ id: cur.id, title: cur.title, favorite: false }, true) : toast('No session yet') },
  ];
  if (hasTeam() && typeof toggleShareCurrentChat === 'function') {
    rows.splice(1, 0, cur.shared
      ? { ic: ICONS.share, label: 'Stop sharing', desc: 'Teammates lose access immediately', fn: () => toggleShareCurrentChat(false) }
      : { ic: ICONS.share, label: 'Share with team', desc: shareDesc({ cwd: cur.cwd }), fn: () => toggleShareCurrentChat(true) });
  }
  if (cur.shared && cur.id) rows.splice(cur.shared && canToggleShare() ? 2 : 1, 0,
    { ic: ICONS.copy, label: 'Copy team chat link', desc: 'Share this exact chat with a teammate', fn: () => copyTeamChatLink() });
  openSheet(title, rows);
}
$('chatTitle').onclick = openChatTitleSheet;

/* ---------- file explorer + reader ---------- */
let expPath = '';
const parentOf = (p) => p.replace(/\/[^/]+\/?$/, '') || '/';
function openBoxExplorer(path) {
  $('explorer').classList.remove('hidden');
  paintIcons($('explorer'));
  browseExp(path);
  const input = $('expJumpInput');
  try { input.focus(); input.select(); } catch {}
}
$('filesBtn').onclick = () => {
  // The explorer browses THIS box. For a chat running on a teammate's box, the files that
  // matter are theirs — send it to the shared-workspace browser instead of a dead end.
  if (chatIsForeign() && typeof openTeamFiles === 'function') return openTeamFiles(chatEp());
  openBoxExplorer(cur.cwd || defaultCwd);
};

/* ---- my messages overlay ---- */
function closeMyMsgs() { $('myMsgsOverlay').classList.add('hidden'); }
$('myMsgsClose').onclick = closeMyMsgs;
$('myMsgsDownload').onclick = async () => {
  if (!cur.id) return toast('No session yet');
  toast('Preparing download…');
  try {
    const r = await fetch(`/api/sessions/${cur.id}/export?token=${encodeURIComponent(TOKEN)}`);
    if (!r.ok) { toast('Export failed'); return; }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${(cur.title || 'conversation').replace(/[^a-z0-9]/gi, '-').slice(0, 50)}.md`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch { toast('Download failed'); }
};
async function openMyMessages() {
  if (!cur.id) return toast('No session yet');
  const overlay = $('myMsgsOverlay'), list = $('myMsgsList');
  overlay.classList.remove('hidden'); paintIcons(overlay);
  list.innerHTML = '<div class="histLoader">Loading…</div>';
  let msgs;
  try { msgs = await loadUserMessages(); }
  catch { list.innerHTML = '<div class="histLoader">Failed to load</div>'; return; }
  list.innerHTML = '';
  if (!msgs || !msgs.length) { list.innerHTML = '<div class="histLoader">No messages found</div>'; return; }
  $('myMsgsCopyAll').onclick = () => openCopySheet(msgs);
  const total = msgs.length;
  msgs.forEach(({ text, ts }, i) => {
    const card = document.createElement('div'); card.className = 'myMsgCard';
    const left = document.createElement('div'); left.className = 'myMsgLeft';
    const topRow = document.createElement('div'); topRow.className = 'myMsgTopRow';
    const num = document.createElement('span'); num.className = 'myMsgNum'; num.textContent = `#${i + 1}`;
    topRow.appendChild(num);
    if (ts) { const tsel = document.createElement('span'); tsel.className = 'myMsgTs'; tsel.textContent = fmtTs(ts); topRow.appendChild(tsel); }
    const body = document.createElement('div'); body.className = 'myMsgBody'; body.textContent = text;
    left.appendChild(topRow); left.appendChild(body);
    // expand toggle for long messages
    const isLong = text.length > 280 || text.split('\n').length > 5;
    if (isLong) {
      let open = false;
      const exp = document.createElement('button'); exp.className = 'myMsgExpand'; exp.textContent = 'Show more';
      exp.onclick = (e) => { e.stopPropagation(); open = !open; body.classList.toggle('expanded', open); exp.textContent = open ? 'Show less' : 'Show more'; };
      left.appendChild(exp);
    }
    const cp = document.createElement('button'); cp.className = 'iconbtn ghost'; cp.title = 'copy'; cp.innerHTML = ICONS.copy;
    cp.onclick = (e) => { e.stopPropagation(); writeClipboardText(text, 'Copied!'); };
    card.appendChild(left); card.appendChild(cp);
    // tap card → find that exact message in the chat and scroll to it. Match by the
    // message TIMESTAMP (a unique, stable key present on both the API and the rendered
    // history) — never by list position, which silently diverges when the chat DOM and
    // the user-messages API filter user messages differently (e.g. image-only messages),
    // making every click land on the wrong/same message.
    const flash = (el) => { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('msgFlash'); setTimeout(() => el.classList.remove('msgFlash'), 1800); };
    const findInDom = () => {
      const domMsgs = [...$('messages').querySelectorAll('.msg.user')];
      return (ts && domMsgs.find((el) => el.dataset.ts === String(ts))) || domMsgs.find((el) => el.dataset.rawText === text) || null;
    };
    card.addEventListener('click', (e) => {
      if (e.target.closest('.iconbtn') || e.target.closest('.myMsgExpand')) return;
      const target = findInDom();
      if (target) { closeMyMsgs(); flash(target); return; }
      if (cur.hasMoreHistory) {
        closeMyMsgs();
        // silently page backwards until the message appears, then scroll to it
        toast('Finding message…', 1200);
        const tryFind = async () => {
          if (!cur.hasMoreHistory) { toast('Not found — tap ↓ in My messages to download the full conversation', 3000); return; }
          await loadEarlierMessages();
          const found = findInDom();
          if (found) flash(found); else setTimeout(tryFind, 120);
        };
        tryFind();
      } else {
        toast('Not found — tap ↓ in My messages to download the full conversation', 3000);
      }
    });
    list.appendChild(card);
  });
}
$('myMsgsBtn').onclick = openMyMessages;

/* ---- /clear + "needs attention" page ----
   A dedicated page that takes the messages area's place, so the REAL composer below (with its
   voice button) handles the reply. Back returns to the chat. Items are shown as clean cards. */
// Paint bell icon (attnBtn has a badge child, so we use insertAdjacentHTML not data-icon/paintIcons)
$('attnBtn').insertAdjacentHTML('afterbegin', ICONS.bell);
function updateFavoriteButton() {
  const b = $('favoriteBtn'); if (!b) return;
  const isFavorite = !!(cur && cur.favorite);
  b.dataset.icon = isFavorite ? 'star-filled' : 'star';
  b.title = isFavorite ? 'Unpin this conversation' : 'Pin this conversation';
  b.setAttribute('aria-label', b.title);
  b.classList.toggle('active', isFavorite);
  b._painted = 0; b.innerHTML = ''; paintIcons(b.parentElement || document);
}
function updateArchiveButton() {
  const b = $('archiveBtn'); if (!b) return;
  const isArchived = !!(cur && cur.archived);
  b.dataset.icon = isArchived ? 'unarchive' : 'archive';
  b.title = isArchived ? 'Unarchive this conversation' : 'Archive this conversation';
  b.setAttribute('aria-label', b.title);
  b._painted = 0; b.innerHTML = ''; paintIcons(b.parentElement || document);
}
function openArchiveConfirm(s, opts = {}) {
  const inner = $('sheetInner');
  inner.innerHTML = '<h3>Archive chat?</h3><p class="sheetText">This moves the chat to Archived and stops its running Claude bridge so it no longer consumes box resources. You can unarchive it later from Archived or from this chat.</p>';
  const rows = [
    { ic: '🗄', label: 'Archive', desc: 'Stop the bridge and move it out of active chats', fn: async () => {
      const j = await doArchive(s, true);
      if (j && opts.leaveChat) {
        if (ws) ws.close();
        // Desktop keeps the sidebar mounted, so don't bounce to the full-screen list —
        // just deselect (a fresh new chat has no id, so syncCurrentCard clears the
        // highlight) and drop an empty new chat into the right pane. Mobile has no
        // side-by-side layout, so dropping back to the list is the expected result there.
        if (isDesktopShell()) openChat({ id: null, title: `New ${agentLabel(cur.agent)} chat`, cwd: cur.cwd || defaultCwd, agent: cur.agent, workspace: cur.workspace, ep: cur.ep, shared: cur.workspace === 'team', team: cur.workspace === 'team' });
        else openSessions();
      }
    } },
    { ic: '✕', label: 'Cancel', fn: () => {} },
  ];
  for (const r of rows) {
    const el = document.createElement('div');
    el.className = 'sheetRow' + (r.label === 'Archive' ? ' danger' : '');
    el.innerHTML = `<span class="ic">${r.ic || ''}</span><div><div>${esc(r.label)}</div>${r.desc ? `<div class="muted" style="font-size:12.5px">${esc(r.desc)}</div>` : ''}</div>`;
    el.onclick = () => { closeSheet(); r.fn(); };
    inner.appendChild(el);
  }
  showSheet();
}
$('archiveBtn').onclick = async () => {
  if (!cur.id) return toast('Nothing to archive yet');
  const s = { id: cur.id, title: cur.title, archived: !!cur.archived };
  if (s.archived) { await doArchive(s, false); return; }
  openArchiveConfirm(s, { leaveChat: true });
};
$('attnBtn').onclick = () => {
  attnLinear = !!(((CFG && CFG.features) || {}).linear);
  navTo({ view: 'chatAttn', id: cur.id, title: cur.title, agent: cur.agent, key: cur.key });
  showAttention();
};
$('attnTabStatus').onclick = () => { attnLinear = false; showAttention(); };
$('attnTabLinear') && ($('attnTabLinear').onclick = () => { attnLinear = true; showAttention(); });
$('attnList').addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('.attnDismiss'); if (b) { e.preventDefault(); e.stopPropagation(); dismissAttn(b.dataset.key, b.dataset.title, b.dataset.identifier); } });
function closeAttention() {
  attnMode = false;
  $('attnPanel').classList.add('hidden'); $('messages').classList.remove('hidden');
  $('composer').classList.remove('attn-mode');
  $('attnComposeHint').classList.add('hidden');
  refreshButton();
}
// Render one global inbox card (one needs-me Linear issue).
function attnCard(it) {
  const color = it.status === '🔴' ? '#e0533a' : it.status === '🟡' ? '#e0a23a' : it.status === '🟢' ? '#3aa55e' : '#9aa';
  const need = it.status === '🔴';
  const parts = [];
  parts.push(`<div class="attnTitle"><span class="attnDot" style="background:${color}"></span>${esc(it.title)}${it.date ? `<span class="attnDate">${esc(it.date)}</span>` : ''}</div>`);
  if (it.what) parts.push(`<div class="attnWhat">${esc(it.what)}</div>`);
  if (it.decision) parts.push(`<div class="attnDecision"><span class="attnLabel">${need ? 'Needs your call' : 'Decision'}</span>${esc(it.decision)}</div>`);
  if (it.rec) parts.push(`<div class="attnRec"><span class="attnLabel">My rec</span>${esc(it.rec)}</div>`);
  if (!it.decision && it.plan) parts.push(`<div class="attnRec"><span class="attnLabel">Plan</span>${esc(it.plan)}</div>`);
  if (it.statusLine) parts.push(`<div class="attnStatusLine">${esc(it.statusLine)}</div>`);
  if (it.open) parts.push(`<div class="attnActions"><button class="attnDismiss" data-key="${esc(attnKey(it))}" data-title="${esc(it.title)}" data-identifier="${esc(it.identifier || '')}">Resolve</button></div>`);
  return `<div class="attnItem${need ? ' need' : ''}">${parts.join('')}</div>`;
}
const attnKey = (it) => `${it.date || ''}|${it.title || ''}`;
const attnDismissedSet = () => { try { return new Set(JSON.parse(LS.getItem('attn_dismissed') || '[]')); } catch { return new Set(); } };
function attnSection(markdown, heading) {
  const m = String(markdown || '').match(new RegExp(`(^##\\s*${heading}[\\s\\S]*?)(?=^##\\s|\\s*$)`, 'im'));
  return m ? m[1].trim() : '';
}
function attnSectionBody(section) {
  return String(section || '').replace(/^##[^\n]*\n?/i, '').trim();
}
function hasUsefulAttnSection(section) {
  const body = attnSectionBody(section)
    .replace(/\*\*/g, '')
    .replace(/[_`]/g, '')
    .trim()
    .toLowerCase();
  if (!body) return false;
  return !/^\(?\s*(none|n\/a|nothing|no blockers?|all clear)\s*\)?[.!]*$/.test(body);
}
function buildBriefMarkdown(markdown) {
  const needs = attnSection(markdown, 'needs your input');
  const inProgress = attnSection(markdown, 'in progress');
  const done = attnSection(markdown, 'done recently');
  const parts = [];
  if (hasUsefulAttnSection(needs)) parts.push(needs);
  if (hasUsefulAttnSection(inProgress)) parts.push(inProgress);
  if (hasUsefulAttnSection(done)) parts.push(done);
  return { markdown: parts.join('\n\n').trim(), hasNeeds: hasUsefulAttnSection(needs) };
}
// Items are Linear issues (label needs-me). Dismiss = actually resolve the issue
// (move it to Done) via the existing /api/linear/:id/done endpoint, so it clears for
// every session — not just hidden locally. Falls back to local-hide if there's no
// identifier (shouldn't happen) or the resolve call fails.
async function dismissAttn(key, title, identifier) {
  if (!confirm(`Resolve "${title}"?\n\nThis closes the Linear issue${identifier ? ` (${identifier})` : ''} for all sessions.`)) return;
  const s = attnDismissedSet(); s.add(key); LS.setItem('attn_dismissed', JSON.stringify([...s]));
  if (identifier) {
    try {
      const r = await api(`/api/linear/${identifier}/done`, { method: 'POST' });
      if (!r.ok) throw new Error('resolve failed');
    } catch { alert(`Couldn't auto-resolve ${identifier} — hidden here; resolve it in Linear.`); }
  }
  showAttention();
}
async function showAttention() {
  // Linear is the default surface because it is the durable work queue. Brief is the
  // per-session status doc, merged into one page instead of split across empty tabs.
  const perSession = cur.id;
  const seg = $('attnSeg');
  if (seg) seg.classList.remove('hidden');
  $('attnTabLinear') && $('attnTabLinear').classList.toggle('active', attnLinear);
  $('attnTabStatus') && $('attnTabStatus').classList.toggle('active', !attnLinear);
  if (attnLinear) {
    await renderSessionLinear(perSession);
  } else if (perSession) {
    $('attnList').innerHTML = '<div class="attnLead">Loading…</div>';
    let markdown = null;
    try { const d = await (await api(`/api/sessions/${cur.id}/attention`)).json(); markdown = d.markdown || null; } catch {}
    if (markdown) {
      const brief = buildBriefMarkdown(markdown);
      const hasNeeds = brief.hasNeeds;
      setAttnBadge(hasNeeds ? 1 : 0);
      if (brief.markdown) {
        const lead = hasNeeds
          ? 'Session brief — blockers first. Reply below to unblock it.'
          : 'Session brief — no blocker detected; recent status is below.';
        $('attnList').innerHTML = `<div class="attnLead">${lead}</div><div class="attnMd">${md(brief.markdown)}</div>`;
      } else {
        $('attnList').innerHTML = '<div class="attnEmpty">Nothing useful in the session brief yet.</div>';
      }
    } else {
      setAttnBadge(0);
      $('attnList').innerHTML = '<div class="attnEmpty">No brief yet — it will appear after a few turns.</div>';
    }
  } else {
    // Global fallback: needs-me Linear inbox with card UI
    let all = [];
    try { const d = await (await api('/api/needs-attention')).json(); all = d.items || []; setAttnBadge((d.items || []).filter((i) => i.open).length); } catch {}
    const dis = attnDismissedSet();
    const items = all.filter((i) => !dis.has(attnKey(i)));
    const lead = `Cross-session queue. Reply below, or resolve a card when it no longer needs you.`;
    $('attnList').innerHTML = items.length
      ? `<div class="attnLead">${lead}</div>` + items.map(attnCard).join('')
      : '<div class="attnEmpty">Nothing tracked yet.</div>';
  }
  $('messages').classList.add('hidden');
  $('attnPanel').classList.remove('hidden');
  attnMode = true;
  $('composer').classList.add('attn-mode');
  $('attnComposeHint').classList.remove('hidden');
  refreshButton();
  paintIcons($('attnPanel'));
  try { $('input').focus(); } catch {}
}
// "Linear" tab of the bell — the INC issues THIS session has referenced (most first),
// resolved to title + workflow state. Tap a row to open the in-app issue workspace.
async function renderSessionLinear(perSession) {
  if (!perSession) { await renderLinearQueuePreview(); return; }
  $('attnList').innerHTML = '<div class="attnLead">Loading…</div>';
  let issues = [];
  try { const d = await (await api(`/api/sessions/${perSession}/linear`)).json(); issues = d.issues || []; } catch {}
  if (!issues.length) { await renderLinearQueuePreview('No Linear issue is tied to this session yet. Here is the active queue.'); return; }
  const STYPE = { completed: '#3aa55e', canceled: '#9aa', started: '#e0a23a', unstarted: '#5b8def', backlog: '#9aa', triage: '#e0533a' };
  const rows = issues.map((it) => {
    const stCol = it.state ? (STYPE[it.state.type] || '#9aa') : '#9aa';
    const sub = [it.state && it.state.name, `${it.mentions}× referenced`].filter(Boolean).join(' · ');
    return `<div class="sessRow linRow" data-id="${esc(it.identifier)}"><span class="sessIc">◎</span>`
      + `<div class="sessMain"><div class="sessTitle">${esc(it.identifier)}${it.title ? ' · ' + esc(it.title) : ''}</div>`
      + `<div class="sessSub"><span class="attnDot" style="background:${stCol}"></span>${esc(sub)}</div></div>`
      + `<span class="sessGo">→</span></div>`;
  }).join('');
  $('attnList').innerHTML = `<div class="attnLead">Linear issues this session has worked on — tap to open.</div>${rows}`;
  $('attnList').querySelectorAll('.linRow').forEach((row) => {
    row.onclick = () => {
      // Remember we came from THIS chat so issueBack returns here, not to the board.
      issueOrigin = { kind: 'chat', chat: { id: cur.id, title: cur.title, cwd: cur.cwd, agent: cur.agent, settings: cur.settings } };
      openIssue(row.dataset.id);
    };
  });
}
async function renderLinearQueuePreview(prefix) {
  $('attnList').innerHTML = '<div class="attnLead">Loading…</div>';
  let d = null;
  try { d = await (await api('/api/linear-board')).json(); } catch {}
  const issues = [];
  for (const col of ((d && d.columns) || [])) {
    if (col.recent) continue;
    for (const t of (col.issues || [])) issues.push({ ...t, stateName: col.name, stateType: col.type });
  }
  if (!issues.length) {
    $('attnList').innerHTML = '<div class="attnEmpty">No open Linear issues.</div>';
    return;
  }
  issues.sort((a, b) => (a.stateType === 'started' ? -1 : b.stateType === 'started' ? 1 : 0) || (Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)));
  const rows = issues.slice(0, 12).map((it) => {
    const [plabel, pcolor] = PRIO[it.priority] || [];
    const sub = [it.stateName, plabel, it.assignee && `@${it.assignee}`].filter(Boolean).join(' · ');
    return `<div class="sessRow linRow" data-id="${esc(it.id)}"><span class="sessIc">◎</span>`
      + `<div class="sessMain"><div class="sessTitle">${esc(it.id)} · ${esc(it.title || '(untitled)')}</div>`
      + `<div class="sessSub">${pcolor ? `<span class="attnDot" style="background:${pcolor}"></span>` : ''}${esc(sub)}</div></div>`
      + `<span class="sessGo">→</span></div>`;
  }).join('');
  const lead = prefix || 'Active Linear queue — tap an issue to open it.';
  $('attnList').innerHTML = `<div class="attnLead">${esc(lead)}</div>${rows}`;
  $('attnList').querySelectorAll('.linRow').forEach((row) => {
    row.onclick = () => {
      issueOrigin = cur.id
        ? { kind: 'chat', chat: { id: cur.id, title: cur.title, cwd: cur.cwd, agent: cur.agent, settings: cur.settings } }
        : { kind: 'board' };
      openIssue(row.dataset.id);
    };
  });
}
function setAttnBadge(n) {
  const b = $('attnBadge'); if (!b) return;
  if (n > 0) { b.textContent = n; b.classList.remove('hidden'); } else b.classList.add('hidden');
}
async function refreshAttnBadge() {
  if (cur.id) {
    // Per-session: badge = 1 if ATTENTION.md exists with a non-empty "Needs your input" section
    try {
      const d = await (await api(`/api/sessions/${cur.id}/attention`)).json();
      const hasNeeds = d.markdown && buildBriefMarkdown(d.markdown).hasNeeds;
      setAttnBadge(hasNeeds ? 1 : 0);
    } catch { setAttnBadge(0); }
  } else {
    try { const d = await (await api('/api/needs-attention')).json(); setAttnBadge(d.open || 0); } catch {}
  }
}
// Badge refreshes when you open a chat (session-scoped feel) — not via a global interval.

$('readerBack').onclick = () => $('expClose').click();
$('expClose').onclick = () => {
  cancelPdfRender();
  cancelDocxRender();
  if (!$('expReader').classList.contains('hidden')) { $('expReader').classList.add('hidden'); if ($('expList').children.length) $('expList').classList.remove('hidden'); else $('explorer').classList.add('hidden'); }
  else $('explorer').classList.add('hidden');
};
$('expUp').onclick = () => browseExp(parentOf(expPath));
// Tappable breadcrumb: the current-path title focuses the path bar so it's obvious you can type one.
$('expPath').onclick = () => { const i = $('expJumpInput'); i.focus(); i.select(); };
function normalizeJumpPath(path) {
  path = String(path || '').trim();
  if (!path) return '';
  return expandBoxPath(path);
}
function explorerSortMode(path) {
  const normalized = String(path || '').replace(/\/+$/, '');
  const uploads = expandBoxPath('~/.cc-mobile/uploads').replace(/\/+$/, '');
  return normalized === uploads ? 'mtime' : 'name';
}
function openJumpPath() {
  let v = String($('expJumpInput').value || '').trim();
  if (!v) return;
  // A relative path (no leading / or ~) resolves against the folder we're currently viewing,
  // so pasting "output/report.pdf" from a coding-agent message just works.
  if (!/^[~/]/.test(v)) {
    const base = String(expPath || cur.cwd || defaultCwd || (CFG && CFG.home) || '').replace(/\/$/, '');
    if (base) v = base + '/' + v.replace(/^\.\//, '');
  }
  browseExp(normalizeJumpPath(v));
}
$('expJump').onsubmit = (e) => {
  e.preventDefault();
  openJumpPath();
};
$('expJump').querySelector('button').onclick = (e) => {
  e.preventDefault();
  openJumpPath();
};
async function browseExp(path) {
  cancelPdfRender();
  cancelDocxRender();
  $('expReader').classList.add('hidden'); $('expList').classList.remove('hidden');
  path = normalizeJumpPath(path);
  const sort = explorerSortMode(path);
  let d; try { d = await (await api('/api/fs?path=' + encodeURIComponent(path) + '&sort=' + sort)).json(); } catch { return; }
  if (d.error) return toast(d.error);
  if (d.type === 'file') { showMedia(path); return; }
  expPath = d.path; $('expPath').textContent = shortCwd(d.path);
  $('expJumpInput').value = d.path;
  const list = $('expList'); list.innerHTML = '';
  for (const e of d.entries) {
    const row = document.createElement('div'); row.className = 'row';
    const full = (d.path.endsWith('/') ? d.path : d.path + '/') + e.name;
    row.innerHTML = `<span class="ic">${e.dir ? ICONS.fold : ICONS.file}</span><span class="nm"></span>`;
    row.querySelector('.nm').textContent = e.name;
    if (e.dir) { row.onclick = () => browseExp(full); }
    else {
      row.onclick = () => showMedia(full);
      const at = document.createElement('span'); at.className = 'at'; at.innerHTML = ICONS.at;
      at.onclick = (ev) => { ev.stopPropagation(); insertRef(full); }; row.appendChild(at);
    }
    list.appendChild(row);
  }
}

/* ---------- tool detail + media viewer ---------- */
function codeBlock(text, cls) { const p = document.createElement('pre'); p.className = 'codeblk' + (cls ? ' ' + cls : ''); p.textContent = text == null ? '' : String(text); return p; }
function diffView(oldS, newS) {
  const w = document.createElement('pre'); w.className = 'diff';
  (oldS || '').split('\n').forEach((l) => { const d = document.createElement('div'); d.className = 'del'; d.textContent = '- ' + l; w.appendChild(d); });
  (newS || '').split('\n').forEach((l) => { const d = document.createElement('div'); d.className = 'add'; d.textContent = '+ ' + l; w.appendChild(d); });
  return w;
}
function openFileBtn(path) {
  const b = document.createElement('button'); b.className = 'openfile'; b.innerHTML = `${ICONS.file}<span></span>`;
  b.querySelector('span').textContent = 'Open ' + path.split('/').pop();
  b.onclick = () => { closeSheet(); openFile(path); };
  return b;
}
const isImg = (p) => !!p && MEDIA.img.includes((p.split('.').pop() || '').toLowerCase());
function openToolDetail(name, data) {
  const inner = $('sheetInner'); inner.innerHTML = `<h3>${esc(name)}</h3>`;
  const inp = data.input || {};
  const fp = inp.file_path;
  if (fp && isImg(fp)) {                          // image → render directly in the sheet
    const im = document.createElement('img'); im.className = 'mediaimg detailimg'; im.src = rawUrl(fp); im.style.cursor = 'zoom-in'; im.onclick = () => window.openImageLightbox([rawUrl(fp)], 0); inner.appendChild(im);
    inner.appendChild(openFileBtn(fp));           // still open full / @mention
  } else if (name === 'Edit' && inp.old_string != null) { if (fp) inner.appendChild(openFileBtn(fp)); inner.appendChild(diffView(inp.old_string, inp.new_string)); }
  else if (name === 'Write') { if (fp) inner.appendChild(openFileBtn(fp)); inner.appendChild(codeBlock(inp.content || '')); }
  else if (name === 'Read') { if (fp) inner.appendChild(openFileBtn(fp)); if (data.result) inner.appendChild(codeBlock(data.result, 'out')); }
  else if (name === 'Bash') { inner.appendChild(codeBlock('$ ' + (inp.command || ''))); if (data.result) inner.appendChild(codeBlock(data.result, 'out')); }
  else { inner.appendChild(codeBlock(JSON.stringify(inp, null, 2))); if (data.result) inner.appendChild(codeBlock(data.result, 'out')); }
  showSheet();
}
const MEDIA = { img: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic'], audio: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'], video: ['mp4', 'mov', 'webm', 'm4v', 'mkv'] };
const SPREADSHEET_EXTS = ['xls', 'xlsx', 'xlsm', 'xlsb', 'ods'];
const SPREADSHEET_MAX_BYTES = 20 * 1024 * 1024;
const DOCX_MAX_BYTES = 30 * 1024 * 1024;
let spreadsheetWorker = null;
let pdfJsPromise = null;
let pdfRenderRun = 0;
let pdfRenderCleanup = null;
let docxRendererPromise = null;
let docxRenderRun = 0;
let docxRenderCleanup = null;
const rawUrl = (p) => '/api/raw?path=' + encodeURIComponent(expandBoxPath(p)) + '&token=' + encodeURIComponent(TOKEN);
function loadDocxRenderer() {
  if (window.BoxDocxRenderer) return Promise.resolve(window.BoxDocxRenderer);
  if (!docxRendererPromise) {
    docxRendererPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/docx-renderer.bundle.js';
      script.async = true;
      script.onload = () => window.BoxDocxRenderer
        ? resolve(window.BoxDocxRenderer)
        : reject(new Error('Word preview engine did not initialize'));
      script.onerror = () => reject(new Error('Could not load the Word preview engine'));
      document.head.appendChild(script);
    }).catch((error) => {
      docxRendererPromise = null;
      throw error;
    });
  }
  return docxRendererPromise;
}
function cancelDocxRender() {
  docxRenderRun++;
  const cleanup = docxRenderCleanup;
  docxRenderCleanup = null;
  if (cleanup) cleanup();
}
function docxFallback(body, sourceUrl, filename, message, onDownload) {
  body.classList.remove('docxBody');
  body.innerHTML = '';
  const panel = document.createElement('div'); panel.className = 'binaryFilePanel';
  const badge = document.createElement('div'); badge.className = 'binaryFileBadge'; badge.textContent = 'DOCX';
  const name = document.createElement('strong'); name.textContent = filename;
  const note = document.createElement('p'); note.textContent = message;
  const dl = document.createElement('button'); dl.className = 'binaryFileDownload';
  dl.innerHTML = `${ICONS['arrow-down']}<span>Download original</span>`;
  dl.onclick = () => {
    if (onDownload) return onDownload();
    const a = document.createElement('a');
    a.href = sourceUrl + (sourceUrl.includes('?') ? '&' : '?') + 'dl=1';
    a.download = filename;
    a.click();
  };
  panel.append(badge, name, note, dl); body.appendChild(panel);
}
async function renderDocxPreview(body, sourceUrl, filename, onDownload) {
  const run = ++docxRenderRun;
  body.classList.add('docxBody');
  body.innerHTML = '<div class="docxLoading" role="status"><span class="loading"><span></span><span></span><span></span></span><strong>Rendering the original Word layout…</strong></div>';
  let cleanup = null;
  try {
    const [renderer, response] = await Promise.all([loadDocxRenderer(), fetch(sourceUrl)]);
    if (run !== docxRenderRun) return;
    if (!response.ok) throw new Error('Could not read this Word document');
    const announcedSize = Number(response.headers.get('content-length') || 0);
    if (announcedSize > DOCX_MAX_BYTES) {
      return docxFallback(body, sourceUrl, filename, `This document is ${fmtBytes(announcedSize)}. Preview supports Word files up to ${fmtBytes(DOCX_MAX_BYTES)}; the original is unchanged and available to download.`, onDownload);
    }
    const buffer = await response.arrayBuffer();
    if (run !== docxRenderRun) return;
    if (buffer.byteLength > DOCX_MAX_BYTES) {
      return docxFallback(body, sourceUrl, filename, `This document is ${fmtBytes(buffer.byteLength)}. Preview supports Word files up to ${fmtBytes(DOCX_MAX_BYTES)}; the original is unchanged and available to download.`, onDownload);
    }

    // Word caches automatic pagination in lastRenderedPageBreak markers. Those
    // markers are often stale after editing and can create nearly blank pages in
    // browser renderers, so remove them from the preview copy only. The original
    // DOCX bytes remain untouched for download.
    const previewBytes = renderer.stripCachedDocxPageBreaks(new Uint8Array(buffer));
    const styleHost = document.createElement('div'); styleHost.hidden = true;
    const target = document.createElement('div'); target.className = 'docxPreview';
    body.innerHTML = ''; body.append(styleHost, target);
    const result = await renderer.render(previewBytes, target, styleHost, {
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      ignoreHeight: false,
      ignoreTableWrap: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
    });
    cleanup = () => { try { result?.dispose?.(); } catch {} };
    if (run !== docxRenderRun) { cleanup(); return; }
    docxRenderCleanup = cleanup;
  } catch (error) {
    if (run !== docxRenderRun) return;
    console.warn('Word document preview failed', error);
    if (cleanup) cleanup();
    docxFallback(body, sourceUrl, filename, 'We couldn’t display this Word document. The original file is unchanged and still available to download.', onDownload);
  }
}
function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import('/vendor/pdfjs/pdf.mjs').then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
      return pdfjs;
    }).catch((error) => {
      pdfJsPromise = null;
      throw error;
    });
  }
  return pdfJsPromise;
}
function renderNativePdfFallback(body, path) {
  body.innerHTML = '';
  const f = document.createElement('iframe'); f.className = 'mediael pdfframe'; f.title = path.split('/').pop();
  f.src = rawUrl(path) + '#view=FitH'; body.appendChild(f);
  const bar = document.createElement('div'); bar.className = 'pdfFallbackBar';
  const open = document.createElement('button'); open.className = 'filePreviewBtn'; open.textContent = 'Open PDF in browser';
  open.onclick = () => {
    const a = document.createElement('a');
    a.href = rawUrl(path);
    a.target = '_blank';
    a.rel = 'noopener';
    a.click();
  };
  const save = document.createElement('button'); save.className = 'filePreviewBtn'; save.textContent = 'Save / Share PDF';
  save.onclick = () => downloadFile(path, path.split('/').pop());
  bar.append(open, save); body.appendChild(bar);
}
function cancelPdfRender() {
  pdfRenderRun++;
  const cleanup = pdfRenderCleanup;
  pdfRenderCleanup = null;
  if (cleanup) cleanup();
}
async function renderMobilePdf(body, path) {
  const run = ++pdfRenderRun;
  body.innerHTML = '<div class="pdfLoading" role="status">Loading PDF…</div>';
  let documentTask = null;
  let pdf = null;
  let renderOwned = false;
  try {
    const pdfjs = await loadPdfJs();
    if (run !== pdfRenderRun) return;
    documentTask = pdfjs.getDocument({ url: rawUrl(path) });
    pdf = await documentTask.promise;
    if (run !== pdfRenderRun) return;

    const pages = document.createElement('div'); pages.className = 'pdfPages';
    pages.setAttribute('aria-label', `${pdf.numPages} page PDF`);
    body.innerHTML = '';
    body.appendChild(pages);
    await new Promise((resolve) => requestAnimationFrame(resolve));

    let availableWidth = Math.max(1, (pages.clientWidth || body.clientWidth || window.innerWidth) - 24);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
    const records = [];
    const pageGap = 14;
    const pagePadding = 12;
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      if (run !== pdfRenderRun) return;
      const page = await pdf.getPage(pageNumber);
      const baseViewport = page.getViewport({ scale: 1 });
      const cssScale = availableWidth / baseViewport.width;
      const cssViewport = baseViewport.clone({ scale: cssScale });
      records.push({
        page: null, pageNumber, baseViewport, cssScale,
        width: Math.floor(cssViewport.width), height: Math.floor(cssViewport.height), top: 0,
        wrap: null, label: null, canvas: null, renderTask: null,
        generation: 0, near: false, queued: false,
      });
      try { page.cleanup(); } catch {}
    }

    if (run !== pdfRenderRun) return;
    let stopped = false;
    let active = null;
    const queue = [];

    const layoutRecords = () => {
      let top = pagePadding;
      records.forEach((record) => {
        record.cssScale = availableWidth / record.baseViewport.width;
        const viewport = record.baseViewport.clone({ scale: record.cssScale });
        record.width = Math.floor(viewport.width);
        record.height = Math.floor(viewport.height);
        record.top = top;
        top += record.height + pageGap;
        if (record.wrap) {
          record.wrap.style.top = `${record.top}px`;
          record.wrap.style.width = `${record.width}px`;
          record.wrap.style.height = `${record.height}px`;
        }
      });
      pages.style.height = `${Math.max(1, top - pageGap + pagePadding)}px`;
    };
    const mount = (record) => {
      if (record.wrap) return;
      const wrap = document.createElement('section'); wrap.className = 'pdfPage';
      wrap.setAttribute('aria-label', `Page ${record.pageNumber} of ${pdf.numPages}`);
      wrap.dataset.pdfPageNumber = String(record.pageNumber);
      wrap.style.top = `${record.top}px`;
      wrap.style.width = `${record.width}px`;
      wrap.style.height = `${record.height}px`;
      const label = document.createElement('div'); label.className = 'pdfPageLabel';
      label.textContent = `${record.pageNumber} / ${pdf.numPages}`;
      wrap.appendChild(label); pages.appendChild(wrap);
      record.wrap = wrap;
      record.label = label;
    };

    const release = (record, unmount = false) => {
      record.generation++;
      record.queued = false;
      if (record.renderTask) {
        try { record.renderTask.cancel(); } catch {}
        record.renderTask = null;
      }
      if (record.canvas) {
        record.canvas.width = 1;
        record.canvas.height = 1;
        record.canvas.remove();
        record.canvas = null;
      }
      record.wrap?.classList.remove('rendering', 'rendered');
      try { record.page?.cleanup(); } catch {}
      record.page = null;
      if (unmount && record.wrap) {
        record.wrap.remove();
        record.wrap = null;
        record.label = null;
      }
    };
    const pump = async () => {
      if (stopped || active) return;
      let record = queue.shift();
      while (record && (!record.queued || !record.near || record.canvas || !record.wrap)) {
        record.queued = false;
        record = queue.shift();
      }
      if (!record) return;
      record.queued = false;
      active = record;
      const generation = ++record.generation;
      try {
        if (!record.page) {
          const page = await pdf.getPage(record.pageNumber);
          if (stopped || run !== pdfRenderRun || generation !== record.generation || !record.near) {
            try { page.cleanup(); } catch {}
            return;
          }
          record.page = page;
          record.wrap.dataset.pdfLoaded = 'true';
        }
        const renderViewport = record.page.getViewport({ scale: record.cssScale * pixelRatio });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(renderViewport.width);
        canvas.height = Math.ceil(renderViewport.height);
        canvas.style.width = record.wrap.style.width;
        canvas.style.height = record.wrap.style.height;
        record.canvas = canvas;
        record.wrap.insertBefore(canvas, record.label);
        record.wrap.classList.add('rendering');
        const task = record.page.render({ canvasContext: canvas.getContext('2d'), viewport: renderViewport });
        record.renderTask = task;
        await task.promise;
        if (!stopped && run === pdfRenderRun && generation === record.generation && record.near) {
          record.wrap.classList.remove('rendering');
          record.wrap.classList.add('rendered');
        } else if (generation === record.generation) {
          release(record);
        }
      } catch (error) {
        if (!stopped && error?.name !== 'RenderingCancelledException') console.warn(`PDF page ${record.pageNumber} failed to render`, error);
        if (generation === record.generation) release(record);
      } finally {
        if (record.renderTask) record.renderTask = null;
        try { record.page?.cleanup(); } catch {}
        record.page = null;
        active = null;
        pump();
      }
    };
    const enqueue = (record) => {
      if (stopped || !record.near || record.canvas || record.queued) return;
      record.queued = true;
      queue.push(record);
      pump();
    };
    const setNear = (record, near) => {
      record.near = near;
      if (near) {
        mount(record);
        enqueue(record);
      } else release(record, true);
    };

    let visibleFrame = 0;
    const checkVisible = () => {
      visibleFrame = 0;
      const margin = body.clientHeight * 1.25;
      const start = body.scrollTop - margin;
      const end = body.scrollTop + body.clientHeight + margin;
      records.forEach((record) => setNear(record, record.top + record.height >= start && record.top <= end));
    };
    const scheduleVisible = () => {
      if (!visibleFrame) visibleFrame = requestAnimationFrame(checkVisible);
    };
    body.addEventListener('scroll', scheduleVisible, { passive: true });

    let resizeFrame = 0;
    const relayout = () => {
      resizeFrame = 0;
      const nextWidth = Math.max(1, (pages.clientWidth || body.clientWidth || window.innerWidth) - 24);
      if (Math.abs(nextWidth - availableWidth) < 1) return;
      const scrollRatio = body.scrollTop / Math.max(1, body.scrollHeight - body.clientHeight);
      availableWidth = nextWidth;
      records.forEach((record) => release(record));
      layoutRecords();
      body.scrollTop = scrollRatio * Math.max(0, body.scrollHeight - body.clientHeight);
      scheduleVisible();
    };
    const scheduleRelayout = () => {
      if (!resizeFrame) resizeFrame = requestAnimationFrame(relayout);
    };
    window.addEventListener('resize', scheduleRelayout, { passive: true });

    layoutRecords();
    scheduleVisible();

    pdfRenderCleanup = () => {
      stopped = true;
      body.removeEventListener('scroll', scheduleVisible);
      if (visibleFrame) cancelAnimationFrame(visibleFrame);
      window.removeEventListener('resize', scheduleRelayout);
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      queue.length = 0;
      records.forEach(release);
      pdf.destroy().catch(() => {});
    };
    renderOwned = true;
  } catch (error) {
    if (run !== pdfRenderRun) return;
    console.warn('PDF page rendering failed; using native fallback', error);
    renderNativePdfFallback(body, path);
  } finally {
    if (!renderOwned) {
      if (pdf) await pdf.destroy().catch(() => {});
      else if (documentTask) await documentTask.destroy().catch(() => {});
    }
  }
}
function openFile(path) { $('explorer').classList.remove('hidden'); paintIcons($('explorer')); showMedia(path); }
function showMedia(path) {
  cancelPdfRender();
  cancelDocxRender();
  if (spreadsheetWorker) { spreadsheetWorker.terminate(); spreadsheetWorker = null; }
  path = normalizeJumpPath(path);
  $('expList').classList.add('hidden'); $('expReader').classList.remove('hidden'); paintIcons($('expReader'));
  $('readerName').textContent = path.split('/').pop();
  $('expPath').textContent = shortCwd(path);
  $('expJumpInput').value = path;
  $('readerAt').onclick = () => insertRef(path);
  $('readerDownload').onclick = () => downloadFile(path, path.split('/').pop());
  const ext = (path.split('.').pop() || '').toLowerCase();
  const body = $('readerBody'); body.innerHTML = ''; body.classList.remove('astext', 'spreadsheetBody', 'docxBody');
  if (MEDIA.img.includes(ext)) { const im = document.createElement('img'); im.className = 'mediaimg'; im.src = rawUrl(path); body.appendChild(im); }
  else if (MEDIA.audio.includes(ext)) { const a = document.createElement('audio'); a.controls = true; a.src = rawUrl(path); a.className = 'mediael'; body.appendChild(a); }
  else if (MEDIA.video.includes(ext)) { const v = document.createElement('video'); v.controls = true; v.playsInline = true; v.src = rawUrl(path); v.className = 'mediael'; body.appendChild(v); }
  else if (ext === 'pdf') {
    // iOS only exposes the first page of an embedded PDF. Render each page into
    // the existing scrollable reader there; desktop keeps its native PDF viewer.
    if (isMobileFileClient()) renderMobilePdf(body, path);
    else renderNativePdfFallback(body, path);
  }
  else if (ext === 'docx') renderDocxPreview(body, rawUrl(path), path.split('/').pop(), () => downloadFile(path, path.split('/').pop()));
  else if (SPREADSHEET_EXTS.includes(ext)) renderSpreadsheetPreview(body, path);
  else if (isTextPreviewExt(ext)) {
    body.classList.add('astext'); body.textContent = 'Loading…';
    api('/api/fs?path=' + encodeURIComponent(path)).then((r) => r.json()).then((d) => {
      if (d.error) { body.textContent = d.error; return; }
      if (d.tooBig) {
        if (['html', 'htm'].includes(ext)) renderHtmlContent(body, '', path);
        else body.textContent = `(too large to preview: ${d.size} bytes)`;
        return;
      }
      const content = d.content != null ? d.content : '(binary file)';
      if (['html', 'htm'].includes(ext)) { renderHtmlContent(body, content, path); }
      else if (['md', 'markdown'].includes(ext)) { body.classList.remove('astext'); body.innerHTML = `<div class="mdview"></div>`; body.firstChild.innerHTML = md(content); }
      else {
        body.classList.remove('astext');
        const lang = EXT_LANG[ext];
        body.innerHTML = `<pre class="hl"><code></code></pre>`;
        const code = body.querySelector('code'); code.textContent = content;
        if (lang) code.className = 'language-' + lang;
        if (window.hljs) { try { window.hljs.highlightElement(code); } catch {} }
      }
    }).catch(() => { body.textContent = '(cannot read)'; });
  }
  else {
    // Office files and other binary artifacts turn into mojibake when read as UTF-8.
    // Give them a useful landing screen with an explicit download action instead.
    const fname = path.split('/').pop() || 'file';
    const panel = document.createElement('div'); panel.className = 'binaryFilePanel';
    const badge = document.createElement('div'); badge.className = 'binaryFileBadge'; badge.textContent = ext ? ext.toUpperCase() : 'FILE';
    const name = document.createElement('strong'); name.textContent = fname;
    const size = document.createElement('span'); size.className = 'fileCardSize';
    const note = document.createElement('p');
    note.textContent = ['xls', 'xlsx', 'xlsm', 'ods'].includes(ext)
      ? 'Spreadsheet preview isn’t supported in Box. Download the workbook to open it.'
      : 'Preview isn’t available for this file type. Download the file to open it.';
    const dl = document.createElement('button'); dl.className = 'binaryFileDownload';
    dl.innerHTML = `${ICONS['arrow-down']}<span>Download</span>`;
    dl.onclick = () => downloadFile(path, fname);
    panel.append(badge, name, size, note, dl);
    body.appendChild(panel);
    fillFileSize(size, path);
  }
}
function spreadsheetColumnName(index) {
  let n = Number(index) + 1, out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); }
  return out;
}
function spreadsheetFallback(body, path, message) {
  body.innerHTML = '';
  const panel = document.createElement('div'); panel.className = 'binaryFilePanel';
  const badge = document.createElement('div'); badge.className = 'binaryFileBadge'; badge.textContent = 'XLSX';
  const note = document.createElement('p'); note.textContent = message;
  const dl = document.createElement('button'); dl.className = 'binaryFileDownload'; dl.innerHTML = `${ICONS['arrow-down']}<span>Download</span>`;
  dl.onclick = () => downloadFile(path, path.split('/').pop());
  panel.append(badge, note, dl); body.appendChild(panel);
}
async function renderSpreadsheetPreview(body, path) {
  body.classList.add('spreadsheetBody');
  body.innerHTML = '<div class="sheetLoading"><span class="loading"><span></span><span></span><span></span></span><strong>Opening workbook…</strong></div>';
  try {
    const response = await fetch(rawFileUrl(path));
    if (!response.ok) throw new Error('Could not read workbook');
    const announcedSize = Number(response.headers.get('content-length') || 0);
    if (announcedSize > SPREADSHEET_MAX_BYTES) return spreadsheetFallback(body, path, `This workbook is ${fmtBytes(announcedSize)}. Preview supports files up to ${fmtBytes(SPREADSHEET_MAX_BYTES)}; download it to open the full file.`);
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > SPREADSHEET_MAX_BYTES) return spreadsheetFallback(body, path, `This workbook is ${fmtBytes(buffer.byteLength)}. Preview supports files up to ${fmtBytes(SPREADSHEET_MAX_BYTES)}; download it to open the full file.`);
    const worker = new Worker('/xlsx-worker.js'); spreadsheetWorker = worker;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { worker.terminate(); reject(new Error('Preview took too long')); }, 20000);
      worker.onmessage = (event) => { clearTimeout(timer); resolve(event.data); };
      worker.onerror = () => { clearTimeout(timer); reject(new Error('Could not parse workbook')); };
      worker.postMessage({ buffer, maxRows: 250, maxCols: 50, maxSheets: 20 }, [buffer]);
    });
    worker.terminate(); if (spreadsheetWorker === worker) spreadsheetWorker = null;
    if (!result || !result.ok) throw new Error((result && result.error) || 'Could not parse workbook');
    renderSpreadsheetSheets(body, result);
  } catch (error) {
    spreadsheetFallback(body, path, `${String((error && error.message) || error || 'Could not preview workbook')}. Download the workbook to open it.`);
  }
}
function renderSpreadsheetSheets(body, workbook) {
  body.innerHTML = '';
  const wrap = document.createElement('div'); wrap.className = 'spreadsheetPreview';
  const tabs = document.createElement('div'); tabs.className = 'sheetTabs';
  const viewport = document.createElement('div'); viewport.className = 'sheetViewport';
  const foot = document.createElement('div'); foot.className = 'sheetFoot';
  wrap.append(tabs, viewport, foot); body.appendChild(wrap);
  const sheets = workbook.sheets || [];
  if (!sheets.length) { viewport.innerHTML = '<div class="sheetEmpty">This workbook has no visible cells.</div>'; return; }
  const draw = (index) => {
    const sheet = sheets[index];
    tabs.querySelectorAll('button').forEach((button, i) => button.classList.toggle('on', i === index));
    viewport.innerHTML = '';
    const table = document.createElement('table'); table.className = 'sheetTable';
    const head = document.createElement('thead'); const headRow = document.createElement('tr');
    const corner = document.createElement('th'); corner.className = 'sheetCorner'; headRow.appendChild(corner);
    const shownCols = Math.max(1, Math.min(50, sheet.totalCols || Math.max(0, ...(sheet.rows || []).map((row) => row.length))));
    for (let c = 0; c < shownCols; c++) { const th = document.createElement('th'); th.textContent = spreadsheetColumnName((sheet.startCol || 0) + c); headRow.appendChild(th); }
    head.appendChild(headRow); table.appendChild(head);
    const tbody = document.createElement('tbody');
    for (let r = 0; r < (sheet.rows || []).length; r++) {
      const tr = document.createElement('tr'); const rowNum = document.createElement('th'); rowNum.textContent = String((sheet.startRow || 0) + r + 1); tr.appendChild(rowNum);
      for (let c = 0; c < shownCols; c++) { const td = document.createElement('td'); const value = sheet.rows[r] && sheet.rows[r][c]; td.textContent = value == null ? '' : String(value); tr.appendChild(td); }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody); viewport.appendChild(table);
    const notes = [`${sheet.totalRows.toLocaleString()} rows × ${sheet.totalCols.toLocaleString()} columns`, 'read-only'];
    if (sheet.truncated) notes.push('showing first 250 rows × 50 columns');
    if (workbook.sheetsTruncated) notes.push(`showing 20 of ${workbook.totalSheets} sheets`);
    foot.textContent = notes.join(' · ');
    viewport.scrollTo(0, 0);
  };
  sheets.forEach((sheet, index) => { const button = document.createElement('button'); button.textContent = sheet.name || `Sheet ${index + 1}`; button.onclick = () => draw(index); tabs.appendChild(button); });
  draw(0);
}
function isTextPreviewExt(ext) {
  return !ext || ['txt', 'text', 'log', 'csv', 'tsv', 'md', 'markdown'].includes(ext) || Object.prototype.hasOwnProperty.call(EXT_LANG, ext);
}
function renderHtmlContent(body, content, path = '') {
  body.classList.remove('astext');
  body.innerHTML = `<div class="htmlbar"><button class="htmltab on">Preview</button><button class="htmltab">Source</button></div><div class="htmlhost"></div>`;
  const host = body.querySelector('.htmlhost');
  const tabs = body.querySelectorAll('.htmltab');
  const preview = () => { host.innerHTML = ''; const f = document.createElement('iframe'); f.className = 'htmlframe'; f.setAttribute('sandbox', 'allow-scripts allow-popups allow-forms allow-modals'); if (path) f.src = rawUrl(path); else f.srcdoc = content; host.appendChild(f); };
  const source = () => { host.innerHTML = '<pre class="hl"><code class="language-xml"></code></pre>'; const c = host.querySelector('code'); c.textContent = content || '(source too large to preview)'; if (window.hljs) { try { hljs.highlightElement(c); } catch {} } };
  tabs[0].onclick = () => { tabs[0].classList.add('on'); tabs[1].classList.remove('on'); preview(); };
  tabs[1].onclick = () => { tabs[1].classList.add('on'); tabs[0].classList.remove('on'); source(); };
  preview();
}
const EXT_LANG = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cs: 'csharp', php: 'php', swift: 'swift', kt: 'kotlin', sh: 'bash', bash: 'bash', zsh: 'bash', json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', html: 'xml', xml: 'xml', css: 'css', scss: 'scss', sql: 'sql', mjs2: 'javascript', vue: 'xml', dockerfile: 'dockerfile', makefile: 'makefile', diff: 'diff', patch: 'diff' };
function insertRef(path) {
  const t = $('input'); t.value += (t.value && !t.value.endsWith(' ') ? ' ' : '') + '@' + path + ' ';
  autoGrow(); updateSend(); $('explorer').classList.add('hidden'); toast('✓ @' + path.split('/').pop());
}

/* ---------- sheet ---------- */
function openSheet(title, rows) {
  const active = document.activeElement;
  if (active && active.id === 'input') active.blur();
  const inner = $('sheetInner'); inner.innerHTML = title ? `<h3>${esc(title)}</h3>` : '';
  for (const r of rows) { const el = document.createElement(r.button ? 'button' : 'div'); el.className = 'sheetRow' + (r.sel ? ' sel' : ''); el.innerHTML = `<span class="ic">${r.ic || ''}</span><div><div>${esc(r.label)}</div>${r.desc ? `<div class="muted" style="font-size:12.5px">${esc(r.desc)}</div>` : ''}</div>`; el.onclick = () => { closeSheet(); r.fn(); }; inner.appendChild(el); }
  showSheet();
}
/* ---------- one-time password / key requests (bin/box-secret) ---------- */
const secretRequests = new Map();
function secretCardBody(id) {
  const r = secretRequests.get(id) || { status: 'loading' };
  const state = { loading: 'Loading…', saved: 'Saved', expired: 'Expired', missing: 'Unavailable' }[r.status];
  return `<span class="secretIcon" aria-hidden="true">${ICONS.key}</span>` +
    `<span class="secretText"><span class="secretLabel">${esc(r.label || 'Private value')}</span>${r.destination ? `<span class="secretDest">${esc(r.destination)}</span>` : ''}</span>` +
    (state ? `<span class="secretState ${r.status}" role="status">${state}</span>` : `<button type="button" class="secretOpen" aria-label="Enter ${mdAttr(r.label)}">Enter</button>`);
}
function secretCard(id) {
  if (!secretRequests.has(id)) { secretRequests.set(id, { status: 'loading' }); loadSecretRequest(id); }
  return `<span class="secretCard" data-secret="${id}">${secretCardBody(id)}</span>`;
}
function setSecretRequest(id, r) {
  secretRequests.set(id, r);
  document.querySelectorAll(`.secretCard[data-secret="${id}"]`).forEach((el) => { el.innerHTML = secretCardBody(id); });
}
async function loadSecretRequest(id) {
  try {
    const r = await api(`/api/secret-requests/${id}`);
    setSecretRequest(id, r.ok ? await r.json() : { status: 'missing' });
  } catch { setSecretRequest(id, { status: 'missing' }); secretRequests.delete(id); }
  return secretRequests.get(id);
}
async function openSecretRequest(id) {
  const r = await loadSecretRequest(id);
  if (!r || r.status !== 'waiting') return toast({ saved: 'Already saved', expired: 'This request expired' }[r?.status] || 'This request is unavailable');
  if (document.activeElement?.id === 'input') document.activeElement.blur();
  const inner = $('sheetInner');
  // Not type="password": iPhones then treat the card as a login form, ask for a username and get in the way of saving.
  inner.innerHTML = `<h3>${esc(r.label)}</h3><p class="sheetText secretTo">${esc(r.destination)}${r.replace ? '<br>Replaces the current value' : ''}</p><div class="secretForm">` +
    r.fields.map((f, i) => `${r.fields.length > 1 ? `<label class="acctLbl" for="secret${i}">${esc(f.label)}</label>` : ''}<input id="secret${i}" aria-label="${mdAttr(f.label)}" class="acctInput secretInput${f.visible ? '' : ' masked'}" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" data-1p-ignore data-lpignore="true">`).join('') +
    `<label class="secretShow"><input type="checkbox"> Show</label><p class="err secretErr" role="alert"></p><button type="button" class="btn primary secretSave">Save</button></div>`;
  const inputs = [...inner.querySelectorAll('.secretInput')], error = inner.querySelector('.secretErr'), save = inner.querySelector('.secretSave');
  inner.querySelector('.secretShow input').onchange = (e) => inputs.forEach((el, i) => el.classList.toggle('masked', !r.fields[i].visible && !e.target.checked));
  const submit = async () => {
    if (save.disabled) return;
    const empty = inputs.find((el) => !el.value.trim());
    if (empty) { error.textContent = `${r.fields[inputs.indexOf(empty)].label} is empty`; empty.focus(); return; }
    save.disabled = true; save.textContent = 'Saving…'; error.textContent = '';
    try {
      const response = await api(`/api/secret-requests/${id}`, { method: 'POST', body: JSON.stringify({ values: inputs.map((el) => el.value) }) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Not saved');
      inputs.forEach((el) => { el.value = ''; });
      setSecretRequest(id, data);
      if (save.isConnected) closeSheet();
      toast('Saved');
    } catch (e) { error.textContent = e instanceof TypeError ? 'No connection. Try again.' : String(e.message || e); }
    finally { save.disabled = false; save.textContent = 'Save'; }
  };
  save.onmousedown = (e) => e.preventDefault();   // keeps the keyboard, so nothing moves before the tap counts
  save.onclick = submit;
  inputs.forEach((el, i) => {
    el.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (inputs[i + 1]) inputs[i + 1].focus(); else submit(); } };
    // A single-line field silently joins pasted lines, which would corrupt a key file.
    el.onpaste = (e) => {
      const lines = /\S[^\S\n]*\r?\n\s*\S/.test(e.clipboardData?.getData('text') || '');
      if (lines) e.preventDefault();
      error.textContent = lines ? 'That has more than one line. Copy only the value.' : '';
    };
  });
  showSheet(); inputs[0].focus();
}
document.addEventListener('click', (e) => {
  const card = e.target.closest?.('.secretOpen')?.closest('.secretCard');
  if (card) openSecretRequest(card.dataset.secret);
});
let sheetDrag = null;
let pendingSheetHistory = null;
function setSheetDragOffset(y) {
  const sheet = $('sheet');
  const offset = Math.max(0, y || 0);
  sheet.style.setProperty('--sheet-y', offset + 'px');
  sheet.style.setProperty('--sheet-dim', Math.max(.12, .35 * (1 - Math.min(offset, 360) / 420)).toFixed(3));
}
function resetSheetDrag() {
  const sheet = $('sheet');
  sheet.classList.remove('dragging');
  setSheetDragOffset(0);
  sheetDrag = null;
}
function showSheet() {
  resetSheetDrag();
  const inner = $('sheetInner');
  if (inner) inner.scrollTop = 0;
  const sheet = $('sheet');
  const wasHidden = sheet.classList.contains('hidden');
  sheet.classList.remove('hidden');
  // Wire the sheet into history so browser Back dismisses it before leaving the page.
  // Reopening/replacing a sheet before its queued close settles reuses that entry.
  if (wasHidden) {
    pendingSheetHistory = null;
    try {
      const state = { ...(history.state || {}), _sheet: true };
      if (history.state && history.state._sheet) history.replaceState(state, '', routeUrl(state));
      else history.pushState(state, '', routeUrl(state));
    } catch {}
  }
}
function closeSheet({ fromHistory = false } = {}) {
  resetSheetDrag();
  $('sheet').classList.add('hidden');
  $('sheetInner').querySelectorAll('.secretInput').forEach((el) => { el.value = ''; });
  if (fromHistory || !(history.state && history.state._sheet)) return;
  // Give a click handler one microtask to navigate or open a replacement sheet. If
  // neither happens, actually pop this transient entry so Back never needs two taps.
  const token = {};
  pendingSheetHistory = token;
  queueMicrotask(() => {
    if (pendingSheetHistory !== token) return;
    pendingSheetHistory = null;
    try { history.back(); } catch {}
  });
}
$('sheet').onclick = (e) => {
  // A stray tap beside the sheet must not throw away a typed password.
  if (e.target === $('sheet') && ![...$('sheetInner').querySelectorAll('.secretInput')].some((el) => el.value)) closeSheet();
};
function onSheetTouchStart(e) {
  if ($('sheet').classList.contains('hidden') || e.touches.length !== 1) return;
  const inner = $('sheetInner');
  if (!inner || e.target.closest('input, textarea, select, button, a, iframe, audio, video')) return;
  const y = e.touches[0].clientY;
  sheetDrag = { startY: y, lastY: y, startAt: performance.now(), dragging: false, offset: 0 };
}
function onSheetTouchMove(e) {
  if (!sheetDrag || e.touches.length !== 1) return;
  const inner = $('sheetInner');
  if (!inner) return;
  const y = e.touches[0].clientY;
  const dy = y - sheetDrag.startY;
  sheetDrag.lastY = y;
  if (!sheetDrag.dragging) {
    if (dy <= 8 || inner.scrollTop > 0) return;
    sheetDrag.dragging = true;
    $('sheet').classList.add('dragging');
  }
  e.preventDefault();
  const resisted = dy > 320 ? 320 + ((dy - 320) * .25) : dy;
  sheetDrag.offset = Math.max(0, resisted);
  setSheetDragOffset(sheetDrag.offset);
}
function onSheetTouchEnd() {
  if (!sheetDrag) return;
  const inner = $('sheetInner');
  const dt = Math.max(1, performance.now() - sheetDrag.startAt);
  const velocity = (sheetDrag.lastY - sheetDrag.startY) / dt;
  const threshold = Math.min(150, Math.max(88, ((inner && inner.offsetHeight) || 0) * .24));
  const shouldClose = sheetDrag.dragging && (sheetDrag.offset > threshold || (velocity > .65 && sheetDrag.offset > 44));
  if (shouldClose) closeSheet();
  else resetSheetDrag();
}
$('sheetInner').addEventListener('touchstart', onSheetTouchStart, { passive: true });
$('sheetInner').addEventListener('touchmove', onSheetTouchMove, { passive: false });
$('sheetInner').addEventListener('touchend', onSheetTouchEnd);
$('sheetInner').addEventListener('touchcancel', resetSheetDrag);
// Desktop convenience: Escape dismisses the topmost transient surface (bottom sheet
// or the accounts overlay). The image lightbox owns its own Escape; the chat's
// attention overlay closes with Back (it's a history entry), so it's not handled here.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('sheet').classList.contains('hidden')) { e.preventDefault(); closeSheet(); return; }
  if ($('accountsOverlay') && !$('accountsOverlay').classList.contains('hidden')) { e.preventDefault(); closeAccounts(); return; }
});

/* ---------- desktop keyboard shortcuts ---------- */
// Only fire when you're NOT typing in a field and no modal is up. j/k (or ↑/↓) move
// through the session list, Enter opens the highlighted chat, "/" jumps to the chat
// composer, "?" shows the list. No-ops on touch devices (they never emit these keys).
let kbSel = -1;
const kbCards = () => [...$('sessionList').querySelectorAll('.sCard')];
function kbHighlight() {
  const cards = kbCards();
  cards.forEach((c, i) => c.classList.toggle('kbsel', i === kbSel));
  if (cards[kbSel]) cards[kbSel].scrollIntoView({ block: 'nearest' });
}
function kbMove(d) {
  const cards = kbCards(); if (!cards.length) return;
  kbSel = kbSel < 0 ? (d > 0 ? 0 : cards.length - 1) : Math.max(0, Math.min(cards.length - 1, kbSel + d));
  kbHighlight();
}
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if ((t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) || e.metaKey || e.ctrlKey || e.altKey) return;
  // don't hijack keys while a modal/overlay owns the screen
  if (!$('sheet').classList.contains('hidden') || !$('lightbox').classList.contains('hidden') ||
      ($('accountsOverlay') && !$('accountsOverlay').classList.contains('hidden'))) return;
  const onList = !$('sessions').classList.contains('hidden') || (isDesktopShell() && document.body.dataset.view !== 'login');
  const onChat = !$('chat').classList.contains('hidden');
  if (e.key === '/') { if (onChat && !attnMode) { e.preventDefault(); $('input').focus(); } return; }
  if (e.key === '?') { toast('Shortcuts: n new · b board · p pipelines · j/k move · Enter opens · / composer', 3800); return; }
  if (!onList) return;
  if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); kbMove(1); }
  else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); kbMove(-1); }
  else if (e.key === 'Enter') { const c = kbCards()[kbSel]; if (c) { e.preventDefault(); c.querySelector('.sCardFront').click(); } }
});

document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (!$('sheet').classList.contains('hidden') || !$('lightbox').classList.contains('hidden')) return;
  if (!TOKEN || document.body.dataset.view === 'login') return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!$('board').classList.contains('hidden')) boardSearchToggle();
    else sessSearchToggle();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') {
    e.preventDefault();
    $('newBtn').click();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key.toLowerCase() === 'n') { e.preventDefault(); $('newBtn').click(); }
  else if (e.key.toLowerCase() === 'b' && CFG.features && CFG.features.linear) { e.preventDefault(); openBoard(); }
  else if (e.key.toLowerCase() === 'p') { e.preventDefault(); openPipelines(); }
  else if (e.key.toLowerCase() === 'm' && isDesktopShell() && document.body.dataset.view !== 'sessions') { e.preventDefault(); toggleSidebarCollapsed(); }
  else if (e.key.toLowerCase() === 's') { e.preventDefault(); openSessions(curFilter || 'all'); }
});

/* ---------- Claude accounts (login / pool / failover) ---------- */
function closeAccounts() { $('accountsOverlay').classList.add('hidden'); }
$('accountsClose').onclick = closeAccounts;
$('accountsAdd').onclick = () => renderAddAccount();

async function openAccounts() {
  const ov = $('accountsOverlay'); ov.classList.remove('hidden'); paintIcons(ov);
  await renderAccountsList();
}

function acctBadge(a) {
  if (!a.usable) return '<span class="acctBadge warn">no creds</span>';
  if (a.cooling) {
    const mins = Math.max(0, Math.round((a.until - Date.now() / 1000) / 60));
    return `<span class="acctBadge cool">cooling ${mins < 90 ? mins + 'm' : (mins / 60).toFixed(1) + 'h'}</span>`;
  }
  return '<span class="acctBadge ok">available</span>';
}

// Live usage bar + a deep-link to manage/buy usage (payment is Anthropic-hosted).
function usageHtml(a, manage) {
  const url = a.type === 'apikey' ? manage.console : manage.subscription;
  const link = `<a class="acctUsageLink" target="_blank" rel="noopener" href="${esc(url)}">Manage / buy usage ↗</a>`;
  const u = a.utilization;
  if (a.type === 'apikey') return `<div class="acctUsage"><span class="muted">metered API key</span>${link}</div>`;
  if (!u || u.max == null) return `<div class="acctUsage"><span class="muted">usage: tap ↻ to load</span>${link}</div>`;
  const lvl = u.max >= 92 ? 'hi' : (u.max >= 70 ? 'mid' : 'lo');
  const parts = [];
  if (u.fiveHour != null) parts.push(`5h ${u.fiveHour}%`);
  if (u.sevenDay != null) parts.push(`7d ${u.sevenDay}%`);
  if (u.opus != null) parts.push(`opus ${u.opus}%`);
  const extra = u.extraUsageEnabled ? ' · extra usage on' : '';
  return `<div class="acctUsage">
    <div class="acctBar"><div class="acctBarFill ${lvl}" style="width:${Math.min(100, u.max)}%"></div></div>
    <div class="acctUsageMeta"><span>${parts.join(' · ') || (u.max + '%')}${extra}</span>${link}</div></div>`;
}

async function renderAccountsList() {
  const body = $('accountsBody'); body.innerHTML = '<div class="histLoader">Loading…</div>';
  let data;
  try { data = await (await api('/api/accounts')).json(); }
  catch { body.innerHTML = '<div class="histLoader">Failed to load accounts</div>'; return; }
  body.innerHTML = '';
  body.dataset.consoleKeysUrl = data.consoleKeysUrl || '';
  const manage = data.manageUsage || { subscription: 'https://claude.ai/settings/usage', console: 'https://console.anthropic.com/settings/billing' };
  if (!data.installed) {
    const n = document.createElement('div'); n.className = 'acctNote';
    n.innerHTML = 'Account pooling not activated — it needs an account broker on this box (set <code>CC_BROKER_JS</code>). Single account works fine without it.';
    body.appendChild(n);
  }
  const intro = document.createElement('div'); intro.className = 'acctIntro';
  intro.innerHTML = '<span>New sessions go to whichever account has headroom; one near its limit is skipped before it blocks.</span> <button id="acctRefreshUsage" class="chip small">↻ Usage</button>';
  body.appendChild(intro);
  intro.querySelector('#acctRefreshUsage').onclick = async (e) => {
    const b = e.target; b.disabled = true; b.textContent = '↻ …';
    try { await api('/api/accounts/refresh-usage', { method: 'POST' }); } catch {}
    renderAccountsList();
  };
  for (const a of (data.accounts || [])) {
    const card = document.createElement('div'); card.className = 'acctCard' + (a.primary ? ' primary' : '');
    card.innerHTML = `<div class="acctTop"><div class="acctName">${a.primary ? '★ ' : ''}${esc(a.label || a.id)} <span class="acctType">${a.type === 'apikey' ? 'API key' : 'subscription'}</span></div>${acctBadge(a)}</div>
      <div class="acctMeta">${esc(a.email || a.id)} · <span class="muted">${esc(a.configDir)}</span></div>
      ${usageHtml(a, manage)}
      <div class="acctActions"></div>`;
    const acts = card.querySelector('.acctActions');
    const btn = (label, fn, cls = '') => { const b = document.createElement('button'); b.className = 'chip small ' + cls; b.textContent = label; b.onclick = fn; acts.appendChild(b); };
    if (!a.primary && a.usable) btn('Make primary', () => acctAction('/api/accounts/primary', { id: a.id }, 'Primary set'));
    if (a.cooling) btn('Clear cooldown', () => acctAction('/api/accounts/clear', { id: a.id }, 'Cooldown cleared'));
    else if (a.usable) btn('Rest 90m', () => acctAction('/api/accounts/cooldown', { id: a.id, minutes: 90 }, 'Resting account'));
    if (a.type === 'oauth') btn('Re-auth', () => renderReAuth(a.id, a.label || a.id, a.email));
    if (a.id !== 'mine' && !a.primary) btn('Remove', () => { if (confirm(`Remove account "${a.label || a.id}"? (its credentials dir is left on disk)`)) acctAction('/api/accounts/remove', { id: a.id }, 'Removed'); }, 'danger');
    body.appendChild(card);
  }
  await renderProviders(body);
}

// Codex (OpenAI) + Gemini (Google): sign in with a SUBSCRIPTION or an API key — the same
// idea as the Claude accounts above, but each CLI is single-account (one credential file),
// so it's just "who am I signed in as / sign in / sign out", not a pool.
async function renderProviders(body) {
  let data;
  try { data = await (await api('/api/providers')).json(); } catch { return; }
  const meta = data.meta || {}, provs = data.providers || {};
  const sec = document.createElement('div'); sec.className = 'acctProviders';
  sec.innerHTML = '<div class="acctSectionHdr">Other agents</div>';
  body.appendChild(sec);
  for (const key of ['codex', 'gemini']) {
    const st = provs[key] || { mode: 'none' }, m = meta[key] || { label: key };
    const stateLabel = st.mode === 'subscription' ? `signed in${st.label ? ' · ' + st.label : ''}` : st.mode === 'apikey' ? 'API key set' : 'not signed in';
    const card = document.createElement('div'); card.className = 'acctCard';
    card.innerHTML = `<div class="acctTop"><div class="acctName">${esc(m.label)}</div><span class="acctBadge ${st.mode === 'none' ? 'warn' : 'ok'}">${esc(stateLabel)}</span></div><div class="acctActions"></div>`;
    const acts = card.querySelector('.acctActions');
    const btn = (label, fn, cls = '') => { const b = document.createElement('button'); b.className = 'chip small ' + cls; b.textContent = label; b.onclick = fn; acts.appendChild(b); };
    btn(st.mode === 'none' ? 'Sign in' : 'Change', () => renderProviderLogin(key, m, st));
    if (st.mode !== 'none') btn('Sign out', async () => {
      if (!confirm(`Sign ${m.label} out?`)) return;
      try { const j = await (await api('/api/providers/logout', { method: 'POST', body: JSON.stringify({ provider: key }) })).json(); if (j.error) return toast(j.error); toast('Signed out'); renderAccountsList(); }
      catch { toast('Failed'); }
    }, 'danger');
    sec.appendChild(card);
  }
}

function renderProviderLogin(provider, meta, status) {
  const body = $('accountsBody');
  const keysUrl = meta.keysUrl || '';
  const subLabel = provider === 'codex' ? 'Sign in with ChatGPT' : 'Sign in with Google';
  body.innerHTML = `<div class="acctForm">
    <div class="acctSectionHdr">${esc(meta.label)} login</div>
    <div class="acctTabs"><button class="acctTab sel" data-tab="sub">Subscription</button><button class="acctTab" data-tab="apikey">API key</button></div>
    <div id="pvPaneSub" class="acctPane">
      <div class="acctNote">Use your ${esc(meta.sub || 'subscription')} — flat-rate, usually cheaper than a metered API key.</div>
      <button id="pvSubStart" class="btn primary">${esc(subLabel)}</button>
      <div id="pvSubStep2" class="hidden">
        <a id="pvSubLink" class="acctLink" target="_blank" rel="noopener">Open sign-in ↗</a>
        <div id="pvCodeBox"></div>
      </div>
    </div>
    <div id="pvPaneApikey" class="acctPane hidden">
      <label class="acctLbl">API key<input id="pvKey" class="acctInput" type="password" placeholder="${provider === 'codex' ? 'sk-…' : 'AIza… (Google AI Studio key)'}" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <button id="pvKeyPaste" class="chip small acctPaste">📋 Paste from clipboard</button>
      ${keysUrl ? `<a class="acctLink" target="_blank" rel="noopener" href="${esc(keysUrl)}">Get an API key ↗</a>` : ''}
      <div class="acctNote">API-key auth bills per token (metered).</div>
      <button id="pvKeySave" class="btn primary">Save API key</button>
    </div>
    <button id="pvBack" class="chip small acctBack">← Back</button></div>`;
  body.querySelectorAll('.acctTab').forEach((t) => t.onclick = () => {
    body.querySelectorAll('.acctTab').forEach((x) => x.classList.toggle('sel', x === t));
    $('pvPaneSub').classList.toggle('hidden', t.dataset.tab !== 'sub');
    $('pvPaneApikey').classList.toggle('hidden', t.dataset.tab !== 'apikey');
  });
  $('pvBack').onclick = renderAccountsList;
  $('pvKeyPaste').onclick = async () => { try { const t = await navigator.clipboard.readText(); $('pvKey').value = (t || '').trim(); toast('Pasted ✓'); } catch { $('pvKey').focus(); toast('Long-press the field → Paste'); } };
  $('pvKeySave').onclick = async () => {
    const apiKey = $('pvKey').value.trim(); if (!apiKey) return toast('Paste an API key');
    const b = $('pvKeySave'); b.disabled = true; b.textContent = 'Saving…';
    try { const j = await (await api(`/api/providers/${provider}/apikey`, { method: 'POST', body: JSON.stringify({ apiKey }) })).json(); if (j.error) return toast(j.error); toast(j.validated ? 'API key saved & validated' : 'API key saved'); renderAccountsList(); }
    catch { toast('Save failed'); } finally { b.disabled = false; b.textContent = 'Save API key'; }
  };
  let flowId = null, pollTimer = null;
  $('pvSubStart').onclick = async () => {
    const b = $('pvSubStart'); b.disabled = true; b.textContent = 'Starting…';
    try {
      const ep = provider === 'codex' ? '/api/providers/codex/device/start' : '/api/providers/gemini/google/start';
      const j = await (await api(ep, { method: 'POST' })).json();
      if (j.error) { toast(j.error); return; }
      flowId = j.flowId; $('pvSubLink').href = j.url; $('pvSubStep2').classList.remove('hidden');
      const cb = $('pvCodeBox');
      if (provider === 'codex') {
        cb.innerHTML = `<div class="acctNote">1. Open the link.  2. Enter this code:</div><div class="pvCode">${esc(j.code || '')}</div><div class="acctNote">Then come back — this completes automatically.</div>`;
        pollTimer = setInterval(async () => {
          try {
            const p = await (await api('/api/providers/poll?flowId=' + encodeURIComponent(flowId))).json();
            if (p.status === 'success') { clearInterval(pollTimer); toast('Signed in' + (p.account ? ' · ' + p.account : '')); renderAccountsList(); }
            else if (p.status === 'error') { clearInterval(pollTimer); toast(p.error || 'Sign-in failed'); }
            else if (p.status === 'expired') { clearInterval(pollTimer); }
          } catch {}
        }, 2500);
      } else {
        cb.innerHTML = `<div class="acctNote">1. Open the link & sign in.  2. Copy the code Google gives you and paste it:</div>
          <button id="pvGPaste" class="btn primary">📋 Paste code from clipboard</button>
          <textarea id="pvGCode" class="acctInput acctCodeView" rows="2" readonly placeholder="pasted code shows here"></textarea>
          <button id="pvGComplete" class="btn primary">Complete sign-in</button>`;
        $('pvGPaste').onclick = async () => { try { const t = await navigator.clipboard.readText(); const el = $('pvGCode'); el.removeAttribute('readonly'); el.value = (t || '').trim(); el.setAttribute('readonly', ''); toast('Pasted ✓'); } catch { const el = $('pvGCode'); el.removeAttribute('readonly'); el.focus(); toast('Long-press → Paste'); } };
        $('pvGComplete').onclick = async () => {
          const code = $('pvGCode').value.trim(); if (!code) return toast('Paste the code first');
          const gb = $('pvGComplete'); gb.disabled = true; gb.textContent = 'Finishing…';
          try { const j2 = await (await api('/api/providers/gemini/google/complete', { method: 'POST', body: JSON.stringify({ flowId, code }) })).json(); if (j2.error) { toast(j2.error); return; } toast('Signed in'); renderAccountsList(); }
          catch { toast('Sign-in failed'); } finally { gb.disabled = false; gb.textContent = 'Complete sign-in'; }
        };
      }
      toast('Open the link to continue');
    } catch { toast('Failed to start'); }
    finally { b.disabled = false; b.textContent = subLabel; }
  };
}

async function acctAction(path, payload, okMsg) {
  try {
    const j = await (await api(path, { method: 'POST', body: JSON.stringify(payload) })).json();
    if (j.error) return toast(j.error);
    toast(okMsg); renderAccountsList();
  } catch { toast('Action failed'); }
}

// Move the CURRENT chat to another Claude account (transcript follows; it resumes there
// on your next message — the in-flight turn, if any, restarts).
async function openAccountSwitch() {
  if (!cur.id) return toast('Send a message first — no saved session yet');
  let data; try { data = await (await api('/api/accounts')).json(); } catch { return toast('Could not load accounts'); }
  const accts = (data.accounts || []).filter((a) => a.usable);
  if (accts.length < 2) return toast('Add a second account first (/login)');
  openSheet('Switch this chat to…', accts.map((a) => ({
    ic: a.primary ? '★' : '',
    label: a.label || a.id,
    desc: (a.email || a.id)
      + (a.utilization && a.utilization.max != null ? ` · ${a.utilization.max}% used` : '')
      + (a.cooling ? ' · cooling' : ''),
    fn: () => switchChatAccount(a.id, a.label || a.id),
  })));
}
async function switchChatAccount(accountId, label) {
  if (!cur.id) return toast('No saved session yet');
  toast('Switching…');
  try {
    const j = await (await api(`/api/sessions/${cur.id}/switch-account`, { method: 'POST', body: JSON.stringify({ accountId }) })).json();
    if (j.error) return toast(j.error);
    toast(`Moved to ${label} — your next message continues there`);
  } catch { toast('Switch failed'); }
}

function renderReAuth(accountId, label, email) {
  const body = $('accountsBody');
  body.innerHTML = `<div class="acctForm">
    <div class="acctSectionHdr">Re-authenticate "${esc(label)}"</div>
    <div class="acctNote">Your token for this account has expired. Get a fresh login link below — use a private window if you're signed in as a different account in your browser.</div>
    <button id="raStart" class="btn primary">Get login link</button>
    <div id="raStep2" class="hidden">
      <div class="acctNote">1. Open the link and sign in as <b>${esc(email || label)}</b>.<br>2. Copy the code it gives you and paste it below.</div>
      <a id="raLink" class="acctLink" target="_blank" rel="noopener">Open Claude login ↗</a>
      <div class="acctLbl">Paste the code (looks like <code>code#state</code>)</div>
      <button id="raPaste" class="btn primary">📋 Paste code from clipboard</button>
      <textarea id="raCode" class="acctInput acctCodeView" rows="3" readonly placeholder="pasted code shows here"></textarea>
      <button id="raComplete" class="btn primary">Complete re-auth</button>
    </div>
    <button id="raBack" class="chip small acctBack">← Back to accounts</button></div>`;
  $('raBack').onclick = renderAccountsList;
  const pasteCode = async () => {
    const el = $('raCode');
    try {
      const t = await navigator.clipboard.readText();
      if (!t || !t.trim()) return toast('Clipboard is empty — copy the code first');
      el.removeAttribute('readonly'); el.value = t.trim(); el.setAttribute('readonly', '');
      toast('Pasted ✓');
    } catch { el.removeAttribute('readonly'); el.focus(); toast('Long-press the field and tap Paste'); }
  };
  $('raPaste').onclick = pasteCode;
  let flowId = null;
  $('raStart').onclick = async () => {
    const b = $('raStart'); b.disabled = true; b.textContent = 'Getting link…';
    try {
      const j = await (await api('/api/accounts/reauth/start', { method: 'POST', body: JSON.stringify({ id: accountId }) })).json();
      if (j.error) return toast(j.error);
      flowId = j.flowId; $('raLink').href = j.url; $('raStep2').classList.remove('hidden');
      toast('Open the link, then paste the code back');
    } catch { toast('Failed to start re-auth'); }
    finally { b.disabled = false; b.textContent = 'Get login link'; }
  };
  $('raComplete').onclick = async () => {
    const code = $('raCode').value.trim(); if (!code) return toast('Paste the code first');
    if (!flowId) return toast('Start the re-auth first');
    const b = $('raComplete'); b.disabled = true; b.textContent = 'Finishing…';
    try {
      const j = await (await api('/api/accounts/reauth/complete', { method: 'POST', body: JSON.stringify({ flowId, code }) })).json();
      if (j.error) return toast(j.error);
      toast(`Re-authenticated${j.email ? ' as ' + j.email : ''}`);
      renderAccountsList();
    } catch { toast('Re-auth failed'); }
    finally { b.disabled = false; b.textContent = 'Complete re-auth'; }
  };
}

function renderAddAccount() {
  const body = $('accountsBody');
  const keysUrl = body.dataset.consoleKeysUrl || 'https://console.anthropic.com/settings/keys';
  body.innerHTML = `<div class="acctForm">
    <div class="acctTabs"><button class="acctTab sel" data-tab="oauth">Claude subscription</button><button class="acctTab" data-tab="apikey">API key</button></div>
    <div id="acctPaneOauth" class="acctPane">
      <label class="acctLbl">Account name<input id="oaName" class="acctInput" placeholder="e.g. friend" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <label class="acctLbl">Email <span class="muted">(optional — pre-fills the login)</span><input id="oaEmail" class="acctInput" placeholder="friend@example.com" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <button id="oaStart" class="btn primary">Get login link</button>
      <div id="oaStep2" class="hidden">
        <div class="acctNote">1. Open the link and sign in <b>as that account</b> — use a private/incognito window if you're already logged in as someone else.<br>2. Authorize, then copy the code it shows and paste it below.</div>
        <a id="oaLink" class="acctLink" target="_blank" rel="noopener">Open Claude login ↗</a>
        <div class="acctLbl">Paste the code (looks like <code>code#state</code>) — no typing needed</div>
        <button id="oaPaste" class="btn primary">📋 Paste code from clipboard</button>
        <textarea id="oaCode" class="acctInput acctCodeView" rows="3" readonly placeholder="your pasted code shows here"></textarea>
        <button id="oaComplete" class="btn primary">Complete login</button>
      </div>
    </div>
    <div id="acctPaneApikey" class="acctPane hidden">
      <label class="acctLbl">Account name<input id="akName" class="acctInput" placeholder="e.g. work-api" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <label class="acctLbl">API key<input id="akKey" class="acctInput" type="password" placeholder="sk-ant-…" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <button id="akPaste" class="chip small acctPaste">📋 Paste from clipboard</button>
      <a class="acctLink" target="_blank" rel="noopener" href="${esc(keysUrl)}">Create a key on the Anthropic Console ↗</a>
      <div class="acctNote">API-key accounts bill per token (metered), unlike a Max/Pro subscription.</div>
      <button id="akSave" class="btn primary">Save API key</button>
    </div>
    <button id="acctBack" class="chip small acctBack">← Back to accounts</button></div>`;
  body.querySelectorAll('.acctTab').forEach((t) => t.onclick = () => {
    body.querySelectorAll('.acctTab').forEach((x) => x.classList.toggle('sel', x === t));
    $('acctPaneOauth').classList.toggle('hidden', t.dataset.tab !== 'oauth');
    $('acctPaneApikey').classList.toggle('hidden', t.dataset.tab !== 'apikey');
  });
  $('acctBack').onclick = renderAccountsList;
  // Paste straight from the clipboard — no keyboard. The code field is readonly so
  // tapping it never raises the iOS keyboard; if the clipboard API is blocked we
  // un-lock the field and focus it so the user can long-press → Paste (keyboard only
  // as a last resort).
  const pasteInto = async (elId) => {
    const el = $(elId);
    try {
      const t = await navigator.clipboard.readText();
      if (!t || !t.trim()) return toast('Clipboard is empty — copy the code first');
      el.removeAttribute('readonly'); el.value = t.trim(); el.setAttribute('readonly', '');
      toast('Pasted ✓');
    } catch {
      el.removeAttribute('readonly'); el.focus();
      toast('Long-press the field and tap Paste');
    }
  };
  $('oaPaste').onclick = () => pasteInto('oaCode');
  $('akPaste').onclick = () => pasteInto('akKey');
  let flowId = null;
  $('oaStart').onclick = async () => {
    const id = $('oaName').value.trim(); if (!id) return toast('Enter an account name');
    const b = $('oaStart'); b.disabled = true; b.textContent = 'Getting link…';
    try {
      const j = await (await api('/api/accounts/oauth/start', { method: 'POST', body: JSON.stringify({ id, label: id, email: $('oaEmail').value.trim() }) })).json();
      if (j.error) return toast(j.error);
      flowId = j.flowId; $('oaLink').href = j.url; $('oaStep2').classList.remove('hidden');
      toast('Open the link, then paste the code back');
    } catch { toast('Failed to start login'); }
    finally { b.disabled = false; b.textContent = 'Get login link'; }
  };
  $('oaComplete').onclick = async () => {
    const code = $('oaCode').value.trim(); if (!code) return toast('Paste the code first');
    if (!flowId) return toast('Start the login first');
    const b = $('oaComplete'); b.disabled = true; b.textContent = 'Finishing…';
    try {
      const j = await (await api('/api/accounts/oauth/complete', { method: 'POST', body: JSON.stringify({ flowId, code }) })).json();
      if (j.error) return toast(j.error);
      const sub = j.subscriptionType ? j.subscriptionType.toUpperCase() : 'plan unknown';
      const action = j.reauthenticated ? 'Re-authenticated' : 'Logged in';
      toast(`${action}${j.email ? ' as ' + j.email : ''} · ${sub}`);
      if (j.subscriptionType && j.subscriptionType !== 'max') setTimeout(() => toast('Heads up: not a Max plan'), 1500);
      renderAccountsList();
    } catch { toast('Login failed'); }
    finally { b.disabled = false; b.textContent = 'Complete login'; }
  };
  $('akSave').onclick = async () => {
    const id = $('akName').value.trim(), apiKey = $('akKey').value.trim();
    if (!id) return toast('Enter an account name'); if (!apiKey) return toast('Paste an API key');
    const b = $('akSave'); b.disabled = true; b.textContent = 'Saving…';
    try {
      const j = await (await api('/api/accounts/apikey', { method: 'POST', body: JSON.stringify({ id, label: id, apiKey }) })).json();
      if (j.error) return toast(j.error);
      toast(j.validated ? 'API key saved & validated' : 'API key saved'); renderAccountsList();
    } catch { toast('Save failed'); }
    finally { b.disabled = false; b.textContent = 'Save API key'; }
  };
}

/* ---------- voice (bilingual EN+中文, realtime streaming STT) ---------- */
// Streams mic PCM to our /stt relay → ElevenLabs Scribe v2 Realtime → live partial +
// committed transcripts. Each audio chunk is sent ONCE (cheap, O(n)), and committed
// text lands in the box as you speak, so a dropped connection never loses much.
// A MediaRecorder runs alongside purely as a fallback (batch transcribe) if streaming
// yields nothing.
let sttWs, sttStream, audioCtx, sttProc, recT0, recTimer, recPrefix = '';
let committedText = '', partialText = '', media, chunks = [];
// Full-recording capture: we accumulate the same 16-bit PCM frames we stream to STT
// (browser-agnostic — works on iOS Safari where MediaRecorder is unreliable) and, on
// stop, encode a WAV and batch-transcribe the WHOLE clip (ElevenLabs Scribe v2). That batch
// pass is the source of truth, so realtime garble/overwrites never reach the final text —
// which matters most in Mandarin, where Scribe's realtime pass is noticeably weaker than
// its batch pass. Expect the final text to land a beat later than it used to: Scribe takes
// ~17s on a 60s clip where Deepgram took ~1.4s.
let pcmFrames = [], pcmRate = 16000, pcmSamples = 0;
const REC_MAX_SEC = 1800;                  // absolute ceiling (30 min) so a left-on mic can't OOM the page
const REC_MAX_BYTES = 23 * 1024 * 1024;    // keep the wav under the server's 25MB upload limit (binds first at high sample rates)
$('micBtn').onclick = () => (recording ? stopRec(true) : startRec());
$('threadVoiceBtn').onclick = () => { if (window.ThreadVoice) ThreadVoice.start(); };
$('recCancel').onclick = () => stopRec(false);
$('recConfirm').onclick = () => stopRec(true);

const recLiveText = () => (committedText + ' ' + partialText).replace(/\s+/g, ' ').trim();
function updateRecInput() {
  const live = recLiveText(); const t = $('input');
  t.value = recPrefix + (recPrefix && live && !/\s$/.test(recPrefix) ? ' ' : '') + live; autoGrow();
  const rt = $('recText'); if (rt) rt.textContent = live ? '✓ ' + (partialText || committedText).slice(-44) : 'Listening…';
}
// --- transcript accumulation helpers (resilient to Scribe v2 realtime missing/late commits) ---
const normT = (s) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
const wordsT = (s) => { const n = normT(s); return n ? n.split(' ') : []; };
// Append a finished segment to committedText, de-duping and upgrading cumulative supersets.
function sealCommitted(text) {
  const seg = (text || '').trim(); if (!seg) return;
  const prev = committedText.trim(); const np = normT(prev), ns = normT(seg);
  if (prev && ns && ns.startsWith(np)) { committedText = seg; return; } // cumulative superset → upgrade in place
  if (prev && ns && np.endsWith(ns)) return;                            // already present (e.g. a pre-sealed partial) → skip dup
  committedText = prev + (prev ? ' ' : '') + seg;                       // distinct segment → append
}
// Is `seg` a refinement/extension of the SAME utterance as `prev`, or a brand-new utterance?
// Re-transcriptions of one utterance keep most words (in order, allowing mid-word corrections
// like "too"→"to"); a brand-new utterance shares almost none. Compare via word-LCS ratio so a
// single corrected word doesn't read as a new sentence (which would duplicate text).
function isSameUtterance(prev, seg) {
  const wp = wordsT(prev), ws = wordsT(seg);
  if (!wp.length || !ws.length) return true;
  const np = normT(prev), ns = normT(seg);
  if (ns.startsWith(np) || np.startsWith(ns)) return true;             // pure growth or in-place backtrack
  const n = ws.length; const dp = new Array(n + 1).fill(0);
  for (let i = 1; i <= wp.length; i++) { let diag = 0; for (let j = 1; j <= n; j++) { const t = dp[j]; dp[j] = wp[i - 1] === ws[j - 1] ? diag + 1 : Math.max(dp[j], dp[j - 1]); diag = t; } }
  // Divide by the LONGER length, not the shorter: a brand-new SHORT utterance ("Okay",
  // "So") that happens to reuse one word from the long prior partial must NOT score 1.0
  // (which read as "same" and let the short partial OVERWRITE the previous sentence).
  return dp[n] / Math.max(wp.length, n) >= 0.5;                        // mostly the same words → same utterance
}
function floatToPCM16(f32, fromRate, toRate) {
  let data = f32;
  if (fromRate !== toRate) { const ratio = fromRate / toRate, len = Math.floor(f32.length / ratio), out = new Float32Array(len); for (let i = 0; i < len; i++) out[i] = f32[Math.floor(i * ratio)] || 0; data = out; }
  const pcm = new Int16Array(data.length);
  for (let i = 0; i < data.length; i++) { const s = Math.max(-1, Math.min(1, data[i])); pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
  return pcm.buffer;
}
// Encode accumulated 16-bit mono PCM frames into a WAV Blob (mono, 16-bit, pcmRate).
function encodeWav(frames, sampleRate) {
  let total = 0; for (const f of frames) total += f.length;
  const buf = new ArrayBuffer(44 + total * 2), dv = new DataView(buf);
  const wr = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); dv.setUint32(4, 36 + total * 2, true); wr(8, 'WAVE');
  wr(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true); dv.setUint32(28, sampleRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  wr(36, 'data'); dv.setUint32(40, total * 2, true);
  let off = 44; for (const f of frames) { for (let i = 0; i < f.length; i++, off += 2) dv.setInt16(off, f[i], true); }
  return new Blob([buf], { type: 'audio/wav' });
}
// iOS only PERSISTS microphone permission for the app launched from the Home Screen
// (standalone display mode). A plain Safari tab/bookmark re-prompts on every launch —
// so when we detect we're NOT installed, nudge once to "Add to Home Screen" (that's
// the actual fix for "I have to re-grant the mic every time").
const isStandalonePWA = () => (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
let micInstallHintShown = false;
function maybeMicInstallHint() {
  if (isStandalonePWA() || micInstallHintShown) return;
  micInstallHintShown = true;
  toast('Tip: Share → “Add to Home Screen”, then open Box from that icon — iOS will remember mic access instead of asking each time.', 6500);
}

async function startRec() {
  if (recording) return;
  maybeMicInstallHint();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    sttStream = stream; recording = true; recPrefix = $('input').value; committedText = ''; partialText = '';
    pcmFrames = []; pcmSamples = 0;
    $('recorder').classList.remove('hidden');
    const rt = $('recText'); if (rt) rt.textContent = 'Listening…';
    recT0 = Date.now(); recTimer = setInterval(() => { const s = Math.floor((Date.now() - recT0) / 1000); $('recTime').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; if (s >= REC_MAX_SEC || pcmSamples * 2 >= REC_MAX_BYTES) { toast('mic limit reached — transcribing'); stopRec(true); } }, 250);
    refreshButton();
    // fallback batch recorder (only used if streaming yields nothing)
    chunks = []; try { const mime = ['audio/webm', 'audio/mp4'].find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)); media = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined); media.ondataavailable = (e) => e.data.size && chunks.push(e.data); media.start(1000); } catch { media = null; }
    // realtime streaming pipeline
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    try { await audioCtx.resume(); } catch {}
    const native = audioCtx.sampleRate; const allowed = [8000, 16000, 22050, 24000, 44100, 48000];
    const useRate = allowed.includes(native) ? native : 16000;
    pcmRate = useRate;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const openSttWs = () => {
      const ws = new WebSocket(`${proto}://${location.host}/stt?token=${encodeURIComponent(TOKEN)}&rate=${useRate}`);
      ws.onmessage = (e) => {
        let o; try { o = JSON.parse(e.data); } catch { return; }
        if (o.type === 'committed') {
          const seg = (o.text || '').trim();
          if (!seg) return;
          sealCommitted(seg);              // append this finished segment (per-utterance, de-duped)
          partialText = ''; updateRecInput();
        } else if (o.type === 'partial') {
          let seg = o.text || '';
          // Strip already-committed prefix if ElevenLabs sends cumulative (full-session) partials.
          const prev = committedText.trim();
          if (prev && seg.startsWith(prev)) seg = seg.slice(prev.length).trim();
          // Safety net for Scribe's "never commits the turn" behaviour: a brand-new utterance's
          // partial would otherwise REPLACE (and lose) the previous, un-committed sentence. Seal
          // the previous partial into committed text first so nothing said so far is overwritten.
          if (partialText && seg && !isSameUtterance(partialText, seg)) sealCommitted(partialText);
          partialText = seg; updateRecInput();
        }
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (recording) setTimeout(() => { if (recording) sttWs = openSttWs(); }, 600); };
      return ws;
    };
    sttWs = openSttWs();
    const src = audioCtx.createMediaStreamSource(stream);
    sttProc = audioCtx.createScriptProcessor(4096, 1, 1);
    sttProc.onaudioprocess = (ev) => {
      const buf = floatToPCM16(ev.inputBuffer.getChannelData(0), native, useRate);
      if (sttWs && sttWs.readyState === 1) sttWs.send(buf);
      if (recording && pcmSamples * 2 < REC_MAX_BYTES) { const frame = new Int16Array(buf); pcmFrames.push(frame); pcmSamples += frame.length; }
    };
    const sink = audioCtx.createGain(); sink.gain.value = 0;   // run the processor without echoing mic to the speaker
    src.connect(sttProc); sttProc.connect(sink); sink.connect(audioCtx.destination);
  } catch (e) { recording = false; toast('mic blocked'); }
}
function endRec() {
  recording = false; clearInterval(recTimer);
  try { sttProc.disconnect(); } catch {} try { audioCtx.close(); } catch {}
  $('recorder').classList.add('hidden'); $('input').placeholder = cur.mode === 'bash' ? 'Run a command on the box…' : 'Message…';
}
async function stopRec(useIt) {
  if (!recording) return;
  endRec();
  try { if (media && media.state !== 'inactive') media.stop(); } catch {}
  if (!useIt) { try { sttWs.close(); } catch {} try { sttStream.getTracks().forEach((t) => t.stop()); } catch {} $('input').value = recPrefix; autoGrow(); refreshButton(); return; }
  try { sttWs.send(JSON.stringify({ type: 'commit' })); } catch {}   // flush the last segment
  await new Promise((r) => setTimeout(r, 700));
  try { sttWs.close(); } catch {}
  let live = recLiveText();
  // Always run an accurate batch pass (server-side Deepgram nova-3) over the WHOLE
  // recording and PREFER it: the realtime stream is fast for live feedback but garbles
  // long/bilingual speech and can overwrite earlier sentences. The full-recording pass is
  // the source of truth. We build the clip from the PCM frames we already captured (works
  // on every browser incl. iOS Safari, where MediaRecorder is unreliable); MediaRecorder
  // webm/m4a is only a secondary source. The server persists every clip, so even a failed
  // pass is recoverable via /api/retranscribe.
  let clipBlob = null, clipName = 'clip.webm';
  if (pcmFrames.length) { clipBlob = encodeWav(pcmFrames, pcmRate); clipName = 'clip.wav'; }
  else if (chunks.length) { clipBlob = new Blob(chunks, { type: (media && media.mimeType) || 'audio/webm' }); clipName = 'clip.' + (clipBlob.type.includes('mp4') ? 'm4a' : 'webm'); }
  if (clipBlob && clipBlob.size > 1024) {
    const rt = $('recText'); if (rt) rt.textContent = 'transcribing…';
    try { const fd = new FormData(); fd.append('audio', clipBlob, clipName); const d = await (await api('/api/transcribe', { method: 'POST', body: fd })).json(); const hq = (d.text || '').trim(); if (hq) live = hq; } catch {}
  }
  try { sttStream.getTracks().forEach((t) => t.stop()); } catch {}
  const t = $('input'); t.value = recPrefix + (recPrefix && live && !/\s$/.test(recPrefix) ? ' ' : '') + live; autoGrow();
  $('input').focus(); refreshButton();
}

/* ---------- image lightbox / gallery ---------- */
(function lightbox() {
  const lb = $('lightbox'), track = $('lbTrack'), count = $('lbCount');
  let srcs = [], opener = null;
  $('lbClose').setAttribute('aria-label', 'Close image');
  $('messages').addEventListener('click', (e) => {
    const img = e.target.closest?.('.mdZoom')?.querySelector('img') || e.target.closest?.('.umgs img, .mdImg'); if (!img) return;
    const all = [...$('messages').querySelectorAll('.umgs img, .mdImg')];
    opener = img.closest('.mdZoom');
    openAt(all.map((i) => i.src), all.indexOf(img));
    $('lbClose').focus({ preventScroll: true });
  });
  $('messages').addEventListener('click', (e) => {
    const card = e.target.closest && e.target.closest('.pathPreview');
    if (!card || e.target.closest('img')) return;
    e.preventDefault();
    openFile(card.dataset.path);
  });
  $('lbClose').onclick = close;
  $('lbDownload').onclick = () => {
    const idx = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
    const src = srcs[idx]; if (!src) return;
    fetch(src).then((r) => r.blob()).then((blob) => {
      const ext = blob.type.split('/')[1] || 'jpg';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = `image.${ext}`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }).catch(() => { window.open(src, '_blank'); });
  };
  function openAt(list, idx) {
    srcs = list; track.innerHTML = '';
    srcs.forEach((s) => { const sl = document.createElement('div'); sl.className = 'lbSlide'; const im = document.createElement('img'); im.src = s; im.draggable = false; attachZoom(im); sl.appendChild(im); sl.addEventListener('click', (ev) => { if (ev.target === sl) close(); }); track.appendChild(sl); });
    lb.classList.remove('hidden'); paintIcons(lb);
    requestAnimationFrame(() => { track.scrollLeft = (idx || 0) * track.clientWidth; updateCount(); });
  }
  function close() { lb.classList.add('hidden'); track.innerHTML = ''; track.classList.remove('nozoom'); opener?.focus({ preventScroll: true }); opener = null; }
  function nav(dir) {
    if (lb.classList.contains('hidden') || srcs.length < 2) return;
    const w = Math.max(1, track.clientWidth);
    const i = Math.round(track.scrollLeft / w);
    const next = Math.max(0, Math.min(srcs.length - 1, i + dir));
    track.scrollTo({ left: next * w, behavior: 'smooth' });
  }
  // Desktop web keyboard nav: Esc dismisses, ←/→ step through the thread's gallery.
  document.addEventListener('keydown', (e) => {
    if (lb.classList.contains('hidden')) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); nav(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); nav(1); }
  });
  function updateCount() { const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth)); count.textContent = srcs.length > 1 ? `${i + 1} / ${srcs.length}` : ''; }
  track.addEventListener('scroll', () => { if (!track.classList.contains('nozoom')) updateCount(); });
  function attachZoom(img) {
    let scale = 1, tx = 0, ty = 0, lastTap = 0, panning = false, sx = 0, sy = 0, ox = 0, oy = 0;
    const apply = () => { img.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`; };
    const reset = () => { scale = 1; tx = 0; ty = 0; img.classList.remove('panning'); track.classList.remove('nozoom'); apply(); };
    img.addEventListener('click', (e) => {
      const now = Date.now();
      if (now - lastTap < 280) { e.preventDefault(); if (scale > 1) reset(); else { scale = 2.6; track.classList.add('nozoom'); apply(); } lastTap = 0; }
      else { lastTap = now; setTimeout(() => { if (lastTap && Date.now() - lastTap >= 280 && scale === 1) close(); }, 290); }
    });
    img.addEventListener('touchstart', (e) => { if (scale > 1 && e.touches.length === 1) { panning = true; img.classList.add('panning'); sx = e.touches[0].clientX; sy = e.touches[0].clientY; ox = tx; oy = ty; } }, { passive: true });
    img.addEventListener('touchmove', (e) => { if (panning && scale > 1) { tx = ox + (e.touches[0].clientX - sx); ty = oy + (e.touches[0].clientY - sy); apply(); } }, { passive: true });
    img.addEventListener('touchend', () => { panning = false; img.classList.remove('panning'); });
  }
  window.openImageLightbox = (list, i) => openAt(list, i || 0);
})();

/* ---------- boot ---------- */
paintIcons();
applySidebarCollapsed();
setInterval(() => {
  refreshSessionListTimes();
  if (!document.hidden && TOKEN && sessionListIsVisible() && Date.now() - lastSessionFetchAt > SESSION_LIST_REFRESH_MS) refreshSessionsSoon(0);
}, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  refreshSessionListTimes();
  refreshSessionsSoon(100);
});
if ('serviceWorker' in navigator) {
  // A waiting worker can claim an already-open PWA, but the page keeps running the
  // old HTML/JS until it is reloaded. Refresh once when an existing installation
  // switches controllers so frontend fixes become visible without a manual relaunch.
  const hadServiceWorkerController = !!navigator.serviceWorker.controller;
  let reloadingForServiceWorkerUpdate = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadServiceWorkerController || reloadingForServiceWorkerUpdate) return;
    reloadingForServiceWorkerUpdate = true;
    location.reload();
  });
  navigator.serviceWorker.addEventListener('message', event => {
    const { type, id } = event.data || {};
    if (!TOKEN || isGuestHere() || !event.source || event.source !== navigator.serviceWorker.controller ||
        type !== 'box-open-reply' || typeof id !== 'string' || !/^[\w-]{6,96}$/.test(id)) return;
    const open = () => {
      if (!TOKEN || isGuestHere()) return;
      closeSheet();
      openChat({ id, workspace: 'personal' });
    };
    if (recording || images.length) toast('Reply ready', 10000, { label: 'Open chat', fn: open });
    else open();
  });
  navigator.serviceWorker.register('/sw.js').then((registration) => {
    // Upgrade opted-in devices without prompting, subscribing or enabling anything.
    const token = TOKEN;
    if (token && !isGuestHere() && registration.pushManager && window.Notification?.permission === 'granted') {
      registration.pushManager.getSubscription().then(sub => {
        if (token === TOKEN && !isGuestHere() && sub?.toJSON?.().keys) return replyDevice('refresh', sub, token);
      }).catch(() => {});
    }
    registration.update().catch(() => {});
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) registration.update().catch(() => {});
    });
  }).catch(() => {});
}
const requestedRoute = routeFromLocation();
// A /secret/ID link opened outside a chat (the Claude app, a text) lands here.
let linkedSecret = SECRET_LINK_RE.exec(location.pathname)?.[1];
function openLinkedSecret() {
  if (linkedSecret && !isGuestHere()) openSecretRequest(linkedSecret);
  linkedSecret = null;
}
if (TOKEN) {
  // Older guest builds never stored a workspace choice because they were Team-only.
  // Keep those existing users on Team after this upgrade; once they explicitly switch,
  // their Personal/Team choice is durable like the owner's.
  const savedWorkspaceBeforeConfig = LS.getItem('box_workspace');
  const initialRoute = requestedRoute;
  navTo(initialRoute, { replace: true });
  loadConfig().then(() => {
    if (isGuestHere() && savedWorkspaceBeforeConfig !== 'team' && savedWorkspaceBeforeConfig !== 'personal' && document.body.dataset.view !== 'chat') {
      openSessions('all', 'team');
    }
  }).catch(() => {});
  renderRoute(initialRoute);
  openLinkedSecret();
}
else {
  // Keep a copied deep-link intact while the token gate is on screen; after login
  // the requested route is restored instead of silently dropping the user at home.
  try { history.replaceState({ view: 'login', returnTo: requestedRoute }, '', location.pathname + location.search); } catch {}
  show('login');
}
