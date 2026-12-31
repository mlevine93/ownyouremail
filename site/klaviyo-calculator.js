// Klaviyo Email list prices for the public calculator at /klaviyo-calculator.
// Checked December 31, 2026 against https://www.klaviyo.com/pricing and
// https://www.emailoptimize.com/blog/klaviyo-pricing. Change the date only when the prices are rechecked.
// Own Your Email: $9 a month, 20,000 emails a month with a custom domain, from https://ownyouremail.io/welcome.

export const PRICING = {
  checked: 'December 31, 2026',
  sources: {
    klaviyo: 'https://www.klaviyo.com/pricing',
    emailOptimize: 'https://www.emailoptimize.com/blog/klaviyo-pricing',
    ownYourEmail: 'https://ownyouremail.io/welcome#pricing',
  },
  ownYourEmail: {
    monthly: 9,
    yearly: 108,
    sendLimit: 20000,
    sendLimitBeforeDomain: 1000,
    largeList: 12000,
  },
  free: { maxContacts: 250, maxEmails: 500, monthly: 0, emails: 500 },
  customAbove: 150000,
  // Each paid tier covers counts up to and including max. First match wins.
  tiers: [
    { max: 500, monthly: 20, emails: 5000 },
    { max: 1000, monthly: 30, emails: 10000 },
    { max: 1500, monthly: 45, emails: 15000 },
    { max: 2500, monthly: 60, emails: 25000 },
    { max: 3000, monthly: 70, emails: 30000 },
    { max: 3500, monthly: 80, emails: 35000 },
    { max: 5000, monthly: 100, emails: 50000 },
    { max: 5500, monthly: 110, emails: 55000 },
    { max: 6000, monthly: 130, emails: 60000 },
    { max: 6500, monthly: 140, emails: 65000 },
    { max: 10000, monthly: 150, emails: 100000 },
    { max: 10500, monthly: 175, emails: 105000 },
    { max: 11000, monthly: 200, emails: 110000 },
    { max: 11500, monthly: 225, emails: 115000 },
    { max: 12000, monthly: 250, emails: 120000 },
    { max: 12500, monthly: 275, emails: 125000 },
    { max: 13000, monthly: 300, emails: 130000 },
    { max: 13500, monthly: 325, emails: 135000 },
    { max: 15000, monthly: 350, emails: 150000 },
    { max: 20000, monthly: 375, emails: 200000 },
    { max: 25000, monthly: 400, emails: 250000 },
    { max: 26000, monthly: 425, emails: 260000 },
    { max: 27000, monthly: 450, emails: 270000 },
    { max: 28000, monthly: 475, emails: 280000 },
    { max: 30000, monthly: 500, emails: 300000 },
    { max: 35000, monthly: 550, emails: 350000 },
    { max: 40000, monthly: 600, emails: 400000 },
    { max: 45000, monthly: 650, emails: 450000 },
    { max: 50000, monthly: 720, emails: 500000 },
    { max: 55000, monthly: 790, emails: 550000 },
    { max: 60000, monthly: 860, emails: 600000 },
    { max: 65000, monthly: 930, emails: 650000 },
    { max: 70000, monthly: 1000, emails: 700000 },
    { max: 75000, monthly: 1070, emails: 750000 },
    { max: 80000, monthly: 1140, emails: 800000 },
    { max: 85000, monthly: 1205, emails: 850000 },
    { max: 90000, monthly: 1265, emails: 900000 },
    { max: 95000, monthly: 1325, emails: 950000 },
    { max: 100000, monthly: 1380, emails: 1000000 },
    { max: 105000, monthly: 1440, emails: 1050000 },
    { max: 110000, monthly: 1495, emails: 1100000 },
    { max: 115000, monthly: 1555, emails: 1150000 },
    { max: 120000, monthly: 1610, emails: 1200000 },
    { max: 125000, monthly: 1670, emails: 1250000 },
    { max: 130000, monthly: 1725, emails: 1300000 },
    { max: 135000, monthly: 1785, emails: 1350000 },
    { max: 140000, monthly: 1840, emails: 1400000 },
    { max: 145000, monthly: 1900, emails: 1450000 },
    { max: 150000, monthly: 1955, emails: 1500000 },
  ],
};

const COUNT = new Intl.NumberFormat('en-US');
const money = (n) => '$' + COUNT.format(n);

