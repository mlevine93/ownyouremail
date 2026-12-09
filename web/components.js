// Shared pieces: the email editor (with live preview), the rich text box and the rule builder used by segments, triggers and splits.
import { h, fill, api, B, state, toast, act, modal, menu, field, input, textarea, select, seg, icon } from './ui.js';
import { FONTS, SIZES, cleanRichHtml, markdownToRich, safeHref, MAX_BLOCKS, tagLabel, TAG_RE } from './richtext.js';

// Personal detail tags show as a small "First name" chip in the text box. The chip carries the real tag, and
// plainHtml() swaps every chip back for its tag, so saved and previewed HTML never contain a chip.
function chip(tag) {
  const { label, fallback } = tagLabel(tag);
  return h('span', { class: 'tag-chip', contenteditable: 'false', 'data-tag': tag, title: fallback != null ? `Filled in for each person. Shows "${fallback}" when there is none.` : 'Filled in for each person when the email goes out.' }, label);
}
// Turns tags in text into chips. A caret or range end inside a replaced text node (given as a Range) is moved to the
// same spot in the new nodes, or just after the chip if it sat inside a tag.
function chipify(root, keepRange = null) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const hits = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue.includes('{{') && !n.parentElement?.closest('.tag-chip')) hits.push(n);
  for (const n of hits) {
    const text = n.nodeValue;
    const parts = []; let at = 0;
    for (const m of text.matchAll(TAG_RE)) {
      if (m.index > at) parts.push({ node: document.createTextNode(text.slice(at, m.index)), from: at, to: m.index });
      parts.push({ node: chip(m[0]), from: m.index, to: m.index + m[0].length, chip: true });
      at = m.index + m[0].length;
    }
    if (!parts.length) continue;
    if (at < text.length) parts.push({ node: document.createTextNode(text.slice(at)), from: at, to: text.length });
    const ends = keepRange ? ['start', 'end'].filter((e) => keepRange[e + 'Container'] === n).map((e) => [e, keepRange[e + 'Offset']]) : [];
    // A caret held as an offset in the parent, past this text node, shifts by the extra nodes put in its place.
    const parent = n.parentNode; const idx = Array.prototype.indexOf.call(parent.childNodes, n);
    const shifts = keepRange ? ['start', 'end'].filter((e) => keepRange[e + 'Container'] === parent && keepRange[e + 'Offset'] > idx).map((e) => [e, keepRange[e + 'Offset'] + parts.length - 1]) : [];
    n.replaceWith(...parts.map((p) => p.node));
    for (const [e, off] of shifts) keepRange[e === 'start' ? 'setStart' : 'setEnd'](parent, off);
    for (const [e, off] of ends) {
      const p = parts.find((x) => off >= x.from && off <= x.to && !(x.chip && off === x.from));
      const set = e === 'start' ? 'setStart' : 'setEnd';
      if (!p) keepRange[set + 'Before'](parts[0].node); // caret right before a tag at the very start
      else if (p.chip) keepRange[set + 'After'](p.node);
      else keepRange[set](p.node, off - p.from);
    }
  }
}
// Pasted HTML that came from a chip (copied inside the editor) keeps its tag, not the chip's label.
function unchipHtml(html) {
  if (!html.includes('data-tag')) return html;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const whole = new RegExp(`^${TAG_RE.source}$`);
  doc.querySelectorAll('span.tag-chip[data-tag]').forEach((c) => { const t = c.getAttribute('data-tag'); if (whole.test(t)) c.replaceWith(doc.createTextNode(t)); });
  return doc.body.innerHTML;
}
function plainHtml(area) {
  if (!area.querySelector('.tag-chip')) return area.innerHTML;
  const copy = area.cloneNode(true);
  copy.querySelectorAll('.tag-chip').forEach((c) => c.replaceWith(document.createTextNode(c.dataset.tag || c.textContent)));
  return copy.innerHTML;
}

const BLOCKS = {
  heading: ['Heading', () => ({ type: 'heading', text: 'A clear headline', size: 'h2', align: 'left' })],
  text: ['Text', () => ({ type: 'text', rich: '<p>Hi {{ first_name|default:"there" }},</p><p>Write your message here.</p>' })],
  button: ['Button', () => ({ type: 'button', label: 'Take a look', url: '{{ brand.website }}', align: 'left' })],
  image: ['Image', () => ({ type: 'image', src: '', alt: '', href: '', width: 536, align: 'center' })],
  products: ['Products', () => ({ type: 'products', source: 'best', count: 4, label: 'Shop now' })],
  divider: ['Line', () => ({ type: 'divider' })],
  spacer: ['Space', () => ({ type: 'spacer', size: 24 })],
  signature: ['Signature', () => ({ type: 'signature', signature_id: 0, align: 'left' })],
  html: ['Custom HTML', () => ({ type: 'html', html: '' })],
};
const ALIGN = [['left', 'Left'], ['center', 'Center'], ['right', 'Right']];
const ptToPx = (pt) => Math.round(pt * 4 / 3 * 10) / 10;

// "Upload" button: sends one picture to this app, which keeps it and hands back its public address.
export function uploadButton(onUrl, label = 'Upload…') {
  const file = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', style: { display: 'none' }, onchange: act(async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 1.4 * 1024 * 1024) throw new Error('That image is over 1.4 MB. Make it smaller first (about 1200 pixels wide is plenty for email).');
    const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(new Error('That file could not be read.')); r.readAsDataURL(f); });
    const r = await api('POST', B('/uploads'), { name: f.name, data });
    onUrl(r.url);
    toast(r.local ? 'Uploaded. This copy runs on your own computer, so the picture only shows for you until the app is online.' : 'Uploaded.');
  }) });
  return h('span', {}, file, h('button', { type: 'button', class: 'btn small', onclick: () => file.click() }, label));
}

