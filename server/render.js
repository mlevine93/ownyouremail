// Turns stored email content (blocks or raw HTML) into a finished message for one person.
import { parse } from './db.js';
import { cleanRichHtml, nextTag, decode, MAX_BLOCKS } from '../web/richtext.js';

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Each filter is "|" then anything but a pipe or brace. Written so a run of pipes with no closing braces is read once,
// not retried in every possible grouping (that used to freeze the whole app).
// Each pattern below reads a stretch of text one way only. Two neighbouring "any spaces" parts, or a lazy part next to
// one, let a tag with no ending be re-read in every possible split, which can hold the whole app up.
const TAG = /\{\{([^{}]*)\}\}/g; // the inside is split into name and filters after the match
const UNSUB_URL_TAG = /\{%\s*unsubscribe_link\s*%\}/g;
const UNSUB_TAG = /\{%\s*unsubscribe(?:\s*(['"])(.{0,200}?)\1)?\s*%\}/g;
const IF_TAG = /\{%\s*(if|elif|else|endif)\b([^%]*)%\}/g;

// {% if event.kind == 'letter' %} ... {% elif event.letter_no %} ... {% else %} ... {% endif %}
// Supports: a value on its own (true when filled in), ==, !=, not, and, or. Blocks can be nested.
function condition(source, ctx, coded) {
  const quoted = [];
  const expr = (coded ? decode(source) : String(source)).replace(/'[^']*'|"[^"]*"/g, (m) => { quoted.push(m.slice(1, -1)); return `\u0000${quoted.length - 1}\u0000`; });
  const value = (t) => {
    const s = t.trim();
    const q = /^\u0000(\d+)\u0000$/.exec(s);
    if (q) return quoted[Number(q[1])];
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (s === 'true' || s === 'True') return true;
    if (s === 'false' || s === 'False' || s === 'None') return false;
    return lookup(ctx, s);
  };
  const truthy = (v) => !(v == null || v === '' || v === false || v === 0);
  const one = (t) => {
    let s = t.trim(); let neg = false;
    while (/^not\s+/.test(s)) { neg = !neg; s = s.replace(/^not\s+/, ''); }
    const m = /^(.*?)\s*(==|!=)\s*(.*)$/.exec(s);
    const r = m ? (String(value(m[1]) ?? '') === String(value(m[3]) ?? '')) === (m[2] === '==') : truthy(value(s));
    return neg ? !r : r;
  };
  return expr.split(/\s+or\s+/).some((part) => part.split(/\s+and\s+/).every(one));
}

export function applyConditionals(str, ctx, coded = false) {
  const src = String(str ?? '');
  if (!src.includes('{%')) return src;
  const root = { parts: [] };
  const stack = [{ node: root, branch: root }];
  let last = 0;
  IF_TAG.lastIndex = 0;
  for (let m; (m = IF_TAG.exec(src));) {
    const top = stack[stack.length - 1];
    top.branch.parts.push(src.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] === 'if') {
      const node = { branches: [{ cond: m[2].trim(), parts: [] }] };
      top.branch.parts.push(node);
      stack.push({ node, branch: node.branches[0] });
    } else {
      if (stack.length < 2) return src; // a stray elif/else/endif: leave the text exactly as written
      if (m[1] === 'endif') stack.pop();
      else { const b = { cond: m[1] === 'else' ? null : m[2].trim(), parts: [] }; top.node.branches.push(b); top.branch = b; }
    }
  }
  if (stack.length !== 1) return src; // an {% if %} that never closes: leave it alone
  root.parts.push(src.slice(last));
  const out = (parts) => parts.map((p) => {
    if (typeof p === 'string') return p;
    const hit = p.branches.find((b) => b.cond === null || condition(b.cond, ctx, coded));
    return hit ? out(hit.parts) : '';
  }).join('');
  return out(root.parts);
}

function lookup(ctx, path) {
  // Accept the tag names people bring from other tools: person.first_name, organization.name.
  let p = String(path).trim().replace(/^person\./, '').replace(/^organization\./, 'brand.');
  let v = ctx;
  for (const k of p.split('.')) {
    if (v == null || typeof v !== 'object' || !Object.hasOwn(v, k)) { v = undefined; break; }
    v = v[k];
  }
  if (v === undefined && ctx.props && Object.hasOwn(ctx.props, p)) v = ctx.props[p];
  return v;
}

function applyFilters(value, filters) {
  let v = value;
  for (const raw of String(filters || '').split('|').map((f) => f.trim()).filter(Boolean)) {
    const m = /^(\w+)\s*(?::\s*(?:(['"])(.*)\2|(\S+)))?$/.exec(raw);
    if (!m) continue;
    const arg = m[3] ?? m[4] ?? '';
    const empty = v == null || v === '';
    switch (m[1]) {
      case 'default': if (empty) v = arg; break;
      case 'upper': if (!empty) v = String(v).toUpperCase(); break;
      case 'lower': if (!empty) v = String(v).toLowerCase(); break;
      case 'title': if (!empty) v = String(v).replace(/\b\p{L}/gu, (c) => c.toUpperCase()); break;
      case 'first_word': if (!empty) v = String(v).trim().split(/\s+/)[0]; break;
      default: break;
    }
  }
  return v;
}

// Replace merge tags. With escape on, values are HTML-escaped (the template itself is trusted, the data is not).
export function renderTags(str, ctx, { escape = true } = {}) {
  const out = (v) => (escape ? esc(v) : String(v ?? ''));
  return applyConditionals(str, ctx, escape)
    .replace(UNSUB_URL_TAG, () => out(ctx.unsubscribe_url || '#'))
    .replace(UNSUB_TAG, (_, _q, label) =>
      escape ? `<a href="${esc(ctx.unsubscribe_url || '#')}">${esc(label || 'Unsubscribe')}</a>` : String(ctx.unsubscribe_url || ''))
    .replace(TAG, (whole, inside) => {
      const bar = inside.indexOf('|');
      const path = (bar < 0 ? inside : inside.slice(0, bar)).trim();
      if (!path) return whole; // no name: leave the text exactly as written
      const filters = bar < 0 ? '' : inside.slice(bar);
      // In HTML, a tag's own text may be stored with character codes (always so inside href="…"); the value is escaped again below.
      const v = applyFilters(lookup(ctx, path), escape ? decode(filters) : filters);
      return v == null || typeof v === 'object' ? '' : out(v);
    });
}

const safeUrl = (u) => {
  const s = String(u || '').trim();
  return /^(https?:\/\/|mailto:|tel:|sms:|\{\{|#|\u0000)/i.test(s) ? s : s ? 'https://' + s.replace(/^\/+/, '') : '#';
};

// Small, safe subset of markdown for text blocks: **bold**, *italic*, [label](url), blank line = new paragraph.
export function markdown(text, linkColor) {
  const tags = [];
  let s = String(text ?? '').replace(/\{\{[^{}]*\}\}|\{%[^{}]*%\}/g, (m) => { tags.push(m); return `\u0000${tags.length - 1}\u0000`; });
  s = esc(s)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${safeUrl(url.replace(/&amp;/g, '&')).replace(/&/g, '&amp;')}" style="color:${linkColor};text-decoration:underline;">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px;">${p.replace(/\n/g, '<br>')}</p>`).join('');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => tags[+i]);
}

export const DEFAULT_THEME = {
  bg: '#f4f2ee', card: '#ffffff', text: '#22252a', muted: '#6b7280', primary: '#1f6feb', button_text: '#ffffff',
  font: 'Helvetica, Arial, sans-serif', heading_font: '', font_size: 12, link: '', radius: 10, logo_width: 140, header_align: 'center',
};
// Sizes are chosen in points, like a word processor. 12pt is 16px, the size every email used before sizes could be set.
export const ptToPx = (pt) => Math.round(pt * 4 / 3 * 10) / 10;
const hex = (v, d) => (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v) ? v : d);
const fontOk = (v) => typeof v === 'string' && /^[\w\s,'"-]{1,120}$/.test(v);

export function themeOf(brand) {
  const t = { ...DEFAULT_THEME, ...(typeof brand.theme === 'string' ? parse(brand.theme, {}) : brand.theme || {}) };
  for (const k of ['bg', 'card', 'text', 'muted', 'primary', 'button_text']) t[k] = hex(t[k], DEFAULT_THEME[k]);
  t.font = fontOk(t.font) ? t.font : DEFAULT_THEME.font;
  t.heading_font = fontOk(t.heading_font) ? t.heading_font : t.font;
  t.font_size = Math.max(8, Math.min(36, Math.round((Number(t.font_size) || 12) * 2) / 2));
  t.link = hex(t.link, t.primary);
  t.radius = Math.max(0, Math.min(32, Number(t.radius) || 0));
  t.logo_width = Math.max(40, Math.min(400, Number(t.logo_width) || 140));
  t.header_align = ['left', 'center'].includes(t.header_align) ? t.header_align : 'center';
  return t;
}

const align = (a) => (['left', 'center', 'right'].includes(a) ? a : 'left');

function blockHtml(b, t) {
  switch (b?.type) {
    case 'heading': {
      const size = { h1: 28, h2: 22, h3: 18 }[b.size] || 24;
      return `<h2 style="margin:0 0 14px;font-family:${t.heading_font};font-size:${size}px;line-height:1.25;color:${hex(b.color, t.text)};text-align:${align(b.align)};">${markdown(b.text, t.link).replace(/^<p[^>]*>|<\/p>$/g, '').replace(/<\/p><p[^>]*>/g, '<br>')}</h2>`;
    }
    case 'text':
      if (b.rich != null) return `<div style="text-align:${align(b.align)};">${cleanRichHtml(b.rich, { link: t.link, paragraph: '0 0 16px' })}</div>`;
      return `<div style="text-align:${align(b.align)};">${markdown(b.text, t.link)}</div>`;
    case 'signature': {
      const sig = pickSignature(t.signatures, b.signature_id);
      return sig ? `<div style="text-align:${align(b.align)};margin:0 0 16px;">${signatureHtml(sig, t)}</div>` : '';
    }
    case 'button':
      return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="${align(b.align || 'center')}" style="margin:8px ${b.align === 'left' ? '0' : 'auto'} 22px;"><tr><td style="background:${hex(b.color, t.primary)};border-radius:${Math.min(t.radius, 24)}px;"><a href="${esc(safeUrl(b.url))}" style="display:inline-block;padding:13px 26px;font-family:${t.font};font-size:16px;font-weight:bold;color:${hex(b.text_color, t.button_text)};text-decoration:none;">${esc(labelText(b.label || 'Open', t))}</a></td></tr></table>`;
    case 'image': {
      if (!b.src) return '';
      const w = Math.max(40, Math.min(536, Number(b.width) || 536));
      const a = ['left', 'right'].includes(b.align) ? b.align : 'center';
      const margin = a === 'left' ? '0 auto 0 0' : a === 'right' ? '0 0 0 auto' : '0 auto';
      const img = `<img src="${esc(safeUrl(b.src))}" alt="${esc(b.alt || '')}" width="${w}" style="display:block;width:${w}px;max-width:100%;height:auto;border:0;margin:${margin};border-radius:${Math.min(t.radius, 12)}px;">`;
      return `<div style="margin:4px 0 20px;text-align:${a};">${b.href ? `<a href="${esc(safeUrl(b.href))}">${img}</a>` : img}</div>`;
    }
    case 'divider':
      return `<div style="border-top:1px solid ${hex(b.color, '#e5e7eb')};margin:10px 0 24px;font-size:0;line-height:0;">&nbsp;</div>`;
    case 'spacer':
      return `<div style="height:${Math.max(4, Math.min(120, Number(b.size) || 24))}px;font-size:0;line-height:0;">&nbsp;</div>`;
    case 'html':
      return String(b.html || '');
    default:
      return '';
  }
}

// ---- product blocks ----
// A products block is written in only after the personal details are merged, so nothing in a product's name or
// address is ever read as a tag. \u0004P<n>\u0004 marks where block n goes.
const PRODUCT_MARK = /\u0004P(\d+)\u0004/g;
const PRODUCT_SOURCES = ['cart', 'viewed', 'best'];
const money = (amount, currency) => {
  if (amount == null || !Number.isFinite(Number(amount))) return '';
  if (/^[A-Z]{3}$/.test(currency || '')) { try { return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount); } catch {} }
  return Number(amount).toFixed(2);
};
const webOnly = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : '');
function productsHtml(b, t, items) {
  if (!items.length) return '';
  const cols = items.length === 1 ? 1 : 2;
  const w = cols === 1 ? 300 : 252;
  const label = esc(b.label || 'Shop now');
  const cell = (i) => {
    const url = esc(webOnly(i.url) || '#');
    const pic = /^https:\/\//i.test(i.image || '') ? `<a href="${url}"><img src="${esc(i.image)}" alt="${esc(i.title)}" width="${w}" style="display:block;width:100%;max-width:${w}px;height:auto;border:0;margin:0 auto 10px;border-radius:${Math.min(t.radius, 12)}px;"></a>` : '';
    const cost = money(i.price, i.currency);
    const line = [i.quantity > 1 ? `${i.quantity} ×` : '', cost].filter(Boolean).join(' ');
    return `<td width="${cols === 1 ? '100%' : '50%'}" valign="top" style="padding:0 8px 18px;text-align:center;font-family:${t.font};">${pic}`
      + `<div style="font-size:15px;font-weight:bold;line-height:1.35;margin:0 0 4px;"><a href="${url}" style="color:${t.text};text-decoration:none;">${esc(i.title)}</a></div>`
      + (line ? `<div style="font-size:14px;color:${t.muted};margin:0 0 10px;">${esc(line)}</div>` : '')
      + `<a href="${url}" style="display:inline-block;padding:9px 18px;background:${t.primary};color:${t.button_text};border-radius:${Math.min(t.radius, 24)}px;font-size:14px;font-weight:bold;text-decoration:none;">${label}</a></td>`;
  };
  const rows = [];
  for (let k = 0; k < items.length; k += cols) {
    const pair = items.slice(k, k + cols).map(cell);
    if (pair.length < cols) pair.push('<td width="50%" style="padding:0 8px 18px;">&nbsp;</td>');
    rows.push(`<tr>${pair.join('')}</tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 8px;">${rows.join('')}</table>`;
}
const productsText = (b, items) => items.map((i) => `<p>${esc([i.quantity > 1 ? `${i.quantity} × ${i.title}` : i.title, money(i.price, i.currency)].filter(Boolean).join(', '))}: <a href="${esc(webOnly(i.url) || '#')}">\u0003</a>\u0003</p>`).join('');
// Kept under a symbol, so no {{ tag }} can reach the picker.
export const PRODUCTS = Symbol('products');
const productItems = (b, ctx) => {
  const pick = typeof ctx[PRODUCTS] === 'function' ? ctx[PRODUCTS] : null;
  return pick && PRODUCT_SOURCES.includes(b.source) ? pick(b.source, b.count) : [];
};

// Normalise blocks before they are stored. Rich text is cleaned here as well as on every render.
const BLOCK_KEYS = ['type', 'text', 'rich', 'align', 'size', 'label', 'url', 'src', 'alt', 'href', 'width', 'html', 'signature_id', 'color', 'text_color', 'source', 'count'];
export function cleanBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.slice(0, MAX_BLOCKS).filter((b) => b && typeof b === 'object').map((b) => {
    const out = {};
    for (const k of BLOCK_KEYS) if (b[k] != null) out[k] = typeof b[k] === 'number' ? b[k] : String(b[k]).slice(0, k === 'html' || k === 'rich' ? 200000 : 20000);
    if (out.rich != null) out.rich = cleanRichHtml(out.rich);
    if (out.signature_id != null) out.signature_id = Number(out.signature_id) || 0;
    for (const k of ['color', 'text_color']) if (out[k] != null && !/^#[0-9a-f]{3,8}$/i.test(out[k])) delete out[k];
    if (out.type === 'products') {
      out.source = PRODUCT_SOURCES.includes(out.source) ? out.source : 'best';
      out.count = Math.max(1, Math.min(6, Math.round(Number(out.count) || 3)));
    } else { delete out.source; delete out.count; }
    return out;
  });
}

// The same block as blockHtml, shaped for the plain-text version. It is merged and link-checked as HTML and only then
// turned into text, so both versions say the same thing. \u0003…\u0003 marks a button address.
// A heading is capitalised here, before the merge, so tags and the values they bring in keep their own case.
function blockTextHtml(b, t) {
  switch (b?.type) {
    case 'heading': return markdown(b.text, t.link).split(/(\{\{[^{}]*\}\}|\{%[^{}]*%\}|<[^>]*>|&[a-z#0-9]+;)/i).map((p, i) => (i % 2 ? p : p.toUpperCase())).join('');
    case 'button': return `<p>${esc(labelText(b.label || 'Open', t))}: <a href="${esc(safeUrl(b.url))}">\u0003</a>\u0003</p>`;
    case 'divider': return '<p>----------</p>';
    case 'text': case 'signature': case 'html': return blockHtml(b, t);
    default: return '';
  }
}
const blocksText = (html) => stripHtml(html).replace(/\u0003 \(([^\u0003]*)\)\u0003/g, '$1').replace(/\u0003/g, '').trim();

// Links become "label (address)".
export function stripHtml(html) {
  const src = String(html || '').replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '');
  let out = ''; let last = 0; let href = '';
  for (let m; (m = nextTag(src, last));) {
    out += src.slice(last, m.index);
    last = m.end;
    if (m.name === 'a') {
      if (m.closing) { if (href) out += ` (${href})`; href = ''; } else href = (m.attrs.find((a) => a.name === 'href')?.value || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    } else if (m.name === 'br') out += '\n';
    else if (m.closing && /^(p|div|h\d|tr|li)$/.test(m.name)) out += '\n\n';
  }
  return (out + src.slice(last)).replace(/<[^<>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&#0*39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// A saved signature by id, or the brand's default one when the id is 0 or no longer exists.
export function pickSignature(sigs, id) {
  const list = Array.isArray(sigs) ? sigs : [];
  return list.find((s) => Number(id) && Number(s.id) === Number(id)) || list.find((s) => s.is_default) || null;
}
// {% signature %} puts in the default signature, {% signature "Name" %} a named one. Works in pasted HTML too.
const SIG_TAG = /\{%\s*signature(?:\s*(['"])(.{0,200}?)\1)?\s*%\}/g;
// The name in a tag may be written with character codes ("Pat &amp; Sam"), as rich text stores it. A stored name may hold
// codes too (names saved by older versions), so that is the second choice.
function findSignature(list, written) {
  const want = decode(written).toLowerCase();
  return list.find((s) => String(s.name).toLowerCase() === want) || list.find((s) => decode(s.name).toLowerCase() === want);
}
function outsideTags(html, fn) {
  const src = String(html);
  let out = ''; let last = 0;
  for (let m; (m = nextTag(src, last));) { out += fn(src.slice(last, m.index)) + src.slice(m.index, m.end); last = m.end; }
  return out + fn(src.slice(last));
}
// A renamed signature takes its {% signature "Name" %} tags with it.
// sigs: the brand's signatures as they were before the rename.
export function renameSignatureTags(html, sigs, id, to, plain = false) {
  if (typeof html !== 'string' || !html.includes('{%')) return html;
  const name = to.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const swap = (part) => part.replace(SIG_TAG, (m, _q, n) => (n && findSignature(sigs, n)?.id === id ? `{% signature "${name}" %}` : m));
  return plain ? swap(html) : outsideTags(html, swap);
}
export const renameInBlocks = (blocks, sigs, id, to) => blocks.map((b) => {
  const out = { ...b };
  for (const k of ['text', 'rich', 'html', 'label']) if (out[k] != null) out[k] = renameSignatureTags(out[k], sigs, id, to, k === 'label');
  return out;
});
// A signature's own HTML, ready to place. A {% signature %} tag inside a signature comes out empty.
const signatureHtml = (sig, t) => cleanRichHtml(sig.html, { link: t.link, paragraph: '0' }).replace(SIG_TAG, '');
// Tags are only filled in between HTML tags, never inside an attribute such as href="…", where signature HTML
// could end the attribute early.
const tagSignature = (name, t) => {
  const list = Array.isArray(t.signatures) ? t.signatures : [];
  return name ? findSignature(list, name) : pickSignature(list, 0);
};
function applySignatureTags(html, t) {
  if (!String(html).includes('{%')) return html;
  return outsideTags(html, (part) => part.replace(SIG_TAG, (_, _q, name) => {
    const sig = tagSignature(name, t);
    return sig ? signatureHtml(sig, t) : '';
  }));
}
// A button label is plain text, so it takes the signature's words only.
const labelText = (label, t) => String(label).replace(SIG_TAG, (_, _q, name) => {
  const sig = tagSignature(name, t);
  return sig ? stripHtml(signatureHtml(sig, t)) : '';
});

// Last line of defence for every link and image address in the finished email: a merged-in value must never
// make a script link, even when it hides the scheme behind spaces, control characters or character codes.
function neuterLinks(html) {
  const bad = (v, attr) => {
    // Browsers read every digit, leading zeros included; anything out of range becomes a harmless space here.
    const code = (digits, base) => { const n = digits.length > 8 ? -1 : parseInt(digits, base); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '; };
    const s = String(v).replace(/&#x0*([0-9a-f]+);?/gi, (_, n) => code(n, 16))
      .replace(/&#0*(\d+);?/g, (_, n) => code(n, 10)).replace(/&colon;/gi, ':').replace(/&[a-z]+;?/gi, '')
      .replace(/[\u0000-\u0020\u007f-\u00a0\u200b-\u200d\u2028\u2029\ufeff]/g, '').toLowerCase();
    // data: images in pasted HTML are left alone; a data: link is not.
    return /^(javascript|vbscript|livescript):/.test(s) || (/^data:/.test(s) && /href/i.test(attr));
  };
  return html
    .replace(/(\s(href|src)\s*=\s*)(["'])([\s\S]*?)\3/gi, (m, a, attr, q, v) => (bad(v, attr) ? `${a}${q}#${q}` : m))
    .replace(/(\s(href|src)\s*=\s*)([^\s"'>]+)/gi, (m, a, attr, v) => (bad(v, attr) ? `${a}"#"` : m));
}

// Ways an email hides things. Not every way there is, so anything left over after the simple cases counts as "not sure".
const HIDING = /display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|mso-hide|(?:opacity|font-size|max-height|(?<![-\w])height)\s*:\s*0(?![\d.]*[1-9])/i;
const TEXT_ONLY = /<(\w+)\b([^<>]*)>[^<]*<\/\1\s*>/g; // an element holding only text, such as a hidden preview line
// True when the finished HTML holds an <a> people can see and click that goes to this person's unsubscribe page.
// A mention in a title, a comment, a style block or plain text does not count, nor does one in an Outlook conditional.
// When unsure, the answer is no: a second footer is harmless, a missing one is not.
function hasUnsubscribeLink(html, url) {
  const open = html.replace(/<!(?:--)?\s*\[if\b[\s\S]*?(\[endif\]\s*(?:--)?>|$)/gi, '').replace(/<!--[\s\S]*?(-->|$)/g, '').replace(TEXT_ONLY, (m, _tag, attrs) => (HIDING.test(attrs) ? '' : m));
  if (/\[(if|endif)\b/i.test(open) || HIDING.test(open)) return false;
  const src = open.replace(/<(style|script|title|textarea|template|noscript|xmp|iframe|svg|math|select)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
  let last = 0;
  for (let m; (m = nextTag(src, last));) {
    last = m.end;
    const attr = (n) => m.attrs.find((a) => a.name === n)?.value;
    if (attr('hidden') != null) return false;
    if (m.name !== 'a' || m.closing || decode(attr('href') ?? '').trim() !== url) continue;
    const close = src.slice(m.end).search(/<\/a\b|<a\b/i);
    const inside = close === -1 ? src.slice(m.end) : src.slice(m.end, m.end + close);
    if (/<img\b/i.test(inside) || stripHtml(inside)) return true;
  }
  return false;
}

function footerHtml(brand, t, marketing) {
  const lines = [`<strong>${esc(brand.name)}</strong>`];
  if (brand.postal_address) lines.push(esc(brand.postal_address));
  if (marketing) lines.push(`You are getting this because you signed up with ${esc(brand.name)}. <a href="{{ unsubscribe_url }}" style="color:${t.muted};text-decoration:underline;">Unsubscribe</a>`);
  return `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;"><tr><td style="padding:18px 32px 8px;font-family:${t.font};font-size:12px;line-height:1.6;color:${t.muted};text-align:center;">${lines.join('<br>')}</td></tr></table>`;
}

// content = { subject, preheader, mode, blocks, html }
export function buildEmail(brand, content, ctx, { marketing = true } = {}) {
  const t = { ...themeOf(brand), signatures: brand.signatures || [] };
  // Font names sit inside style="..." attributes, so a double quote in them would end the attribute early.
  t.font = t.font.replace(/"/g, "'");
  t.heading_font = t.heading_font.replace(/"/g, "'");
  const blocks = Array.isArray(content.blocks) ? content.blocks : parse(content.blocks, []);
  const subject = renderTags(content.subject, ctx, { escape: false }).replace(/[\r\n]+/g, ' ').trim();
  const preheader = renderTags(content.preheader, ctx, { escape: false });
  let html;
  let text;
  if (content.mode === 'html') {
    html = String(content.html || '');
    // Notes for the author never reach the inbox, and tags inside them must not count as a real unsubscribe link.
    // Outlook's conditional markers (<!--[if mso]> ... <![endif]--> and <!--<![endif]-->) are kept.
    html = html.replace(/<!--(?!\[if|<!\[|>)[\s\S]*?-->/g, '');
    html = applySignatureTags(html, t);
    // Settle if/else first, so an unsubscribe link sitting in a branch that is not shown does not count.
    html = applyConditionals(html, ctx);
    html = renderTags(html, ctx);
    // A marketing email always carries a working unsubscribe link, even if the pasted HTML forgot one.
    if (marketing && !hasUnsubscribeLink(html, ctx.unsubscribe_url || '#')) {
      const f = `<center>${renderTags(footerHtml(brand, t, true), ctx)}</center>`;
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => f + '</body>') : html + f;
    }
    // Preview text: the hidden first line that inboxes show after the subject. Added after the merge, so it is filled in exactly once.
    if (preheader) {
      const pre = `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>`;
      html = /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (m) => m + pre) : pre + html;
    }
    // The postal address must be on every marketing email, whatever the pasted HTML contains.
    if (marketing && brand.postal_address && !html.includes(esc(brand.postal_address))) {
      const a = `<center><p style="font-family:${t.font};font-size:12px;color:${t.muted};">${esc(brand.name)} · ${esc(brand.postal_address)}</p></center>`;
      html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, () => a + '</body>') : html + a;
    }
    html = neuterLinks(html);
    text = stripHtml(html);
  } else {
    const logo = brand.logo_url
      ? `<tr><td style="padding:28px 32px 4px;text-align:${t.header_align};"><img src="${esc(safeUrl(brand.logo_url))}" alt="${esc(brand.name)}" width="${t.logo_width}" style="display:inline-block;max-width:100%;height:auto;border:0;"></td></tr>`
      : '';
    // A stray \u0004 in any block is dropped, so only a real products block can mark a spot.
    const mark = (b, i, fn) => (b?.type === 'products' ? `\u0004P${i}\u0004` : fn(b, t).replace(/\u0004/g, ''));
    // The button text is the author's, so its tags are filled in (then escaped); product names never are.
    const fillProducts = (s, fn) => s.replace(PRODUCT_MARK, (m, i) => (blocks[i]?.type === 'products'
      ? fn({ ...blocks[i], label: renderTags(blocks[i].label || 'Shop now', ctx, { escape: false }) }, productItems(blocks[i], ctx)) : ''));
    const body = applySignatureTags(blocks.map((b, i) => mark(b, i, blockHtml)).join('\n'), t);
    html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${t.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${t.bg};"><tr><td align="center" style="padding:24px 12px 32px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${t.card};border-radius:${t.radius}px;">
${logo}<tr><td style="padding:28px 32px 14px;font-family:${t.font};font-size:${ptToPx(t.font_size)}px;line-height:1.6;color:${t.text};">
${body}
</td></tr></table>
${footerHtml(brand, t, marketing)}
</td></tr></table>
</body></html>`;
    html = fillProducts(renderTags(html, ctx), (b, items) => productsHtml(b, t, items));
    // A picture whose address comes from a personal detail ({{ event.image }}) and is empty for this person is left out,
    // rather than showing a broken picture.
    html = html.replace(/<div style="margin:4px 0 20px;[^"]*">(?:<a [^>]*>)?<img src="(?:https:\/\/)?"[^>]*>(?:<\/a>)?<\/div>/g, '');
    const foot = [brand.name, brand.postal_address, marketing ? `Unsubscribe: ${ctx.unsubscribe_url || ''}` : ''].filter(Boolean).join('\n');
    html = neuterLinks(html);
    text = blocksText(neuterLinks(fillProducts(renderTags(applySignatureTags(blocks.map((b, i) => mark(b, i, blockTextHtml)).join('\n\n'), t), ctx), productsText))) + '\n\n--\n' + foot;
  }
  return { subject, html, text };
}

// Rewrite links for click tracking and add the open pixel. The signature stops the redirect being abused for other URLs.
export function applyTracking(html, { base, token, sign, opens, clicks }) {
  let out = html;
  if (clicks) {
    out = out.replace(/(<a\b[^>]*?\shref=")(https?:\/\/[^"]+)(")/gi, (m, a, url, z) => {
      const real = url.replace(/&amp;/g, '&');
      if (real.startsWith(base + '/u/') || real.startsWith(base + '/t/')) return m;
      const u = Buffer.from(real).toString('base64url');
      return `${a}${base}/t/c/${token}?u=${u}&amp;s=${sign(token + '|' + real)}${z}`;
    });
  }
  if (opens) {
    const pixel = `<img src="${base}/t/o/${token}.gif" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px;">`;
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, pixel + '</body>') : out + pixel;
  }
  return out;
}

export function contextFor(brand, profile, extra = {}) {
  const props = typeof profile.props === 'string' ? parse(profile.props, {}) : profile.props || {};
  return {
    email: profile.email, first_name: profile.first_name || '', last_name: profile.last_name || '',
    full_name: [profile.first_name, profile.last_name].filter(Boolean).join(' '),
    props, event: extra.event || {}, [PRODUCTS]: extra.products || null,
    brand: { name: brand.name, website: brand.website, address: brand.postal_address, full_address: brand.postal_address, from_name: brand.from_name },
    unsubscribe_url: extra.unsubscribe_url || '#',
    today: new Date(extra.now || Date.now()).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
  };
}
