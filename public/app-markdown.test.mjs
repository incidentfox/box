import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const app = readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const start = app.indexOf('/* ---------- markdown');
const end = app.indexOf('\n\n/* ---------- login ---------- */', start);
assert.ok(start >= 0 && end > start, 'locate Markdown renderer');

function render(input, resolved = {}, expectedRef = null) {
  const context = {
    input, resolved, result: '', cur: { cwd: '/home/factory' }, CFG: { home: '/home/factory' }, live: null,
    esc: (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    rawFileUrl: (path, dl) => `/api/raw?path=${encodeURIComponent(path)}${dl ? '&dl=1' : ''}`,
    ICONS: { file: '', copy: '<svg></svg>' },
    setTimeout: () => 0, clearTimeout: () => {},
  };
  vm.runInNewContext(`${app.slice(start, end)}
    for (const [raw, path] of Object.entries(resolved)) cacheResolvedPath(raw, { found: !!path, path });
    refs = collectLocalPathRefs(input);
    result = md(input);`, context);
  if (expectedRef) assert.ok(context.refs.includes(expectedRef), 'pre-resolve ' + expectedRef);
  return context.result;
}

const flow = render([
  '1. Check preflight', '', 'Before the call:', '', '- Review the record', '- Confirm the route', '',
  '1. Launch the call', '', 'The call runs.', '', '1. Review the result',
].join('\n'));
assert.match(flow, /<ol><li>Check preflight<\/li><\/ol>/);
assert.match(flow, /<ol start="2"><li>Launch the call<\/li><\/ol>/);
assert.match(flow, /<ol start="3"><li>Review the result<\/li><\/ol>/);

const reset = render('# A new section\n\n1. Fresh start');
assert.match(reset, /<h1>A new section<\/h1><ol><li>Fresh start<\/li><\/ol>/);
assert.doesNotMatch(reset, /<ol start=/);

const absolutePathLink = render('[Download](</home/factory/.codex/generated_images/result.png>)');
assert.equal(absolutePathLink, '<p>Download</p>');
assert.doesNotMatch(absolutePathLink, /href|&lt;|&gt;/);

for (const [markdown, path] of [
  ['![Phone](sandbox:/mnt/data/screen%20one.png)', '/mnt/data/screen one.png'],
  ['[Desktop](</tmp/test (1).jpg>)', '/tmp/test (1).jpg'],
  ['`~/proof and test.webp`', '/home/factory/proof and test.webp'],
  ['sandbox:/mnt/data/one%20two.png', '/mnt/data/one two.png'],
  ['![Screen](~/proof & test.webp)', '/home/factory/proof & test.webp'],
]) {
  const html = render(markdown, { [path]: path }, path);
  assert.match(html, /<button type="button" class="mdZoom"/);
  assert.ok(html.includes('src="/api/raw?path=' + encodeURIComponent(path) + '"'));
  assert.match(html, /<a download href="[^"]+&amp;dl=1"/);
  assert.match(html, /Preview unavailable/);
}
for (const ext of ['mp4', 'webm', 'MOV']) {
  const path = '/tmp/full demo.' + ext;
  for (const prefix of ['!', '']) {
    const html = render(prefix + '[Watch demo.mp4](' + path + ')', { [path]: path, 'demo.mp4': '/tmp/demo.mp4' }, path);
    assert.equal(html.match(/<video controls playsinline preload="metadata"/g)?.length, 1);
    assert.doesNotMatch(html, /<img|autoplay|pathPreview/);
    assert.match(html, /<a download href="[^"]+&amp;dl=1"/);
  }
}
assert.equal(render('[Demo](/tmp/x.mp4)', { '/tmp/x.mp4': '/elsewhere/x.mp4' }), '<p>Demo (file unavailable)</p>');
assert.match(render('[Guide](/tmp/a.pdf)', { '/tmp/a.pdf': '/tmp/a.pdf' }), /pathPreviewPdf/);
assert.match(render('[Docs](https:\/\/example.org/a%20b?q=1&x=2)'), /href="https:\/\/example.org\/a%20b\?q=1&amp;x=2"/);
assert.equal(render('[blocked](javascript:alert)'), '<p>blocked</p>');
const injected = render('![" onload="bad <b>](/tmp/x.png)', { '/tmp/x.png': '/tmp/x.png' });
assert.doesNotMatch(injected, /<[^>]*" onload="|<b>/);
assert.match(injected, /&quot; onload=&quot;bad &lt;b&gt;/);

const fenced = render('Run this:\n\n```bash\n! echo "<ok>"\n```\n\nDone.');
assert.match(fenced, /<div class="codeWrap"><button type="button" class="codeCopy" aria-label="Copy code"><svg><\/svg><span>Copy<\/span><\/button><pre><code class="language-bash">! echo "&lt;ok&gt;"<\/code><\/pre><\/div>/);
assert.equal(fenced.match(/class="codeCopy"/g).length, 1);

// Clicking the button copies the block verbatim, through the clipboard API or the textarea fallback.
async function clickCodeCopy(text, { clipboard }) {
  const copyStart = app.indexOf('function cleanCopyText(text) {');
  const copyEnd = app.indexOf('\nfunction ', app.indexOf('async function writeClipboardText('));
  assert.ok(copyStart >= 0 && copyEnd > copyStart, 'locate copy helpers');
  const written = []; const toasts = []; const fallback = []; let listener = null; let prevented = 0;
  const context = {
    toast: (label) => toasts.push(label),
    navigator: clipboard ? { clipboard: { writeText: async (value) => { written.push(value); } } } : {},
    document: {
      addEventListener: (type, fn) => { if (type === 'click') listener = fn; },
      createElement: () => ({ setAttribute() {}, style: {}, select() {}, remove() {}, set value(v) { fallback.push(v); } }),
      body: { appendChild() {} }, execCommand: () => true,
    },
  };
  vm.runInNewContext(app.slice(copyStart, copyEnd), context);
  const wrap = { querySelector: (sel) => (sel === 'pre code' ? { textContent: text } : null) };
  const button = { parentElement: wrap, closest: (sel) => (sel === '.codeCopy' ? button : null) };
  const handled = listener({ target: button, preventDefault: () => { prevented++; }, stopPropagation() {} });
  const ignored = listener({ target: { closest: () => null }, preventDefault: () => { prevented++; }, stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  return { written, fallback, toasts, handled, ignored, prevented };
}
const indented = '    if x:\n        return 1\n\n';
const viaClipboard = await clickCodeCopy(indented, { clipboard: true });
assert.deepEqual(viaClipboard.written, [indented]);
assert.deepEqual(viaClipboard.toasts, ['Copied']);
assert.equal(viaClipboard.handled, true);
assert.equal(viaClipboard.ignored, false);
assert.equal(viaClipboard.prevented, 1);
const viaFallback = await clickCodeCopy(indented, { clipboard: false });
assert.deepEqual(viaFallback.fallback, [indented]);
assert.deepEqual(viaFallback.toasts, ['Copied']);

console.log('app markdown ok');

// Only rendered/copied assistant text is cleaned. The model transcript stays intact.
const citation = '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:3-4\n</citation_entries>\n</oai-mem-citation>';
const example = 'Read the report.\n\n' + citation;
const display = vm.runInNewContext(`${app.slice(start, end)}\n({ assistantDisplayText, cleanConversationCopy })`);
assert.equal(display.assistantDisplayText(example).trim(), 'Read the report.');
for (let i = 1; i <= citation.length; i++) {
  assert.equal(display.assistantDisplayText('Reply\n' + citation.slice(0, i), true).trim(), 'Reply', `stream prefix ${i}`);
}
assert.equal(display.assistantDisplayText(example + '\nFollow-up').trim(), 'Read the report.\n\nFollow-up');
for (const fence of ['```', '~~~~']) {
  const code = fence + 'xml\n' + citation + '\n' + fence;
  assert.equal(display.assistantDisplayText(code + '\n\n' + citation).trim(), code);
}
for (const literal of ['Example: `<oai-mem-citation>`', 'a < b', '    ' + citation, 'a\n<oai-']) {
  assert.equal(display.assistantDisplayText(literal), literal);
}
const user = `# History\n\n**You**\n\n${example}`;
assert.equal(display.cleanConversationCopy(`${user}\n\n---\n\n**Codex**\n\n${example}`).trim(), `${user}\n\n---\n\n**Codex**\n\nRead the report.`);
assert.doesNotMatch(app, /(?:md|liveMdHtml)\(live\.raw\)|_rawMdText = live\.raw/);
assert.match(app, /else text = assistantDisplayText\(text, m\.live\)/);