export function parseWholeNumber(raw, { required, kind }) {
  const label = kind === 'emails' ? 'emails per month' : 'active contacts';
  const s = String(raw ?? '').trim();
  if (!s) {
    if (!required) return { ok: true, empty: true, value: null };
    return { ok: false, error: kind === 'emails' ? 'Enter how many emails you send per month, or leave that box blank.' : 'Enter how many active contacts you have.' };
  }
  if (s.startsWith('-') || s.startsWith('\u2212')) {
    return { ok: false, error: `${label[0].toUpperCase()}${label.slice(1)} cannot be a negative number.` };
  }
  if (s.includes('.')) {
    return { ok: false, error: `Enter a whole number of ${label}, with no decimal point.` };
  }
  if (!/^\d{1,3}(,\d{3})+$|^\d+$/.test(s)) {
    return { ok: false, error: `Enter ${label} as a whole number. Commas are fine. Letters and other marks are not.` };
  }
  const n = Number(s.replace(/,/g, ''));
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: `That ${label} count is too large for this calculator.` };
  }
  return { ok: true, empty: false, value: n };
}

function contactTier(contacts) {
  if (contacts <= PRICING.free.maxContacts) {
    return { free: true, max: PRICING.free.maxContacts, monthly: PRICING.free.monthly, emails: PRICING.free.emails };
  }
  const tier = PRICING.tiers.find((t) => contacts <= t.max);
  return tier ? { free: false, ...tier } : null;
}

// Paid Email plans do not have one required overage path. Klaviyo lets the account
// auto-upgrade, buy flexible overages, or stop sending:
// https://help.klaviyo.com/hc/en-us/articles/115000976672
// https://help.klaviyo.com/hc/en-us/articles/4405883690651
// So a paid contact tier is not raised just because send volume is higher.
// The free plan stops sending or needs an upgrade, so more than 500 emails uses the $20 tier:
// https://help.klaviyo.com/hc/en-us/articles/360050759151
function coveringPlan(contacts, emails) {
  if (contacts <= PRICING.free.maxContacts && (emails == null || emails <= PRICING.free.maxEmails)) {
    return { free: true, max: PRICING.free.maxContacts, monthly: PRICING.free.monthly, emails: PRICING.free.emails, leftFree: false };
  }
  if (contacts <= PRICING.free.maxContacts && emails != null && emails > PRICING.free.maxEmails) {
    return { free: false, ...PRICING.tiers[0], leftFree: true };
  }
  const tier = PRICING.tiers.find((t) => contacts <= t.max);
  return tier ? { free: false, ...tier, leftFree: false } : null;
}

export function quote(contactsRaw, emailsRaw = '') {
  const contacts = parseWholeNumber(contactsRaw, { required: true, kind: 'contacts' });
  if (!contacts.ok) return { ok: false, field: 'contacts', error: contacts.error };
  const emails = parseWholeNumber(emailsRaw, { required: false, kind: 'emails' });
  if (!emails.ok) return { ok: false, field: 'emails', error: emails.error };

  const n = contacts.value;
  const sent = emails.empty ? null : emails.value;
  const oye = PRICING.ownYourEmail;
  const volumeKnown = sent != null;
  const overSend = volumeKnown ? sent > oye.sendLimit : n > oye.sendLimit;
  const largeList = n > oye.largeList;
  const planPreview = n > PRICING.customAbove ? null : coveringPlan(n, sent);
  const coversVolume = !volumeKnown || (planPreview != null && sent <= planPreview.emails);
  const showSavings = volumeKnown && sent <= oye.sendLimit && coversVolume;

  if (n > PRICING.customAbove) {
    return {
      ok: true,
      custom: true,
      contacts: n,
      emails: sent,
      volumeKnown,
      showSavings: false,
      overSend,
      largeList,
      ownMonthly: oye.monthly,
      ownYearly: oye.yearly,
      checked: PRICING.checked,
    };
  }

  const plan = planPreview;
  if (!plan) {
    return {
      ok: true,
      custom: false,
      uncovered: true,
      contacts: n,
      emails: sent,
      volumeKnown,
      showSavings: false,
      overSend,
      largeList,
      ownMonthly: oye.monthly,
      ownYearly: oye.yearly,
      checked: PRICING.checked,
    };
  }

  const yearly = plan.monthly * 12;
  const diffYear = yearly - oye.yearly;

  return {
    ok: true,
    custom: false,
    uncovered: false,
    contacts: n,
    emails: sent,
    volumeKnown,
    showSavings,
    free: !!plan.free,
    leftFree: !!plan.leftFree,
    overKlaviyoEmails: volumeKnown && sent > plan.emails,
    tierMax: plan.max,
    klaviyoMonthly: plan.monthly,
    klaviyoYearly: yearly,
    klaviyoEmails: plan.emails,
    ownMonthly: oye.monthly,
    ownYearly: oye.yearly,
    diffYear,
    cheaper: diffYear < 0,
    same: diffYear === 0,
    overSend,
    largeList,
    checked: PRICING.checked,
  };
}

