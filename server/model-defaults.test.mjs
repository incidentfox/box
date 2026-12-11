import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const server = readFileSync(new URL('./index.mjs', import.meta.url), 'utf8');

test('server defaults new Codex chats to GPT-6.3 Astra at medium', () => {
  assert.match(server, /codex: \{ model: 'gpt-6\.3-astra', reasoningEffort: 'medium'/);
  assert.match(server, /claude: \{ model: DEFAULT_CLAUDE_MODEL, effort: 'medium'/);
  assert.match(server, /mac: \{ model: 'gpt-6-astra', reasoningEffort: 'medium'/);
});

test('server reports GPT-6.1 Sol, GPT-6 Sol and Astra full context for Codex and Computer Use', () => {
  const start = server.indexOf('const DEFAULT_CONTEXT_WINDOWS = {');
  const end = server.indexOf('const sumNums =', start);
  assert.ok(start >= 0 && end > start, 'locate the model context helper');

  const ctx = {};
  vm.runInNewContext(`${server.slice(start, end)}\ncontextWindow = modelContextWindow;`, ctx);
  assert.equal(ctx.contextWindow('codex', 'gpt-6.1-sol'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-6.2-sol'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-6.2-astra'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-6.3-astra'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-6.4-astra'), 258400);
  assert.equal(ctx.contextWindow('codex', 'gpt-6-sol'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-6-astra'), 1050000);
  assert.equal(ctx.contextWindow('mac', 'gpt-6-astra'), 1050000);
  assert.equal(ctx.contextWindow('codex', 'gpt-5.5'), 258400);
});

const client = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const functionSource = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('catalog defaults update fresh server settings while retaining existing selections', async () => {
  const defaults = { codex: { model: 'old', reasoningEffort: 'medium' }, claude: { model: 'old-opus', effort: 'medium' } };
  const ctx = { DEFAULT_SETTINGS: defaults, modelCatalog: { get: async () => ({
    codex: { defaultModel: 'gpt-6.4-astra', allModels: [{ id: 'gpt-6.4-astra', efforts: [{ id: 'high' }], defaultEffort: 'high' }] },
    claude: { defaultModel: 'claude-opus-6-1', allModels: [{ id: 'claude-opus-6-1', efforts: [{ id: 'medium' }], defaultEffort: 'high' }] },
  }) }, normalizeClaudeModel: m => m, normalizeExperientialSettings: s => s, normalizeDeepSeekSettings: s => s };
  vm.runInNewContext(functionSource(server, 'function normalizeSettings(', 'function appSettingsPayload(') + functionSource(server, 'async function getModelCatalog()', 'await getModelCatalog();') + '\nthis.refresh = getModelCatalog; this.normalize = normalizeSettings;', ctx);
  const retained = ctx.normalize({ codex: { model: 'gpt-6.1-sol', reasoningEffort: 'max' } });
  await ctx.refresh();
  assert.equal(ctx.normalize().codex.model, 'gpt-6.4-astra');
  assert.equal(ctx.normalize().codex.reasoningEffort, 'high');
  assert.equal(ctx.normalize().claude.effort, 'medium');
  assert.equal(retained.codex.model, 'gpt-6.1-sol');
  assert.equal(ctx.normalize(retained).codex.reasoningEffort, 'max');
});

test('fresh browser defaults are endpoint scoped and read refreshed metadata', () => {
  const catalogs = new Map();
  const ctx = { modelCatalogs: catalogs, epUrl: (ep, path) => ep + path, normalizeSettings: () => ({ codex: { model: 'fallback', reasoningEffort: 'medium' }, claude: { model: 'fallback', effort: 'medium' } }) };
  vm.runInNewContext(functionSource(client, 'function newChatSettings(', 'function activeCatalog(') + '\nthis.fresh = newChatSettings;', ctx);
  const catalog = id => ({ data: { codex: { defaultModel: id, allModels: [{ id, efforts: [{ id: 'medium' }], defaultEffort: 'high' }] } } });
  catalogs.set('local/api/models', catalog('gpt-6.3-astra'));
  catalogs.set('remote/api/models', catalog('gpt-6.2-sol'));
  const retained = ctx.fresh('local');
  assert.equal(ctx.fresh('remote').codex.model, 'gpt-6.2-sol');
  catalogs.set('local/api/models', catalog('gpt-6.4-astra'));
  assert.equal(ctx.fresh('local').codex.model, 'gpt-6.4-astra');
  assert.equal(retained.codex.model, 'gpt-6.3-astra');
});

test('new chat catalog loading cannot reopen a chat after navigation changes', async () => {
  let release;
  const ctx = { historyAbortController: null, chatRenderSeq: 0, navigationSeq: 1, navTo() {}, disconnectChatWS() {}, LOCAL_EP: 'local', loadModelCatalog: () => new Promise(resolve => { release = resolve; }) };
  const source = functionSource(client, 'async function openChat(s)', '  const key = s.id');
  vm.runInNewContext(source + '\nthrow Error("stale navigation entered chat"); }\nthis.open = openChat;', ctx);
  const opening = ctx.open({});
  ctx.navigationSeq++;
  release();
  await opening;
});


test('returning to the visible chat cancels catalog loading', async () => {
  let release;
  const ctx = { historyAbortController: null, chatRenderSeq: 0, navigationSeq: 1, navTo() {}, disconnectChatWS() {}, LOCAL_EP: 'local', loadModelCatalog: () => new Promise(resolve => { release = resolve; }), navSuppress: false, TOKEN: true, isDesktopShell: () => false, ws: null, $: () => ({ classList: { contains: () => false } }), cur: { id: 'retained' }, attnMode: false };
  const openingSource = functionSource(client, 'async function openChat(s)', '  const key = s.id');
  vm.runInNewContext(openingSource + '\nthrow Error("stale navigation entered chat"); }\n' + functionSource(client, 'function renderRoute(s)', "window.addEventListener('popstate'") + '\nthis.open = openChat; this.route = renderRoute;', ctx);
  const opening = ctx.open({});
  ctx.route({ view: 'chat', id: 'retained' });
  release();
  assert.equal(await opening, undefined);
});

test('cancelled fresh issue chat never enqueues a delegation', async () => {
  const ctx = { buildIssueDelegationPrompt: () => 'seed', curIssueSessions: [], setAgent() {}, defaultCwd: '/synthetic', openChat: async () => undefined, enqueueText: () => { throw Error('sent into wrong chat'); } };
  vm.runInNewContext(functionSource(client, 'async function spawnIssueAgent(', '/* ---------- new Linear issue') + '\nthis.spawn = spawnIssueAgent;', ctx);
  await ctx.spawn({ identifier: 'TEST-1', title: 'Synthetic' }, 'codex');
});
