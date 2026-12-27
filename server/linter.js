// The pre-send check: what a campaign should fix before it goes out ("stops") and what is worth a look ("warnings").
// The unsubscribe link and postal address are not checked here: buildEmail adds them to every marketing email.
import { buildEmail, contextFor, stripHtml, pickSignature } from './render.js';
import { decode } from '../web/richtext.js';
import { withSignatures } from './sender.js';
import { audienceProfiles, unengagedIds, canJudgeEngagement, UNENGAGED } from './campaigns.js';
import { checkDomain } from './dns-check.js';
import { askClaude } from './llm.js';
import { campaignDays, campaignLimits } from './limits.js';

// Merge tags this app fills in. render.js also accepts Klaviyo's person.* and organization.*, and a bare
// {{ name }} it does not know is read from the person's saved details (props).
const KNOWN_ROOTS = new Set(['email', 'first_name', 'last_name', 'full_name', 'props', 'event', 'brand', 'unsubscribe_url', 'today']);
const KNOWN_BLOCK_TAGS = new Set(['if', 'elif', 'else', 'endif', 'unsubscribe', 'unsubscribe_link', 'signature']);
const SWAP = {
  'subscriber.first_name': '{{ first_name }}', 'contact.first_name': '{{ first_name }}', 'customer.first_name': '{{ first_name }}',
  'subscriber.last_name': '{{ last_name }}', 'contact.last_name': '{{ last_name }}', 'customer.last_name': '{{ last_name }}',
  'subscriber.email_address': '{{ email }}', 'subscriber.email': '{{ email }}', 'contact.email': '{{ email }}', 'customer.email': '{{ email }}',
  FNAME: '{{ first_name }}', LNAME: '{{ last_name }}', EMAIL: '{{ email }}', UNSUB: '{% unsubscribe %}', 'LIST:COMPANY': '{{ brand.name }}', 'LIST:ADDRESS': '{{ brand.address }}',
};
const decodeBraces = (s) => String(s || '').replace(/&#123;|&#x7b;|&lbrace;/gi, '{').replace(/&#125;|&#x7d;|&rbrace;/gi, '}').replace(/&#37;|&percnt;/gi, '%');

// foreign: tags from another service that print blank or as code. unknown: bare names that are not a saved detail of
// anyone in this brand (hasProp says whether one is).
export function mergeTagProblems(text, hasProp = () => false) {
  const s = decodeBraces(text);
  const foreign = new Map();
  const unknown = new Set();
  const add = (tag, key) => { if (!foreign.has(tag)) foreign.set(tag, SWAP[key] || ''); };
  for (const m of s.matchAll(/\*\|\s*([A-Z0-9_:]+)\s*\|\*/g)) add(m[0], m[1]);
  for (const m of s.matchAll(/\{\{\s*([^{}|]+?)\s*((?:\|[^{}]*?)?)\s*\}\}/g)) {
    const path = m[1].trim().replace(/^person\./, '').replace(/^organization\./, 'brand.');
    const hasDefault = /\|\s*default\b/.test(m[2]);
    const root = path.split(/[.[]/)[0];
    // A saved detail can have a dot in its name, and the renderer reads it by its full name.
    if (KNOWN_ROOTS.has(root) || hasProp(path)) continue;
    if (/[.[]/.test(path)) add(m[0], m[1].trim());
    else if (!hasDefault) unknown.add(m[0]);
  }
  for (const m of s.matchAll(/\{%-?\s*([a-z_]+)[^%]*%\}/gi)) if (!KNOWN_BLOCK_TAGS.has(m[1].toLowerCase())) add(m[0], m[1]);
  return { foreign: [...foreign].map(([tag, fix]) => ({ tag, fix })), unknown: [...unknown] };
}

// Event details exist for automations; a campaign has no event, so these print blank.
const eventTags = (text) => [...new Set([...decodeBraces(text).matchAll(/\{\{\s*event[.[][^{}]*\}\}/g)].map((m) => m[0]))];

const TYPO_DOMAINS = new Set(['gmial.com', 'gmai.com', 'gmal.com', 'gamil.com', 'gnail.com', 'gmail.co', 'gmail.con', 'gmaill.com', 'hotmial.com', 'hotmal.com', 'hotmail.co',
  'hotmail.con', 'yaho.com', 'yahooo.com', 'yahoo.co', 'yahoo.con', 'outlok.com', 'outlook.co', 'outlook.con', 'iclod.com', 'icloud.co', 'icloud.con', 'aol.co', 'aol.con']);
const ROLE_NAMES = new Set(['info', 'admin', 'sales', 'support', 'contact', 'office', 'hello', 'noreply', 'no-reply', 'postmaster', 'webmaster', 'billing', 'abuse', 'help']);
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const examples = (list) => list.slice(0, 3).join(', ') + (list.length > 3 ? ' and others' : '');

// The email as one subscriber would get it, with a made-up name filled in.
const sample = (app, brand, c) => buildEmail(withSignatures(app, brand), c, contextFor(brand, { email: 'sample@example.com', first_name: 'Sam', last_name: 'Lee', props: {} }, { unsubscribe_url: 'https://example.com/u/sample', now: app.now() }), { marketing: true });

// Facts about the content and audience. How the email reads is readCampaign's job. Fast and offline, so the approve step runs them too.
export function lintCampaign(app, brand, c) {
  const stops = [];
  const warns = [];
  if (c.channel === 'sms') return { stops, warns };
  const sigs = withSignatures(app, brand).signatures || [];
  const body = (c.mode === 'html' ? String(c.html || '') : String(c.blocks || '')).replace(/<!--(?!\[if|<!\[|>)[\s\S]*?-->/g, '');
  const used = new Set();
  for (const m of body.matchAll(/\{%\s*signature\s*(?:(['"])(.*?)\1)?\s*%\}/g)) {
    const want = m[2] ? decode(m[2]).toLowerCase() : '';
    used.add(want ? sigs.find((x) => String(x.name).toLowerCase() === want || decode(x.name).toLowerCase() === want) : pickSignature(sigs, 0));
  }
  if (c.mode !== 'html') {
    let blocks = [];
    try { blocks = typeof c.blocks === 'string' ? JSON.parse(c.blocks || '[]') : c.blocks || []; } catch { /* checked by the editor */ }
    for (const b of Array.isArray(blocks) ? blocks : []) if (b?.type === 'signature') used.add(pickSignature(sigs, b.signature_id));
    if ((Array.isArray(blocks) ? blocks : []).some((b) => b?.type === 'products' && b.source === 'cart')) {
      warns.push({ code: 'cart_products', text: 'A products block set to "Items in their cart or order" only fills in inside an automation. In a campaign it is left out.' });
    }
  }
  const source = [c.subject, c.ab_pct > 0 ? c.subject_b : '', c.preheader, body, ...[...used].filter(Boolean).map((x) => x.html)].join('\n');

  const hasProp = (k) => !!app.db.get(`SELECT 1 FROM profiles WHERE brand_id = ? AND json_extract(props, ?) IS NOT NULL LIMIT 1`, brand.id, '$."' + k.replace(/"/g, '') + '"');
  const { foreign, unknown } = mergeTagProblems(source, hasProp);
  if (foreign.length) {
    stops.push({ code: 'foreign_tags', text: `This email has merge tags from another service that would print blank or as code: ${foreign.slice(0, 5).map((f) => f.tag + (f.fix ? ` (use ${f.fix})` : '')).join(', ')}${foreign.length > 5 ? ` and ${foreign.length - 5} more` : ''}.` });
  }
  if (unknown.length) warns.push({ code: 'unknown_tags', text: `Nobody in this brand has a saved detail for ${examples(unknown)}, so ${unknown.length === 1 ? 'it prints' : 'they print'} blank. Check the spelling, or add a fallback such as {{ first_name|default:'there' }}.` });
  const ev = eventTags(source);
  if (ev.length) warns.push({ code: 'event_tags', text: `${ev.slice(0, 3).join(', ')} only work in automations. In a campaign they print blank.` });

  // Look at the email as a subscriber would get it.
  let built = null;
  try {
    built = sample(app, brand, c);
  } catch (e) {
    stops.push({ code: 'build_failed', text: `This email could not be put together: ${e.message}` });
  }
  if (built) {
    const html = built.html;
    const seen = new Set(foreign.map((f) => f.tag));
    const left = [...new Set([...decodeBraces(built.subject + ' ' + html).matchAll(/\*\|\s*[A-Z0-9_:]+\s*\|\*|\[\[\s*[a-z_]+\.[^[\]\n]*\]\]|\{%[^{}]*?%\}|\{\{[^{}]*?\}\}/g)].map((m) => m[0]))].filter((t) => !seen.has(t));
    if (left.length) stops.push({ code: 'leftover_tags', text: `These would show in the email exactly as written: ${examples(left)}. Check the email and any saved signature it uses.` });
    const hrefs = [...html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1/gi)].map((m) => m[2].trim());
    const dead = hrefs.filter((h) => h === '' || h === '#');
    if (dead.length) warns.push({ code: 'dead_links', text: `${plural(dead.length, 'link')} go${dead.length === 1 ? 'es' : ''} nowhere (the address is empty or "#"). Add the address or remove the link.` });
    const local = [...new Set(hrefs.concat([...html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(["'])(.*?)\1/gi)].map((m) => m[2])).filter((h) => /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])|file:)/i.test(h.trim())))];
    if (local.length) warns.push({ code: 'local_links', text: `Some links or pictures point to this computer and will not open for anyone else: ${examples(local)}.` });
    const insecure = [...new Set(hrefs.filter((h) => /^http:\/\//i.test(h) && !/^http:\/\/(localhost|127\.0\.0\.1)/i.test(h)))];
    if (insecure.length) warns.push({ code: 'http_links', text: `${plural(insecure.length, 'link')} start${insecure.length === 1 ? 's' : ''} with http:// instead of https://. Some inboxes flag those: ${examples(insecure)}.` });
    const kb = Math.round(Buffer.byteLength(html) / 1024);
    if (kb > 90) warns.push({ code: 'size', text: `The email is about ${kb} KB. Gmail cuts emails off at 102 KB (with a "View entire message" link), and tracking adds a little more. Trim it if you can.` });
    const noAlt = [...html.matchAll(/<img\b[^>]*>/gi)].filter((m) => !/\balt\s*=/i.test(m[0])).length;
    if (noAlt) warns.push({ code: 'no_alt', text: `${plural(noAlt, 'picture')} ${noAlt === 1 ? 'has' : 'have'} no description (alt text), which shows when pictures are blocked.` });
  }

  if (!String(c.preheader || '').trim()) warns.push({ code: 'no_preheader', text: 'There is no preview text, so inboxes show the first words of the email instead.' });

  // The audience.
  const { eligible, unengaged_left_out } = audienceProfiles(app, brand.id, c.audience, 'email');
  const typos = eligible.filter((p) => TYPO_DOMAINS.has(p.email.split('@')[1]));
  if (typos.length) warns.push({ code: 'typo_domains', text: `${plural(typos.length, 'address', 'addresses')} look${typos.length === 1 ? 's' : ''} mistyped and will probably bounce: ${examples(typos.map((p) => p.email))}. Fix or remove them on the People page.` });
  const roles = eligible.filter((p) => ROLE_NAMES.has(p.email.split('@')[0]));
  if (roles.length) warns.push({ code: 'role_addresses', text: `${plural(roles.length, 'address', 'addresses')} ${roles.length === 1 ? 'is a shared inbox' : 'are shared inboxes'} (such as ${examples(roles.map((p) => p.email))}). Shared inboxes are more likely to report marketing email as spam.` });
  if (!unengaged_left_out && canJudgeEngagement(brand)) {
    const quiet = unengagedIds(app, brand);
    const n = eligible.filter((p) => quiet.has(p.id)).length;
    if (n) warns.push({ code: 'unengaged', text: `${plural(n, 'person', 'people')} in this audience opened or clicked none of their last ${UNENGAGED.minEmails}+ emails in ${UNENGAGED.days} days. Sending to people who never open hurts delivery for everyone else. Tick "Leave out people who never open" to skip them.` });
  }
  return { stops, warns };
}

// The full check for the review screen: everything above plus the domain's SPF, DKIM and DMARC records.
export async function checkCampaignBeforeSend(app, brand, c) {
  const out = lintCampaign(app, brand, c);
  if (c.channel !== 'sms' && brand.live) {
    const days = campaignDays(app, audienceProfiles(app, brand.id, c.audience, 'email').eligible.length);
    const { daily, monthly } = campaignLimits(app);
    const cap = [daily && `${daily.toLocaleString('en-US')} emails a day`, monthly && `${monthly.toLocaleString('en-US')} a month`].filter(Boolean).join(' and ');
    if (days > 1) out.warns.unshift({ code: 'send_limit', text: `This will take at least ${days} days to reach everyone. Campaigns stop at ${cap} across all brands. If the email has a deadline in it, send to fewer people or start earlier.` });
  }
  if (c.channel !== 'sms' && brand.from_email && app.cfg.lintDns !== false) {
    try {
      const timeout = new Promise((_, j) => setTimeout(() => j(new Error('timeout')), 6000));
      const dns = await Promise.race([checkDomain(brand.from_email, '', app.dnsResolver || undefined), timeout]);
      const failed = (dns?.checks || []).filter((x) => x.status === 'fail');
      for (const f of failed) out.warns.unshift({ code: 'dns_' + f.name.toLowerCase(), text: `${f.name}: ${f.help}` });
    } catch { /* a slow lookup never holds up the review */ }
  }
  return out;
}

// Claude reads the email the way a subscriber would and says what is wrong with it. Advice only: it never blocks a send.
// null when it is not set up or did not answer. It is sent the email with a made-up name, never who gets it.
export async function readCampaign(app, brand, c) {
  if (!app.cfg.anthropicKey || c.channel === 'sms') return null;
  try {
    const { html, subject } = sample(app, brand, c);
    const { problems } = await askClaude(app, `Read this marketing email the way a busy subscriber would, just before it goes out. List only real problems the sender would want to fix first, most serious first, at most five. Each is one short, plain sentence that says what is wrong and quotes the words.
Look for: leftover notes, placeholders or another tool's merge tags; dates, prices or offers that contradict each other; anything misleading, or that reads like a scam; a subject that does not match the email, or shouts; no clear point or next step; spelling mistakes; pictures doing the work of words.
Judge what it means, not single words: "no catch" or "free returns" is fine when it is honest. Matters of taste are not problems. Most emails are fine, and then the list is empty.
"Sam Lee" is a stand-in for each person's own name. The postal address and unsubscribe link are added for them.`,
    { brand: brand.name, today: new Date(app.now()).toDateString(), subject, second_subject: c.ab_pct > 0 ? c.subject_b : '', preview_text: c.preheader, pictures: (html.match(/<img\b/gi) || []).length, email: stripHtml(html).slice(0, 30000) },
    { type: 'object', additionalProperties: false, required: ['problems'], properties: { problems: { type: 'array', items: { type: 'string' } } } });
    return problems.slice(0, 5).map((p) => String(p).slice(0, 400));
  } catch (e) { app.log('email read:', e.message); return null; }
}