// Signatures are read once per brand and page load; Settings clears this after any change.
let sigCache = null;
export const loadSignatures = () => {
  if (!sigCache || sigCache.brand !== state.brand.id) sigCache = { brand: state.brand.id, p: api('GET', B('/signatures')).then((r) => r.signatures).catch(() => []) };
  return sigCache.p;
};
export const forgetSignatures = () => { sigCache = null; };

// A word-processor style box. Keeps its HTML clean enough for email; the server cleans it again on save and on send.
// opts: { onChange(html), signatures: true to offer "Insert signature", minHeight }
export function richEditor(html, opts = {}) {
  const theme = state.brand?.theme || {};
  const area = h('div', { class: 'rte-area', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': opts.label || 'Text', spellcheck: 'true',
    style: { textAlign: ['center', 'right'].includes(opts.align) ? opts.align : '', fontFamily: theme.font || 'Helvetica, Arial, sans-serif', fontSize: ptToPx(theme.font_size || 12) + 'px', color: theme.text || '#22252a', minHeight: (opts.minHeight || 120) + 'px' } });
  area.innerHTML = cleanRichHtml(html);
  chipify(area);
  const source = h('textarea', { class: 'code rte-source', spellcheck: 'false', 'aria-label': 'HTML of this text', hidden: true });
  let range = null;
  let pendingSize = 0;
  let sourceMode = false;

  const keep = () => { const s = getSelection(); if (s.rangeCount && area.contains(s.anchorNode)) range = s.getRangeAt(0).cloneRange(); };
  const restore = () => {
    area.focus();
    if (range) { const s = getSelection(); s.removeAllRanges(); s.addRange(range); }
  };
  // execCommand("fontSize") only knows sizes 1-7. Apply 7, then swap it for the exact point size picked.
  const fixSizes = () => {
    if (!pendingSize) return;
    area.querySelectorAll('font[size="7"]').forEach((f) => { const s = h('span', { style: { fontSize: pendingSize + 'pt' } }); s.append(...f.childNodes); f.replaceWith(s); });
    area.querySelectorAll('span').forEach((s) => { if (s.style.fontSize === 'xxx-large' || s.style.fontSize === '-webkit-xxx-large') s.style.fontSize = pendingSize + 'pt'; });
  };
  // The editor keeps its own undo history of the saved HTML. The browser's own undo can't follow chips
  // (they are put in and taken out outside its edit commands), so Ctrl+Z, Ctrl+Y and the toolbar use this one.
  // Typing within a second is one step; every button, paste and inserted detail is its own step.
  const hist = { list: [plainHtml(area)], at: 0, last: 0, typing: false };
  const record = (typing) => {
    const html = plainHtml(area);
    if (hist.list[hist.at] === html) return;
    const now = Date.now();
    if (typing && hist.typing && now - hist.last < 1000) hist.list[hist.at] = html;
    else { hist.list = hist.list.slice(0, hist.at + 1); hist.list.push(html); if (hist.list.length > 200) hist.list.shift(); hist.at = hist.list.length - 1; }
    hist.last = now; hist.typing = typing;
  };
  const go = (step) => {
    if (sourceMode) return;
    const j = hist.at + step;
    if (j < 0 || j >= hist.list.length) return;
    hist.at = j; hist.typing = false;
    area.innerHTML = cleanRichHtml(hist.list[j]);
    chipify(area);
    area.focus();
    const r = document.createRange(); r.selectNodeContents(area); r.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    keep(); opts.onChange?.(plainHtml(area));
  };
  const sync = (typing = false) => { fixSizes(); keep(); record(typing); opts.onChange?.(plainHtml(area)); };
  const cmd = (name, value = null) => {
    if (sourceMode) return;
    restore();
    // Chips go back to plain tags for the command, so bold, colors and links wrap the detail with the words
    // around it, then turn back into chips inside that formatting. One text node replaces each chip, so the
    // selection, held as offsets in their parents, stays where it was.
    area.querySelectorAll('.tag-chip').forEach((c) => c.replaceWith(document.createTextNode(c.dataset.tag || c.textContent)));
    document.execCommand('styleWithCSS', false, name !== 'bold' && name !== 'italic' && name !== 'underline' && name !== 'strikeThrough');
    document.execCommand(name, false, value);
    const s = getSelection();
    chipify(area, s.rangeCount && area.contains(s.anchorNode) ? s.getRangeAt(0) : null);
    sync();
  };
  const insertHtml = (piece) => { restore(); document.execCommand('insertHTML', false, piece); sync(); };
  // A tag from "Insert a personal detail" goes in as a chip; anything else as plain text.
  area._insert = (text) => {
    restore();
    const s = getSelection();
    if (new RegExp(`^${TAG_RE.source}$`).test(text) && s.rangeCount && area.contains(s.anchorNode)) {
      // insertHTML would push a non-editable chip at the end of a line out of its paragraph, so place it directly.
      const r = s.getRangeAt(0); const c = chip(text);
      r.deleteContents(); r.insertNode(c); r.setStartAfter(c); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
    } else document.execCommand('insertText', false, text);
    sync();
  };

  area.addEventListener('input', () => sync(true));
  area.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'z') { e.preventDefault(); go(e.shiftKey ? 1 : -1); } else if (k === 'y') { e.preventDefault(); go(1); }
  });
  // Undo and Redo from the browser's Edit menu or a phone's shake gesture.
  area.addEventListener('beforeinput', (e) => {
    if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') { e.preventDefault(); go(e.inputType === 'historyUndo' ? -1 : 1); }
  });
  area.addEventListener('keyup', keep);
  area.addEventListener('mouseup', keep);
  area.addEventListener('focus', () => { try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* older browsers */ } });
  area.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text/html');
    if (!pasted) return; // plain text pastes as plain text
    e.preventDefault();
    document.execCommand('insertHTML', false, cleanRichHtml(unchipHtml(pasted)));
    const s = getSelection();
    const here = s.rangeCount && area.contains(s.anchorNode) ? s.getRangeAt(0) : null;
    chipify(area, here);
    sync();
  });
  // A tag typed or pasted as plain text turns into a chip once the owner clicks away. The remembered caret
  // moves with it, so "Insert a personal detail" still lands where the owner left off.
  area.addEventListener('blur', () => { if (area.textContent.includes('{{')) chipify(area, range); });

  // A toolbar button never takes focus away from the text, so the selection stays put.
  const btn = (label, title, onclick, extra = {}) => h('button', { type: 'button', class: 'tb', title, 'aria-label': title, onmousedown: (e) => e.preventDefault(), onclick, ...extra }, label);
  const fontSel = select([['', 'Font'], ...FONTS], '', (v) => { if (v) cmd('fontName', v); fontSel.value = ''; }, { class: 'tbsel', 'aria-label': 'Font', title: 'Font for the selected words' });
  const sizeSel = select([['', 'Size'], ...SIZES.map((s) => [s, s + ' pt']), ['other', 'Other size…']], '', (v) => {
    sizeSel.value = '';
    const apply = (n) => { const pt = Math.max(6, Math.min(96, Math.round(Number(n) * 2) / 2)); if (!pt) return; pendingSize = pt; cmd('fontSize', '7'); };
    if (v !== 'other') { apply(v); return; }
    let typed = '12';
    const m = modal({
      title: 'Font size',
      body: field('Size in points', input(typed, (x) => { typed = x; }, { type: 'number', min: 6, max: 96, step: 0.5 }), 'Any size from 6 to 96. Body text is usually 11 to 14.'),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => { m.close(); apply(typed); } }, 'Apply')],
    });
  },{ class: 'tbsel', 'aria-label': 'Font size', title: 'Size of the selected words' });
  const colorIn = h('input', { type: 'color', value: theme.text || '#22252a', title: 'Text color', 'aria-label': 'Text color', onchange: (e) => cmd('foreColor', e.target.value) });
  const markIn = h('input', { type: 'color', value: '#fff3a3', title: 'Highlight color', 'aria-label': 'Highlight color', onchange: (e) => cmd('hiliteColor', e.target.value) });
  [colorIn, markIn].forEach((c) => c.addEventListener('mousedown', keep));
  [fontSel, sizeSel].forEach((c) => c.addEventListener('mousedown', keep));

  const addLink = () => {
    keep();
    const sel = range && !range.collapsed ? range.toString() : '';
    let url = ''; let label = sel;
    const m = modal({
      title: 'Add a link',
      body: h('div', { class: 'stack' }, field('Link goes to', input('', (x) => { url = x; }, { placeholder: 'https://…  or  {{ brand.website }}' }), 'Web address, mailto: or a personal detail tag.'),
        sel ? null : field('Text to show', input('', (x) => { label = x; }))),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: () => {
        const u = safeHref(url);
        if (!u) { toast('Use the full web address, such as https://yoursite.com/page (or mailto: or tel:).', true); return; }
        m.close();
        if (sel) cmd('createLink', u);
        else { const a = h('a', { href: u }, label.trim() || u); insertHtml(a.outerHTML); }
      } }, 'Add link')],
    });
  };
  const sigBtn = opts.signatures ? btn('Signature', 'Insert a saved signature here', async (e) => {
    keep();
    const anchor = e.currentTarget;
    const sigs = await loadSignatures();
    if (!sigs.length) { toast('No saved signatures yet. Add one in Settings → Signatures.', true); return; }
    menu(anchor, [{ label: 'Insert a copy of' }, ...sigs.map((s) => ({ label: s.name + (s.is_default ? ' (default)' : ''), onclick: () => {
      // Start the signature on its own line, unless the cursor already sits on an empty one.
      restore();
      const node = getSelection().anchorNode;
      const line = node && (node.nodeType === 1 ? node : node.parentElement)?.closest('p, div, li');
      if (line && line !== area && line.textContent.trim()) document.execCommand('insertParagraph');
      insertHtml(cleanRichHtml(s.html));
    } }))]);
  }, { class: 'tb wide' }) : null;
  const srcBtn = btn('</>', 'Edit this text as HTML', () => {
    sourceMode = !sourceMode;
    if (sourceMode) { source.value = plainHtml(area); source.style.minHeight = Math.max(120, area.offsetHeight) + 'px'; }
    else { area.innerHTML = cleanRichHtml(source.value); chipify(area); record(false); opts.onChange?.(plainHtml(area)); }
    area.hidden = sourceMode; source.hidden = !sourceMode;
    srcBtn.setAttribute('aria-pressed', String(sourceMode));
    toolbar.querySelectorAll('button, select, input').forEach((x) => { if (x !== srcBtn) x.disabled = sourceMode; });
  }, { class: 'tb wide mono', 'aria-pressed': 'false' });
  source.addEventListener('input', () => opts.onChange?.(cleanRichHtml(source.value)));

  const sep = () => h('span', { class: 'tbsep' });
  const toolbar = h('div', { class: 'rte-bar', role: 'toolbar', 'aria-label': 'Formatting' },
    fontSel, sizeSel, sep(),
    btn(h('b', {}, 'B'), 'Bold (Ctrl+B)', () => cmd('bold')), btn(h('i', {}, 'I'), 'Italic (Ctrl+I)', () => cmd('italic')),
    btn(h('u', {}, 'U'), 'Underline (Ctrl+U)', () => cmd('underline')), btn(h('s', {}, 'S'), 'Strikethrough', () => cmd('strikeThrough')),
    h('label', { class: 'tbcolor', title: 'Text color' }, 'A', colorIn), h('label', { class: 'tbcolor mark', title: 'Highlight' }, 'H', markIn), sep(),
    btn('Link', 'Add a link', addLink, { class: 'tb wide' }), btn('Unlink', 'Remove the link', () => cmd('unlink'), { class: 'tb wide' }), sep(),
    btn(alignIcon('left'), 'Align left', () => cmd('justifyLeft')), btn(alignIcon('center'), 'Center', () => cmd('justifyCenter')),
    btn(alignIcon('right'), 'Align right', () => cmd('justifyRight')), btn(alignIcon('justify'), 'Justify', () => cmd('justifyFull')), sep(),
    btn('•', 'Bulleted list', () => cmd('insertUnorderedList')), btn('1.', 'Numbered list', () => cmd('insertOrderedList')),
    btn('⇤', 'Decrease indent', () => cmd('outdent')), btn('⇥', 'Increase indent', () => cmd('indent')), sep(),
    btn('Tx', 'Clear formatting', () => { cmd('removeFormat'); cmd('unlink'); }), btn('↶', 'Undo (Ctrl+Z)', () => go(-1)), btn('↷', 'Redo (Ctrl+Y)', () => go(1)),
    sigBtn ? [sep(), sigBtn] : null, h('span', { class: 'grow' }), srcBtn);
  const el = h('div', { class: 'rte' }, toolbar, area, source);
  return { el, area, source, getHtml: () => (sourceMode ? cleanRichHtml(source.value) : plainHtml(area)) };
}

function alignIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('width', '15'); svg.setAttribute('height', '15');
  const lines = { left: [[2, 14], [2, 10], [2, 14], [2, 9]], center: [[2, 14], [4, 12], [2, 14], [5, 11]], right: [[2, 14], [6, 14], [2, 14], [7, 14]], justify: [[2, 14], [2, 14], [2, 14], [2, 14]] }[kind];
  lines.forEach(([x1, x2], i) => { const l = document.createElementNS('http://www.w3.org/2000/svg', 'line'); l.setAttribute('x1', x1); l.setAttribute('x2', x2); l.setAttribute('y1', 3 + i * 3.4); l.setAttribute('y2', 3 + i * 3.4); l.setAttribute('stroke', 'currentColor'); l.setAttribute('stroke-width', '1.6'); svg.append(l); });
  return svg;
}

export function emailEditor(content, opts = {}) {
  const c = { subject: '', preheader: '', from_name: '', reply_to: '', mode: 'blocks', blocks: [], html: '', ...structuredClone(content || {}) };
  if (!Array.isArray(c.blocks)) c.blocks = [];
  let lastField = null;
  let timer = null;
  let propNames = null;
  const remember = (el) => { el.addEventListener('focus', () => { lastField = el; }); return el; };
  const changed = () => { opts.onChange?.(c); clearTimeout(timer); timer = setTimeout(refresh, 350); };
  const b0 = state.brand;

  const frame = h('iframe', { sandbox: '', title: 'Email preview' });
  const subj = h('div', { class: 'subj' });
  const frameBox = h('div', { class: 'frame' }, subj, frame);
  async function refresh() {
    try {
      const r = await api('POST', B('/render'), { content: c, marketing: opts.marketing !== false, sample_event: opts.sampleEvent?.() || {} });
      frame.srcdoc = r.html;
      fill(subj, h('small', {}, `From: ${c.from_name || b0.from_name || b0.name}${c.reply_to ? ` · replies to ${c.reply_to}` : ''}`), h('b', {}, r.subject || '(no subject line yet)'), h('span', {}, c.preheader || 'Preview text shows here in the inbox'));
    } catch (e) { fill(subj, h('span', {}, 'Preview unavailable: ' + e.message)); }
  }

  const put = (tag) => {
    const el = lastField && document.contains(lastField) ? lastField : null;
    if (!el) { navigator.clipboard?.writeText(tag); toast(`Copied ${tag}. Click into a field and paste.`); return; }
    if (el._insert) { el._insert(tag); return; }
    const s = el.selectionStart ?? el.value.length;
    el.value = el.value.slice(0, s) + tag + el.value.slice(el.selectionEnd ?? s);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus(); el.selectionStart = el.selectionEnd = s + tag.length;
  };
  async function insertTag(anchor) {
    if (!propNames) propNames = (await api('GET', B('/prop-names')).catch(() => ({ names: [] }))).names;
    const item = (label, tag) => ({ label: `${label}`, onclick: () => put(tag) });
    menu(anchor, [
      { label: 'About the person' },
      item('First name (or "there")', '{{ first_name|default:"there" }}'), item('Last name', '{{ last_name }}'), item('Email address', '{{ email }}'),
      ...(propNames.length ? ['-', { label: 'Your custom details' }, ...propNames.slice(0, 30).map((n) => item(n, `{{ props.${n} }}`))] : []),
      ...(opts.eventFields?.().length ? ['-', { label: 'From the event that started this' }, ...opts.eventFields().map((n) => item(n, `{{ event.${n} }}`))] : []),
      '-', { label: 'About the brand' },
      item('Brand name', '{{ brand.name }}'), item('Website', '{{ brand.website }}'), item('Unsubscribe link', '{{ unsubscribe_url }}'),
    ]);
  }

  const list = h('div', { class: 'blocks' });
  const move = (i, d) => { const j = i + d; if (j < 0 || j >= c.blocks.length) return; [c.blocks[i], c.blocks[j]] = [c.blocks[j], c.blocks[i]]; draw(); changed(); list.children[j]?.querySelector('button')?.focus(); };
  const full = () => { if (c.blocks.length < MAX_BLOCKS) return false; toast(`An email can have up to ${MAX_BLOCKS} blocks.`, true); return true; };
  const set = (b, k) => (v) => { b[k] = v; changed(); };
  const colorPick = (b, key, label, fallback) => {
    const reset = h('button', { type: 'button', class: 'btn ghost small', hidden: !b[key], onclick: () => { delete b[key]; inp.value = fallback; reset.hidden = true; changed(); } }, 'Reset');
    const inp = h('input', { type: 'color', value: b[key] || fallback, 'aria-label': label, oninput: (e) => { b[key] = e.target.value; reset.hidden = false; changed(); } });
    return h('label', { class: 'f' }, label, h('div', { class: 'row' }, inp, reset));
  };
  const theme = () => state.brand?.theme || {};
  function blockFields(b) {
    switch (b.type) {
      case 'heading': return [remember(input(b.text, set(b, 'text'), { 'aria-label': 'Heading text' })),
        h('div', { class: 'row', style: { marginTop: '6px', alignItems: 'flex-end' } }, select([['h1', 'Large'], ['h2', 'Medium'], ['h3', 'Small']], b.size || 'h2', set(b, 'size'), { class: 'inline', 'aria-label': 'Size' }), select(ALIGN, b.align || 'left', set(b, 'align'), { class: 'inline', 'aria-label': 'Alignment' }),
          colorPick(b, 'color', 'Color', theme().text || '#22252a'))];
      case 'text': {
        // An older text block keeps its whole-block alignment; the toolbar's alignment works per paragraph on top.
        const ed = richEditor(b.rich != null ? b.rich : markdownToRich(b.text), { signatures: true, align: b.align, onChange: (html) => { b.rich = html; delete b.text; changed(); } });
        remember(ed.area); remember(ed.source);
        return [ed.el];
      }
      case 'button': return [h('div', { class: 'grid cols-2' }, field('Button text', remember(input(b.label, set(b, 'label')))), field('Goes to', remember(input(b.url, set(b, 'url'), { placeholder: 'https://' })))),
        h('div', { class: 'row', style: { marginTop: '8px', alignItems: 'flex-end' } }, field('Position', select(ALIGN, b.align || 'left', set(b, 'align'), { class: 'inline' })),
          colorPick(b, 'color', 'Button color', theme().primary || '#1f6feb'), colorPick(b, 'text_color', 'Text color', theme().button_text || '#ffffff'))];
      case 'image': { const src = input(b.src, set(b, 'src'), { placeholder: 'https://…/photo.jpg' }); return [h('div', { class: 'row', style: { alignItems: 'flex-end' } }, h('div', { class: 'grow' }, field('Image', src, 'Upload a picture from your computer, or paste a link to one that is already online.')), uploadButton((url) => { src.value = url; set(b, 'src')(url); })),
        h('div', { class: 'grid cols-2' }, field('Describe the image', input(b.alt, set(b, 'alt')), 'Read aloud by screen readers and shown if the image is blocked.'), field('Clicking it goes to (optional)', input(b.href, set(b, 'href')))),
        h('div', { class: 'row', style: { marginTop: '8px' } },
          field('Width in pixels', input(b.width || 536, (v) => set(b, 'width')(Math.max(40, Math.min(536, Number(v) || 536))), { type: 'number', min: 40, max: 536, class: 'inline', style: 'width:110px' }), '536 is the full width.'),
          field('Position', select(ALIGN, b.align || 'center', set(b, 'align'), { class: 'inline' })))]; }
      case 'products': return [h('div', { class: 'grid cols-2' },
        field('Show', select([['best', 'Best sellers (last 30 days)'], ['viewed', 'What they looked at'], ['cart', 'Items in their cart or order']], b.source || 'best', set(b, 'source'))),
        field('How many', select([1, 2, 3, 4, 5, 6].map((n) => [n, String(n)]), b.count || 4, (v) => set(b, 'count')(Number(v))))),
        field('Button text', input(b.label || '', set(b, 'label'), { placeholder: 'Shop now' })),
        h('small', {}, 'Pictures, names and prices come from your Shopify products (Settings → Shopify). "What they looked at" needs the site script (Settings → Your website). "Items in their cart or order" works in automations that start from a checkout, an order or a product view. If there is nothing to show for someone, the block is left out of their email. The preview shows a few of your products, or made-up ones until yours arrive.')];
      case 'divider': return [colorPick(b, 'color', 'Line color', '#e5e7eb')];
      case 'spacer': return [field('Height in pixels', input(b.size, (v) => set(b, 'size')(Number(v) || 24), { type: 'number', min: 4, max: 120, class: 'inline', style: 'width:100px' }))];
      case 'signature': {
        const pick = select([[0, 'The default signature']], b.signature_id || 0, (v) => set(b, 'signature_id')(Number(v)), { class: 'inline', 'aria-label': 'Which signature' });
        loadSignatures().then((sigs) => {
          fill(pick, ...[[0, 'The default signature'], ...sigs.map((s) => [s.id, s.name])].map(([v, l]) => h('option', { value: v, selected: Number(v) === Number(b.signature_id || 0) }, l)));
          if (!sigs.length) pick.after(h('small', { style: { display: 'block', color: 'var(--bad)' } }, 'No saved signatures yet. Add one in Settings → Signatures.'));
        });
        return [h('div', { class: 'row' }, pick, select(ALIGN, b.align || 'left', set(b, 'align'), { class: 'inline', 'aria-label': 'Alignment' })),
          h('small', {}, 'Shows the signature as it is saved when the email goes out, so later edits to it carry through.')];
      }
      case 'html': return [remember(textarea(b.html, set(b, 'html'), { class: 'code', style: 'min-height:140px', spellcheck: 'false', 'aria-label': 'HTML' }))];
      default: return [];
    }
  }
  function draw() {
    fill(list, ...c.blocks.map((b, i) => h('div', { class: 'block' },
      h('header', {}, h('b', {}, BLOCKS[b.type]?.[0] || b.type),
        h('button', { class: 'btn ghost small', 'aria-label': 'Move up', title: 'Move up', disabled: i === 0, onclick: () => move(i, -1) }, icon('up')),
        h('button', { class: 'btn ghost small', 'aria-label': 'Move down', title: 'Move down', disabled: i === c.blocks.length - 1, onclick: () => move(i, 1) }, icon('down')),
        h('button', { class: 'btn ghost small', 'aria-label': 'Duplicate', title: 'Duplicate', onclick: () => { if (full()) return; c.blocks.splice(i + 1, 0, structuredClone(b)); draw(); changed(); } }, icon('copy')),
        h('button', { class: 'btn ghost small', 'aria-label': 'Remove', title: 'Remove', onclick: () => { c.blocks.splice(i, 1); draw(); changed(); } }, icon('x'))),
      blockFields(b))),
    h('div', { class: 'addrow' }, h('span', {}, 'Add'), Object.entries(BLOCKS).map(([k, [label, make]]) =>
      h('button', { class: 'btn small', onclick: () => { if (full()) return; c.blocks.push(make()); draw(); changed(); list.children[c.blocks.length - 1]?.querySelector('input, textarea, [contenteditable]')?.focus(); } }, label))));
  }

  const htmlBox = remember(textarea(c.html, (v) => { c.html = v; changed(); }, { class: 'code', spellcheck: 'false', 'aria-label': 'Email HTML' }));
  const sigTagBtn = h('button', { class: 'btn small', onclick: async (e) => {
    const anchor = e.currentTarget;
    const sigs = await loadSignatures();
    if (!sigs.length) { toast('No saved signatures yet. Add one in Settings → Signatures.', true); return; }
    lastField = htmlBox;
    menu(anchor, [{ label: 'Put in a tag for' }, { label: 'The default signature', onclick: () => put('{% signature %}') }, ...sigs.map((s) => ({ label: s.name, onclick: () => put(`{% signature "${s.name.replace(/"/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}" %}`) }))]);
  } }, 'Insert signature');
  const body = h('div', {});
  const drawBody = () => {
    fill(body, c.mode === 'html'
      ? h('div', { class: 'stack' }, h('div', { class: 'note' }, 'Type or paste a finished HTML email. Personal details like {{ first_name }} still work, {% signature %} puts in your saved signature, and an unsubscribe footer is added if the HTML has none.'),
        h('div', { class: 'row' }, sigTagBtn), htmlBox)
      : list);
    if (c.mode !== 'html') draw();
  };

  function sendTest() {
    let to = state.email;
    const m = modal({
      title: 'Send a test',
      body: h('div', { class: 'stack' }, field('Send to', input(to, (v) => { to = v; }, { type: 'email' })),
        h('div', { class: 'note' }, state.brand.provider === 'none'
          ? 'No sending service is connected yet, so the test is written to the Outbox for you to read instead of being emailed.'
          : `This sends one real email through ${state.brand.provider === 'smtp' ? 'your mail server' : 'Resend'}, with sample details filled in.`)),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: act(async () => {
          const r = await api('POST', B('/test-send'), { content: c, to, marketing: opts.marketing !== false, sample_event: opts.sampleEvent?.() || {} });
          m.close();
          if (r.message.status === 'sent') toast(`Test sent to ${to}.`);
          else if (r.message.status === 'dry') toast('Test written to the Outbox (nothing was emailed).');
          else toast(`The test did not send: ${r.message.reason}`, true);
        }) }, 'Send test')],
    });
  }

  const tagBtn = h('button', { class: 'btn small', onmousedown: (e) => e.preventDefault(), onclick: (e) => insertTag(e.currentTarget) }, 'Insert a personal detail');
  const el = h('div', { class: 'editor' },
    h('div', { class: 'stack' },
      h('div', { class: 'card stack' },
        field('Subject line', remember(input(c.subject, (v) => { c.subject = v; changed(); }, { maxlength: 300 }))),
        field('Preview text', remember(input(c.preheader, (v) => { c.preheader = v; changed(); }, { maxlength: 300 })), 'The grey line shown after the subject in most inboxes.'),
        h('details', { open: c.from_name || c.reply_to ? true : null }, h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: '14px' } }, 'Sender for this email'),
          h('div', { class: 'grid cols-2', style: { marginTop: '10px' } },
            field('From name (optional)', input(c.from_name, (v) => { c.from_name = v; changed(); }, { maxlength: 120, placeholder: b0.from_name || b0.name }), `Address stays ${b0.from_email || 'the brand From address'}.`),
            field('Replies go to (optional)', input(c.reply_to, (v) => { c.reply_to = v.trim(); changed(); }, { type: 'email', placeholder: b0.reply_to || b0.from_email || 'Same as the From address' }), 'Leave blank to use the brand setting.'))),
        h('div', { class: 'row' }, seg([['blocks', 'Design'], ['html', 'HTML']], c.mode, (v) => { c.mode = v; drawBody(); changed(); }), h('div', { class: 'grow' }), tagBtn)),
      body),
    h('div', { class: 'preview stack' },
      h('div', { class: 'row' }, seg([['100%', 'Desktop'], ['375px', 'Phone']], '100%', (w) => { frameBox.style.width = w; }), h('div', { class: 'grow' }),
        h('button', { class: 'btn small', onclick: sendTest }, icon('send'), 'Send a test')),
      frameBox));
  drawBody();
  refresh();
  return { el, get: () => structuredClone(c), refresh };
}

