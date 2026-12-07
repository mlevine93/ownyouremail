// Rich text cleaning, shared by the browser editor (on paste) and the server (on save and on every render).
// Plain string code with no DOM, so Node and the browser run the same rules.
// Only simple, inline-styled tags that every inbox understands survive. Everything else is dropped or unwrapped.

export const FONTS = [
  ['Helvetica, Arial, sans-serif', 'Helvetica / Arial'],
  ['Arial, Helvetica, sans-serif', 'Arial'],
  ['"Times New Roman", Times, serif', 'Times New Roman'],
  ['Georgia, "Times New Roman", serif', 'Georgia'],
  ['"Trebuchet MS", Verdana, sans-serif', 'Trebuchet'],
  ['Verdana, Geneva, sans-serif', 'Verdana'],
  ['Tahoma, Verdana, sans-serif', 'Tahoma'],
  ['"Courier New", Courier, monospace', 'Courier New'],
];
export const MAX_BLOCKS = 80; // per email; the server keeps no more than this
export const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48];

// The plain words the editor shows for a personal detail tag, so owners see "First name" instead of
// {{ first_name|default:"there" }}. The saved email keeps the tag itself. Answers { label, fallback }.
const TAG_WORDS = {
  first_name: 'First name', last_name: 'Last name', email: 'Email address', phone: 'Mobile number', unsubscribe_url: 'Unsubscribe link',
  'brand.name': 'Brand name', 'brand.website': 'Website', 'brand.address': 'Brand address', 'brand.full_address': 'Brand address', 'brand.from_name': 'From name',
};
export function tagLabel(tag) {
  const inner = String(tag).replace(/^\{\{\s*|\s*\}\}$/g, '');
  const [name, ...filters] = inner.split('|').map((x) => x.trim());
  const def = filters.map((f) => /^default\s*:\s*(?:(["'])(.*)\1|([^\s"']+))$/.exec(f)).find(Boolean);
  let label = Object.hasOwn(TAG_WORDS, name) ? TAG_WORDS[name] : '';
  if (!label && /^(props|event)\.[\w.-]+$/.test(name)) label = name.slice(name.indexOf('.') + 1).replace(/[_.-]+/g, ' ');
  return { label: label || name || 'Personal detail', fallback: def ? (def[2] ?? def[3]) : null };
}
// A whole tag, as it sits in text: {{ name }}, {{ name|filter:"x" }} or {{ name|default:x }}.
export const TAG_RE = /\{\{\s*[\w.-]+(?:\s*\|\s*\w+(?:\s*:\s*(?:"[^"{}]*"|'[^'{}]*'|[^\s|{}"']+))?)*\s*\}\}/g;

const TAGS = {
  p: 'p', div: 'div', br: 'br', span: 'span', font: 'span', b: 'strong', strong: 'strong', i: 'em', em: 'em', u: 'u',
  s: 's', strike: 's', del: 's', a: 'a', ul: 'ul', ol: 'ol', li: 'li', blockquote: 'blockquote',
  h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h4', sub: 'sub', sup: 'sup', hr: 'hr',
};
const VOID = new Set(['br', 'hr']);
// Tags whose content is never shown: drop them with everything inside.
const DROP = new Set(['script', 'style', 'head', 'title', 'template', 'iframe', 'object', 'noscript', 'svg', 'math', 'xml', 'select', 'textarea', 'button']);
const PROPS = new Set(['font-family', 'font-size', 'font-weight', 'font-style', 'text-decoration', 'text-decoration-line', 'color', 'background-color',
  'text-align', 'line-height', 'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right', 'padding-left', 'list-style-type', 'letter-spacing']);
const FONT_SIZE = { 1: '8pt', 2: '10pt', 3: '12pt', 4: '14pt', 5: '18pt', 6: '24pt', 7: '36pt' };

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const decode = (s) => String(s).replace(/&quot;|&#0*34;|&#x0*22;/gi, '"').replace(/&#0*39;|&#x0*27;|&apos;/gi, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

// Signature names are kept as plain characters, never as codes, so "A & B" and "A &amp; B" cannot both exist.
export function cleanSigName(v) {
  let s = String(v ?? '').slice(0, 400);
  for (let i = 0; i < 5 && decode(s) !== s; i++) s = decode(s);
  return s.replace(/["\r\n]/g, '').trim().slice(0, 80).trim();
}

export function safeHref(u) {
  const s = decode(u).trim();
  if (!s) return '';
  if (/^(https?:\/\/|mailto:|tel:|#|\{\{|\{%)/i.test(s)) return s;
  if (/^[a-z][\w+.-]*:/i.test(s)) return ''; // javascript:, data:, vbscript: and anything else unknown
  // "//site.com/x" and "site.com/x" are addresses; "/offers" has no site in an email, so it is refused rather than guessed.
  if (/^\/\/[^\s/?#]/.test(s)) return 'https:' + s;
  return /^[^\s/?#.]+\.[^\s/?#]+/.test(s) ? 'https://' + s : '';
}

function cleanStyle(raw) {
  const out = [];
  for (const decl of decode(raw).split(';')) {
    const i = decl.indexOf(':');
    if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    let val = decl.slice(i + 1).trim().replace(/\s*!important$/i, '').replace(/"/g, "'");
    if (!PROPS.has(prop) || !val || val.length > 160) continue;
    if (/url\s*\(|expression|javascript|behavior|[\\<>@{}]/i.test(val)) continue;
    if (!/^[#\w\s.,%'()+-]+$/.test(val)) continue;
    if (prop === 'font-size' && !/^\d{1,3}(\.\d+)?(pt|px|em|%)$|^(xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large)$/.test(val)) continue;
    out.push(`${prop}:${val}`);
  }
  return out.join(';');
}

// Finds the next tag from position `from` and reads its attributes the way a browser does. One pass, no backtracking.
// attrs: [{ name, value, start, end }], where start and end mark the value as written, quotes included.
const WS = /[ \t\n\f\r]/; // what HTML counts as a space; a non-breaking space is not one
export function nextTag(src, from) {
  for (let i = src.indexOf('<', from); i !== -1; i = src.indexOf('<', i + 1)) {
    let j = i + 1;
    const closing = src[j] === '/';
    if (closing) j++;
    const m = /^[a-zA-Z][\w:-]{0,40}/.exec(src.slice(j, j + 42));
    if (!m) continue;
    j += m[0].length;
    if (j < src.length && !/[ \t\n\f\r/>]/.test(src[j])) continue;
    const attrs = [];
    let selfClosing = false;
    const skip = () => { while (j < src.length && WS.test(src[j])) j++; };
    for (;;) {
      while (j < src.length && (src[j] === '/' || WS.test(src[j]))) { selfClosing = src[j] === '/'; j++; }
      if (j >= src.length) return null; // never closed: the rest is plain text
      if (src[j] === '>') break;
      selfClosing = false;
      const nameAt = j++;
      while (j < src.length && !/[ \t\n\f\r/>=]/.test(src[j])) j++;
      const name = src.slice(nameAt, j).toLowerCase();
      skip();
      if (src[j] !== '=') { attrs.push({ name, value: '', start: -1, end: -1 }); continue; }
      j++; skip();
      const start = j;
      if (src[j] === '"' || src[j] === "'") {
        const close = src.indexOf(src[j], j + 1);
        if (close === -1) return null;
        j = close + 1;
        attrs.push({ name, value: src.slice(start + 1, close), start, end: j });
      } else {
        while (j < src.length && src[j] !== '>' && !WS.test(src[j])) j++;
        attrs.push({ name, value: src.slice(start, j), start, end: j });
      }
    }
    return { index: i, end: j + 1, closing, name: m[0].toLowerCase(), attrs, selfClosing };
  }
  return null;
}

// opts.link: color for links that have none of their own. opts.paragraph: margin for paragraphs that set none.
export function cleanRichHtml(input, opts = {}) {
  const src = String(input ?? '').slice(0, 200000)
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?(\]\]>|$)/g, '')
    .replace(/<\?[\s\S]*?(\?>|$)/g, '')
    // href="{{ page|default:"https://…" }}" typed by hand: protect the inner quotes so they do not end the attribute.
    .replace(/=(\s*)"([^"<>{}]*(?:\{(?:\{[^{}<>]*\}|%[^{}<>]*%)\}[^"<>{}]*)+)"/g, (_, sp, v) => `=${sp}"${v.replace(/"/g, '&quot;')}"`)
    .replace(/=(\s*)'([^'<>{}]*(?:\{(?:\{[^{}<>]*\}|%[^{}<>]*%)\}[^'<>{}]*)+)'/g, (_, sp, v) => `=${sp}'${v.replace(/'/g, '&#39;')}'`);
  let out = '';
  const stack = [];
  let dropping = null; // name of the tag whose content we are skipping
  let dropDepth = 0;
  let last = 0;
  const text = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (let m; (m = nextTag(src, last));) {
    if (!dropping) out += text(src.slice(last, m.index));
    last = m.end;
    const closing = m.closing;
    const name = m.name;
    if (dropping) {
      if (name === dropping) dropDepth += closing ? -1 : (m.selfClosing ? 0 : 1);
      if (dropDepth <= 0) dropping = null;
      continue;
    }
    // A self-closing <svg/> has no content to skip.
    if (DROP.has(name)) { if (!closing && !m.selfClosing) { dropping = name; dropDepth = 1; } continue; }
    const tag = TAGS[name];
    if (!tag) continue; // unknown tag: unwrap it, keep its text
    if (closing) {
      if (VOID.has(tag)) continue;
      const at = stack.lastIndexOf(tag);
      if (at === -1) continue;
      while (stack.length > at) out += `</${stack.pop()}>`;
      continue;
    }
    const a = {};
    for (const at of m.attrs) a[at.name] ??= at.value; // a repeated attribute is ignored, as browsers do
    let style = a.style ? cleanStyle(a.style) : '';
    if (name === 'font') {
      const extra = [];
      if (a.face && /^[\w\s,'"-]{1,120}$/.test(a.face)) extra.push(`font-family:${a.face.replace(/"/g, "'")}`);
      if (a.color && /^#?[\w]{1,20}$/.test(a.color)) extra.push(`color:${a.color}`);
      if (FONT_SIZE[a.size]) extra.push(`font-size:${FONT_SIZE[a.size]}`);
      style = [...extra, style].filter(Boolean).join(';');
    }
    if (a.align && /^(left|center|right|justify)$/i.test(a.align) && !/text-align/.test(style)) style = [style, `text-align:${a.align.toLowerCase()}`].filter(Boolean).join(';');
    let attrs = '';
    if (tag === 'a') {
      const href = a.href != null ? safeHref(a.href) : '';
      if (href) attrs += ` href="${escAttr(href)}"`;
      if (a.title) attrs += ` title="${escAttr(decode(a.title).slice(0, 200))}"`;
      if (opts.link && !/(^|;)color:/.test(style)) style = [`color:${opts.link}`, 'text-decoration:underline', style].filter(Boolean).join(';');
    }
    if (tag === 'p' && opts.paragraph && !/(^|;)margin/.test(style)) style = [`margin:${opts.paragraph}`, style].filter(Boolean).join(';');
    if ((tag === 'ul' || tag === 'ol') && opts.paragraph && !/(^|;)margin/.test(style)) style = ['margin:0 0 16px', 'padding-left:24px', style].filter(Boolean).join(';');
    if (style) attrs += ` style="${escAttr(style)}"`;
    if (VOID.has(tag)) { out += `<${tag}${attrs}>`; continue; }
    out += `<${tag}${attrs}>`;
    stack.push(tag);
    if (stack.length > 60) { out += `</${stack.pop()}>`; } // absurd nesting: close straight away
  }
  if (!dropping) out += text(src.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}

// Turns the older "**bold**, [link](url)" text format into rich HTML, so old text blocks open in the new editor.
export function markdownToRich(text) {
  const tags = [];
  let s = String(text ?? '').replace(/\{\{[^{}]*\}\}|\{%[^{}]*%\}/g, (m) => { tags.push(m); return `\u0000${tags.length - 1}\u0000`; });
  s = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `<a href="${escAttr(url.replace(/&amp;/g, '&'))}">${label}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>') || '<br>'}</p>`).join('');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => tags[+i]);
}