function start() {
  const contactsEl = document.getElementById('contacts');
  const emailsEl = document.getElementById('emails');
  const errEl = document.getElementById('calc-error');
  const resultEl = document.getElementById('calc-result');
  const customEl = document.getElementById('custom-result');
  const uncoveredEl = document.getElementById('uncovered-result');
  const compareBtn = document.getElementById('compare');
  if (!contactsEl || !emailsEl || !errEl || !resultEl || !customEl) return;

  const hideResults = () => {
    resultEl.hidden = true;
    customEl.hidden = true;
    if (uncoveredEl) uncoveredEl.hidden = true;
  };

  const show = (fromButton) => {
    const contactsRaw = contactsEl.value;
    const emailsRaw = emailsEl.value;
    const blank = !String(contactsRaw).trim() && !String(emailsRaw).trim();
    if (blank && !fromButton) {
      errEl.hidden = true;
      errEl.textContent = '';
      hideResults();
      return;
    }
    const out = quote(contactsRaw, emailsRaw);
    if (!out.ok) {
      errEl.hidden = false;
      errEl.textContent = out.error;
      hideResults();
      return;
    }
    errEl.hidden = true;
    errEl.textContent = '';

    if (out.custom) {
      resultEl.hidden = true;
      if (uncoveredEl) uncoveredEl.hidden = true;
      customEl.hidden = false;
      document.getElementById('custom-contacts').textContent = COUNT.format(out.contacts);
      document.getElementById('custom-send').hidden = !(out.volumeKnown && out.emails > PRICING.ownYourEmail.sendLimit);
      document.getElementById('custom-list').hidden = !out.largeList;
      return;
    }

    if (out.uncovered) {
      resultEl.hidden = true;
      customEl.hidden = true;
      if (uncoveredEl) {
        uncoveredEl.hidden = false;
        document.getElementById('uncovered-emails').textContent = COUNT.format(out.emails);
      }
      return;
    }

    customEl.hidden = true;
    if (uncoveredEl) uncoveredEl.hidden = true;
    resultEl.hidden = false;
    document.getElementById('k-month').textContent = money(out.klaviyoMonthly) + ' a month';
    document.getElementById('k-year').textContent = money(out.klaviyoYearly) + ' a year';
    document.getElementById('o-month').textContent = money(out.ownMonthly) + ' a month';
    document.getElementById('o-year').textContent = money(out.ownYearly) + ' a year';

    const tier = document.getElementById('tier-line');
    if (out.free) {
      tier.textContent = `Klaviyo free plan: up to ${COUNT.format(out.tierMax)} active contacts and ${COUNT.format(out.klaviyoEmails)} emails a month.`;
    } else if (out.leftFree) {
      tier.textContent = `Klaviyo paid Email plan for up to ${COUNT.format(out.tierMax)} active contacts, which includes ${COUNT.format(out.klaviyoEmails)} emails a month. The free plan stops at 250 contacts and 500 emails, so this send volume uses a paid tier.`;
    } else {
      tier.textContent = `Klaviyo Email plan for up to ${COUNT.format(out.tierMax)} active contacts, which includes ${COUNT.format(out.klaviyoEmails)} emails a month.`;
    }

    const save = document.getElementById('save-line');
    const blankPrompt = document.getElementById('blank-volume');
    const overNote = document.getElementById('over-send');
    const klaviyoOver = document.getElementById('klaviyo-over');
    blankPrompt.hidden = out.volumeKnown;
    overNote.hidden = !(out.volumeKnown && out.emails > PRICING.ownYourEmail.sendLimit);
    if (klaviyoOver) {
      klaviyoOver.hidden = !out.overKlaviyoEmails;
      if (out.overKlaviyoEmails) {
        document.getElementById('klaviyo-over-tier').textContent = COUNT.format(out.tierMax);
        document.getElementById('klaviyo-over-included').textContent = COUNT.format(out.klaviyoEmails);
        document.getElementById('klaviyo-over-sent').textContent = COUNT.format(out.emails);
      }
    }

    if (!out.showSavings) {
      save.hidden = true;
      save.textContent = '';
    } else {
      save.hidden = false;
      const basis = `Based on ${COUNT.format(out.emails)} emails a month, which fits both plans. The 20,000 hosted limit assumes a connected custom domain.`;
      if (out.cheaper) {
        save.textContent = `${basis} Klaviyo costs less. Own Your Email would cost ${money(Math.abs(out.diffYear))} more a year.`;
      } else if (out.same) {
        save.textContent = `${basis} Both cost the same over a year.`;
      } else {
        save.textContent = `${basis} Own Your Email would save ${money(out.diffYear)} a year at these list prices.`;
      }
    }

    const listWarn = document.getElementById('list-warn');
    listWarn.hidden = !out.largeList;
    if (out.largeList) listWarn.textContent = 'Own Your Email has been run with 12,000 people in one brand. If your list is bigger than that, email Mack before you move.';
  };

  contactsEl.addEventListener('input', () => show(false));
  emailsEl.addEventListener('input', () => show(false));
  compareBtn?.addEventListener('click', () => show(true));
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}

// contactTier is kept for the static table notes and tests that check contact-only prices.
export { contactTier };
