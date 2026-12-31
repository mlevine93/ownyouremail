import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PRICING, parseWholeNumber, quote } from '../site/klaviyo-calculator.js';

test('pricing data keeps the checked date and the verified boundary prices', () => {
  assert.equal(PRICING.checked, 'December 31, 2026');
  assert.equal(PRICING.sources.klaviyo, 'https://www.klaviyo.com/pricing');
  assert.equal(PRICING.sources.emailOptimize, 'https://www.emailoptimize.com/blog/klaviyo-pricing');
  assert.equal(PRICING.ownYourEmail.monthly, 9);
  assert.equal(PRICING.ownYourEmail.yearly, 108);
  assert.equal(PRICING.ownYourEmail.sendLimit, 20000);
  assert.equal(PRICING.free.maxContacts, 250);
  assert.equal(PRICING.free.maxEmails, 500);
  assert.equal(PRICING.customAbove, 150000);
  assert.equal(PRICING.tiers.length, 49);
  assert.deepEqual(PRICING.tiers[0], { max: 500, monthly: 20, emails: 5000 });
  assert.deepEqual(PRICING.tiers.at(-1), { max: 150000, monthly: 1955, emails: 1500000 });
  const html = fs.readFileSync(new URL('../site/klaviyo-calculator.html', import.meta.url), 'utf8');
  assert.match(html, /December 31, 2026/);
  assert.match(html, /https:\/\/www\.klaviyo\.com\/pricing/);
  assert.match(html, /https:\/\/www\.emailoptimize\.com\/blog\/klaviyo-pricing/);
  assert.match(html, /Own Your Email's hosted plan is waitlist only right now/);
  assert.match(html, /Not comparable/);
  assert.match(html, /Yearly savings if you send one email to every contact, and that volume is 20,000 or fewer/);
  assert.match(html, /Klaviyo's tier for your list includes/);
  assert.match(html, /Sending more means upgrading or paying Klaviyo's overage fees, so we can't give an exact price/);
  assert.match(html, /https:\/\/help\.klaviyo\.com\/hc\/en-us\/articles\/115000976672/);
});

test('tier boundaries pick the verified Klaviyo Email price', () => {
  const at = (n) => quote(String(n));
  assert.equal(at(250).klaviyoMonthly, 0);
  assert.equal(at(250).free, true);
  assert.equal(at(250).klaviyoEmails, 500);
  assert.equal(at(251).klaviyoMonthly, 20);
  assert.equal(at(251).klaviyoEmails, 5000);
  assert.equal(at(251).tierMax, 500);
  assert.equal(at(500).klaviyoMonthly, 20);
  assert.equal(at(500).tierMax, 500);
  assert.equal(at(501).klaviyoMonthly, 30);
  assert.equal(at(501).klaviyoEmails, 10000);
  assert.equal(at(501).tierMax, 1000);
  assert.equal(at(150000).klaviyoMonthly, 1955);
  assert.equal(at(150000).klaviyoEmails, 1500000);
  assert.equal(at(150000).custom, false);
  assert.equal(at(150001).custom, true);
  assert.equal(at(150001).klaviyoMonthly, undefined);
});

test('the free plan stays free at 250 contacts and 500 emails, and paid sending uses the $20 tier', () => {
  const free = quote('250', '500');
  assert.equal(free.ok, true);
  assert.equal(free.free, true);
  assert.equal(free.klaviyoMonthly, 0);
  assert.equal(free.klaviyoYearly, 0);
  assert.equal(free.cheaper, true);
  assert.equal(free.diffYear, -108);
  assert.equal(free.showSavings, true);
  const paidSend = quote('250', '501');
  assert.equal(paidSend.free, false);
  assert.equal(paidSend.leftFree, true);
  assert.equal(paidSend.klaviyoMonthly, 20);
  assert.equal(paidSend.klaviyoYearly, 240);
  assert.equal(paidSend.diffYear, 132);
  const commas = quote('5,000', '8,000');
  assert.equal(commas.klaviyoMonthly, 100);
  assert.equal(commas.klaviyoYearly, 1200);
  assert.equal(commas.diffYear, 1092);
  assert.equal(commas.showSavings, true);
});

test('invalid contact and email input is rejected with a clear message', () => {
  const blank = quote('');
  assert.equal(blank.ok, false);
  assert.match(blank.error, /active contacts/i);
  const negative = quote('-1');
  assert.equal(negative.ok, false);
  assert.match(negative.error, /negative/i);
  const decimal = quote('12.5');
  assert.equal(decimal.ok, false);
  assert.match(decimal.error, /decimal/i);
  const words = quote('five thousand');
  assert.equal(words.ok, false);
  assert.match(words.error, /whole number/i);
  const badComma = quote('5,00');
  assert.equal(badComma.ok, false);
  const emailDecimal = quote('1000', '10.5');
  assert.equal(emailDecimal.ok, false);
  assert.equal(emailDecimal.field, 'emails');
  const emailNeg = quote('1000', '-3');
  assert.equal(emailNeg.ok, false);
  assert.match(emailNeg.error, /negative/i);
  assert.equal(parseWholeNumber('5,000', { required: true, kind: 'contacts' }).value, 5000);
  assert.equal(parseWholeNumber('', { required: false, kind: 'emails' }).empty, true);
});

test('blank send volume shows prices and no savings', () => {
  const blank = quote('5000');
  assert.equal(blank.ok, true);
  assert.equal(blank.klaviyoMonthly, 100);
  assert.equal(blank.ownMonthly, 9);
  assert.equal(blank.volumeKnown, false);
  assert.equal(blank.showSavings, false);
});

test('volume at exactly 20,000 shows savings, and 20,001 does not', () => {
  const atLimit = quote('2000', '20000');
  assert.equal(atLimit.showSavings, true);
  assert.equal(atLimit.klaviyoMonthly, 60);
  assert.equal(atLimit.klaviyoEmails, 25000);
  assert.equal(atLimit.diffYear, 612);
  const over = quote('2000', '20001');
  assert.equal(over.showSavings, false);
  assert.equal(over.overSend, true);
  assert.equal(over.klaviyoMonthly, 60);
});

test('send volume above the contact tier allowance shows no savings', () => {
  const fits = quote('1000', '10000');
  assert.equal(fits.klaviyoMonthly, 30);
  assert.equal(fits.klaviyoEmails, 10000);
  assert.equal(fits.overKlaviyoEmails, false);
  assert.equal(fits.showSavings, true);
  const justOver = quote('1000', '10001');
  assert.equal(justOver.klaviyoMonthly, 30);
  assert.equal(justOver.overKlaviyoEmails, true);
  assert.equal(justOver.showSavings, false);
  const twenty = quote('1000', '20000');
  assert.equal(twenty.klaviyoMonthly, 30);
  assert.equal(twenty.klaviyoEmails, 10000);
  assert.equal(twenty.overKlaviyoEmails, true);
  assert.equal(twenty.showSavings, false);
  const leftFree = quote('250', '501');
  assert.equal(leftFree.klaviyoMonthly, 20);
  assert.equal(leftFree.leftFree, true);
  assert.equal(leftFree.showSavings, true);
});

test('lists over 12,000 get a note, and 30,000 contacts with 40,000 emails show no savings', () => {
  const big = quote('30000', '40000');
  assert.equal(big.klaviyoMonthly, 500);
  assert.equal(big.showSavings, false);
  assert.equal(big.overSend, true);
  assert.equal(big.largeList, true);
});