// ---- rule builder ----
const FIELDS = [['email', 'Email address'], ['first_name', 'First name'], ['last_name', 'Last name'], ['status', 'Email status'], ['created_at', 'Date added'], ['props', 'A custom detail…']];
const OPS = [['eq', 'is'], ['neq', 'is not'], ['contains', 'contains'], ['not_contains', 'does not contain'], ['starts', 'starts with'], ['ends', 'ends with'], ['set', 'is filled in'], ['unset', 'is empty'],
  ['gt', 'is more than'], ['lt', 'is less than'], ['gte', 'is at least'], ['lte', 'is at most'], ['in_last_days', 'is within the last … days'], ['not_in_last_days', 'is not within the last … days']];

export function rulesBuilder(rules, { lists = [], eventNames = [], allowEvent = false, onChange } = {}) {
  rules.match = rules.match === 'any' ? 'any' : 'all';
  rules.conditions = Array.isArray(rules.conditions) ? rules.conditions : [];
  const wrap = h('div', { class: 'rules' });
  const changed = () => onChange?.(rules);
  const dl = 'ev-' + Math.random().toString(36).slice(2);
  const fields = allowEvent ? [...FIELDS, ['event', 'A detail of the starting event…']] : FIELDS;

  function row(c, i) {
    const redraw = () => { draw(); changed(); };
    const typeSel = select([['prop', 'Detail about the person'], ['list', 'List'], ['event', 'Something they did']], c.type || 'prop', (v) => {
      rules.conditions[i] = v === 'list' ? { type: 'list', op: 'in', list_id: lists[0]?.id || 0 } : v === 'event' ? { type: 'event', name: '', op: 'at_least', count: 1, days: 0 } : { type: 'prop', field: 'email', op: 'contains', value: '' };
      redraw();
    }, { 'aria-label': 'Condition type' });
    let parts;
    if (c.type === 'list') {
      parts = [select([['in', 'is on'], ['not_in', 'is not on']], c.op, (v) => { c.op = v; changed(); }, { 'aria-label': 'On or not on' }), select(lists.map((l) => [l.id, l.name]), c.list_id, (v) => { c.list_id = Number(v); changed(); }, { 'aria-label': 'List' })];
    } else if (c.type === 'event') {
      parts = [input(c.name, (v) => { c.name = v; changed(); }, { placeholder: 'Event name', list: dl, 'aria-label': 'Event name' }),
        select([['at_least', 'at least'], ['at_most', 'at most'], ['never', 'never']], c.op, (v) => { c.op = v; redraw(); }, { 'aria-label': 'How many times' }),
        c.op === 'never' ? null : [input(c.count, (v) => { c.count = Number(v) || 0; changed(); }, { type: 'number', min: 0, 'aria-label': 'Times' }), 'times'],
        'in the last', input(c.days, (v) => { c.days = Number(v) || 0; changed(); }, { type: 'number', min: 0, 'aria-label': 'Days' }), 'days (0 = ever)'];
    } else {
      const f = String(c.field || 'email');
      const kind = f.startsWith('props.') ? 'props' : f.startsWith('event.') ? 'event' : f;
      parts = [select(fields, kind, (v) => { c.field = v === 'props' ? 'props.' : v === 'event' ? 'event.' : v; redraw(); }, { 'aria-label': 'Detail' }),
        kind === 'props' || kind === 'event' ? input(f.slice(kind.length + 1), (v) => { c.field = `${kind}.${v.trim()}`; changed(); }, { placeholder: 'name of the detail', 'aria-label': 'Detail name' }) : null,
        select(OPS, c.op || 'eq', (v) => { c.op = v; redraw(); }, { 'aria-label': 'Comparison' }),
        ['set', 'unset'].includes(c.op) ? null
          : kind === 'status' && ['eq', 'neq'].includes(c.op) ? select([['subscribed', 'Subscribed'], ['none', 'No consent yet'], ['unsubscribed', 'Unsubscribed'], ['bounced', 'Bounced'], ['complained', 'Reported spam']], c.value || 'subscribed', (v) => { c.value = v; changed(); }, { 'aria-label': 'Status' })
            : input(c.value, (v) => { c.value = v; changed(); }, { 'aria-label': 'Value', ...(/days/.test(c.op) ? { type: 'number', min: 0 } : {}) })];
      if (kind === 'status' && ['eq', 'neq'].includes(c.op) && !c.value) c.value = 'subscribed';
    }
    return h('div', { class: 'rule' }, typeSel, parts, h('div', { class: 'grow' }), h('button', { class: 'btn ghost small', 'aria-label': 'Remove condition', onclick: () => { rules.conditions.splice(i, 1); redraw(); } }, icon('x')));
  }
  function draw() {
    fill(wrap, 
      rules.conditions.length > 1 ? h('div', { class: 'row' }, 'Match', select([['all', 'all of these'], ['any', 'any of these']], rules.match, (v) => { rules.match = v; changed(); }, { class: 'inline', 'aria-label': 'Match' })) : null,
      ...rules.conditions.map(row),
      h('div', {}, h('button', { class: 'btn small', onclick: () => { rules.conditions.push({ type: 'prop', field: 'email', op: 'contains', value: '' }); draw(); changed(); } }, icon('plus'), 'Add a condition')),
      h('datalist', { id: dl }, eventNames.map((n) => h('option', { value: n }))));
  }
  draw();
  return wrap;
}

