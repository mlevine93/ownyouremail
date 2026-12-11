// Bill calculator on /klaviyo-alternative, /mailchimp-alternative and /omnisend-alternative (the input's data-vendor
// names the tool). Works in whole cents so the sums never drift.
// Savings are counted against the monthly plan ($108 a year, no move fee), so the number is never more than a shop
// would really keep in its first year.
document.addEventListener('DOMContentLoaded', () => {
  const input = document.getElementById('bill');
  const out = document.getElementById('result');
  if (!input || !out) return;
  const who = input.dataset.vendor || 'Klaviyo';
  const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
  const MONTHLY_YEAR = 900 * 12; // $9 a month for 12 months
  const show = () => {
    const raw = String(input.value).trim();
    const n = Number(raw);
    if (!raw || !Number.isFinite(n) || n < 0) { out.textContent = 'Type your bill to see the difference.'; return; }
    if (n > 1e6) { out.textContent = 'That bill is bigger than this tool is built for. Email hello@ownyouremail.io.'; return; }
    const year = Math.round(n * 100) * 12;
    const keep = year - MONTHLY_YEAR;
    if (keep <= 0) { out.textContent = `${who} costs you ${money(year)} a year. That is no more than our plan, so switching would not save you money.`; return; }
    out.textContent = `${who}: ${money(year)} a year. Own Your Email: ${money(MONTHLY_YEAR)} a year at $9 a month. You'd keep about ${money(keep)} a year.`;
  };
  input.addEventListener('input', show);
  show();
});