// The box for writing a text message: live count, personal details, a phone-style preview and a test send.
// opts: { marketing, onChange(body), eventFields() }
export function smsEditor(body, opts = {}) {
  let value = body || '';
  const marketing = opts.marketing !== false;
  const box = textarea(value, (x) => { value = x; opts.onChange?.(value); refresh(); }, { rows: 5, maxlength: 1200, 'aria-label': 'Text message', placeholder: 'Hi {{ first_name|default:"there" }}, …' });
  const bubble = h('div', { class: 'sms-bubble' }, '');
  const count = h('small', { 'aria-live': 'polite' }, '');
  let t; let propNames = null;
  const refresh = () => { clearTimeout(t); t = setTimeout(async () => {
    try {
      const r = await api('POST', B('/sms-preview'), { body: value, marketing });
      bubble.textContent = r.text || 'Your text shows here as you write it.';
      fill(count, r.text ? `${r.chars} characters, sent as ${r.segments} text${r.segments === 1 ? '' : 's'}.` : '',
        r.segments > 1 ? ' Carriers bill each part, so shorter costs less.' : '', r.unicode ? ' An emoji or special character lowers the limit to 70 per part.' : '');
    } catch (e) { count.textContent = e.message; }
  }, 250); };
  refresh();
  const put = (tag) => { const s0 = box.selectionStart ?? box.value.length; box.value = box.value.slice(0, s0) + tag + box.value.slice(box.selectionEnd ?? s0); box.dispatchEvent(new Event('input', { bubbles: true })); box.focus(); box.selectionStart = box.selectionEnd = s0 + tag.length; };
  const insert = async (e) => {
    const anchor = e.currentTarget;
    if (!propNames) propNames = (await api('GET', B('/prop-names')).catch(() => ({ names: [] }))).names;
    const item = (label, tag) => ({ label, onclick: () => put(tag) });
    menu(anchor, [item('First name (or "there")', '{{ first_name|default:"there" }}'), item('Brand name', '{{ brand.name }}'), item('Website', '{{ brand.website }}'),
      ...(propNames.length ? ['-', { label: 'Your custom details' }, ...propNames.slice(0, 30).map((n) => item(n, `{{ props.${n} }}`))] : []),
      ...(opts.eventFields?.().length ? ['-', { label: 'From the event that started this' }, ...opts.eventFields().map((n) => item(n, `{{ event.${n} }}`))] : [])]);
  };
  const test = () => {
    let to = '';
    const m = modal({
      title: 'Send a test text',
      body: h('div', { class: 'stack' }, field('Mobile number', input('', (x) => { to = x; }, { type: 'tel', autocomplete: 'tel', placeholder: '(555) 555-0142' }), state.brand.sms_provider === 'none' ? 'No texting service is connected yet, so the test is written to the Outbox instead of being sent.' : 'A real text is sent to this number, with sample details filled in.')),
      actions: [h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: act(async () => {
        const r = await api('POST', B('/test-sms'), { body: value, to, marketing });
        m.close();
        if (r.message.status === 'sent') toast('Test text sent.'); else if (r.message.status === 'dry') toast('Written to the Outbox (nothing was sent).'); else toast(r.message.reason || 'The test could not be sent.', true);
      }) }, 'Send test')],
    });
  };
  const el = h('div', { class: 'grid cols-2 sms-editor' },
    h('div', { class: 'stack', style: { gap: '8px' } }, box,
      h('div', { class: 'row' }, h('button', { class: 'btn small', type: 'button', onclick: insert }, 'Insert a personal detail'), h('button', { class: 'btn small', type: 'button', onclick: test }, icon('send'), 'Send a test'), h('div', { class: 'grow' })),
      count,
      marketing ? h('small', {}, 'Your brand name and "Reply STOP to opt out" are added for you when the text does not already say them.') : null),
    h('div', { class: 'sms-phone', 'aria-label': 'Preview' }, bubble));
  return { el, get: () => value };
}
